import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { Transfer } from "@reelix/plugin";
import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import { json, kvGet, kvSet } from "./db.ts";
import { MARK_STRATEGY, downloader, downloaderOf } from "./downloader.ts";
import { getDownload } from "./downloads.ts";
import { ownerLanguage, tr } from "./i18n.ts";
import { addInbox } from "./inbox.ts";
import { LOCALE_TAGS } from "./messages.ts";
import { ignoredName } from "./organiser.ts";
import { type StandingGate, defineOperation } from "./registry.ts";
import { spendDay } from "./spend.ts";
import { heldHash } from "./strategy.ts";
import { ReelixError, errorMessage, humanBytes, newId, nowIso } from "./util.ts";

/**
 * Standing approvals (docs/standing-approvals.md): the owner's yes in advance to one kind of action by one plugin.
 * The first version covers one operation, `download.remove`, asked for by the plugin through a proposal. Code, not a
 * model, restates a rule and decides whether an action matches; nothing matched is text.
 */
export const STANDING_OPERATION = "download.remove";
const MAX_ACTIVE = 5;
const MAX_PER_DAY = 50;
const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;
const WORDS_LIMIT = 200;
const DAY_MS = 86_400_000;
const RATIO_DECIMALS = 3;

/** What a rule can speak about (§4), each computed from the downloader and the disk when the step runs. */
const FACT_KINDS = { delete_data: "boolean", filed: "boolean", bytes: "number", seeding_days: "number", ratio: "number" } as const;
export type Fact = keyof typeof FACT_KINDS;
const FACTS = Object.keys(FACT_KINDS) as Fact[];
const COMPARISONS = ["=", "≤", "≥"] as const;
type Comparison = (typeof COMPARISONS)[number];
export type Condition = { fact: Fact; is: Comparison; value: boolean | number };
export type RemovalFacts = { delete_data: boolean; bytes: number; seeding_days: number; ratio: number; filed: boolean };

export type RuleState = "draft" | "active" | "paused" | "revoked" | "expired";
/** Why a rule was paused or ended, when it was not the owner's plain choice. */
export type RuleWhy = "owner" | "assistant" | "failures" | "plugin_changed" | "uninstalled" | "declined";

type Row = { id: string; plugin: string; operation: string; where_json: string; per_day: number; bytes_per_day: number; days: number; expires_at: string | null; state: RuleState; words: string; plugin_hash: string | null; why: RuleWhy | null; drafted_by: string; approved_by: string | null; approved_at: string | null; created_at: string };

export type StandingRule = {
	id: string;
	plugin: string;
	operation: string;
	where: Condition[];
	per_day: number;
	bytes_per_day: number;
	days: number;
	/** Set once approved; a draft shows the date it would end if approved now. */
	expires_at: string | null;
	state: RuleState;
	words: string;
	why: RuleWhy | null;
	approved_by: string | null;
	approved_at: string | null;
	created_at: string;
	/** What it allows, in Reelix's words in the owner's language (§5.3). */
	restatement: string;
	today: { count: number; bytes: number };
	total: { count: number; bytes: number };
	last_used_at: string | null;
};

/** A torrent now in the downloader, its facts, and whether the rule would allow removing it (§5.4). */
export type StandingMatch = { hash: string; name: string; facts?: RemovalFacts; refused?: string; allowed: boolean };
/** `unavailable`: the downloader could not be read, so nothing could be judged. */
export type StandingMatches = { torrents: StandingMatch[]; allowed: number; bytes: number; unavailable?: string };

const refuse = (message: string) => new ReelixError("standing_refused", message);

// ---------------------------------------------------------------- facts (§4)

