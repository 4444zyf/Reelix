import { createHash } from "node:crypto";
import { OperationError, type PluginCheck, type PluginContext, SETTINGS, Type, definePlugin, isOperationError } from "@reelix/plugin";
import { ENGINES, type Engine, type LoginResult, SitePage, detect } from "./engines.ts";
import { type SearchSite, trackerSearch } from "./search.ts";
import { type Stats, parseStats } from "./stats.ts";
import { type VerifiedSites, siteStrategy } from "./strategy.ts";
import { totp } from "./totp.ts";

/**
 * Tracker accounts (docs/sites.md): visits each site once a day in its own browser profile, signs in with the
 * owner's account only when the session expired, checks in, reads the account's figures and warns before
 * something goes wrong. When an engine's steps fail, the assistant signs in instead, typing the site's username
 * and password by name, only on the site.
 */

type Entry = { url?: string; engine: "auto" | Engine; visit: boolean; checkin: boolean; search: boolean; inactive_days: number };
type Site = Entry & SearchSite & { id: string; n: number };
type PendingCleanup = { origin: string; legacy?: string };
type Problem = { code: "no_login" | "credentials" | "no_answer" | "steps" | "checkin" | "error"; detail?: string; at: string };
type Day = { day: string; uploaded?: number; downloaded?: number; ratio?: number; bonus?: number; seeding?: number; visited?: boolean; checkedIn?: boolean; problem?: Problem["code"] };
/** What the plugin keeps of a site, under `site:<origin>`. */
type State = {
	engine?: Engine;
	queuedAt?: string;
	visiting?: string;
	lastVisit?: string;
	/** The last visit that found the account signed in. */
	lastOk?: string;
	lastLogin?: string;
	lastCheckin?: string;
	/** The site has no check-in page. */
	noCheckin?: boolean;
	nextVisit?: string;
	stats?: Stats;
	history?: Day[];
	newHnr?: boolean;
	problem?: Problem;
	assisted?: string;
	questionId?: string;
	assistedRunId?: string;
};

/** How long a question to the owner stays open (docs/sites.md, "Signing in"). */
const ANSWER_WAIT_MS = 30 * 60_000;
const POLL_MS = 3000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 30;
const LOW_RATIO = 0.5;
const WARN_DAYS_BEFORE = 7;

function daysLeft(site: Entry, lastOk: string | undefined, now: number): number | undefined {
	if (site.inactive_days <= 0 || !lastOk) return undefined;
	return Math.max(0, site.inactive_days - Math.floor((now - Date.parse(lastOk)) / DAY));
}

function needsOwner(site: Entry, state: State, now: number): boolean {
	const code = state.problem?.code;
	return code === "credentials" || code === "no_answer" || code === "steps"
		|| (state.stats?.ratio ?? Infinity) < LOW_RATIO
		|| state.newHnr === true || state.stats?.warned === true
		|| (daysLeft(site, state.lastOk, now) ?? Infinity) <= WARN_DAYS_BEFORE;
}
/** A visit that has been running this long was cut off (a restart): its site can be visited again. */
const STALE_VISIT_MS = 2 * HOUR;

const originOf = (url: string | undefined): string | undefined => {
	try {
		const u = new URL(String(url).trim());
		return u.protocol === "https:" || u.protocol === "http:" ? u.origin : undefined;
	} catch {
		return undefined;
	}
};
const siteId = (origin: string) => createHash("sha256").update(origin).digest("hex");
const recentHistory = (history: Day[] = [], now = Date.now()) => history.filter(({ day }) => day >= new Date(now - (HISTORY_DAYS - 1) * DAY).toISOString().slice(0, 10));
const hostOf = (origin: string) => new URL(origin).host;
/** Keep existing HTTPS profiles for ordinary hostnames. Give other origins a distinct profile. */
const profileOf = (origin: string) => {
	const host = hostOf(origin);
	return origin.startsWith("https://") && host.includes(".") && /^[a-z0-9][a-z0-9.-]{0,63}$/.test(host)
		? host
		: siteId(origin);
};
const toSites = (entries: Entry[]): Site[] => entries.flatMap((entry, n) => {
	const origin = originOf(entry.url);
	return origin ? [{ ...entry, n, id: siteId(origin), origin, host: hostOf(origin), profile: profileOf(origin) }] : [];
});

