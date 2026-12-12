import { existsSync, mkdirSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Transfer } from "@reelix/plugin";
import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import { toTheirs, underPrefix } from "./config.ts";
import { json } from "./db.ts";
import { type Downloader, MARK_STRATEGY, activeDownloader, addTransfer, downloader, downloaderById, ourPath } from "./downloader.ts";
import { tr } from "./i18n.ts";
import { addInbox, dismissInbox, recordAnswer } from "./inbox.ts";
import { within } from "./library-folders.ts";
import { realOrResolved } from "./organiser.ts";
import { callerChain, defineOperation } from "./registry.ts";
import { fetchRelease } from "./releases.ts";
import { ReelixError, errorMessage, humanBytes, newId, nowIso } from "./util.ts";

/**
 * The tracker strategy (docs/tracker-strategy.md): torrents Reelix seeds to improve a tracker account, held apart from the
 * owner's media. The sites plugin knows trackers; this module holds the torrents and enforces every limit, so no plan,
 * model answer or plugin fault can pass them. Nothing here asks a model.
 */

/** The only plugin that offers plans, uses their steps and reports what it reads (§4). */
const STRATEGY_PLUGIN = "plugin:sites";
/** The indexer provider a step's .torrent is fetched from: the same plugin's. */
const INDEXER = "sites";
const GB = 1024 ** 3;
const HOUR = 3_600_000;
/** §5.1: a promotion must end at least this far away. */
const FREE_AHEAD_MS = 24 * HOUR;
/** §7.1: a step expires 24 hours before its free time ends, and 12 hours after it was offered at most. */
const STEP_LIFE_MS = 12 * HOUR;
/** §5.2: the first estimate is judged after this long. */
const FIRST_LOOK_MS = 10 * 60_000;
/** §5.2: still downloading this close to the end of the free time: stop. */
const END_MARGIN_MS = 30 * 60_000;
/** §7.3: the downloader unreachable this long while a torrent downloads trips the kill switch. */
const UNREACHABLE_MS = 15 * 60_000;
/** §3: an add whose end Reelix did not see keeps its record this long while the downloader shows no such torrent. */
const ADD_GRACE_MS = 15 * 60_000;
/** §7.2: a torrent this far past its hours that uploaded nothing this long is offered for release. */
const IDLE_PAST_MS = 14 * 24 * HOUR;
const IDLE_UPLOAD_MS = 7 * 24 * HOUR;
/** §7.1: at most one seed plan a day per site. */
const PLAN_EVERY_MS = 24 * HOUR;
const MAX_STEPS = 20;
const WHY_LIMIT = 300;
const NAME_LIMIT = 300;

/** Reelix's margin over the site's rule (§6.2): 25% more, and at least 24 hours more. */
export const requiredHours = (minSeedHours: number) => Math.max(minSeedHours * 1.25, minSeedHours + 24);

// ---------------------------------------------------------------- settings and the folder

type StrategySettings = { folder: string; budget: number; keepFree: number; maxTorrents: number; uploadBps: number };

/** The limits, or nothing while the feature is off: until the folder, the budget and the free space to keep are set (§4). */
function strategySettings(app: Reelix): StrategySettings | undefined {
	const s = app.config.strategy;
	if (!s.folder || !s.budget_gb || s.keep_free_gb === undefined) return undefined;
	return { folder: s.folder, budget: Math.floor(s.budget_gb * GB), keepFree: Math.floor(s.keep_free_gb * GB), maxTorrents: s.max_torrents, uploadBps: s.upload_kib * 1024 };
}

/** Which of the three settings that switch it on are missing. */
const missingSettings = (app: Reelix) => (["folder", "budget_gb", "keep_free_gb"] as const).filter((k) => app.config.strategy[k] === undefined || (k === "budget_gb" && !app.config.strategy[k]));

const refuse = (app: Reelix, key: string, vars?: Record<string, unknown>) => new ReelixError("strategy_refused", tr(app, `strategy.refused.${key}`, vars));

/**
 * Why the folder cannot hold strategy torrents now, links followed (§3): saving it checks the names; this checks where
 * they lead, as they are when used.
 */
function folderProblem(app: Reelix, folder: string): string | undefined {
	const real = realOrResolved(folder);
	if (!within(real, realOrResolved(app.config.media_root)) || real === realOrResolved(app.config.media_root)) return tr(app, "strategy.folder.outsideMedia", { folder, root: app.config.media_root });
	const others = [...(app.config.downloads ? [app.config.downloads] : []), ...Object.values(app.config.library).flatMap((l) => l.map((x) => x.path))];
	const clash = others.find((o) => within(real, realOrResolved(o)) || within(realOrResolved(o), real));
	return clash ? tr(app, "strategy.folder.clash", { folder, other: clash }) : undefined;
}

/** The folder, created with a `.ignore` so Jellyfin skips it, as the trash is (§3). */
function readyFolder(app: Reelix, folder: string): void {
	const problem = folderProblem(app, folder);
	if (problem) throw new ReelixError("strategy_refused", problem);
	mkdirSync(folder, { recursive: true });
	if (!existsSync(join(folder, ".ignore"))) writeFileSync(join(folder, ".ignore"), "");
}

/** Free bytes at the folder itself, measured by Reelix (§4); undefined when it cannot be measured. */
function folderFree(folder: string): number | undefined {
	try {
		if (!existsSync(folder)) return undefined;
		const s = statfsSync(folder);
		return s.bavail * s.bsize;
	} catch {
		return undefined;
	}
}

/** The folder as the downloader names it. A path map with entries but none for this folder is the owner's to fix. */
function folderFor(app: Reelix, d: Downloader, folder: string): string {
	const maps = app.config.path_maps.downloaders[d.id] ?? [];
	if (maps.length && !maps.some((m) => underPrefix(folder, m.ours) !== undefined)) throw refuse(app, "pathMap", { folder, downloader: d.label });
	return toTheirs(maps, folder);
}

// ---------------------------------------------------------------- the fence (§3)

/**
 * The held torrent a hash (or the start of one, 6 hex digits at least) names, in any downloader: one record decides,
 * whatever the transfer's tags say. A removed one is no longer held.
 */
export function heldHash(app: Reelix, hash: string): string | undefined {
	const h = hash.toLowerCase();
	if (!/^[0-9a-f]{6,64}$/.test(h)) return undefined;
	return (app.db.prepare("SELECT hash FROM strategy_torrents WHERE hash LIKE ? AND state != 'removed' LIMIT 1").get(`${h}%`) as { hash: string } | undefined)?.hash;
}

/** A path in the strategy's folder, links followed. */
export function inStrategyFolder(app: Reelix, path: string): boolean {
	const folder = app.config.strategy.folder;
	return !!folder && within(realOrResolved(path), realOrResolved(folder));
}

export const heldRefusal = (app: Reelix) => new ReelixError("held_by_strategy", tr(app, "strategy.held"));

/** Every entry point of §3 calls this before touching a torrent or a path: a strategy torrent is never media. */
export function assertNotStrategy(app: Reelix, o: { hash?: string; path?: string; marks?: string[] }): void {
	if ((o.hash && heldHash(app, o.hash)) || (o.path && inStrategyFolder(app, o.path)) || o.marks?.includes(MARK_STRATEGY)) throw heldRefusal(app);
}

// ---------------------------------------------------------------- records

type TorrentState = "adding" | "downloading" | "stopped" | "seeding" | "missing" | "removed";

type TorrentRow = {
	downloader: string;
	hash: string;
	site: string;
	torrent_id: string;
	step: string;
	name: string;
	size: number;
	state: TorrentState;
	stop_wanted: number;
	stop_why: string | null;
	stop_confirmed_at: string | null;
	free_until: string | null;
	hnr: number;
	min_seed_hours: number;
	within_days: number;
	required_hours: number;
	upload_limit: number | null;
	uploaded: number;
	uploaded_at: string | null;
	seeded_s: number;
	site_hours: number | null;
	warned_json: string;
	added_at: string;
	started_at: string | null;
	done_at: string | null;
	removed_at: string | null;
};

type PlanRow = { id: string; kind: "seed" | "release"; site: string | null; facts_json: string; state: string; inbox_id: string | null; created_by: string; created_at: string; decided_by: string | null; decided_at: string | null };

type StepRow = {
	id: string;
	plan: string;
	n: number;
	site: string | null;
	torrent_id: string | null;
	hash: string | null;
	name: string;
	size: number;
	free_until: string | null;
	hnr: number;
	card_version: number | null;
	min_seed_hours: number | null;
	within_days: number | null;
	required_hours: number | null;
	why: string | null;
	expires_at: string | null;
	state: string;
	outcome: string | null;
	used_at: string | null;
};

type StopWhy = "owner" | "assistant" | "disk" | "unreachable" | "missing" | "misplaced" | "unmarked" | "downloader_changed";
type Stopped = { why: StopWhy; by: string; at: string };
/** What tripped a site (§5.3): the account's downloaded figure grew, it was warned, or its H&R count rose. */
type Trip = { kind: "downloaded" | "warned" | "hnr"; before?: number; after?: number };