/** Every file Reelix filed from the download still exists, a linked one as a hard link to the torrent's file. */
function filedIntact(app: Reelix, hash: string): boolean {
	const rows = app.db.prepare("SELECT source, dest, linked FROM files WHERE download_hash = ?").all(hash) as { source: string | null; dest: string; linked: number }[];
	if (!rows.length) return false;
	const same = (a: string, b: string) => {
		try {
			const x = lstatSync(a);
			const y = lstatSync(b);
			return x.isFile() && y.isFile() && x.dev === y.dev && x.ino === y.ino;
		} catch {
			return false;
		}
	};
	// The files a disc folder was linked from, as the organiser takes them (`linkTree`).
	const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (ignoredName(e.name) ? [] : e.isDirectory() ? walk(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []));
	for (const f of rows) {
		if (f.linked !== 1) {
			if (!existsSync(f.dest)) return false;
			continue;
		}
		if (!f.source) return false;
		let pairs: (readonly [string, string])[];
		try {
			// A disc is filed as a folder, file by file. What counts is the download's side, which is what a removal
			// deletes: every file there must still have its link in the library, or the torrent holds its last copy.
			pairs = lstatSync(f.source).isDirectory() ? walk(f.source).map((p) => [join(f.dest, relative(f.source!, p)), p] as const) : [[f.dest, f.source] as const];
		} catch {
			return false;
		}
		if (!pairs.length || !pairs.every(([a, b]) => same(a, b))) return false;
	}
	return true;
}

type FactsResult = { facts: RemovalFacts } | { refused: string };

/**
 * The facts of `download.remove` for this input, read now from the downloader and the disk; only the hash and
 * `delete_data` come from the caller. Anything that cannot be read is a refusal: the rule then does not match.
 */
export async function removalFacts(app: Reelix, input: { hash: string; delete_data?: boolean }): Promise<FactsResult> {
	const no = (code: string): FactsResult => ({ refused: tr(app, `standing.refused.${code}`) });
	const hash = String(input.hash ?? "").toLowerCase();
	const row = getDownload(app, hash);
	try {
		const p = downloaderOf(app, row);
		const live = await p.call("get", [hash]);
		// The tracker strategy's torrents have rules of their own and are never a standing approval's (§7).
		if (live?.marks.includes(MARK_STRATEGY) || heldHash(app, hash)) return no("strategy");
		if (!row) return no("unknown");
		if (!live) return no("gone");
		if (live.seedingSeconds === undefined) return no("seeding");
		if (live.ratio === undefined) return no("ratio");
		const files = await p.call("files", [hash]);
		if (!live.hasMetadata || !files.length) return no("metadata");
		return {
			facts: {
				delete_data: input.delete_data === true,
				// The whole torrent, wanted or not: removing it removes every part.
				bytes: files.reduce((n, f) => n + f.size, 0),
				seeding_days: Math.floor(live.seedingSeconds / 86_400),
				ratio: live.ratio,
				filed: row.state === "filed" && filedIntact(app, hash),
			},
		};
	} catch (e) {
		return { refused: tr(app, "standing.refused.unreadable", { error: errorMessage(e) }) };
	}
}

const holds = (where: Condition[], facts: RemovalFacts): boolean =>
	where.every((c) => {
		const v = facts[c.fact];
		if (c.is === "=") return v === c.value;
		return typeof v === "number" && typeof c.value === "number" && (c.is === "≤" ? v <= c.value : v >= c.value);
	});

// ---------------------------------------------------------------- rules

/** A condition as the agent wrote it, checked; `<=` and `>=` are read as `≤` and `≥`. */
function checkWhere(raw: { fact: string; is: string; value: unknown }[]): Condition[] {
	const where: Condition[] = [];
	for (const c of raw) {
		if (!FACTS.includes(c.fact as Fact)) throw refuse(`There is no fact "${c.fact}". A rule can speak only about: ${FACTS.join(", ")}.`);
		const fact = c.fact as Fact;
		const is = (c.is === "<=" ? "≤" : c.is === ">=" ? "≥" : c.is) as Comparison;
		if (!COMPARISONS.includes(is)) throw refuse(`"${c.is}" is not a comparison: use =, ≤ or ≥.`);
		if (FACT_KINDS[fact] === "boolean") {
			if (is !== "=" || typeof c.value !== "boolean") throw refuse(`${fact} is yes or no: write it as ${fact} = true or false.`);
		} else if (typeof c.value !== "number" || !Number.isFinite(c.value) || c.value < 0) throw refuse(`${fact} is a number of at least 0.`);
		// The restatement shows the figure that is enforced (§5.3): one it could not show exactly is not accepted.
		else if (fact === "ratio" ? Math.round(c.value * 10 ** RATIO_DECIMALS) / 10 ** RATIO_DECIMALS !== c.value : !Number.isSafeInteger(c.value)) throw refuse(fact === "ratio" ? `ratio is given with at most ${RATIO_DECIMALS} decimals.` : `${fact} is a whole number${fact === "bytes" ? " of bytes" : " of days"}.`);
		if (where.some((w) => w.fact === fact && w.is === is)) throw refuse(`${fact} ${is} is given twice.`);
		where.push({ fact, is, value: c.value as boolean | number });
	}
	const mode = where.find((c) => c.fact === "delete_data");
	if (!mode) throw refuse("Every rule says whether the torrent's files are deleted: add delete_data = true or false.");
	// What a rule deletes is still in the library through its hard links (§4).
	if (mode.value === true && !where.some((c) => c.fact === "filed" && c.value === true)) throw refuse("A rule that deletes files must also require filed = true: only data that is still in the library may be deleted without asking.");
	return where;
}

