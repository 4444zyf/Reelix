import { OperationError, type PluginCheck, type PluginContext, SETTINGS, Type, definePlugin } from "@reelix/plugin";
import { ENGINES, type Engine, type LoginResult, SitePage, detect } from "./engines.ts";
import { type Stats, parseStats } from "./stats.ts";
import { totp } from "./totp.ts";

/**
 * Tracker accounts (docs/sites.md): visits each site once a day in its own browser profile, signs in with the
 * owner's account only when the session expired, checks in, reads the account's figures and warns before
 * something goes wrong. When an engine's steps fail, the assistant signs in instead, typing the site's username
 * and password by name, only on the site.
 */

type Entry = { url?: string; engine: "auto" | Engine; visit: boolean; checkin: boolean; inactive_days: number };
type Problem = { code: "credentials" | "no_answer" | "steps" | "checkin" | "error"; detail?: string; at: string };
type Day = { day: string; uploaded?: number; downloaded?: number; ratio?: number; bonus?: number };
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
	problem?: Problem;
	assisted?: string;
};

/** How long a question to the owner stays open (docs/sites.md, "Signing in"). */
const ANSWER_WAIT_MS = 30 * 60_000;
const POLL_MS = 3000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 30;
const LOW_RATIO = 0.5;
const WARN_DAYS_BEFORE = 7;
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
const hostOf = (origin: string) => new URL(origin).host;
/** Each site's browser profile: its host, so a reordered list keeps its sessions. */
const profileOf = (origin: string) => hostOf(origin).replace(/[^A-Za-z0-9._-]/g, "_");
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
	const t = setTimeout(r, ms);
	signal.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
});
/** 20 to 28 hours from now: one visit a day, never at the same minute (docs/sites.md, "Visits"). */
const nextVisit = (now: number) => new Date(now + 20 * HOUR + Math.random() * 8 * HOUR).toISOString();