const STOP_KEY = "strategy.stopped";
const held = (app: Reelix) => app.db.prepare("SELECT * FROM strategy_torrents WHERE state != 'removed' ORDER BY added_at").all() as TorrentRow[];
const rowOf = (app: Reelix, hash: string) => app.db.prepare("SELECT * FROM strategy_torrents WHERE hash = ? AND state != 'removed'").get(hash) as TorrentRow | undefined;
const stepsOf = (app: Reelix, plan: string) => app.db.prepare("SELECT * FROM strategy_steps WHERE plan = ? ORDER BY n").all(plan) as StepRow[];
const stoppedFlag = (app: Reelix): Stopped | undefined => json<Stopped | undefined>((app.db.prepare("SELECT v FROM kv WHERE k = ?").get(STOP_KEY) as { v: string } | undefined)?.v, undefined);
const siteRow = (app: Reelix, site: string) => app.db.prepare("SELECT * FROM strategy_sites WHERE site = ?").get(site) as { site: string; enabled: number; tripped_json: string | null } | undefined;
const host = (site: string | null) => {
	try {
		return new URL(site ?? "").host || (site ?? "");
	} catch {
		return site ?? "";
	}
};
const seededHours = (r: TorrentRow) => r.seeded_s / 3600;
const warned = (r: TorrentRow) => json<Record<string, boolean>>(r.warned_json, {});
const setWarned = (app: Reelix, r: TorrentRow, key: string, on: boolean) => app.db.prepare("UPDATE strategy_torrents SET warned_json = ? WHERE downloader = ? AND hash = ?").run(JSON.stringify({ ...warned(r), [key]: on || undefined }), r.downloader, r.hash);
const markWarned = (app: Reelix, r: TorrentRow, key: string) => setWarned(app, r, key, true);
const planById = (app: Reelix, id: string) => planView(app, app.db.prepare("SELECT * FROM strategy_plans WHERE id = ?").get(id) as PlanRow);

/**
 * Space counted against the budget, at full size (§4): every held torrent, every approved step, and the step being used
 * now (`taking`) until its torrent's record is written. Nothing is uncounted between approval and the torrent being gone.
 */