function used(app: Reelix, rule: string, day?: string): { count: number; bytes: number; last: string | null } {
	const r = app.db
		.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(u.bytes), 0) AS b, MAX(u.at) AS last FROM standing_uses u JOIN actions a ON a.id = u.action WHERE u.rule = ? AND a.status != 'failed'${day ? " AND u.day = ?" : ""}`)
		.get(...(day ? [rule, day] : [rule])) as { n: number; b: number; last: string | null };
	return { count: r.n, bytes: r.b, last: r.last };
}

function untilDate(app: Reelix, r: Row): string {
	const at = r.expires_at ? new Date(r.expires_at) : new Date(Date.now() + r.days * DAY_MS);
	return new Intl.DateTimeFormat(LOCALE_TAGS[ownerLanguage(app)], { dateStyle: "long" }).format(at);
}

const CMP_KEY: Record<Comparison, string> = { "=": "eq", "≤": "le", "≥": "ge" };

const figure = (app: Reelix, n: number, decimals: number) => n.toLocaleString(LOCALE_TAGS[ownerLanguage(app)], { maximumFractionDigits: decimals });

/**
 * A number of bytes a rule enforces, never rounded: in the largest unit that says it in at most three decimals
 * ("200 GB", "1.5 GB"), else to the byte. `humanBytes` rounds, so it is only for what was used.
 */
function exactBytes(app: Reelix, n: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	for (let i = units.length - 1; i > 0; i--) {
		const unit = 1024 ** i;
		if (n >= unit && (BigInt(n) * 1000n) % BigInt(unit) === 0n) return `${figure(app, n / unit, 3)} ${units[i]}`;
	}
	return `${figure(app, n, 0)} B`;
}

/** The rule in Reelix's words, from fixed sentences in the owner's language: made from what is enforced (§5.3). */
export function restate(app: Reelix, r: Row): string {
	const where = json<Condition[]>(r.where_json, []);
	const deletes = where.some((c) => c.fact === "delete_data" && c.value === true);
	const parts = where.flatMap((c) => {
		if (c.fact === "delete_data") return [];
		if (c.fact === "filed") return [tr(app, c.value ? "standing.say.filed.yes" : "standing.say.filed.no")];
		const key = `standing.say.${c.fact}.${CMP_KEY[c.is]}`;
		if (c.fact === "seeding_days") return [tr(app, key, { count: c.value })];
		if (c.fact === "bytes") return [tr(app, key, { size: exactBytes(app, c.value as number) })];
		return [tr(app, key, { value: figure(app, c.value as number, RATIO_DECIMALS) })];
	});
	const opening = parts.length
		? `${tr(app, deletes ? "standing.say.openData" : "standing.say.openKeep", { plugin: r.plugin })} ${parts.join(tr(app, "standing.say.and"))}${tr(app, "standing.say.stop")}`
		: tr(app, "standing.say.openAny", { plugin: r.plugin });
	return [opening, deletes ? tr(app, "standing.say.extras") : "", tr(app, "standing.say.limits", { count: r.per_day, size: exactBytes(app, r.bytes_per_day) }), tr(app, "standing.say.until", { date: untilDate(app, r) })].filter(Boolean).join(" ");
}

function view(app: Reelix, r: Row): StandingRule {
	const today = used(app, r.id, spendDay());
	const total = used(app, r.id);
	return {
		id: r.id,
		plugin: r.plugin,
		operation: r.operation,
		where: json<Condition[]>(r.where_json, []),
		per_day: r.per_day,
		bytes_per_day: r.bytes_per_day,
		days: r.days,
		expires_at: r.expires_at,
		state: r.state,
		words: r.words,
		why: r.why,
		approved_by: r.approved_by,
		approved_at: r.approved_at,
		created_at: r.created_at,
		restatement: restate(app, r),
		today: { count: today.count, bytes: today.bytes },
		total: { count: total.count, bytes: total.bytes },
		last_used_at: total.last,
	};
}

const getRow = (app: Reelix, id: string) => app.db.prepare("SELECT * FROM standing_approvals WHERE id = ?").get(id) as Row | undefined;

function needRow(app: Reelix, id: string): Row {
	settleRules(app);
	const r = getRow(app, id);
	if (!r) throw new ReelixError("not_found", `There is no standing approval ${id}.`);
	return r;
}

function setState(app: Reelix, id: string, state: RuleState, why: RuleWhy | null): void {
	app.db.prepare("UPDATE standing_approvals SET state = ?, why = ? WHERE id = ?").run(state, why, id);
	app.emit({ type: "standing", id, state });
}

function notice(app: Reelix, r: Row, kind: string, vars: Record<string, unknown> = {}, dedupeKey?: string): void {
	addInbox(app, { kind: "notice", title: tr(app, `standing.notice.${kind}Title`, { words: r.words, ...vars }), body: tr(app, `standing.notice.${kind}Body`, { words: r.words, plugin: r.plugin, restatement: restate(app, r), ...vars }), source: "system", payload: { standing: r.id }, dedupeKey });
}

/**
 * Rules that stop by themselves (§6.3): past their end; the plugin's code is not the code the owner trusted;
 * two uses in a row ended failed or with an unknown outcome.
 */
export function settleRules(app: Reelix): void {
	for (const r of app.db.prepare("SELECT * FROM standing_approvals WHERE state IN ('active', 'paused') AND expires_at <= ?").all(nowIso()) as Row[]) setState(app, r.id, "expired", null);
	for (const r of app.db.prepare("SELECT * FROM standing_approvals WHERE state = 'active'").all() as Row[]) {
		const hash = app.plugins?.codeHash(r.plugin);
		if (hash !== undefined && hash !== r.plugin_hash) {
			setState(app, r.id, "paused", "plugin_changed");
			notice(app, r, "pluginChanged");
			continue;
		}
		const last = app.db.prepare("SELECT a.status FROM standing_uses u JOIN actions a ON a.id = u.action WHERE u.rule = ? ORDER BY u.id DESC LIMIT 2").all(r.id) as { status: string }[];
		if (last.length === 2 && last.every((x) => x.status === "failed" || x.status === "unknown")) {
			setState(app, r.id, "paused", "failures");
			notice(app, r, "failures");
		}
	}
}

/** Every rule, the ones in force first, then drafts, then those that ended. */
export function listStanding(app: Reelix): StandingRule[] {
	settleRules(app);
	const rows = app.db.prepare("SELECT * FROM standing_approvals ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'paused' THEN 1 WHEN 'draft' THEN 2 WHEN 'expired' THEN 3 ELSE 4 END, created_at DESC").all() as Row[];
	return rows.map((r) => view(app, r));
}

export function getStanding(app: Reelix, id: string): StandingRule {
	return view(app, needRow(app, id));
}

/** What the rule would allow among the torrents in the downloader now, with totals (§5.4). */
export async function standingMatches(app: Reelix, id: string): Promise<StandingMatches> {
	const r = needRow(app, id);
	const where = json<Condition[]>(r.where_json, []);
	const deleteData = where.some((c) => c.fact === "delete_data" && c.value === true);
	const torrents: StandingMatch[] = [];
	let all: Transfer[];
	try {
		all = await downloader(app).call("list", [{}]);
	} catch (e) {
		return { torrents, allowed: 0, bytes: 0, unavailable: tr(app, "standing.refused.unreadable", { error: errorMessage(e) }) };
	}
	for (const t of all) {
		const got = await removalFacts(app, { hash: t.id, delete_data: deleteData });
		torrents.push("facts" in got ? { hash: t.id, name: t.name, facts: got.facts, allowed: holds(where, got.facts) } : { hash: t.id, name: t.name, refused: got.refused, allowed: false });
	}
	torrents.sort((a, b) => Number(b.allowed) - Number(a.allowed) || a.name.localeCompare(b.name));
	const allowed = torrents.filter((t) => t.allowed);
	return { torrents, allowed: allowed.length, bytes: allowed.reduce((n, t) => n + (t.facts?.bytes ?? 0), 0) };
}

/** A plugin that may ask for removals through proposals (§3): it runs `download.remove` and makes proposals. */
function checkPlugin(app: Reelix, plugin: string): void {
	if (!app.plugins) throw new ReelixError("needs_server", "Standing approvals are made while the Reelix server runs its plugins.");
	const p = app.plugins.list().find((x) => x.id === plugin);
	if (!p) throw refuse(`There is no plugin "${plugin}". A standing approval is for one plugin, named by its id.`);
	if (!p.runs.includes(STANDING_OPERATION)) throw refuse(`${plugin} does not ask to run ${STANDING_OPERATION} (reelix.uses.runs), so a standing approval would allow it nothing.`);
}

export type DraftInput = { plugin: string; where: { fact: string; is: string; value: unknown }[]; per_day: number; bytes_per_day: number; days?: number; words: string };

/** A draft allows nothing; only the owner's approval makes it active (§5). */
export function draftStanding(app: Reelix, d: DraftInput, by: string): StandingRule {
	checkPlugin(app, d.plugin);
	const where = checkWhere(d.where);
	if (!Number.isInteger(d.per_day) || d.per_day < 1 || d.per_day > MAX_PER_DAY) throw refuse(`per_day is 1 to ${MAX_PER_DAY}.`);
	if (!Number.isSafeInteger(d.bytes_per_day) || d.bytes_per_day < 1) throw refuse("bytes_per_day is a number of bytes, at least 1.");
	const days = d.days ?? DEFAULT_DAYS;
	if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw refuse(`days is 1 to ${MAX_DAYS}.`);
	const words = d.words.replace(/\s+/g, " ").trim();
	if (!words || words.length > WORDS_LIMIT) throw refuse(`words is the owner's sentence, 1 to ${WORDS_LIMIT} characters.`);
	const id = newId("sa_");
	app.db
		.prepare("INSERT INTO standing_approvals (id, plugin, operation, where_json, per_day, bytes_per_day, days, state, words, drafted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)")
		.run(id, d.plugin, STANDING_OPERATION, JSON.stringify(where), d.per_day, d.bytes_per_day, days, app.redact(words), by, nowIso());
	return view(app, getRow(app, id)!);
}