const isDuplicate = (sites: Site[], site: Site) => sites.some((other) => other.n !== site.n && other.origin === site.origin);
const legacyProfile = (site: Site) => site.host.replace(/[^A-Za-z0-9._-]/g, "_");
function unsharedLegacyProfile(sites: Site[], site: Site): string | undefined {
	const name = legacyProfile(site);
	if (name === site.profile || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return undefined;
	return sites.some((other) => other.n !== site.n && (other.profile === name || legacyProfile(other) === name)) ? undefined : name;
}


const engineSetting = () => Type.Union([Type.Literal("auto"), Type.Literal("nexusphp"), Type.Literal("mteam"), Type.Literal("other")]);
const inactiveDays = () => Type.Number({ minimum: 0, maximum: 3650 });
const visitSettings = {
	engine: Type.Optional(engineSetting()),
	visit: Type.Optional(Type.Boolean()),
	checkin: Type.Optional(Type.Boolean()),
	inactive_days: Type.Optional(inactiveDays()),
};
const changeSettings = { ...visitSettings, search: Type.Optional(Type.Boolean()) };
export const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
	if (signal.aborted) return r();
	const onAbort = () => {
		clearTimeout(t);
		r();
	};
	const t = setTimeout(() => {
		signal.removeEventListener("abort", onAbort);
		r();
	}, ms);
	signal.addEventListener("abort", onAbort, { once: true });
});
/** 20 to 28 hours from now: one visit a day, never at the same minute (docs/sites.md, "Visits"). */
const nextVisit = (now: number) => new Date(now + 20 * HOUR + Math.random() * 8 * HOUR).toISOString();

/**
 * The plugin, for a list of sites the tracker strategy may be used on (docs/tracker-strategy.md §6.1). The list is given
 * where the plugin is constructed, in code: no setting, environment variable or stored value reaches it. Reelix's own
 * entry (`index.ts`) gives the fixed list; a test's entry gives its fake site.
 */