function reservedBytes(app: Reelix): number {
	const t = (app.db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM strategy_torrents WHERE state != 'removed'").get() as { n: number }).n;
	const s = (app.db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM strategy_steps WHERE state IN ('approved', 'taking')").get() as { n: number }).n;
	return Number(t) + Number(s);
}

/** Torrents held, and approved steps that will each become one. */
const countedTorrents = (app: Reelix) =>
	Number((app.db.prepare("SELECT COUNT(*) AS n FROM strategy_torrents WHERE state != 'removed'").get() as { n: number }).n) + Number((app.db.prepare("SELECT COUNT(*) AS n FROM strategy_steps WHERE state IN ('approved', 'taking')").get() as { n: number }).n);

/**
 * The one download slot is taken (§4, one at a time): a torrent is downloading or being added, an unfinished one's stop is
 * not yet seen to have taken effect, or a step is being used.
 */
const downloadingNow = (app: Reelix) =>
	app.db.prepare("SELECT hash FROM strategy_torrents WHERE state IN ('adding', 'downloading') OR (state = 'stopped' AND done_at IS NULL AND stop_wanted = 1 AND stop_confirmed_at IS NULL)").get() !== undefined ||
	app.db.prepare("SELECT id FROM strategy_steps WHERE state = 'taking'").get() !== undefined;

/** Done, its hours met, and the site agreeing where it shows its own record (§7.2). */
function releasable(r: TorrentRow): boolean {
	return r.state === "seeding" && seededHours(r) >= r.required_hours && (r.site_hours === null || r.site_hours >= r.min_seed_hours);
}

/** When its hours must be met: `within_days` from finishing. */
const deadlineOf = (r: TorrentRow) => (r.done_at ? new Date(Date.parse(r.done_at) + r.within_days * 24 * HOUR).toISOString() : null);

function inTransaction<T>(app: Reelix, fn: () => T): T {
	app.db.exec("BEGIN IMMEDIATE");
	try {
		const out = fn();
		app.db.exec("COMMIT");
		return out;
	} catch (e) {
		app.db.exec("ROLLBACK");
		throw e;
	}
}

const onlyThePlugin = (app: Reelix, actor: string, op: string) => {
	if (actor !== STRATEGY_PLUGIN) throw new ReelixError("not_allowed", tr(app, "strategy.refused.onlyPlugin", { op }));
};

// ---------------------------------------------------------------- the status

type TorrentView = {
	hash: string;
	site: string;
	torrent_id: string;
	name: string;
	size: number;
	state: TorrentState;
	stop_wanted: boolean;
	stop_why: string | null;
	stop_confirmed: boolean;
	free_until: string | null;
	hnr: boolean;
	seeded_hours: number;
	required_hours: number;
	min_seed_hours: number;
	within_days: number;
	site_hours: number | null;
	deadline: string | null;
	uploaded: number;
	upload_limit: number | null;
	releasable: boolean;
	added_at: string;
	done_at: string | null;
};

type StepView = Omit<StepRow, "plan" | "hnr"> & { hnr: boolean };
type PlanView = { id: string; kind: "seed" | "release"; site: string | null; state: string; facts: PlanFacts; created_at: string; decided_by: string | null; decided_at: string | null; steps: StepView[] };

/** What a seed plan's card shows beside its steps, as the plugin read it (§7.1). Release plans have the space freed only. */
type PlanFacts = {
	goal?: { kind: "ratio" | "upload"; target: number; from?: number };
	figures?: { ratio?: number; uploaded?: number; downloaded?: number };
	expected_gain?: { low: number; high: number };
	/** Release plans: why it is offered. */
	reason?: "goal" | "idle";
};

export type StrategyStatus = {
	on: boolean;
	missing: string[];
	limits: { folder: string | null; budget: number | null; keep_free: number | null; max_torrents: number; upload_kib: number };
	used: number;
	reserved: number;
	free: number | null;
	stopped: Stopped | null;
	sites: { site: string; enabled: boolean; tripped: (Trip & { at: string }) | null }[];
	plans: PlanView[];
	torrents: TorrentView[];
};

const torrentView = (r: TorrentRow): TorrentView => ({
	hash: r.hash,
	site: r.site,
	torrent_id: r.torrent_id,
	name: r.name,
	size: r.size,
	state: r.state,
	stop_wanted: !!r.stop_wanted,
	stop_why: r.stop_why,
	stop_confirmed: !!r.stop_confirmed_at,
	free_until: r.free_until,
	hnr: !!r.hnr,
	seeded_hours: Math.floor(seededHours(r) * 10) / 10,
	required_hours: r.required_hours,
	min_seed_hours: r.min_seed_hours,
	within_days: r.within_days,
	site_hours: r.site_hours,
	deadline: deadlineOf(r),
	uploaded: r.uploaded,
	upload_limit: r.upload_limit,
	releasable: releasable(r),
	added_at: r.added_at,
	done_at: r.done_at,
});

function planView(app: Reelix, p: PlanRow): PlanView {
	return {
		id: p.id,
		kind: p.kind,
		site: p.site,
		state: p.state,
		facts: json<PlanFacts>(p.facts_json, {}),
		created_at: p.created_at,
		decided_by: p.decided_by,
		decided_at: p.decided_at,
		steps: stepsOf(app, p.id).map(({ plan: _plan, hnr, ...s }) => ({ ...s, hnr: !!hnr })),
	};
}

export function strategyStatus(app: Reelix, o: { plan?: string } = {}): StrategyStatus {
	expireSteps(app);
	const s = app.config.strategy;
	const settings = strategySettings(app);
	const plans = app.db
		.prepare("SELECT * FROM strategy_plans WHERE state = 'open' OR id IN (SELECT plan FROM strategy_steps WHERE state = 'approved') OR created_at > ? OR id = ? ORDER BY created_at DESC LIMIT 50")
		.all(new Date(Date.now() - 7 * 24 * HOUR).toISOString(), o.plan ?? "") as PlanRow[];
	return {
		on: !!settings,
		missing: missingSettings(app),
		limits: { folder: s.folder ?? null, budget: settings?.budget ?? null, keep_free: settings?.keepFree ?? null, max_torrents: s.max_torrents, upload_kib: s.upload_kib },
		used: Number((app.db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM strategy_torrents WHERE state != 'removed'").get() as { n: number }).n),
		reserved: reservedBytes(app),
		free: s.folder ? (folderFree(s.folder) ?? null) : null,
		stopped: stoppedFlag(app) ?? null,
		sites: (app.db.prepare("SELECT * FROM strategy_sites ORDER BY site").all() as { site: string; enabled: number; tripped_json: string | null }[]).map((r) => ({ site: r.site, enabled: !!r.enabled, tripped: json(r.tripped_json, null) })),
		plans: plans.map((p) => planView(app, p)),
		torrents: held(app).map(torrentView),
	};
}

/** Steps past their time are closed; a plan whose steps are all closed is expired. */
function expireSteps(app: Reelix): void {
	const now = nowIso();
	app.db.prepare("UPDATE strategy_steps SET state = 'expired', outcome = COALESCE(outcome, 'expired') WHERE state IN ('offered', 'approved') AND expires_at IS NOT NULL AND expires_at <= ?").run(now);
	for (const p of app.db.prepare("SELECT * FROM strategy_plans WHERE state = 'open'").all() as PlanRow[]) {
		if (stepsOf(app, p.id).some((x) => x.state === "offered")) continue;
		app.db.prepare("UPDATE strategy_plans SET state = 'expired' WHERE id = ?").run(p.id);
		if (p.inbox_id) dismissInbox(app, p.inbox_id);
	}
}

// ---------------------------------------------------------------- notices

const notice = (app: Reelix, key: string, vars: Record<string, unknown>, o: { dedupe?: string; body?: string } = {}) =>
	addInbox(app, { kind: "notice", title: tr(app, `strategy.notice.${key}.title`, vars), body: o.body ?? tr(app, `strategy.notice.${key}.body`, vars), payload: { urgent: true, strategy: true }, dedupeKey: o.dedupe, source: "system" });

const stateWord = (app: Reelix, r: TorrentRow) => tr(app, `strategy.state.${r.state}`);

/** The kill switch's report (§7.3): why; each torrent with its state, its hours and whether its stop took effect; the space; what to do. */
function stopReport(app: Reelix, why: string): string {
	const rows = held(app);
	const lines = rows.map((r) =>
		tr(app, "strategy.report.torrent", {
			name: r.name,
			state: stateWord(app, r),
			hours: Math.floor(seededHours(r)),
			required: Math.ceil(r.required_hours),
			stop: r.stop_wanted ? tr(app, r.stop_confirmed_at ? "strategy.report.stopped" : "strategy.report.stopPending") : tr(app, "strategy.report.seeding"),
		}),
	);
	const space = humanBytes(rows.reduce((n, r) => n + r.size, 0));
	return [why, "", ...(lines.length ? lines.map((l) => `- ${l}`) : [tr(app, "strategy.report.none")]), "", tr(app, "strategy.report.space", { space }), tr(app, "strategy.report.todo")].join("\n");
}

// ---------------------------------------------------------------- stopping (§5.2, §7.3)

/** Mark torrents "stop wanted": a record the tick repeats until the downloader shows them stopped. */
function wantStop(app: Reelix, rows: TorrentRow[], why: string): void {
	for (const r of rows) app.db.prepare("UPDATE strategy_torrents SET stop_wanted = 1, stop_why = COALESCE(stop_why, ?) WHERE downloader = ? AND hash = ?").run(why, r.downloader, r.hash);
}

/** Withdraw open plans and cancel approved steps, all or one site's. */
function withdrawPlans(app: Reelix, site?: string): void {
	const plans = (site ? app.db.prepare("SELECT * FROM strategy_plans WHERE state = 'open' AND site = ?").all(site) : app.db.prepare("SELECT * FROM strategy_plans WHERE state = 'open'").all()) as PlanRow[];
	for (const p of plans) {
		app.db.prepare("UPDATE strategy_plans SET state = 'withdrawn', decided_at = ? WHERE id = ?").run(nowIso(), p.id);
		app.db.prepare("UPDATE strategy_steps SET state = 'withdrawn' WHERE plan = ? AND state = 'offered'").run(p.id);
		if (p.inbox_id) dismissInbox(app, p.inbox_id);
	}
	if (site) app.db.prepare("UPDATE strategy_steps SET state = 'cancelled', outcome = 'cancelled' WHERE state = 'approved' AND site = ?").run(site);
	else app.db.prepare("UPDATE strategy_steps SET state = 'cancelled', outcome = 'cancelled' WHERE state = 'approved'").run();
}

/**
 * Ask the downloader to stop every torrent whose stop is wanted and not yet seen, then look: a stop is confirmed only when
 * the downloader shows the transfer stopped. A downloading one that stopped is never started again by Reelix.
 */
async function applyStops(app: Reelix, d: Downloader): Promise<void> {
	// Not one still being added: until its transfer is seen with the strategy's mark it is not Reelix's to touch (§3).
	const rows = held(app).filter((r) => r.stop_wanted && !r.stop_confirmed_at && r.downloader === d.id && r.state !== "missing" && r.state !== "adding");
	if (!rows.length) return;
	const ids = rows.map((r) => r.hash);
	await d.call("stop", [ids]).catch(() => undefined);
	let now: Transfer[];
	try {
		now = await d.call("list", [{ ids }]);
	} catch {
		return;
	}
	for (const r of rows) {
		const t = now.find((x) => x.id === r.hash);
		if (!t) continue;
		if (t.state === "stopped") {
			// A finished one keeps its state; an unfinished one is a stopped download, never started again.
			const state: TorrentState = t.done || r.done_at ? r.state : "stopped";
			app.db.prepare("UPDATE strategy_torrents SET stop_confirmed_at = ?, state = ? WHERE downloader = ? AND hash = ?").run(nowIso(), state, r.downloader, r.hash);
			// A download that was stopped: the owner is told once, and decides (§5.2).
			if (!r.done_at && !t.done) notice(app, "stopped", { name: r.name, why: tr(app, `strategy.stopWhy.${r.stop_why ?? "owner"}`) }, { dedupe: `strategy-stopped:${r.hash}` });
		} else if (!warned(r).stopFailing) {
			markWarned(app, r, "stopFailing");
			notice(app, "stopFailing", { name: r.name, downloader: d.label }, { dedupe: `strategy-stop-failing:${r.hash}` });
		}
	}
}

/**
 * The stops wanted, asked of every downloader that has one: the active one, and one the owner switched away from while its
 * torrent still runs (§7.3).
 */
async function applyAllStops(app: Reelix): Promise<void> {
	for (const id of new Set(held(app).filter((r) => r.stop_wanted && !r.stop_confirmed_at).map((r) => r.downloader))) {
		const d = downloaderById(app, id);
		if (d) await applyStops(app, d).catch(() => undefined);
	}
}

/** The kill switch (§7.3). Finished torrents keep seeding unless `pauseSeeding`; nothing is deleted. */
async function stopStrategy(app: Reelix, why: StopWhy, by: string, o: { pauseSeeding?: boolean } = {}): Promise<Stopped> {
	const already = stoppedFlag(app);
	const flag = already ?? { why, by, at: nowIso() };
	if (!already) app.db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(STOP_KEY, JSON.stringify(flag));
	withdrawPlans(app);
	const rows = held(app);
	wantStop(app, rows.filter((r) => r.state === "downloading" || r.state === "adding"), why);
	if (o.pauseSeeding) wantStop(app, rows.filter((r) => r.state === "seeding"), why);
	await applyAllStops(app);
	if (!already || o.pauseSeeding) addInbox(app, { kind: "notice", title: tr(app, "strategy.notice.stop.title"), body: stopReport(app, tr(app, `strategy.stopWhy.${why}`)), payload: { urgent: true, strategy: true }, source: "system" });
	app.emit({ type: "notice", level: "warn", text: tr(app, "strategy.notice.stop.title") });
	return flag;
}

/** The tripwire stops its own site (§5.3): switched off, its downloading torrent stopped, the owner told with both figures. Nothing is removed. */
async function tripSite(app: Reelix, site: string, trip: Trip): Promise<void> {
	const at = nowIso();
	app.db.prepare("INSERT INTO strategy_sites (site, enabled, tripped_json, updated_at) VALUES (?, 0, ?, ?) ON CONFLICT(site) DO UPDATE SET enabled = 0, tripped_json = excluded.tripped_json, updated_at = excluded.updated_at").run(site, JSON.stringify({ ...trip, at }), at);
	withdrawPlans(app, site);
	wantStop(app, held(app).filter((r) => r.site === site && (r.state === "downloading" || r.state === "adding")), "tripwire");
	await applyAllStops(app);
	const figure = (n: number | undefined) => (trip.kind === "downloaded" ? humanBytes(n) : String(n ?? "?"));
	notice(app, "trip", { site: host(site) }, { body: stopReport(app, tr(app, `strategy.trip.${trip.kind}`, { site: host(site), before: figure(trip.before), after: figure(trip.after) })) });
}

// ---------------------------------------------------------------- plans (§7.1)

export type OfferStep = { torrent_id: string; name: string; size: number; free_until: string; hnr: boolean; card_version: number; min_seed_hours: number; within_days: number; why: string };
type OfferInput = { site: string; facts: PlanFacts; steps: OfferStep[] };

/** The site's switch is on and the tripwire has not switched it off. */
const siteOn = (app: Reelix, site: string) => {
	const r = siteRow(app, site);
	return !!r?.enabled && !r.tripped_json;
};

/** What stands in the way of a new plan, or of using a step, now; checked again at every step. */
function gate(app: Reelix, site: string): StrategySettings {
	const settings = strategySettings(app);
	if (!settings) throw refuse(app, "off", { missing: missingSettings(app).join(", ") });
	const stopped = stoppedFlag(app);
	if (stopped) throw refuse(app, "stopped", { why: tr(app, `strategy.stopWhy.${stopped.why}`) });
	if (!siteOn(app, site)) throw refuse(app, "siteOff", { site: host(site) });
	return settings;
}

function offerPlan(app: Reelix, actor: string, input: OfferInput): PlanView {
	onlyThePlugin(app, actor, "strategy.offer");
	const settings = gate(app, input.site);
	expireSteps(app);
	if (app.db.prepare("SELECT 1 FROM strategy_plans WHERE kind = 'seed' AND site = ? AND state = 'open'").get(input.site)) throw refuse(app, "openPlan");
	if (app.db.prepare("SELECT 1 FROM strategy_plans WHERE kind = 'seed' AND site = ? AND created_at > ?").get(input.site, new Date(Date.now() - PLAN_EVERY_MS).toISOString())) throw refuse(app, "daily");
	if (downloadingNow(app)) throw refuse(app, "downloading");
	if (!input.steps.length || input.steps.length > MAX_STEPS) throw refuse(app, "steps", { max: MAX_STEPS });
	const room = settings.budget - reservedBytes(app);
	const slots = settings.maxTorrents - countedTorrents(app);
	if (room <= 0 || slots <= 0) throw refuse(app, "full");
	const now = Date.now();
	const ids = new Set<string>();
	const steps = input.steps.map((s, i) => {
		const n = i + 1;
		const end = Date.parse(s.free_until);
		// An untimed promotion, or one ending within 24 hours, is refused (§5.1).
		if (!Number.isFinite(end)) throw refuse(app, "untimed", { n });
		if (end - now < FREE_AHEAD_MS) throw refuse(app, "endsSoon", { n });
		if (!/^\d+$/.test(s.torrent_id) || ids.has(s.torrent_id)) throw refuse(app, "torrentId", { n });
		ids.add(s.torrent_id);
		if (!Number.isSafeInteger(s.size) || s.size <= 0) throw refuse(app, "size", { n });
		if (s.size > room) throw refuse(app, "tooLarge", { n, size: humanBytes(s.size), room: humanBytes(room) });
		if (!(s.min_seed_hours > 0) || !(s.within_days > 0) || !Number.isInteger(s.card_version) || s.card_version < 1) throw refuse(app, "rule", { n });
		const required = requiredHours(s.min_seed_hours);
		// One that could not reach Reelix's hours inside the site's days is not offered (§6.2).
		if (required > s.within_days * 24) throw refuse(app, "cannotReach", { n, required: Math.ceil(required), days: s.within_days });
		if (rowsForTorrent(app, input.site, s.torrent_id)) throw refuse(app, "alreadyHeld", { n });
		return { ...s, n, required, expires: new Date(Math.min(end - FREE_AHEAD_MS, now + STEP_LIFE_MS)).toISOString() };
	});
	const id = newId("sp_");
	const at = nowIso();
	inTransaction(app, () => {
		app.db.prepare("INSERT INTO strategy_plans (id, kind, site, facts_json, state, created_by, created_at) VALUES (?, 'seed', ?, ?, 'open', ?, ?)").run(id, input.site, JSON.stringify(cleanFacts(input.facts)), actor, at);
		for (const s of steps)
			app.db
				.prepare("INSERT INTO strategy_steps (id, plan, n, site, torrent_id, name, size, free_until, hnr, card_version, min_seed_hours, within_days, required_hours, why, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offered')")
				.run(newId("ss_"), id, s.n, input.site, s.torrent_id, app.redact(s.name.slice(0, NAME_LIMIT)), s.size, new Date(Date.parse(s.free_until)).toISOString(), s.hnr ? 1 : 0, s.card_version, s.min_seed_hours, s.within_days, s.required, app.redact(s.why.slice(0, WHY_LIMIT)), s.expires);
	});
	const total = steps.reduce((n, s) => n + s.size, 0);
	const item = addInbox(app, {
		kind: "plan",
		title: tr(app, "strategy.plan.title", { site: host(input.site), n: steps.length }),
		body: tr(app, "strategy.plan.body", { site: host(input.site), n: steps.length, size: humanBytes(total), room: humanBytes(room) }),
		payload: { strategyPlan: id },
		source: actor,
	});
	app.db.prepare("UPDATE strategy_plans SET inbox_id = ? WHERE id = ?").run(item.id, id);
	return planById(app, id);
}

/** Only the numbers the card shows: nothing else the plugin sent is kept. */
function cleanFacts(f: PlanFacts): PlanFacts {
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
	return {
		goal: f?.goal && (f.goal.kind === "ratio" || f.goal.kind === "upload") && num(f.goal.target) !== undefined ? { kind: f.goal.kind, target: f.goal.target, from: num(f.goal.from) } : undefined,
		figures: f?.figures ? { ratio: num(f.figures.ratio), uploaded: num(f.figures.uploaded), downloaded: num(f.figures.downloaded) } : undefined,
		expected_gain: f?.expected_gain && num(f.expected_gain.low) !== undefined && num(f.expected_gain.high) !== undefined ? { low: f.expected_gain.low, high: f.expected_gain.high } : undefined,
	};
}

const rowsForTorrent = (app: Reelix, site: string, torrentId: string) => app.db.prepare("SELECT 1 FROM strategy_torrents WHERE site = ? AND torrent_id = ? AND state != 'removed'").get(site, torrentId) !== undefined;

/** A release plan (§7.2): the releasable torrents and the space freed. At most one open at a time. */
function offerRelease(app: Reelix, rows: TorrentRow[], reason: "goal" | "idle"): PlanView | undefined {
	const ready = rows.filter(releasable);
	if (!ready.length || app.db.prepare("SELECT 1 FROM strategy_plans WHERE kind = 'release' AND state = 'open'").get()) return undefined;
	const id = newId("sp_");
	inTransaction(app, () => {
		app.db.prepare("INSERT INTO strategy_plans (id, kind, site, facts_json, state, created_by, created_at) VALUES (?, 'release', NULL, ?, 'open', 'system', ?)").run(id, JSON.stringify({ reason }), nowIso());
		ready.forEach((r, i) =>
			app.db
				.prepare("INSERT INTO strategy_steps (id, plan, n, site, torrent_id, hash, name, size, min_seed_hours, within_days, required_hours, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offered')")
				.run(newId("ss_"), id, i + 1, r.site, r.torrent_id, r.hash, r.name, r.size, r.min_seed_hours, r.within_days, r.required_hours),
		);
	});
	const item = addInbox(app, { kind: "plan", title: tr(app, "strategy.release.title", { n: ready.length }), body: tr(app, `strategy.release.body.${reason}`, { n: ready.length, size: humanBytes(ready.reduce((n, r) => n + r.size, 0)) }), payload: { strategyPlan: id }, source: "system" });
	app.db.prepare("UPDATE strategy_plans SET inbox_id = ? WHERE id = ?").run(item.id, id);
	return planById(app, id);
}

type DecideInput = { id: string; approve: boolean; steps?: number[] };

/**
 * The owner's decision on a plan, in the web app only (§7.1). Approving a seed plan reserves the ticked steps' full size
 * against the budget in one transaction, so two plans cannot both fit. Approving a release plan removes the ticked torrents
 * with their files, each checked again first.
 */
async function decidePlan(app: Reelix, actor: string, input: DecideInput): Promise<PlanView> {
	if (actor !== "owner:web") throw new ReelixError("owner_only", tr(app, "strategy.refused.webOnly"));
	expireSteps(app);
	const plan = app.db.prepare("SELECT * FROM strategy_plans WHERE id = ?").get(input.id) as PlanRow | undefined;
	if (!plan) throw new ReelixError("not_found", tr(app, "strategy.refused.noPlan", { id: input.id }));
	if (plan.state !== "open") throw refuse(app, "decided", { state: tr(app, `strategy.planState.${plan.state}`) });
	const steps = stepsOf(app, plan.id).filter((s) => s.state === "offered");
	const ticked = new Set(input.steps ?? steps.map((s) => s.n));
	const chosen = steps.filter((s) => ticked.has(s.n));
	const close = (state: string) => {
		app.db.prepare("UPDATE strategy_plans SET state = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(state, actor, nowIso(), plan.id);
		if (plan.inbox_id) recordAnswer(app, plan.inbox_id, tr(app, `strategy.planState.${state}`), actor);
	};
	if (!input.approve || !chosen.length) {
		app.db.prepare("UPDATE strategy_steps SET state = 'declined' WHERE plan = ? AND state = 'offered'").run(plan.id);
		close("declined");
		return planById(app, plan.id);
	}
	if (plan.kind === "seed") {
		inTransaction(app, () => {
			const settings = gate(app, plan.site!);
			const sum = chosen.reduce((n, s) => n + s.size, 0);
			const reserved = reservedBytes(app);
			if (reserved + sum > settings.budget) throw refuse(app, "budget", { size: humanBytes(sum), room: humanBytes(Math.max(0, settings.budget - reserved)) });
			const counted = countedTorrents(app);
			if (counted + chosen.length > settings.maxTorrents) throw refuse(app, "maxTorrents", { max: settings.maxTorrents, held: counted });
			for (const s of steps) app.db.prepare("UPDATE strategy_steps SET state = ? WHERE id = ?").run(ticked.has(s.n) ? "approved" : "unticked", s.id);
			close("approved");
		});
		return planById(app, plan.id);
	}
	// A release plan: each torrent checked again, then removed with its files.
	const d = downloader(app);
	for (const s of steps) {
		if (!ticked.has(s.n)) {
			app.db.prepare("UPDATE strategy_steps SET state = 'unticked' WHERE id = ?").run(s.id);
			continue;
		}
		const r = s.hash ? rowOf(app, s.hash) : undefined;
		let outcome: string;
		if (!r || !releasable(r)) outcome = tr(app, "strategy.outcome.notReleasable");
		else {
			try {
				outcome = tr(app, (await removeHeld(app, d, r, false)) ? "strategy.outcome.notReleasable" : "strategy.outcome.removed");
			} catch (e) {
				outcome = errorMessage(e);
			}
		}
		app.db.prepare("UPDATE strategy_steps SET state = 'used', outcome = ?, used_at = ? WHERE id = ?").run(outcome, nowIso(), s.id);
	}
	close("approved");
	return planById(app, plan.id);
}

// ---------------------------------------------------------------- using a step (§7.1)

export type Seen = { free: boolean; free_until?: string; size?: number; hnr?: boolean; card_version?: number };
type TakeOutput = { step: string; hash?: string; name: string; size?: number; started: boolean; already?: boolean };

/** Steps being used and the hashes they add, so a tick never mistakes one for an interrupted add. */
const taking = new WeakMap<Reelix, Set<string>>();
const takingOf = (app: Reelix) => taking.get(app) ?? taking.set(app, new Set()).get(app)!;

/**
 * Use up one approved step. In order: approved, unused, unexpired, and the one download slot free, claimed together
 * (`taking`: the step keeps counting against the budget, and no second step can be used, while this one waits for the
 * site and the downloader); the stop flag, the site's switch and the card's version; what the plugin saw now against what
 * was approved; the .torrent fetched and its hash and size read; the free space at the folder; the record written; the
 * downloader asked for the hash; added paused; the transfer proven the strategy's own (its mark, paused, in the folder);
 * its upload cap set and read back; the stop flag once more; started; the stop flag after the start. A claimed step is
 * used once, whatever the outcome.
 */
async function takeStep(app: Reelix, actor: string, input: { step: string; seen: Seen }, signal?: AbortSignal): Promise<TakeOutput> {
	onlyThePlugin(app, actor, "strategy.take");
	expireSteps(app);
	const step = inTransaction(app, () => {
		const s = app.db.prepare("SELECT * FROM strategy_steps WHERE id = ?").get(input.step) as StepRow | undefined;
		if (!s || !s.torrent_id) throw new ReelixError("not_found", tr(app, "strategy.refused.noStep", { id: input.step }));
		if (s.state === "used" || s.state === "taking") throw refuse(app, "used");
		if (s.state === "expired" || (s.expires_at && Date.parse(s.expires_at) <= Date.now())) throw refuse(app, "expired");
		if (s.state !== "approved") throw refuse(app, "notApproved");
		// The slot is taken: the step stays approved and waits its turn.
		if (downloadingNow(app)) throw refuse(app, "downloading");
		app.db.prepare("UPDATE strategy_steps SET state = 'taking', used_at = ? WHERE id = ?").run(nowIso(), s.id);
		return s;
	});
	const inflight = takingOf(app);
	inflight.add(step.id);
	try {
		return await useStep(app, step, input.seen, inflight, signal);
	} finally {
		inflight.delete(step.id);
	}
}

async function useStep(app: Reelix, step: StepRow, seen: Seen, inflight: Set<string>, signal?: AbortSignal): Promise<TakeOutput> {
	const outcome = (text: string) => app.db.prepare("UPDATE strategy_steps SET state = 'used', outcome = ? WHERE id = ?").run(text, step.id);
	const fail = (e: unknown): never => {
		outcome(errorMessage(e));
		throw e;
	};
	let settings: StrategySettings;
	let d: Downloader;
	try {
		settings = gate(app, step.site!);
		if (seen.card_version !== step.card_version) throw refuse(app, "cardChanged");
		if (!seen.free) throw refuse(app, "notFree");
		const until = Date.parse(seen.free_until ?? "");
		if (!Number.isFinite(until) || until < Date.parse(step.free_until!)) throw refuse(app, "earlierEnd");
		if (seen.size === undefined || seen.size > step.size) throw refuse(app, "largerSeen");
		if (seen.hnr && !step.hnr) throw refuse(app, "hnrNew");
		d = downloader(app);
		if (settings.uploadBps && !d.has("setUploadLimit")) throw refuse(app, "noUploadLimit", { downloader: d.label });
		readyFolder(app, settings.folder);
	} catch (e) {
		return fail(e);
	}
	// The .torrent: fetched by core from the plugin's indexer, so its passkey never passes through an operation's input.
	let fetched: Awaited<ReturnType<typeof fetchRelease>>;
	try {
		fetched = await fetchRelease(app, { provider: INDEXER, ref: JSON.stringify([step.site, step.torrent_id]), title: step.name, parsed: { confident: false } });
		if (!fetched.torrent || !fetched.hash || !fetched.files) throw refuse(app, "noTorrent");
	} catch (e) {
		return fail(e);
	}
	const hash = fetched.hash.toLowerCase();
	const size = fetched.files.reduce((n, f) => n + f.size, 0);
	let folder: string;
	try {
		if (size > step.size) throw refuse(app, "largerTorrent", { size: humanBytes(size), approved: humanBytes(step.size) });
		const free = folderFree(settings.folder);
		if (free === undefined) throw refuse(app, "freeUnknown", { folder: settings.folder });
		if (free - size < settings.keepFree) throw refuse(app, "disk", { free: humanBytes(free), size: humanBytes(size), keep: humanBytes(settings.keepFree) });
		if (heldHash(app, hash)) throw refuse(app, "alreadyHeld", { n: step.n });
		if (app.db.prepare("SELECT 1 FROM downloads WHERE hash = ?").get(hash)) throw refuse(app, "isMedia");
		folder = folderFor(app, d, settings.folder);
	} catch (e) {
		return fail(e);
	}
	const name = fetched.name ?? step.name;
	inflight.add(hash);
	try {
		// Written before the add, in the transaction that ends the step: the budget and the slot pass from the step to the
		// record with nothing in between, and from here a hash in the downloader under this record is fenced everywhere (§3).
		inTransaction(app, () => {
			// A record of the same torrent removed earlier gives way: this one starts afresh.
			app.db.prepare("DELETE FROM strategy_torrents WHERE downloader = ? AND hash = ? AND state = 'removed'").run(d.id, hash);
			app.db
				.prepare(
					`INSERT INTO strategy_torrents (downloader, hash, site, torrent_id, step, name, size, state, free_until, hnr, min_seed_hours, within_days, required_hours, added_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, 'adding', ?, ?, ?, ?, ?, ?)`,
				)
				.run(d.id, hash, step.site, step.torrent_id, step.id, name, size, step.free_until, step.hnr, step.min_seed_hours, step.within_days, step.required_hours, nowIso());
			app.db.prepare("UPDATE strategy_steps SET state = 'used' WHERE id = ?").run(step.id);
		});
		const release = () => app.db.prepare("DELETE FROM strategy_torrents WHERE downloader = ? AND hash = ? AND state = 'adding'").run(d.id, hash);
		/** A torrent the downloader already has is the owner's: nothing about it is changed, and it is not held (§3). */
		const already = (): TakeOutput => {
			release();
			outcome(tr(app, "strategy.outcome.already"));
			return { step: step.id, name, started: false, already: true };
		};
		/** The strategy's own by its mark, but it may not go on: its record is kept, its stop wanted and asked now, the owner told. */
		const keepStopped = async () => {
			app.db.prepare("UPDATE strategy_torrents SET state = 'stopped', stop_wanted = 1, stop_why = COALESCE(stop_why, 'failed'), stop_confirmed_at = NULL WHERE downloader = ? AND hash = ?").run(d.id, hash);
			await applyStops(app, d).catch(() => undefined);
		};
		/** A stop asked for meanwhile, by the kill switch, the site's switch, the tripwire or a page read. */
		const stopWanted = () => !!stoppedFlag(app) || !siteOn(app, step.site!) || !!rowOf(app, hash)?.stop_wanted;

		// Nothing has been sent yet: a failure here leaves nothing in the downloader, so the record is released.
		let there: Transfer | undefined;
		try {
			there = await d.call("get", [hash], { signal });
		} catch (e) {
			release();
			return fail(e);
		}
		if (there) return already();

		// The add. If it fails, or the transfer cannot be read back, the downloader may still have taken it: the record
		// stays as it is, holding the budget and the slot, and the tick compares it with the downloader (§3).
		let placed: Transfer | undefined;
		try {
			const r = await addTransfer(d, { torrent: fetched.torrent }, { paused: true, mark: MARK_STRATEGY, folder }, signal);
			if (r.duplicate) return already();
			placed = await d.call("get", [hash], { signal });
			if (!placed) throw new ReelixError("outcome_unknown", tr(app, "strategy.refused.vanished", { downloader: d.label }));
		} catch (e) {
			notice(app, "unsure", { name, downloader: d.label, minutes: ADD_GRACE_MS / 60_000 }, { dedupe: `strategy-unsure:${hash}` });
			return fail(e);
		}
		// Without the strategy's mark it is not what was added: the owner added the same torrent meanwhile.
		if (!placed.marks.includes(MARK_STRATEGY)) return already();
		const where = ourPath(app, d.id, placed.folder);
		if (!inStrategyFolder(app, where)) {
			// Never with its files: a folder it was not asked to use is not Reelix's to clear.
			const gone = await d.call("remove", [[hash], { deleteFiles: false }]).then(
				() => true,
				() => false,
			);
			if (gone) release();
			else await keepStopped();
			return fail(refuse(app, gone ? "wrongFolder" : "wrongFolderKept", { where, folder: settings.folder, downloader: d.label }));
		}
		if (placed.state !== "stopped") {
			await keepStopped();
			return fail(refuse(app, "notPaused", { downloader: d.label }));
		}
		// From here the transfer is proven the strategy's own: its record, its mark, paused as asked, in the strategy's folder.
		try {
			if (settings.uploadBps) {
				const limits = await splitUploadLimit(app, d, settings, [hash]);
				const mine = limits.get(hash);
				if (!mine || mine > Math.max(1, Math.floor(settings.uploadBps / limits.size))) throw refuse(app, "limitNotSet", { downloader: d.label });
			}
			// A stop while this was being added wins.
			if (stopWanted()) throw refuse(app, "stoppedMeanwhile");
		} catch (e) {
			// Nothing has downloaded: it is removed again, with whatever it allocated in the strategy's own folder, but only if
			// it is read now as still the strategy's own and stopped there (§3). Unread or changed meanwhile, it is kept.
			const now = await d.call("get", [hash]).catch(() => undefined);
			const ours = !!now && now.marks.includes(MARK_STRATEGY) && now.state === "stopped" && inStrategyFolder(app, ourPath(app, d.id, now.folder));
			const gone =
				ours &&
				(await d.call("remove", [[hash], { deleteFiles: true }]).then(
					() => true,
					() => false,
				));
			if (gone) release();
			else await keepStopped();
			return fail(e);
		}
		// Recorded as downloading before the call: a stop that arrives while the start is in flight finds a torrent to stop.
		app.db.prepare("UPDATE strategy_torrents SET state = 'downloading', started_at = ? WHERE downloader = ? AND hash = ?").run(nowIso(), d.id, hash);
		let startError: unknown;
		try {
			await d.call("start", [[hash]], { signal });
		} catch (e) {
			startError = e;
		}
		// A stop always wins over a start: asked for meanwhile, or the start's outcome unknown, the torrent is stopped now and
		// not at the next tick, also when an earlier stop was confirmed before the start reached the downloader.
		if (startError !== undefined || stopWanted()) {
			app.db.prepare("UPDATE strategy_torrents SET stop_wanted = 1, stop_why = COALESCE(stop_why, 'failed'), stop_confirmed_at = NULL WHERE downloader = ? AND hash = ?").run(d.id, hash);
			await applyStops(app, d).catch(() => undefined);
			return fail(startError ?? refuse(app, "stoppedStarting"));
		}
		outcome(tr(app, "strategy.outcome.started"));
		app.emit({ type: "notice", level: "info", text: tr(app, "strategy.outcome.started") });
		return { step: step.id, hash, name, size, started: true };
	} finally {
		inflight.delete(hash);
	}
}

/** The held torrents of a downloader that share the upload limit: not a missing one, nor one whose add is not settled. */
const cappedRows = (app: Reelix, d: Downloader) => held(app).filter((r) => r.downloader === d.id && r.state !== "missing" && r.state !== "adding");

/**
 * Each held torrent gets the upload limit divided by the number held (§4); `extra` are being added. The caps are read
 * back, not assumed: what the downloader answers is what is recorded.
 */
async function splitUploadLimit(app: Reelix, d: Downloader, settings: StrategySettings, extra: string[] = []): Promise<Map<string, number>> {
	const ids = [...new Set([...cappedRows(app, d).map((r) => r.hash), ...extra])];
	const out = new Map<string, number>();
	if (!ids.length || !d.has("setUploadLimit")) return out;
	const each = Math.max(1, Math.floor(settings.uploadBps / ids.length));
	const now = await d.call("setUploadLimit", [ids, each]);
	if (now.length !== ids.length) throw new ReelixError("bad_answer", tr(app, "strategy.refused.limitNotSet", { downloader: d.label }));
	ids.forEach((h, i) => {
		out.set(h, now[i]!);
		app.db.prepare("UPDATE strategy_torrents SET upload_limit = ? WHERE downloader = ? AND hash = ?").run(now[i]!, d.id, h);
	});
	return out;
}

// ---------------------------------------------------------------- removal (§7.2)

/**
 * What the downloader shows of a held torrent now, written to its record: bytes uploaded (measured, not derived from a
 * ratio, §4), seeding time, and that it finished. The record as it is afterwards.
 */
function observe(app: Reelix, r: TorrentRow, t: Transfer): TorrentRow {
	const uploaded = t.uploaded ?? r.uploaded;
	app.db.prepare("UPDATE strategy_torrents SET uploaded = ?, uploaded_at = CASE WHEN ? > uploaded THEN ? ELSE uploaded_at END, seeded_s = ? WHERE downloader = ? AND hash = ?").run(uploaded, uploaded, nowIso(), Math.max(r.seeded_s, t.seedingSeconds ?? 0), r.downloader, r.hash);
	if (t.done && !r.done_at) app.db.prepare("UPDATE strategy_torrents SET done_at = ?, state = CASE WHEN state IN ('downloading', 'stopped') THEN 'seeding' ELSE state END, uploaded_at = COALESCE(uploaded_at, ?) WHERE downloader = ? AND hash = ?").run(t.completedAt ?? nowIso(), nowIso(), r.downloader, r.hash);
	return app.db.prepare("SELECT * FROM strategy_torrents WHERE downloader = ? AND hash = ?").get(r.downloader, r.hash) as TorrentRow;
}

/** The site's rule a removal would break, with the torrent's hours as the downloader shows them now. */
type EarlyRule = { hours: number; required: number; min: number; days: number };

/**
 * Remove a held torrent with its files, judged on one read of the downloader, taken just before the removal: files are
 * deleted only for a transfer proven the strategy's own (under its record, with its mark, in the strategy's folder, §3), and
 * a finished one that has not met its hours is not removed without `early`: its rule is answered instead (§7.2). When the
 * downloader does not answer, or fails to remove it, the record stays.
 */
async function removeHeld(app: Reelix, d: Downloader, r: TorrentRow, early: boolean): Promise<EarlyRule | undefined> {
	if (r.downloader !== d.id) throw new ReelixError("other_downloader", tr(app, "strategy.refused.otherDownloader", { downloader: r.downloader }));
	const t = await d.call("get", [r.hash]);
	if (t && (!t.marks.includes(MARK_STRATEGY) || !inStrategyFolder(app, ourPath(app, d.id, t.folder)))) throw refuse(app, "removeOutside", { name: r.name });
	const now = t ? observe(app, r, t) : r;
	if (now.done_at && !releasable(now) && !early) return { hours: Math.floor(seededHours(now)), required: Math.ceil(now.required_hours), min: now.min_seed_hours, days: now.within_days };
	if (t) await d.call("remove", [[r.hash], { deleteFiles: true }]);
	app.db.prepare("UPDATE strategy_torrents SET state = 'removed', removed_at = ? WHERE downloader = ? AND hash = ?").run(nowIso(), r.downloader, r.hash);
	const settings = strategySettings(app);
	if (settings?.uploadBps) await splitUploadLimit(app, d, settings).catch(() => undefined);
	return undefined;
}

type Removal = { hash: string; name: string; removed: boolean; why?: string; needs_early?: EarlyRule };

/**
 * The owner removes held torrents by hand. Whether one is bound by the site's rule is judged on what the downloader shows
 * now, not on the last tick: a torrent that finished since then, and has not met its hours, is removed only with `early`,
 * which the page asks for in a dialog naming the rule. A download that has not finished is not counted by the rule (§6.2).
 */
async function removeByOwner(app: Reelix, hashes: string[], early: boolean): Promise<Removal[]> {
	const d = downloader(app);
	const out: Removal[] = [];
	for (const h of hashes) {
		const hash = heldHash(app, h);
		const r = hash ? rowOf(app, hash) : undefined;
		if (!r) {
			out.push({ hash: h, name: h, removed: false, why: tr(app, "strategy.refused.notHeld") });
			continue;
		}
		try {
			// Still being added: until the tick has compared it with the downloader, it is not known to be the strategy's own.
			if (r.state === "adding") throw refuse(app, "adding", { name: r.name, minutes: ADD_GRACE_MS / 60_000 });
			const rule = await removeHeld(app, d, r, early);
			out.push(rule ? { hash: r.hash, name: r.name, removed: false, why: tr(app, "strategy.refused.early", { name: r.name, ...rule }), needs_early: rule } : { hash: r.hash, name: r.name, removed: true });
		} catch (e) {
			out.push({ hash: r.hash, name: r.name, removed: false, why: errorMessage(e) });
		}
	}
	return out;
}

// ---------------------------------------------------------------- what the plugin reads (§5.2, §7.2)

type RecordInput = { site: string; pages?: { torrent_id: string; free: boolean; free_until?: string }[]; seeded?: { torrent_id: string; hours: number }[]; goal_reached?: boolean };

/**
 * The plugin's readings of the site: a downloading torrent's page that no longer says free, or ends earlier, stops it (or
 * moves its end nearer; never later); the site's own seeding record; a goal reached, which offers a release plan.
 */
async function recordReadings(app: Reelix, actor: string, input: RecordInput): Promise<{ stopped: number; release?: string }> {
	onlyThePlugin(app, actor, "strategy.record");
	const rows = held(app).filter((r) => r.site === input.site);
	let stopped = 0;
	for (const p of input.pages ?? []) {
		const r = rows.find((x) => x.torrent_id === p.torrent_id && (x.state === "downloading" || x.state === "adding"));
		if (!r) continue;
		const until = Date.parse(p.free_until ?? "");
		if (!p.free || !Number.isFinite(until)) {
			wantStop(app, [r], "not_free");
			stopped++;
		} else if (!r.free_until || until < Date.parse(r.free_until)) app.db.prepare("UPDATE strategy_torrents SET free_until = ? WHERE downloader = ? AND hash = ?").run(new Date(until).toISOString(), r.downloader, r.hash);
	}
	for (const s of input.seeded ?? []) {
		const r = rows.find((x) => x.torrent_id === s.torrent_id);
		if (r && Number.isFinite(s.hours) && s.hours >= 0) app.db.prepare("UPDATE strategy_torrents SET site_hours = ? WHERE downloader = ? AND hash = ?").run(s.hours, r.downloader, r.hash);
	}
	await applyAllStops(app);
	const d = activeDownloader(app);
	// Torrents that are still downloading are stopped by the tick's rules too, with the earlier end in place.
	if (d && (input.pages?.length ?? 0) > 0) await judgeDownloads(app, d).catch(() => undefined);
	const plan = input.goal_reached ? offerRelease(app, held(app).filter((r) => r.site === input.site), "goal") : undefined;
	return { stopped, release: plan?.id };
}

// ---------------------------------------------------------------- the tick (§5.2, §7.2, §7.3)

export type StrategyTickState = { unreachableSince?: number };

/** §5.2's rules for the downloading torrent, read from the downloader now. */
async function judgeDownloads(app: Reelix, d: Downloader, list?: Transfer[]): Promise<void> {
	const rows = held(app).filter((r) => r.downloader === d.id && r.state === "downloading" && !r.stop_wanted);
	if (!rows.length) return;
	const now = Date.now();
	const live = list ?? (await d.call("list", [{ ids: rows.map((r) => r.hash) }]));
	for (const r of rows) {
		const t = live.find((x) => x.id === r.hash);
		if (!t || t.done) continue;
		const left = Date.parse(r.free_until ?? "") - now;
		const since = now - Date.parse(r.started_at ?? r.added_at);
		if (!Number.isFinite(left) || left < END_MARGIN_MS) wantStop(app, [r], "ending");
		else if (since >= FIRST_LOOK_MS && (t.etaSeconds === undefined || t.etaSeconds * 1000 > left / 2)) wantStop(app, [r], "slow");
	}
	await applyStops(app, d);
}

/**
 * One look at the held torrents, every 5 minutes, without a model. Also what runs after a restart and when the active
 * downloader changed: the records are compared with the downloader (§3).
 */
export async function strategyTick(app: Reelix, state: StrategyTickState): Promise<void> {
	expireSteps(app);
	const rows = held(app);
	const settings = strategySettings(app);
	const d = activeDownloader(app);
	const now = Date.now();
	const inflight = takingOf(app);
	// A step whose use was cut off by a restart before its torrent's record was written: used up, its reservation given back.
	for (const s of app.db.prepare("SELECT id FROM strategy_steps WHERE state = 'taking'").all() as { id: string }[])
		if (!inflight.has(s.id)) app.db.prepare("UPDATE strategy_steps SET state = 'used', outcome = COALESCE(outcome, ?) WHERE id = ?").run(tr(app, "strategy.stopWhy.interrupted"), s.id);
	const downloading = rows.some((r) => r.state === "downloading");
	const unreachable = async () => {
		state.unreachableSince ??= Date.now();
		if (downloading && Date.now() - state.unreachableSince >= UNREACHABLE_MS) await stopStrategy(app, "unreachable", "system");
	};
	if (!d) return void (rows.length ? await unreachable() : undefined);
	// Records of another downloader: the active one changed under held torrents. The kill switch marks their stops wanted
	// and asks the downloader that has them; their records keep their state, so a download there still holds the slot.
	const elsewhere = rows.filter((r) => r.downloader !== d.id && !warned(r).downloaderChanged);
	if (elsewhere.length) {
		for (const r of elsewhere) markWarned(app, r, "downloaderChanged");
		await stopStrategy(app, "downloader_changed", "system");
	}
	const mine = held(app).filter((r) => r.downloader === d.id);
	let live: Transfer[];
	let marked: Transfer[];
	try {
		live = mine.length ? await d.call("list", [{ ids: mine.map((r) => r.hash) }]) : [];
		marked = await d.call("list", [{ mark: MARK_STRATEGY }]);
	} catch {
		return unreachable();
	}
	state.unreachableSince = undefined;
	let trip: StopWhy | undefined;
	for (const r of mine) {
		if (inflight.has(r.hash)) continue;
		// Back under its own downloader: a later change of downloader trips again.
		if (warned(r).downloaderChanged) setWarned(app, r, "downloaderChanged", false);
		const t = live.find((x) => x.id === r.hash);
		if (r.state === "adding") {
			// An add whose end Reelix did not see: a restart, or an answer that never came. The record is compared with the
			// downloader, and nothing is touched that is not proven the strategy's own (§3).
			if (!t) {
				// No such torrent: the record is kept, holding the budget and the slot, until the add can no longer arrive.
				if (now - Date.parse(r.added_at) >= ADD_GRACE_MS) app.db.prepare("DELETE FROM strategy_torrents WHERE downloader = ? AND hash = ? AND state = 'adding'").run(r.downloader, r.hash);
			} else if (!t.marks.includes(MARK_STRATEGY)) {
				// Without the strategy's mark it is the owner's own torrent of the same hash: never held, never touched.
				app.db.prepare("DELETE FROM strategy_torrents WHERE downloader = ? AND hash = ? AND state = 'adding'").run(r.downloader, r.hash);
			} else {
				// The strategy's by its mark: held, its stop wanted and reported, never started.
				app.db.prepare("UPDATE strategy_torrents SET state = 'stopped', stop_wanted = 1, stop_why = COALESCE(stop_why, 'interrupted') WHERE downloader = ? AND hash = ?").run(r.downloader, r.hash);
			}
			continue;
		}
		if (!t) {
			if (r.state !== "missing") {
				// The stop is wanted before the state changes: an unfinished download that comes back is stopped, not left running.
				app.db.prepare("UPDATE strategy_torrents SET state = 'missing', stop_wanted = CASE WHEN done_at IS NULL THEN 1 ELSE stop_wanted END, stop_why = CASE WHEN done_at IS NULL THEN COALESCE(stop_why, 'missing') ELSE stop_why END WHERE downloader = ? AND hash = ?").run(r.downloader, r.hash);
				trip ??= "missing";
			}
			continue;
		}
		if (!inStrategyFolder(app, ourPath(app, d.id, t.folder))) trip ??= "misplaced";
		else if (!t.marks.includes(MARK_STRATEGY)) trip ??= "unmarked";
		// Back in the downloader: an unfinished one counts as downloading until its stop is seen to have taken effect again.
		if (r.state === "missing") app.db.prepare("UPDATE strategy_torrents SET state = ?, stop_confirmed_at = CASE WHEN ? THEN stop_confirmed_at ELSE NULL END WHERE downloader = ? AND hash = ?").run(t.done ? "seeding" : "downloading", t.done ? 1 : 0, r.downloader, r.hash);
		// Running again after its stop was seen (a restart of the downloader, a resume by hand): downloading, and its stop asked again until seen.
		else if (r.stop_wanted && r.stop_confirmed_at && !t.done && !r.done_at && t.state !== "stopped") app.db.prepare("UPDATE strategy_torrents SET state = 'downloading', stop_confirmed_at = NULL WHERE downloader = ? AND hash = ?").run(r.downloader, r.hash);
		observe(app, r, t);
	}
	if (trip) await stopStrategy(app, trip, "system");
	await judgeDownloads(app, d, live);
	await applyAllStops(app);
	// The disk: below what must stay free at the folder, or unmeasurable, while torrents are held.
	if (settings && held(app).length) {
		const free = folderFree(settings.folder);
		if (free === undefined || free < settings.keepFree) await stopStrategy(app, "disk", "system");
	}
	const capped = cappedRows(app, d);
	if (settings?.uploadBps && d.has("setUploadLimit") && capped.some((r) => r.upload_limit !== Math.max(1, Math.floor(settings.uploadBps / capped.length)))) await splitUploadLimit(app, d, settings).catch(() => undefined);
	for (const r of held(app).filter((x) => x.state === "seeding")) {
		// It can no longer reach its hours before the rule's deadline: the owner is warned once (§9).
		const deadline = deadlineOf(r);
		if (deadline && !warned(r).deadline && Date.parse(deadline) - now < (r.required_hours - seededHours(r)) * HOUR) {
			markWarned(app, r, "deadline");
			notice(app, "deadline", { name: r.name, hours: Math.floor(seededHours(r)), required: Math.ceil(r.required_hours), when: deadline.slice(0, 16).replace("T", " ") }, { dedupe: `strategy-deadline:${r.hash}` });
		}
	}
	// Past its hours by two weeks and nothing uploaded in a week: offered for release (§7.2).
	const idle = held(app).filter((r) => releasable(r) && r.done_at && now - Date.parse(r.done_at) - r.required_hours * HOUR > IDLE_PAST_MS && now - Date.parse(r.uploaded_at ?? r.done_at) > IDLE_UPLOAD_MS);
	if (idle.length) offerRelease(app, idle, "idle");
	// A transfer with the mark and no record is not Reelix's to touch: reported once, left alone (§3).
	const known = new Set(app.db.prepare("SELECT hash FROM strategy_torrents").all().map((x) => (x as { hash: string }).hash));
	for (const t of marked.filter((x) => !known.has(x.id) && !inflight.has(x.id))) notice(app, "stranger", { name: t.name, downloader: d.label }, { dedupe: `strategy-stranger:${t.id}` });
}

// ---------------------------------------------------------------- the site's switch

/** The site's switch (§4): switching on is the owner's alone, through the plugin's owner-only operation; switching off is anyone's. */
async function setSite(app: Reelix, actor: string, input: { site: string; enabled: boolean }): Promise<{ site: string; enabled: boolean }> {
	onlyThePlugin(app, actor, "strategy.site");
	if (input.enabled && !callerChain()[0]?.startsWith("owner:")) throw new ReelixError("owner_only", tr(app, "strategy.refused.switchOn"));
	let origin: string;
	try {
		origin = new URL(input.site).origin;
	} catch {
		throw new ReelixError("invalid_input", tr(app, "strategy.refused.site"));
	}
	if (origin !== input.site) throw new ReelixError("invalid_input", tr(app, "strategy.refused.site"));
	const at = nowIso();
	app.db.prepare("INSERT INTO strategy_sites (site, enabled, tripped_json, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT(site) DO UPDATE SET enabled = excluded.enabled, tripped_json = CASE WHEN excluded.enabled = 1 THEN NULL ELSE strategy_sites.tripped_json END, updated_at = excluded.updated_at").run(input.site, input.enabled ? 1 : 0, at);
	if (!input.enabled) {
		withdrawPlans(app, input.site);
		wantStop(app, held(app).filter((r) => r.site === input.site && (r.state === "downloading" || r.state === "adding")), "owner");
		await applyAllStops(app);
	}
	return { site: input.site, enabled: input.enabled };
}

// ---------------------------------------------------------------- operations

const PlanFactsSchema = Type.Object({
	goal: Type.Optional(Type.Object({ kind: Type.Union([Type.Literal("ratio"), Type.Literal("upload")]), target: Type.Number(), from: Type.Optional(Type.Number()) })),
	figures: Type.Optional(Type.Object({ ratio: Type.Optional(Type.Number()), uploaded: Type.Optional(Type.Number()), downloaded: Type.Optional(Type.Number()) })),
	expected_gain: Type.Optional(Type.Object({ low: Type.Number({ minimum: 0 }), high: Type.Number({ minimum: 0 }) })),
});

function statusText(s: StrategyStatus): string {
	if (!s.on) return `The tracker strategy is off: the owner has not set ${s.missing.join(", ")} (Settings → Services → Improving accounts).`;
	const lines = [
		`${s.stopped ? `STOPPED (${s.stopped.why}, ${s.stopped.at.slice(0, 16)}); only the owner resumes it.` : "On."} ${s.torrents.length} torrents, ${humanBytes(s.used)} held, ${humanBytes(s.reserved)} of ${humanBytes(s.limits.budget)} counted; ${s.free === null ? "free space unknown" : `${humanBytes(s.free)} free at the folder`}.`,
		...s.sites.map((x) => `site ${host(x.site)}: ${x.enabled ? "on" : "off"}${x.tripped ? ` (tripped: ${x.tripped.kind})` : ""}`),
		...s.plans.filter((p) => p.state === "open" || p.steps.some((x) => x.state === "approved")).map((p) => `plan ${p.id} (${p.kind}, ${p.state}): ${p.steps.map((x) => `${x.n}. ${x.name} ${humanBytes(x.size)} [${x.state}]`).join("; ")}`),
		...s.torrents.map((t) => `${t.hash.slice(0, 10)} | ${t.state}${t.stop_wanted ? (t.stop_confirmed ? " (stopped)" : " (stop wanted)") : ""} | ${host(t.site)} | ${t.name} | ${humanBytes(t.size)} | ${t.seeded_hours} of ${Math.ceil(t.required_hours)} h | uploaded ${humanBytes(t.uploaded)}${t.free_until ? ` | free until ${t.free_until.slice(0, 16)}` : ""}`),
	];
	return lines.join("\n");
}

defineOperation({
	name: "strategy.status",
	summary: "The tracker strategy: its limits, space used, whether it is stopped, open plans and every torrent it holds",
	effect: "read",
	input: Type.Object({ plan: Type.Optional(Type.String({ description: "also this plan, whatever its age" })) }),
	async run(ctx, i) {
		return strategyStatus(ctx.app, i);
	},
	toText: statusText,
});

defineOperation({
	name: "strategy.offer",
	summary: "Offer a plan of free torrents to seed for a tracker account (the sites plugin only); the owner decides it in the web app",
	effect: "write",
	input: Type.Object({
		site: Type.String(),
		facts: PlanFactsSchema,
		steps: Type.Array(
			Type.Object({
				torrent_id: Type.String(),
				name: Type.String(),
				size: Type.Integer({ minimum: 1 }),
				free_until: Type.String(),
				hnr: Type.Boolean(),
				card_version: Type.Integer({ minimum: 1 }),
				min_seed_hours: Type.Number({ exclusiveMinimum: 0 }),
				within_days: Type.Number({ exclusiveMinimum: 0 }),
				why: Type.String(),
			}),
		),
	}),
	async run(ctx, i) {
		return offerPlan(ctx.app, ctx.actor, i);
	},
	toText: (p: PlanView) => `Plan ${p.id} offered: ${p.steps.length} torrents, ${humanBytes(p.steps.reduce((n, s) => n + s.size, 0))}. The owner decides it in the web app.`,
});

defineOperation({
	name: "strategy.decide",
	summary: "Approve the ticked steps of a tracker strategy plan, or decline it (the owner, in the web app only)",
	effect: "admin",
	input: Type.Object({ id: Type.String(), approve: Type.Boolean(), steps: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: "the step numbers ticked; all when absent" })) }),
	async run(ctx, i) {
		return decidePlan(ctx.app, ctx.actor, i);
	},
	toText: (p: PlanView) => `Plan ${p.id}: ${p.steps.map((s) => `${s.n} ${s.state}${s.outcome ? ` (${s.outcome})` : ""}`).join(", ")}`,
});

defineOperation({
	name: "strategy.take",
	summary: "Use one approved step of a tracker strategy plan (the sites plugin only), with what its page says now",
	effect: "write",
	input: Type.Object({
		step: Type.String(),
		seen: Type.Object({ free: Type.Boolean(), free_until: Type.Optional(Type.String()), size: Type.Optional(Type.Integer({ minimum: 0 })), hnr: Type.Optional(Type.Boolean()), card_version: Type.Optional(Type.Integer()) }),
	}),
	async run(ctx, i) {
		return takeStep(ctx.app, ctx.actor, i, ctx.signal);
	},
	toText: (o: TakeOutput) => (o.already ? `${o.name}: the downloader already has it; nothing about it was changed.` : `Started ${o.name} (${o.hash?.slice(0, 10)}), ${humanBytes(o.size)}.`),
});

defineOperation({
	name: "strategy.record",
	summary: "What the sites plugin read on a tracker for the strategy: torrent pages, its seeding record, a goal reached (the sites plugin only)",
	effect: "write",
	input: Type.Object({
		site: Type.String(),
		pages: Type.Optional(Type.Array(Type.Object({ torrent_id: Type.String(), free: Type.Boolean(), free_until: Type.Optional(Type.String()) }))),
		seeded: Type.Optional(Type.Array(Type.Object({ torrent_id: Type.String(), hours: Type.Number({ minimum: 0 }) }))),
		goal_reached: Type.Optional(Type.Boolean()),
	}),
	async run(ctx, i) {
		return recordReadings(ctx.app, ctx.actor, i);
	},
	toText: (o: { stopped: number; release?: string }) => `Recorded.${o.stopped ? ` ${o.stopped} stopped.` : ""}${o.release ? ` Release plan ${o.release} offered.` : ""}`,
});

defineOperation({
	name: "strategy.site",
	summary: "Switch the tracker strategy on or off for one site (the sites plugin only; switching on only from the owner's own call)",
	effect: "write",
	input: Type.Object({ site: Type.String(), enabled: Type.Boolean() }),
	async run(ctx, i) {
		return setSite(ctx.app, ctx.actor, i);
	},
	toText: (o: { site: string; enabled: boolean }) => `${host(o.site)}: strategy ${o.enabled ? "on" : "off"}.`,
});

defineOperation({
	name: "strategy.remove",
	summary: "Remove torrents the tracker strategy holds, with their files (owner only); early=true for one whose seeding hours are not met",
	effect: "admin",
	input: Type.Object({ hashes: Type.Array(Type.String(), { minItems: 1 }), early: Type.Boolean({ default: false }) }),
	async run(ctx, i) {
		return removeByOwner(ctx.app, i.hashes, i.early);
	},
	toText: (o: Removal[]) => o.map((x) => `${x.name}: ${x.removed ? "removed with its files" : `not removed (${x.why})`}`).join("\n"),
});

defineOperation({
	name: "strategy.stop",
	summary: "The tracker strategy's kill switch: no new plans, open plans withdrawn, the downloading torrent stopped; finished ones keep seeding",
	description: "Anyone may stop it, the assistant too. pause_seeding also pauses finished torrents, which can cause a Hit-and-Run: the owner only, in Settings. With site and trip, the sites plugin's tripwire stops one site.",
	effect: "write",
	input: Type.Object({
		pause_seeding: Type.Optional(Type.Boolean()),
		site: Type.Optional(Type.String({ description: "the tripwire: stop this site only (the sites plugin)" })),
		trip: Type.Optional(Type.Object({ kind: Type.Union([Type.Literal("downloaded"), Type.Literal("warned"), Type.Literal("hnr")]), before: Type.Optional(Type.Number()), after: Type.Optional(Type.Number()) })),
	}),
	async run(ctx, i) {
		if (i.site || i.trip) {
			onlyThePlugin(ctx.app, ctx.actor, "strategy.stop site=");
			if (!i.site || !i.trip) throw new ReelixError("invalid_input", "Give both site and trip.");
			await tripSite(ctx.app, i.site, i.trip);
			return { site: i.site, tripped: i.trip.kind };
		}
		// Pausing finished torrents can break a site's seeding rule: the owner's own call, never a plugin's or the assistant's.
		if (i.pause_seeding && !ctx.actor.startsWith("owner:")) throw new ReelixError("owner_only", tr(ctx.app, "strategy.refused.pauseSeeding"));
		// The page's Stop runs through the plugin's own operation: the owner's when the owner's call set it off.
		const why: StopWhy = ctx.actor.startsWith("owner:") || callerChain()[0]?.startsWith("owner:") ? "owner" : "assistant";
		return stopStrategy(ctx.app, why, ctx.actor, { pauseSeeding: i.pause_seeding });
	},
	toText: (o: any) => (o.site ? `Tripped ${host(o.site)} (${o.tripped}).` : `The tracker strategy is stopped (${o.why}, since ${String(o.at).slice(0, 16)}). Finished torrents keep seeding unless paused; only the owner resumes it.`),
});

defineOperation({
	name: "strategy.resume",
	summary: "Clear the tracker strategy's stop (owner only)",
	effect: "admin",
	input: Type.Object({}),
	async run(ctx) {
		const was = stoppedFlag(ctx.app);
		ctx.app.db.prepare("DELETE FROM kv WHERE k = ?").run(STOP_KEY);
		return { resumed: !!was };
	},
	toText: (o: { resumed: boolean }) => (o.resumed ? "The tracker strategy may make plans again. Stopped downloads stay stopped." : "It was not stopped."),
});

/** For the server's timer: one tick, never throwing. */
export async function runStrategyTick(app: Reelix, state: StrategyTickState): Promise<void> {
	try {
		await strategyTick(app, state);
	} catch (e) {
		app.emit({ type: "notice", level: "warn", text: `tracker strategy: ${errorMessage(e)}` });
	}
}