const activeCount = (app: Reelix) => (app.db.prepare("SELECT COUNT(*) AS n FROM standing_approvals WHERE state = 'active'").get() as { n: number }).n;

/** Only an answer from the owner makes a rule active; one notice keeps a record outside the conversation (§5). */
export function approveStanding(app: Reelix, id: string, by: string): StandingRule {
	if (!by.startsWith("owner:")) throw new ReelixError("owner_only", "Only the owner can approve a standing approval.");
	const r = needRow(app, id);
	if (r.state !== "draft") throw new ReelixError("not_draft", `This standing approval is ${r.state}; only a draft can be approved. To allow something else, approve a new one.`);
	checkPlugin(app, r.plugin);
	if (activeCount(app) >= MAX_ACTIVE) throw refuse(`At most ${MAX_ACTIVE} standing approvals are active; revoke one first.`);
	// The yes is for the code that runs now (§6.3): a plugin with none loaded has nothing to trust.
	const hash = app.plugins!.codeHash(r.plugin);
	if (hash === undefined) throw refuse(`${r.plugin} is not running, so there is no code for a standing approval to trust; switch the plugin on first.`);
	const now = Date.now();
	app.db
		.prepare("UPDATE standing_approvals SET state = 'active', why = NULL, approved_by = ?, approved_at = ?, expires_at = ?, plugin_hash = ? WHERE id = ? AND state = 'draft'")
		.run(by, new Date(now).toISOString(), new Date(now + r.days * DAY_MS).toISOString(), hash, id);
	const approved = getRow(app, id)!;
	notice(app, approved, "approved");
	app.emit({ type: "standing", id, state: "active" });
	return view(app, approved);
}