export const sitesPlugin = (verified: VerifiedSites) => definePlugin({
	config: Type.Object({
		sites: Type.Array(
			Type.Object({
				url: Type.Optional(Type.String({ [SETTINGS.required]: true })),
				engine: Type.Union(engineSetting().anyOf, { default: "auto" }),
				visit: Type.Boolean({ default: false }),
				checkin: Type.Boolean({ default: false }),
				search: Type.Boolean({ default: false }),
				inactive_days: Type.Number({ ...inactiveDays(), default: 0 }),
			}),
			{ default: [], [SETTINGS.required]: true, [SETTINGS.onPage]: true },
		),
	}),
	async activate(ctx, settings) {
		const sites = toSites(settings.sites);
		const enabledSites = sites.filter((site) => !isDuplicate(sites, site));
		const t = (key: string, vars?: Record<string, unknown>) => ctx.t(key, vars);
		function findSite(rows: Site[], which: string): Site {
			const w = which.trim().toLowerCase();
			let matches = rows.filter((site) => site.origin === originOf(w) || site.id === w || site.host === w || String(site.n) === w ||
				(isDuplicate(rows, site) && siteId(`${site.origin}#${site.n}`) === w));
			if (!matches.length) matches = rows.filter((site) => site.host.replace(/^www\./, "") === w.replace(/^www\./, ""));
			const [site] = matches;
			if (!site) throw new OperationError("not_found", `No site "${which}". Sites: ${rows.map((s) => s.host).join(", ") || "none"}.`);
			if (matches.length > 1 || isDuplicate(rows, site)) throw new OperationError("ambiguous_site", t("problem.duplicate"));
			return site;
		}
		const targetOf = (site: Site) => siteId(JSON.stringify([site.n, site.url, site.origin, site.engine, site.visit, site.checkin, site.search, site.inactive_days]));
		const removing = new Set<string>();
		const activeHandoffs = new Map<string, AbortController>();
		let visiting = false;
		let mutating = false;
		const hasLogin = async (site: Site) => {
			const [user, pass] = await Promise.all([ctx.secret.get(`sites.${site.n}.username`), ctx.secret.get(`sites.${site.n}.password`)]);
			return !!(user && pass);
		};
		const load = async (origin: string): Promise<State> => (await ctx.kv.get<State>(`site:${origin}`)) ?? {};
		const save = async (origin: string, s: State) => {
			if (!removing.has(origin)) await ctx.kv.set(`site:${origin}`, s);
		};
		const update = async (origin: string, change: (s: State) => void) => {
			const s = await load(origin);
			change(s);
			await save(origin, s);
			return s;
		};
		const screen = async (call: () => Promise<void>) => {
			if (ctx.signal.aborted) return;
			try {
				await call();
			} catch (error) {
				if (!ctx.signal.aborted && !(isOperationError(error) && error.code === "no_screen")) throw error;
			}
		};
		const hasOpenQuestion = async (s: State) =>
			(s.questionId !== undefined && (await ctx.reelix.read.answer(s.questionId))?.status === "open") ||
			(s.assistedRunId !== undefined && await ctx.inbox.jobHasOpenQuestion(s.assistedRunId));
		const updateBadge = () => screen(async () => {
			const now = Date.now();
			const attention = await Promise.all(sites.map(async (site) => {
				const state = await load(site.origin);
				return isDuplicate(sites, site) || !(await hasLogin(site)) || needsOwner(site, state, now) || await hasOpenQuestion(state) || await strategy.needsOwner(site);
			}));
			await ctx.screen.badge(attention.filter(Boolean).length);
		});
		const changed = () => screen(() => ctx.screen.changed());

		const queueVisit = async (site: Site, manual: boolean) => {
			await update(site.origin, (s) => {
				if (!s.visiting) s.queuedAt = new Date().toISOString();
			});
			await ctx.jobs.enqueue("visit", { origin: site.origin, ...(manual && { manual }) }, { dedupe: `visit:${site.origin}` });
			return hostOf(site.origin);
		};

		const engineOf = async (site: Site): Promise<Engine> => site.engine === "auto" ? (await load(site.origin)).engine ?? (site.host.includes("m-team") ? "mteam" : "nexusphp") : site.engine;
		const search = trackerSearch({
			ctx,
			sites: () => enabledSites.filter((site) => site.search && site.engine !== "other" && !removing.has(site.origin)),
			fetchable: () => enabledSites.filter((site) => (site.search || verified.has(site.origin)) && site.engine !== "other" && !removing.has(site.origin)),
			engine: engineOf,
			hasLogin,
			changed,
		});
		// Improving accounts (docs/tracker-strategy.md): reads and plans here, the torrents and every limit in core.
		const strategy = await siteStrategy({
			ctx,
			verified,
			sites: () => enabledSites.filter((site) => !removing.has(site.origin)),
			engineOf: (site) => engineOf(site as Site),
			read: (site, fn) => search.read(site as Site, fn),
			changed,
		});
		const cleanupKey = "pending-cleanup";
		let pending = (await ctx.kv.get<PendingCleanup[]>(cleanupKey)) ?? [];
		const storePending = () => pending.length ? ctx.kv.set(cleanupKey, pending) : ctx.kv.delete(cleanupKey);
		const forgetCleanup = async (origin: string) => {
			pending = pending.filter((entry) => entry.origin !== origin);
			await storePending();
		};
		const cleanUp = async ({ origin, legacy }: PendingCleanup, remaining: Site[]) => {
			await ctx.kv.delete(`site:${origin}`);
			await search.delete(origin);
			await ctx.browser.removeProfile(profileOf(origin));
			if (legacy && !remaining.some((site) => site.profile === legacy || legacyProfile(site) === legacy)) {
				await ctx.browser.removeProfile(legacy);
			}
			await forgetCleanup(origin);
		};
		for (const entry of pending) {
			if (sites.some((site) => site.origin === entry.origin)) {
				await forgetCleanup(entry.origin);
				continue;
			}
			try {
				await cleanUp(entry, sites);
			} catch {
				const site = hostOf(entry.origin);
				await ctx.inbox.add({
					key: `cleanup:${entry.origin}`, title: t("operations.cleanup_title", { site }), body: t("operations.cleanup_body"),
				});
			}
		}
		await ctx.provide("reelix:indexer@1", search.provider);

		/** Ask the owner and wait for the answer, at most 30 minutes; the question replaces an open one of the site's. */
		const ask = async (site: Site, page: string, what: "captcha" | "code", image?: Uint8Array): Promise<string | undefined> => {
			const host = hostOf(site.origin);
			const until = new Date(Date.now() + ANSWER_WAIT_MS).toTimeString().slice(0, 5);
			const r = await ctx.inbox.add({ title: t(`ask.${what}_title`, { site: host }), body: t(`ask.${what}_body`, { site: host, until }), key: `ask:${site.origin}`, ask: "text", image, urgent: true, holdBrowserPage: page });
			if (!r.id) return undefined;
			await update(site.origin, (state) => { state.questionId = r.id; });
			await updateBadge();
			await changed();
			const end = Date.now() + ANSWER_WAIT_MS;
			while (Date.now() < end && !ctx.signal.aborted) {
				const a = await ctx.reelix.read.answer(r.id);
				if (a?.status === "answered") return a.answer;
				if (a?.status === "dismissed") return undefined;
				await sleep(POLL_MS, ctx.signal);
			}
			return undefined;
		};

		/** The assistant signs in when the steps cannot (docs/sites.md): the site's profile, its two secrets, nothing else. */
		const assist = async (site: Site, p: SitePage, checkin: boolean): Promise<boolean> => {
			const username = `sites.${site.n}.username`;
			const password = `sites.${site.n}.password`;
			const out = await ctx.agent.run({
				title: t("assist.title", { site: hostOf(site.origin) }),
				browser: { profile: site.profile, secrets: [{ name: username, origin: site.origin }, { name: password, origin: site.origin }] },
				prompt: [
					`Sign in to the private tracker ${site.origin} with the owner's account, in the browser (it opens in this site's own profile).`,
					`Type the username with browser_type secret="${username}" and the password with browser_type secret="${password}"; you never see them, and never ask the owner for them.`,
					"If the site shows a captcha or asks for a 2FA code, take a screenshot, ask the owner with notify (urgent, image_path = the screenshot) and wait with browser_wait_for_answer.",
					checkin ? `Once signed in, check in if the site has a daily check-in (often ${site.origin}/attendance.php).` : "",
					"Do nothing else: never download anything, never change the account's settings, never send messages on the site. Stop after 25 browser steps.",
					"End your answer with the word SIGNED_IN on its own line if the account is signed in, or FAILED and the reason.",
				]
					.filter(Boolean)
					.join("\n"),
			});
			await update(site.origin, (s) => {
				s.assisted = new Date().toISOString();
			});
			await ctx.inbox.add({ title: t("assist.notice", { site: hostOf(site.origin) }), body: t("assist.notice_body"), key: `assist:${site.origin}` });
			const engine = (await load(site.origin)).engine;
			if (engine && engine !== "other") return ENGINES[engine].signedIn(p);
			return out.state === "succeeded" && /^SIGNED_IN\s*$/m.test(out.text);
		};

		const alert = (site: Site, key: string, title: string, body: string, urgent: boolean) => ctx.inbox.add({ title, body, key: `${key}:${site.origin}`, urgent });

		/** Warnings from the figures, against the last visit's (docs/sites.md, "Warnings"). */
		const warnAbout = async (site: Site, now: Stats, before: Stats | undefined) => {
			const host = hostOf(site.origin);
			if (now.ratio !== undefined && now.ratio < LOW_RATIO && (now.downloaded ?? 1) > 0) await alert(site, "ratio", t("alert.ratio", { site: host, ratio: now.ratio }), t("alert.ratio_body", { level: LOW_RATIO }), true);
			if (now.hnr !== undefined && now.hnr > (before?.hnr ?? 0)) await alert(site, "hnr", t("alert.hnr", { site: host, count: now.hnr }), t("alert.hnr_body"), true);
			if (now.warned && !before?.warned) await alert(site, "warned", t("alert.warned", { site: host }), t("alert.warned_body"), true);
			if (now.messages && now.messages !== before?.messages) await alert(site, "messages", t("alert.messages", { site: host, count: now.messages }), t("alert.messages_body"), false);
		};

		/** One visit: the session (signing in if needed), the check-in, the figures. */
		const visit = async (site: Site, manual: boolean, runId: string): Promise<string> => {
			const host = hostOf(site.origin);
			const startedAt = new Date().toISOString();
			const before = await update(site.origin, (s) => {
				s.visiting = startedAt;
				s.queuedAt = undefined;
			});
			let problem: Problem | undefined;
			let summary = "";
			let stats: Stats | undefined;
			let page: string | undefined;
			try {
				await changed();
				if (!(await hasLogin(site))) {
					problem = { code: "no_login", at: new Date().toISOString() };
					return `${host}: ${t("problem.no_login")}`;
				}
				({ page } = await ctx.browser.open(site.profile));
				const browserPage = page;
				const p = new SitePage(ctx, browserPage, site.origin);
				const engine: Engine = site.engine !== "auto" ? site.engine : (before.engine ?? (await detect(p)));
				await update(site.origin, (s) => {
					s.engine = engine;
				});
				const steps = engine === "other" ? undefined : ENGINES[engine];
				let signed = steps ? await steps.signedIn(p) : false;
				let login: LoginResult | undefined;
				if (!signed) {
					const help = {
						secret: { username: `sites.${site.n}.username`, password: `sites.${site.n}.password` },
						code: async () => {
							const seed = await ctx.secret.get(`sites.${site.n}.totp`);
							return seed ? totp(seed) : undefined;
						},
						ask: (what: "captcha" | "code", image?: Uint8Array) => ask(site, browserPage, what, image),
					};
					login = steps ? await steps.login(p, help) : { ok: false, why: "steps", detail: "no steps for this engine" };
					if (!login.ok && login.why === "steps") {
						await update(site.origin, (state) => { state.assistedRunId = runId; });
						signed = await assist(site, p, site.checkin);
					} else signed = login.ok;
					if (signed) await update(site.origin, (s) => (s.lastLogin = new Date().toISOString()));
				}
				if (!signed) {
					problem = { code: login && !login.ok && login.why !== "steps" ? login.why : "steps", detail: login && !login.ok ? login.detail : undefined, at: new Date().toISOString() };
					await alert(site, "login", t("alert.login", { site: host }), t(`problem.${problem.code}`), true);
					summary = `${host}: ${t(`problem.${problem.code}`)}`;
					return summary;
				}
				let checked = "";
				if (site.checkin && steps?.checkin) {
					const c = await steps.checkin(p);
					if (c === "done")
						await update(site.origin, (s) => {
							s.lastCheckin = new Date().toISOString();
							s.noCheckin = undefined;
						});
					else if (c === "none") await update(site.origin, (s) => (s.noCheckin = true));
					else problem = { code: "checkin", at: new Date().toISOString() };
					checked = c === "done" ? ", checked in" : c === "none" ? ", no check-in on this site" : ", check-in failed";
				}
				if (steps) {
					await p.goto(steps.statsPage);
					stats = parseStats((await p.read()).text);
				}
				await update(site.origin, (s) => {
					s.lastOk = new Date().toISOString();
					if (stats && Object.keys(stats).length) {
						s.stats = stats;
						if (stats.hnr !== undefined) s.newHnr = stats.hnr > (before.stats?.hnr ?? 0);
					}
				});
				if (stats) await warnAbout(site, stats, before.stats);
				if (stats) await strategy.afterVisit(site, stats).catch((e: unknown) => ctx.log(`strategy after the visit of ${host}: ${e instanceof Error ? e.message : String(e)}`));
				summary = `${host}: signed in${checked}${stats?.ratio !== undefined ? `, ratio ${stats.ratio}` : ""}`;
				return summary;
			} catch (e) {
				problem = { code: "error", detail: e instanceof Error ? e.message : String(e), at: new Date().toISOString() };
				summary = `${host}: ${problem.detail}`;
				return summary;
			} finally {
				if (page !== undefined) await ctx.browser.close(page).catch(() => undefined);
				const now = Date.now();
				await update(site.origin, (s) => {
					s.visiting = undefined;
					s.lastVisit = new Date(now).toISOString();
					s.problem = problem;
					const day = s.lastVisit.slice(0, 10);
					const history = recentHistory(s.history, now);
					const today = history.find((row) => row.day === day);
					s.history = [...history.filter((row) => row.day !== day), {
						...today, day, visited: true, checkedIn: s.lastCheckin?.slice(0, 10) === day, problem: problem?.code,
						...(stats && Object.keys(stats).length ? { uploaded: stats.uploaded, downloaded: stats.downloaded, ratio: stats.ratio, bonus: stats.bonus, seeding: stats.seeding } : {}),
					}];
					// A visit the owner asked for keeps the daily rhythm.
					if (!manual || !s.nextVisit) s.nextVisit = nextVisit(now);
				});
				await updateBadge();
				await changed();
			}
		};

		let previousVisit = Promise.resolve();
		await ctx.job({
			name: "visit",
			async run({ id, payload }) {
				const site = enabledSites.find((s) => s.origin === payload.origin);
				if (!site) return { state: "succeeded", summary: `no site ${String(payload.origin)} any more` };
				const run = previousVisit.then(async () => {
					if (ctx.signal.aborted) return { state: "failed" as const, summary: "Tracker visits stopped" };
					if (mutating || removing.has(site.origin)) {
						if (!removing.has(site.origin)) {
							await update(site.origin, (s) => { s.queuedAt = undefined; });
							await changed();
						}
						return { state: "failed" as const, summary: t("operations.busy") };
					}
					visiting = true;
					try {
						const summary = await visit(site, payload.manual === true, id);
						const { problem } = await load(site.origin);
						return { state: problem && problem.code !== "checkin" ? "failed" as const : "succeeded" as const, summary };
					} finally {
						visiting = false;
					}
				});
				previousVisit = run.then(() => undefined, () => undefined);
				return run;
			},
		});

		await ctx.job({
			name: "round",
			every: "15m",
			async run() {
				const now = Date.now();
				const due: string[] = [];
				for (const site of enabledSites.filter((s) => (s.visit || s.checkin) && !removing.has(s.origin))) {
					const s = await load(site.origin);
					if (s.visiting && now - Date.parse(s.visiting) > STALE_VISIT_MS) s.visiting = undefined;
					if (!s.nextVisit) s.nextVisit = new Date(now).toISOString();
					await save(site.origin, s);
					// Close to the inactivity limit: an urgent notice each day until a visit succeeds.
					const left = daysLeft(site, s.lastOk, now);
					if (left !== undefined && left <= WARN_DAYS_BEFORE) await alert(site, `inactive:${new Date(now).toISOString().slice(0, 10)}`, t("alert.inactive", { site: hostOf(site.origin), count: left }), t("alert.inactive_body"), true);
					if (!s.visiting && Date.parse(s.nextVisit) <= now) due.push(await queueVisit(site, false));
				}
				return { state: "succeeded", summary: due.length ? `visiting ${due.join(", ")}` : "no site due" };
			},
		});

		const statusOf = async (site: Site) => {
			const s = await load(site.origin);
			const history = recentHistory(s.history);
			const first = history.find((day) => [day.uploaded, day.downloaded, day.ratio, day.bonus].some((value) => value !== undefined));
			const question = await hasOpenQuestion(s);
			const duplicate = isDuplicate(sites, site);
			const noLogin = !(await hasLogin(site));
			const lastSearch = await search.last(site);
			const problem = duplicate ? { code: "duplicate" as const, at: undefined, detail: undefined } : noLogin ? { code: "no_login" as const, at: s.problem?.at ?? s.lastVisit, detail: undefined } : s.problem?.code === "no_login" ? undefined : s.problem;
			const change = (key: "uploaded" | "downloaded" | "ratio" | "bonus") => {
				const previous = history.find((day) => day[key] !== undefined)?.[key];
				const current = s.stats?.[key];
				return previous !== undefined && current !== undefined ? current - previous : undefined;
			};

			return {
				site: hostOf(site.origin),
				// Where the site is in the settings' list, for Reelix's own form on the page (docs/plugin-pages.md §2.7).
				n: site.n,
				id: duplicate ? siteId(`${site.origin}#${site.n}`) : site.id,
				url: site.origin,
				engine: site.engine === "auto" ? s.engine : site.engine,
				visit: site.visit,
				checkin: site.checkin,
				search: site.search,
				lastSearch,
				noCheckin: s.noCheckin === true,
				queued: !!s.queuedAt && !s.visiting,
				visiting: !!s.visiting,
				lastVisit: s.lastVisit,
				lastOk: s.lastOk,
				lastLogin: s.lastLogin,
				lastCheckin: s.lastCheckin,
				nextVisit: site.visit || site.checkin ? s.nextVisit : undefined,
				stats: s.stats ?? {},
				history,
				question,
				newHnr: s.newHnr === true,
				needsOwner: duplicate || question || noLogin || needsOwner(site, s, Date.now()),
				change: { since: first?.day, uploaded: change("uploaded"), downloaded: change("downloaded"), ratio: change("ratio"), bonus: change("bonus") },
				problem: problem && { ...problem, text: t(`problem.${problem.code}`) },
				daysLeft: daysLeft(site, s.lastOk, Date.now()),
			};
		};
		type Status = Awaited<ReturnType<typeof statusOf>>;
		const size = (b?: number) => (b === undefined ? "?" : b >= 1024 ** 4 ? `${(b / 1024 ** 4).toFixed(2)} TB` : `${(b / 1024 ** 3).toFixed(1)} GB`);

		await ctx.operation({
			name: "status",
			summary: "Tracker account figures, visits, check-in, search and problems. To add one, call sites.add via reelix, use ask kind=secret with its returned keys, then run sites_visit (Visit now)",
			effect: "read",
			tool: true,
			input: Type.Object({}),
			async run() {
				const plan = await strategy.overview();
				return { sites: await Promise.all(sites.map(async (site) => {
					const base = await statusOf(site);
					const mine = plan.perSite.get(site.origin) ?? null;
					// A site the tripwire stopped needs the owner (docs/tracker-strategy.md §8).
					return { ...base, strategy: mine, needsOwner: base.needsOwner || !!mine?.tripped };
				})), strategy: plan.all };
			},
			toText: (o: { sites: (Status & { strategy: { verified: boolean; on: boolean; goal: { kind: string; target: number } | null; torrents: unknown[]; cardProblem: string | null } | null })[] }) =>
				o.sites
					.map((s) => {
						const plan = s.strategy?.verified ? ` Strategy (improving the account): ${s.strategy.on ? "on" : "off"}; goal ${s.strategy.goal ? `${s.strategy.goal.kind} ${s.strategy.goal.target}` : "none"}; rule card ${s.strategy.cardProblem ?? "confirmed"}; ${s.strategy.torrents.length} torrents held (strategy.status lists them).` : "";
						const st = s.stats as Stats;
						const figures = [st.uploaded !== undefined && `up ${size(st.uploaded)}`, st.downloaded !== undefined && `down ${size(st.downloaded)}`, st.ratio !== undefined && `ratio ${st.ratio}`, st.bonus !== undefined && `bonus ${st.bonus}`, st.hnr !== undefined && `H&R ${st.hnr}`, st.messages && `${st.messages} unread messages`, st.warned && "WARNED"].filter(Boolean).join(", ");
						return `${s.site} (${s.engine ?? "engine not known yet"}): ${figures || "no figures yet"}; last visit ${s.lastVisit?.slice(0, 16) ?? "never"}${s.lastCheckin ? `, last check-in ${s.lastCheckin.slice(0, 16)}` : ""}${s.daysLeft !== undefined ? `, ${s.daysLeft} days before the inactivity limit` : ""}${s.problem ? `; PROBLEM: ${s.problem.text}` : ""}; ${s.search ? t("status.search_on") : t("status.search_off")}${s.search && s.lastSearch ? `, ${t(s.lastSearch.ok ? "status.search_ok" : `status.${s.lastSearch.problem}`)} (${s.lastSearch.at.slice(0, 16)})` : ""}${plan}`;
					})
					.join("\n") || "No tracker sites are set up. Add one with sites.add, or the owner adds one on the Tracker accounts page (Add site).",
		});

		await ctx.operation({
			name: "visit",
			summary: "Visit now to check a tracker login, check in if enabled and read figures. For new sites, call sites.add via reelix and collect its login with ask kind=secret before visiting",
			effect: "write",
			tool: true,
			input: Type.Object({ site: Type.String({ description: "the site's address or host, e.g. hdsky.me" }) }),
			async run({ site: which }) {
				const site = findSite(sites, which);
				return { site: await queueVisit(site, true), queued: true };
			},
			toText: (o: { site: string }) => `Visiting ${o.site} now; sites_status shows the result in a minute or two.`,
		});

		await ctx.operation({
			name: "visit_all",
			summary: "Queue a visit for every tracker site with visits switched on",
			effect: "write",
			input: Type.Object({}),
			async run() {
				const queued: string[] = [];
				for (const site of enabledSites.filter((s) => s.visit)) queued.push(await queueVisit(site, true));
				return { queued };
			},
		});

		await ctx.operation({
			name: "browser_login",
			summary: "Open the site in the built-in browser so the owner can sign in interactively, then verify the session with the site engine",
			effect: "write",
			input: Type.Object({ site: Type.String({ description: "the site's address, id or host" }) }),
			async run({ site: which }) {
				const site = findSite(sites, which);
				if (mutating || removing.has(site.origin) || search.busy(site)) throw new OperationError("site_busy", t("operations.busy"));
				const engine = await engineOf(site);
				const verifiedSupported = engine !== "other";
				const started = await ctx.browser.handoffStart({
					title: t("browser_login.title", { site: site.host }),
					description: verifiedSupported ? t("browser_login.body", { site: site.host }) : t("browser_login.unsupported"),
					dedupeKey: `login:${site.origin}`,
					presentation: "foreground",
					builtin: { url: site.origin, profile: site.profile, viewport: "auto", allowManualConfirm: true },
				});
				activeHandoffs.get(site.origin)?.abort();
				const controller = new AbortController();
				activeHandoffs.set(site.origin, controller);
				const stop = AbortSignal.any([ctx.signal, controller.signal]);
				const waitLoop = (async () => {
					try {
						while (!stop.aborted) {
							const next = await ctx.browser.handoffWait(started.handoffId, { signal: stop });
							if (next.status !== "candidate") return;
							if (!verifiedSupported) {
								await ctx.browser.handoffFail(started.handoffId, next.attemptGen, t("browser_login.unsupported"));
								return;
							}
							const checkRun = previousVisit.then(async () => {
								if (stop.aborted || removing.has(site.origin)) return false;
								visiting = true;
								let page: string | undefined;
								try {
									({ page } = await ctx.browser.open(site.profile));
									const p = new SitePage(ctx, page, site.origin);
									return await ENGINES[engine].signedIn(p);
								} finally {
									if (page !== undefined) await ctx.browser.close(page).catch(() => undefined);
									visiting = false;
								}
							});
							previousVisit = checkRun.then(() => undefined, () => undefined);
							const ok = await checkRun;
							if (!ok) {
								await ctx.browser.handoffReject(started.handoffId, next.attemptGen, t("browser_login.not_signed_in"));
								continue;
							}
							await ctx.browser.handoffComplete(started.handoffId, next.attemptGen);
							await update(site.origin, (s) => {
								s.lastLogin = new Date().toISOString();
								s.lastOk = new Date().toISOString();
								s.problem = undefined;
							});
							await updateBadge();
							await changed();
							return;
						}
					} catch {
						// Cancelled on stop/remove or superseded.
					} finally {
						if (activeHandoffs.get(site.origin) === controller) activeHandoffs.delete(site.origin);
					}
				})();
				void waitLoop;
				return { site: site.host, handoffId: started.handoffId, verifiedSupported };
			},
		});

		await ctx.operation({
			name: "add",
			summary: "Add a tracker address. Then use ask kind=secret with the returned keys for username, password and optional TOTP, and run sites_visit to check the login",
			effect: "admin",
			agentMay: true,
			input: Type.Object({ url: Type.String(), ...visitSettings }),
			recordInput: ({ url, ...options }) => ({ site: originOf(url), ...options }),
			async run({ url, ...options }) {
				let address: URL;
				try {
					address = new URL(url.trim());
				} catch {
					throw new OperationError("invalid_address", t("operations.address"));
				}
				const origin = originOf(address.href);
				if (!origin || address.username || address.password || address.search || address.hash || address.pathname !== "/") {
					throw new OperationError("invalid_address", t("operations.address"));
				}
				await ctx.settings.update((current) => {
					const entries = current.sites as Entry[];
					if (toSites(entries).some((site) => site.origin === origin)) throw new OperationError("already_exists", t("operations.exists"));
					return { settings: { ...current, sites: [...entries, { url: origin, ...options }] }, origins: { sites: [...entries.map((_, index) => index), null] } };
				});
				const key = `plugins.sites.sites@${encodeURIComponent(origin)}`;
				return { site: hostOf(origin), id: siteId(origin), login: t("problem.no_login"), secretKeys: { username: `${key}.username`, password: `${key}.password`, totp: `${key}.totp` } };
			},
			toText: (result: { site: string; secretKeys: Record<string, string> }) => t("operations.added", { site: result.site, ...result.secretKeys }),
		});

		await ctx.operation({
			name: "change",
			summary: "Change a tracker site's engine, daily visit, check-in, search or inactivity days. Select the site by ID, address, host or index",
			effect: "admin",
			agentMay: true,
			input: Type.Object({ site: Type.String(), ...changeSettings }, { additionalProperties: true }),
			recordInput: ({ site, engine, visit, checkin, search, inactive_days }) => ({ site, engine, visit, checkin, search, inactive_days }),
			async run({ site: which, ...options }) {
				if (Object.keys(options).some((key) => !Object.hasOwn(changeSettings, key))) throw new OperationError("invalid_input", t("operations.change_fields"));
				let host = "";
				await ctx.settings.update((current) => {
					const entries = current.sites as Entry[];
					const site = findSite(toSites(entries), which);
					host = site.host;
					return { settings: { ...current, sites: entries.map((entry, n) => n === site.n ? { ...entry, ...options } : entry) }, origins: { sites: entries.map((_, n) => n) } };
				});
				return { site: host, changed: options };
			},
		});

		await ctx.operation({
			name: "remove",
			summary: "Remove a tracker site, its login, kept figures and saved browser profile",
			effect: "destructive",
			input: Type.Object({ site: Type.String() }),
			async preview({ site: which }) {
				const site = findSite(sites, which);
				return { text: t("operations.remove", { site: site.host }), target: targetOf(site) };
			},
			async run({ site: which }) {
				const site = findSite(sites, which);
				const activeHandoff = activeHandoffs.get(site.origin);
				if (activeHandoff) {
					activeHandoff.abort();
					await Promise.race([previousVisit, new Promise<void>((r) => setTimeout(r, 2000).unref())]);
				}
				if (mutating || visiting || search.busy(site)) throw new OperationError("site_busy", t("operations.busy"));
				mutating = true;
				removing.add(site.origin);
				let saved = false;
				try {
					let cleanup: PendingCleanup = { origin: site.origin };
					await ctx.settings.update(async (current) => {
						const entries = current.sites as Entry[];
						const rows = toSites(entries);
						const entry = findSite(rows, which);
						if (targetOf(entry) !== targetOf(site)) throw new OperationError("settings_changed", t("operations.changed"));
						cleanup = { origin: site.origin, legacy: unsharedLegacyProfile(rows, entry) };
						// Persist before the settings write, which may finish during startup recovery.
						pending = [...pending.filter((entry) => entry.origin !== site.origin), cleanup];
						await storePending();
						const indexes = entries.map((_, n) => n).filter((n) => n !== entry.n);
						return { settings: { ...current, sites: indexes.map((n) => entries[n]) }, origins: { sites: indexes } };
					});
					saved = true;
					try {
						await cleanUp(cleanup, sites.filter((entry) => entry.origin !== site.origin));
					} catch {
						// Activation retries the persisted cleanup after settings have committed.
					}
					return { removed: site.host };
				} finally {
					if (!saved) {
						mutating = false;
						removing.delete(site.origin);
					}
				}
			},
		});

		await ctx.check("sites_search", async (): Promise<PluginCheck> => {
			const checks = await search.check();
			if (!checks.length) return { state: "not_used", cause: { key: "checks.search_off" } };
			const failed = checks.filter((check) => !check.ok && check.outcome?.outcome !== "rate_limited");
			if (failed.length) return { state: "degraded", cause: { key: "checks.search_failed", values: { sites: failed.map((check) => check.site).join(", ") } } };
			if (checks.some((check) => !check.ok)) return { state: "not_tested", cause: { key: "checks.search_limited" } };
			return { state: "passed", cause: { key: "checks.search_ok" } };
		});

		for (const site of enabledSites) {
			const legacy = unsharedLegacyProfile(sites, site);
			if (!legacy) continue;
			try {
				await ctx.browser.removeProfile(legacy);
			} catch {
				ctx.log(`Could not clean up legacy tracker profile ${legacy}`);
			}
		}
		await updateBadge();
		await changed();

		await ctx.check("accounts", async (): Promise<PluginCheck> => {
			if (!sites.length) return { state: "not_used", cause: { key: "checks.none" } };
			if (enabledSites.length !== sites.length) return { state: "failed", cause: { key: "problem.duplicate" } };
			const all = await Promise.all(sites.map(async (s) => ({ site: s, state: await load(s.origin), login: await hasLogin(s) })));
			const missing = all.filter((x) => !x.login);
			const failing = all.filter((x) => x.state.problem && !["checkin", "no_login"].includes(x.state.problem.code));
			const risky = all.filter((x) => x.state.stats && ((x.state.stats.ratio !== undefined && x.state.stats.ratio < LOW_RATIO) || x.state.stats.warned));
			const checkins = all.filter((x) => x.state.problem?.code === "checkin");
			const names = (xs: typeof all) => xs.map((x) => hostOf(x.site.origin)).join(", ");
			if (missing.length) return { state: "failed", cause: { key: "checks.no_login", values: { sites: names(missing) } } };
			if (failing.length) return { state: "failed", cause: { key: "checks.failing", values: { sites: names(failing) } }, impact: { key: "checks.failing_impact" }, action: { label: { key: "checks.open" } }, raw: failing.map((x) => `${hostOf(x.site.origin)}: ${x.state.problem!.code}${x.state.problem!.detail ? ` (${x.state.problem!.detail})` : ""}`).join("\n") };
			if (risky.length) return { state: "failed", cause: { key: "checks.risky", values: { sites: names(risky) } }, impact: { key: "checks.risky_impact" } };
			if (checkins.length) return { state: "degraded", cause: { key: "checks.checkin", values: { sites: names(checkins) } } };
			if (all.every((x) => !x.state.lastVisit)) return { state: "not_tested", cause: { key: "checks.not_visited" } };
			return { state: "passed", cause: { key: "checks.fine", values: { count: sites.length } } };
		});
	},
});