export default definePlugin({
	config: Type.Object({
		sites: Type.Array(
			Type.Object({
				url: Type.Optional(Type.String({ [SETTINGS.required]: true })),
				engine: Type.Union([Type.Literal("auto"), Type.Literal("nexusphp"), Type.Literal("mteam"), Type.Literal("other")], { default: "auto" }),
				visit: Type.Boolean({ default: false }),
				checkin: Type.Boolean({ default: false }),
				inactive_days: Type.Number({ default: 0, minimum: 0, maximum: 3650 }),
			}),
			{ default: [], [SETTINGS.required]: true },
		),
	}),
	async activate(ctx, settings) {
		const sites = (settings.sites as Entry[]).map((e, n) => ({ ...e, n, origin: originOf(e.url) })).filter((e): e is Entry & { n: number; origin: string } => !!e.origin);
		type Site = (typeof sites)[number];
		const t = (key: string, vars?: Record<string, unknown>) => ctx.t(key, vars);
		const load = async (origin: string): Promise<State> => (await ctx.kv.get<State>(`site:${origin}`)) ?? {};
		const save = (origin: string, s: State) => ctx.kv.set(`site:${origin}`, s);
		const update = async (origin: string, change: (s: State) => void) => {
			const s = await load(origin);
			change(s);
			await save(origin, s);
			return s;
		};
		const find = (which: string): Site => {
			const w = which.trim();
			const site = sites.find((s) => s.origin === originOf(w) || hostOf(s.origin) === w || String(s.n) === w || hostOf(s.origin).replace(/^www\./, "") === w.replace(/^www\./, ""));
			if (!site) throw new OperationError("not_found", `No site "${which}". Sites: ${sites.map((s) => hostOf(s.origin)).join(", ") || "none"}.`);
			return site;
		};

		/** Ask the owner and wait for the answer, at most 30 minutes; the question replaces an open one of the site's. */
		const ask = async (site: Site, what: "captcha" | "code", image?: Uint8Array): Promise<string | undefined> => {
			const host = hostOf(site.origin);
			const until = new Date(Date.now() + ANSWER_WAIT_MS).toTimeString().slice(0, 5);
			const r = await ctx.inbox.add({ title: t(`ask.${what}_title`, { site: host }), body: t(`ask.${what}_body`, { site: host, until }), key: `ask:${site.origin}`, ask: "text", image, urgent: true });
			if (!r.id) return undefined;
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
				browser: { profile: profileOf(site.origin), secrets: [{ name: username, origin: site.origin }, { name: password, origin: site.origin }] },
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
		const visit = async (site: Site, manual: boolean): Promise<string> => {
			const host = hostOf(site.origin);
			const startedAt = new Date().toISOString();
			const before = await update(site.origin, (s) => {
				s.visiting = startedAt;
				s.queuedAt = undefined;
			});
			let problem: Problem | undefined;
			let summary = "";
			const { page } = await ctx.browser.open(profileOf(site.origin));
			const p = new SitePage(ctx, page, site.origin);
			try {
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
						ask: (what: "captcha" | "code", image?: Uint8Array) => ask(site, what, image),
					};
					login = steps ? await steps.login(p, help) : { ok: false, why: "steps", detail: "no steps for this engine" };
					if (!login.ok && login.why === "steps") signed = await assist(site, p, site.checkin);
					else signed = login.ok;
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
				let stats: Stats | undefined;
				if (steps) {
					await p.goto(steps.statsPage);
					stats = parseStats((await p.read()).text);
				}
				const day = new Date().toISOString().slice(0, 10);
				await update(site.origin, (s) => {
					s.lastOk = new Date().toISOString();
					if (stats && Object.keys(stats).length) {
						s.stats = stats;
						const today: Day = { day, uploaded: stats.uploaded, downloaded: stats.downloaded, ratio: stats.ratio, bonus: stats.bonus };
						s.history = [...(s.history ?? []).filter((h) => h.day !== day), today].slice(-HISTORY_DAYS);
					}
				});
				if (stats) await warnAbout(site, stats, before.stats);
				summary = `${host}: signed in${checked}${stats?.ratio !== undefined ? `, ratio ${stats.ratio}` : ""}`;
				return summary;
			} catch (e) {
				problem = { code: "error", detail: e instanceof Error ? e.message : String(e), at: new Date().toISOString() };
				summary = `${host}: ${problem.detail}`;
				return summary;
			} finally {
				await ctx.browser.close(page).catch(() => undefined);
				const now = Date.now();
				await update(site.origin, (s) => {
					s.visiting = undefined;
					s.lastVisit = new Date(now).toISOString();
					s.problem = problem;
					// A visit the owner asked for keeps the daily rhythm.
					if (!manual || !s.nextVisit) s.nextVisit = nextVisit(now);
				});
			}
		};

		await ctx.job({
			name: "visit",
			async run({ payload }) {
				const site = sites.find((s) => s.origin === payload.origin);
				if (!site) return { state: "succeeded", summary: `no site ${String(payload.origin)} any more` };
				const summary = await visit(site, payload.manual === true);
				return { state: (await load(site.origin)).problem && (await load(site.origin)).problem!.code !== "checkin" ? "failed" : "succeeded", summary };
			},
		});

		await ctx.job({
			name: "round",
			every: "15m",
			async run() {
				const now = Date.now();
				const due: string[] = [];
				for (const site of sites.filter((s) => s.visit || s.checkin)) {
					const s = await load(site.origin);
					if (s.visiting && now - Date.parse(s.visiting) > STALE_VISIT_MS) s.visiting = undefined;
					if (!s.nextVisit) s.nextVisit = new Date(now).toISOString();
					await save(site.origin, s);
					// Close to the inactivity limit: an urgent notice each day until a visit succeeds.
					if (site.inactive_days > 0) {
						const since = Date.parse(s.lastOk ?? s.lastVisit ?? new Date(now).toISOString());
						const left = site.inactive_days - Math.floor((now - since) / DAY);
						if (left <= WARN_DAYS_BEFORE && s.lastOk !== undefined) await alert(site, `inactive:${new Date(now).toISOString().slice(0, 10)}`, t("alert.inactive", { site: hostOf(site.origin), count: Math.max(0, left) }), t("alert.inactive_body"), true);
					}
					if (!s.visiting && Date.parse(s.nextVisit) <= now) {
						await ctx.jobs.enqueue("visit", { origin: site.origin }, { dedupe: `visit:${site.origin}` });
						due.push(hostOf(site.origin));
					}
				}
				return { state: "succeeded", summary: due.length ? `visiting ${due.join(", ")}` : "no site due" };
			},
		});

		const statusOf = async (site: Site) => {
			const s = await load(site.origin);
			const first = s.history?.[0];
			const change = (k: keyof Day) => (first && s.stats && typeof first[k] === "number" && typeof (s.stats as Record<string, unknown>)[k] === "number" ? ((s.stats as Record<string, number>)[k]! - (first[k] as number)) : undefined);
			const since = s.lastOk ?? undefined;
			return {
				site: hostOf(site.origin),
				url: site.origin,
				engine: s.engine ?? (site.engine === "auto" ? undefined : site.engine),
				visit: site.visit,
				checkin: site.checkin,
				noCheckin: s.noCheckin === true,
				queued: !!s.queuedAt && !s.visiting,
				visiting: !!s.visiting,
				lastVisit: s.lastVisit,
				lastOk: s.lastOk,
				lastLogin: s.lastLogin,
				lastCheckin: s.lastCheckin,
				nextVisit: site.visit || site.checkin ? s.nextVisit : undefined,
				stats: s.stats ?? {},
				change: { since: first?.day, uploaded: change("uploaded"), downloaded: change("downloaded"), ratio: change("ratio"), bonus: change("bonus") },
				problem: s.problem && { code: s.problem.code, text: t(`problem.${s.problem.code}`), detail: s.problem.detail, at: s.problem.at },
				daysLeft: site.inactive_days > 0 && since ? Math.max(0, site.inactive_days - Math.floor((Date.now() - Date.parse(since)) / DAY)) : undefined,
			};
		};
		type Status = Awaited<ReturnType<typeof statusOf>>;
		const size = (b?: number) => (b === undefined ? "?" : b >= 1024 ** 4 ? `${(b / 1024 ** 4).toFixed(2)} TB` : `${(b / 1024 ** 3).toFixed(1)} GB`);

		await ctx.operation({
			name: "status",
			summary: "The owner's tracker accounts: figures (upload, download, ratio, bonus, H&R), last visit, check-in, and what needs attention",
			effect: "read",
			tool: true,
			input: Type.Object({}),
			async run() {
				return { sites: await Promise.all(sites.map(statusOf)) };
			},
			toText: (o: { sites: Status[] }) =>
				o.sites
					.map((s) => {
						const st = s.stats as Stats;
						const figures = [st.uploaded !== undefined && `up ${size(st.uploaded)}`, st.downloaded !== undefined && `down ${size(st.downloaded)}`, st.ratio !== undefined && `ratio ${st.ratio}`, st.bonus !== undefined && `bonus ${st.bonus}`, st.hnr !== undefined && `H&R ${st.hnr}`, st.messages && `${st.messages} unread messages`, st.warned && "WARNED"].filter(Boolean).join(", ");
						return `${s.site} (${s.engine ?? "engine not known yet"}): ${figures || "no figures yet"}; last visit ${s.lastVisit?.slice(0, 16) ?? "never"}${s.lastCheckin ? `, last check-in ${s.lastCheckin.slice(0, 16)}` : ""}${s.daysLeft !== undefined ? `, ${s.daysLeft} days before the inactivity limit` : ""}${s.problem ? `; PROBLEM: ${s.problem.text}` : ""}`;
					})
					.join("\n") || "No tracker sites are set up (Settings → Services → Tracker accounts).",
		});

		await ctx.operation({
			name: "visit",
			summary: "Visit a tracker site now: sign in if needed, check in if switched on, read the figures (by its address or host)",
			effect: "write",
			tool: true,
			input: Type.Object({ site: Type.String({ description: "the site's address or host, e.g. hdsky.me" }) }),
			async run({ site: which }) {
				const site = find(which);
				await update(site.origin, (s) => (s.queuedAt = new Date().toISOString()));
				await ctx.jobs.enqueue("visit", { origin: site.origin, manual: true }, { dedupe: `visit:${site.origin}` });
				return { site: hostOf(site.origin), queued: true };
			},
			toText: (o: { site: string }) => `Visiting ${o.site} now; sites_status shows the result in a minute or two.`,
		});

		await ctx.check("accounts", async (): Promise<PluginCheck> => {
			if (!sites.length) return { state: "not_used", cause: { key: "checks.none" } };
			const all = await Promise.all(sites.map(async (s) => ({ site: s, state: await load(s.origin) })));
			const failing = all.filter((x) => x.state.problem && x.state.problem.code !== "checkin");
			const risky = all.filter((x) => x.state.stats && ((x.state.stats.ratio !== undefined && x.state.stats.ratio < LOW_RATIO) || x.state.stats.warned));
			const checkins = all.filter((x) => x.state.problem?.code === "checkin");
			const names = (xs: typeof all) => xs.map((x) => hostOf(x.site.origin)).join(", ");
			if (failing.length) return { state: "failed", cause: { key: "checks.failing", values: { sites: names(failing) } }, impact: { key: "checks.failing_impact" }, action: { label: { key: "checks.open" } }, raw: failing.map((x) => `${hostOf(x.site.origin)}: ${x.state.problem!.code}${x.state.problem!.detail ? ` (${x.state.problem!.detail})` : ""}`).join("\n") };
			if (risky.length) return { state: "failed", cause: { key: "checks.risky", values: { sites: names(risky) } }, impact: { key: "checks.risky_impact" } };
			if (checkins.length) return { state: "degraded", cause: { key: "checks.checkin", values: { sites: names(checkins) } } };
			if (all.every((x) => !x.state.lastVisit)) return { state: "not_tested", cause: { key: "checks.not_visited" } };
			return { state: "passed", cause: { key: "checks.fine", values: { count: sites.length } } };
		});
	},
});