/** Pausing only narrows, so the assistant may pull the brake too (§8.1). */
export function pauseStanding(app: Reelix, id: string, by: string): StandingRule {
	const r = needRow(app, id);
	if (r.state !== "active") throw new ReelixError("not_active", `This standing approval is ${r.state}, not active.`);
	setState(app, id, "paused", by.startsWith("owner:") ? "owner" : "assistant");
	return view(app, getRow(app, id)!);
}

/** The owner's: a rule paused because its plugin changed trusts the code that runs now. */
export function resumeStanding(app: Reelix, id: string): StandingRule {
	const r = needRow(app, id);
	if (r.state !== "paused") throw new ReelixError("not_paused", `This standing approval is ${r.state}, not paused.`);
	if (activeCount(app) >= MAX_ACTIVE) throw refuse(`At most ${MAX_ACTIVE} standing approvals are active; revoke one first.`);
	const hash = app.plugins?.codeHash(r.plugin);
	app.db.prepare("UPDATE standing_approvals SET state = 'active', why = NULL, plugin_hash = ? WHERE id = ?").run(hash === undefined ? r.plugin_hash : hash, id);
	app.emit({ type: "standing", id, state: "active" });
	return view(app, getRow(app, id)!);
}

/** For good. Revoking a draft declines it. */
export function revokeStanding(app: Reelix, id: string): StandingRule {
	const r = needRow(app, id);
	if (r.state === "revoked") return view(app, r);
	setState(app, id, "revoked", r.state === "draft" ? "declined" : null);
	return view(app, getRow(app, id)!);
}

/** The plugin was uninstalled: its rules end (§6.3). */
export function revokePluginRules(app: Reelix, plugin: string): void {
	for (const r of app.db.prepare("SELECT id FROM standing_approvals WHERE plugin = ? AND state IN ('draft', 'active', 'paused')").all(plugin) as { id: string }[]) setState(app, r.id, "revoked", "uninstalled");
}

// ---------------------------------------------------------------- using a rule (§6)

/** Removals under a rule run one after another; the facts are read inside (§6.2). */
const queues = new WeakMap<Reelix, Promise<void>>();
async function removalLock(app: Reelix): Promise<() => void> {
	const before = queues.get(app) ?? Promise.resolve();
	let open!: () => void;
	const mine = new Promise<void>((r) => (open = r));
	queues.set(app, before.then(() => mine));
	await before;
	let done = false;
	return () => {
		if (done) return;
		done = true;
		open();
	};
}

/**
 * Whether what set off a plugin's proposal is the plugin itself or the owner: never the agent, a job, a chat channel
 * or an outside agent's session (`mcp:<client>`), even when they run the plugin's own operation (§7). The chain is the
 * host's word (`callerChain`): where it is empty or unattributed, nobody is known to stand behind the proposal, and
 * no rule covers it.
 */
export const originMayUse = (plugin: string, chain: readonly string[]): boolean => chain.length > 0 && chain.every((a) => a.startsWith("owner:") || a === `plugin:${plugin}`);

/** The plugin has a rule in force for the operation: worth trying the gate. */
export function hasActiveRule(app: Reelix, plugin: string, operation: string): boolean {
	settleRules(app);
	return !!app.db.prepare("SELECT 1 FROM standing_approvals WHERE plugin = ? AND operation = ? AND state = 'active' LIMIT 1").get(plugin, operation);
}

/**
 * The check in `runRegistered` for a step of a plugin's proposal: under the removal lock, read the facts, then find an
 * active rule of that plugin, approved for the code that runs, whose every condition holds and whose day has room, and
 * charge the use before the downloader is called. A use whose ledger row is pending or unknown keeps counting; only a
 * failed one is given back.
 */
export function standingGate(app: Reelix): StandingGate {
	return async (actionId, operation, actor, input) => {
		if (operation !== STANDING_OPERATION || !actor.startsWith("plugin:")) return undefined;
		const plugin = actor.slice("plugin:".length);
		const release = await removalLock(app);
		let granted = false;
		try {
			if (!hasActiveRule(app, plugin, operation)) return undefined;
			const got = await removalFacts(app, input as { hash: string; delete_data?: boolean });
			if (!("facts" in got)) return undefined;
			// Reading the downloader took time, in which a rule may have been revoked, paused or ended and the plugin's
			// code replaced: the rules are read now, and nothing is awaited between this and the charge.
			settleRules(app);
			const code = app.plugins?.codeHash(plugin);
			if (code === undefined) return undefined;
			const rules = app.db.prepare("SELECT * FROM standing_approvals WHERE plugin = ? AND operation = ? AND state = 'active' AND expires_at > ? AND plugin_hash = ? ORDER BY approved_at").all(plugin, operation, nowIso(), code) as Row[];
			const day = spendDay();
			for (const r of rules.filter((x) => holds(json<Condition[]>(x.where_json, []), got.facts))) {
				const today = used(app, r.id, day);
				if (today.count + 1 > r.per_day || today.bytes + got.facts.bytes > r.bytes_per_day) {
					// One notice a day says a limit was reached; the step goes to the proposal's card.
					const key = `standing.limit.${r.id}`;
					if (kvGet(app.db, key) !== day) {
						kvSet(app.db, key, day);
						notice(app, r, "limit", { max: r.per_day, size: exactBytes(app, r.bytes_per_day) });
					}
					continue;
				}
				const first = !used(app, r.id).count;
				app.db.prepare("INSERT INTO standing_uses (rule, action, at, day, facts_json, bytes) VALUES (?, ?, ?, ?, ?, ?)").run(r.id, actionId, nowIso(), day, JSON.stringify(got.facts), got.facts.bytes);
				if (first) notice(app, r, "firstUse");
				granted = true;
				return {
					release() {
						release();
						settleRules(app);
					},
				};
			}
			return undefined;
		} finally {
			if (!granted) release();
		}
	};
}

/** The rule each step of a proposal ran under, by its index (§6.4: Activity and the card show its name). */
export function proposalStanding(app: Reelix, proposal: string): Map<number, { id: string; words: string }> {
	const rows = app.db
		.prepare("SELECT a.request_id, s.id, s.words FROM standing_uses u JOIN actions a ON a.id = u.action JOIN standing_approvals s ON s.id = u.rule WHERE a.request_id LIKE ?")
		.all(`proposal:${proposal}:%`) as { request_id: string; id: string; words: string }[];
	return new Map(rows.map((r) => [Number(r.request_id.slice(r.request_id.lastIndexOf(":") + 1)), { id: r.id, words: r.words }]));
}

/** The morning summary's line (§6.4): what each rule removed since `since`, or nothing when none was used. */
export function standingSummaryLine(app: Reelix, since: string): string | undefined {
	const rows = app.db
		.prepare("SELECT s.words, COUNT(*) AS n, SUM(u.bytes) AS b FROM standing_uses u JOIN actions a ON a.id = u.action JOIN standing_approvals s ON s.id = u.rule WHERE u.at > ? AND a.status = 'succeeded' GROUP BY s.id ORDER BY s.words")
		.all(since) as { words: string; n: number; b: number }[];
	if (!rows.length) return undefined;
	return tr(app, "standing.nightly", { rules: rows.map((r) => tr(app, "standing.nightlyRule", { words: r.words, count: r.n, size: humanBytes(r.b) })).join("; ") });
}

// ---------------------------------------------------------------- operations (§8.1)

/** A plugin can run none of them: `uses.runs` never accepts a `standing.*` name, and this holds whatever else lets one through. */
function notPlugin(actor: string): void {
	if (actor.startsWith("plugin:")) throw new ReelixError("owner_only", "A plugin cannot see or change standing approvals.");
}

const Condition = Type.Object({
	fact: Type.Union(FACTS.map((f) => Type.Literal(f))),
	is: Type.Union(["=", "≤", "≥", "<=", ">="].map((c) => Type.Literal(c))),
	value: Type.Union([Type.Boolean(), Type.Number()]),
});

const ruleLine = (r: StandingRule) => `${r.id} | ${r.state}${r.why ? ` (${r.why})` : ""} | ${r.plugin} | "${r.words}" | today ${r.today.count}/${r.per_day}, ${humanBytes(r.today.bytes)}/${humanBytes(r.bytes_per_day)} | total ${r.total.count}\n  ${r.restatement}`;

const matchesText = (m: StandingMatches) =>
	[
		m.unavailable ? `What it would allow today is not known: ${m.unavailable}` : "",
		m.allowed ? `Today it would allow ${m.allowed} torrents, ${humanBytes(m.bytes)}:` : "Today it would allow nothing among the torrents in the downloader.",
		...m.torrents.filter((t) => t.allowed).map((t) => `- ${t.name} (${humanBytes(t.facts!.bytes)}, seeded ${t.facts!.seeding_days} days)`),
	]
		.filter(Boolean)
		.join("\n");

defineOperation({
	name: "standing.draft",
	summary: "Draft a standing approval: the owner's yes in advance for a plugin's proposals to remove torrents that match exact facts, within daily limits. Allows nothing until the owner approves it",
	description:
		"Only for download.remove asked for by a plugin through its proposals (e.g. finished-cleanup). Facts: delete_data (yes/no, always required), filed (yes/no: everything Reelix filed from the torrent is still in the library; required when delete_data is yes), seeding_days, ratio, bytes (numbers, with =, ≤ or ≥). When the owner's words have no fact behind them, say a standing approval cannot express that. Reelix restates the rule in its own words and shows what it would allow today; the owner approves it on the card or in Settings → Standing approvals.",
	effect: "write",
	tool: "standing_draft",
	input: Type.Object({
		plugin: Type.String({ description: "the plugin's id, e.g. finished-cleanup" }),
		where: Type.Array(Condition, { minItems: 1, maxItems: 8, description: "conditions that must all hold, e.g. { fact: seeding_days, is: ≥, value: 14 }" }),
		per_day: Type.Integer({ minimum: 1, maximum: MAX_PER_DAY, description: "the most torrents a day" }),
		bytes_per_day: Type.Integer({ minimum: 1, description: "the most bytes of torrents removed a day, e.g. 200 GB = 214748364800" }),
		days: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_DAYS, description: `how long it lasts once approved; default ${DEFAULT_DAYS}` })),
		words: Type.String({ description: "the owner's own sentence, kept as its name" }),
	}),
	async run(ctx, i) {
		notPlugin(ctx.actor);
		const rule = draftStanding(ctx.app, i, ctx.actor);
		return { rule, matches: await standingMatches(ctx.app, rule.id) };
	},
	toText: (o: { rule: StandingRule; matches: StandingMatches }) =>
		`Drafted ${o.rule.id}; it allows nothing until the owner approves it (the card in this conversation, a channel that may approve, or Settings → Standing approvals).\nReelix's restatement: ${o.rule.restatement}\n${matchesText(o.matches)}`,
});

defineOperation({
	name: "standing.show",
	summary: "One standing approval: Reelix's restatement, its uses, and what it would allow among the torrents now in the downloader",
	effect: "read",
	input: Type.Object({ id: Type.String() }),
	positional: ["id"],
	async run(ctx, i) {
		notPlugin(ctx.actor);
		return { rule: getStanding(ctx.app, i.id), matches: await standingMatches(ctx.app, i.id) };
	},
	toText: (o: { rule: StandingRule; matches: StandingMatches }) => `${ruleLine(o.rule)}\n${matchesText(o.matches)}`,
});

defineOperation({
	name: "standing.list",
	summary: "Standing approvals: each rule in Reelix's words, its state, and its uses today and in total",
	effect: "read",
	tool: "standing_list",
	input: Type.Object({}),
	async run(ctx) {
		notPlugin(ctx.actor);
		return listStanding(ctx.app);
	},
	toText: (o: StandingRule[]) => o.map(ruleLine).join("\n") || "No standing approvals.",
});

defineOperation({
	name: "standing.approve",
	summary: "Make a drafted standing approval active (owner only)",
	effect: "admin",
	input: Type.Object({ id: Type.String() }),
	positional: ["id"],
	async run(ctx, i) {
		return approveStanding(ctx.app, i.id, ctx.actor);
	},
	toText: (o: StandingRule) => `Approved ${o.id}: ${o.restatement}`,
});

defineOperation({
	name: "standing.pause",
	summary: "Pause a standing approval at once; only the owner can resume it",
	effect: "write",
	input: Type.Object({ id: Type.String() }),
	positional: ["id"],
	async run(ctx, i) {
		notPlugin(ctx.actor);
		return pauseStanding(ctx.app, i.id, ctx.actor);
	},
	toText: (o: StandingRule) => `Paused ${o.id} ("${o.words}").`,
});

defineOperation({
	name: "standing.resume",
	summary: "Resume a paused standing approval (owner only)",
	effect: "admin",
	input: Type.Object({ id: Type.String() }),
	positional: ["id"],
	async run(ctx, i) {
		return resumeStanding(ctx.app, i.id);
	},
	toText: (o: StandingRule) => `Resumed ${o.id} ("${o.words}").`,
});

defineOperation({
	name: "standing.revoke",
	summary: "End a standing approval for good, or decline a draft (owner only)",
	effect: "admin",
	input: Type.Object({ id: Type.String() }),
	positional: ["id"],
	async run(ctx, i) {
		return revokeStanding(ctx.app, i.id);
	},
	toText: (o: StandingRule) => `Revoked ${o.id} ("${o.words}").`,
});
