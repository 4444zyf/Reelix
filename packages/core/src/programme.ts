import { existsSync } from "node:fs";
import { basename } from "node:path";
import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import { type Language, WEEKDAYS, type Weekday } from "./config.ts";
import { shownSince } from "./curator.ts";
import { json } from "./db.ts";
import { downloaderFreeSpace } from "./downloader.ts";
import { freeSpace } from "./downloads.ts";
import { LANGUAGE_NAMES, ownerLanguage, translate } from "./i18n.ts";
import { LOCALE_TAGS } from "./messages.ts";
import { listFilesRecursive } from "./organiser.ts";
import { markOutside } from "./outside.ts";
import { defineOperation } from "./registry.ts";
import { type Suggestions, type WatchHistory, libraryTitleIds, ownerPreferences } from "./trends.ts";
import { ReelixError, humanBytes, nowIso } from "./util.ts";

/*
 * The weekly programme (docs/weekly-programme.md): once a week a short page of what arrived, what airs next
 * week, one pick, what leaves the trash and the house. Code gathers and draws every fact; one model call adds
 * a headline, a lead and the pick's why, checked here, and the issue is complete without them. The job and
 * the model call are the server's (packages/server/src/programme.ts).
 */

const PROGRAMMES_KEPT = 26;
const ARRIVED_MAX = 30;
const CANDIDATES_MAX = 8;
/** A pick is not repeated within this many issues. */
const PICKS_REMEMBERED = 8;
const DIGEST_LINES = 8;
const NOTES_MAX = 4000;
const PROSE_LIMITS = { headline: 80, lead: 600, why: 500 } as const;

// ------------------------------------------------------------------ the key and the window (§3.1)

type ProgrammeSchedule = { day: Weekday; at: string };

/** The programme's day and time, or undefined when it is off. */
export function programmeSchedule(app: Reelix): ProgrammeSchedule | undefined {
	const { programme_day: day, programme_at: at } = app.config.schedule;
	return day === "off" ? undefined : { day, at };
}

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The programme time on a key's date, in the server's time. */
function programmeTime(key: string, at: string): Date {
	const [y, m, d] = key.split("-").map(Number) as [number, number, number];
	const [h, min] = at.split(":").map(Number) as [number, number];
	return new Date(y, m - 1, d, h, min, 0, 0);
}

/** An issue's key: the date of the most recent programme day whose programme time is at or before `now`. */
export function programmeKey(s: ProgrammeSchedule, now = new Date()): string {
	const [h, m] = s.at.split(":").map(Number) as [number, number];
	const t = new Date(now);
	t.setHours(h, m, 0, 0);
	t.setDate(t.getDate() - ((t.getDay() - WEEKDAYS.indexOf(s.day) + 7) % 7));
	if (t > now) t.setDate(t.getDate() - 7);
	return localDate(t);
}

/** Whole days from one key to another. */
export function daysBetween(from: string, to: string): number {
	const utc = (k: string) => Date.UTC(...(k.split("-").map(Number) as [number, number, number]).map((v, i) => (i === 1 ? v - 1 : v)) as [number, number, number]);
	return Math.round((utc(to) - utc(from)) / 86_400_000);
}

const plusDays = (key: string, days: number) => {
	const d = programmeTime(key, "12:00");
	d.setDate(d.getDate() + days);
	return localDate(d);
};

/** The issue's week: the seven days ending at the programme time on its date; next week: the seven days after. */
export function programmeWindow(key: string, at: string): { week: { from: string; to: string }; next: { from: string; to: string } } {
	const end = programmeTime(key, at);
	const from = programmeTime(plusDays(key, -7), at);
	const to = programmeTime(plusDays(key, 7), at);
	return { week: { from: from.toISOString(), to: end.toISOString() }, next: { from: end.toISOString(), to: to.toISOString() } };
}

// ------------------------------------------------------------------ the facts (§3.2)

type ArrivedTitle = { id?: string; name: string; year?: number; kind?: "movie" | "tv"; poster_path?: string; episodes: { season: number; episode: number }[] };
type AiringEpisode = { title_id: string; name: string; season: number; episode: number; air_date: string };
type LeavingEntry = { id: number; title_id?: string; name: string; file: string; bytes: number; expires_at: string };
export type ProgrammePick = { id: string; name: string; year?: number; kind: "movie" | "tv"; poster_path?: string; overview?: string; reason: string };
/** `collection`: findings the collection curator showed since the previous issue (§3.4); absent in issues made before it. */
type ProgrammeHouse = { free?: number; free_change?: number; downloaded: number; trash_bytes: number; waiting: number; trackers?: number; collection?: number };

export type ProgrammeFacts = {
	week: { from: string; to: string };
	next: { from: string; to: string };
	/** Nothing arrived, nothing airs next week, nothing leaves the trash (§3.5). */
	quiet: boolean;
	arrived: ArrivedTitle[];
	/** Titles that arrived beyond the first 30. */
	arrived_more: number;
	airing: AiringEpisode[];
	leaving: LeavingEntry[];
	house: ProgrammeHouse;
	/** One for you: the candidate chosen, with the reason "For you" wrote for it. */
	pick?: ProgrammePick;
};

/** The model's words after the checks: each field with title ids in braces, and the names of the ids it used. */
export type ProgrammeProse = { headline?: string; lead?: string; why?: string; names: Record<string, string> };

export type Programme = { id: string; number: number; made_at: string; language: Language; facts: ProgrammeFacts; prose: ProgrammeProse | null; model: string | null; inbox_id: string | null; remade: boolean };

/** The bytes of a file or a folder in the trash. */
function pathBytes(p: string): number {
	try {
		return existsSync(p) ? listFilesRecursive(p).reduce((n, f) => n + f.size, 0) : 0;
	} catch {
		return 0;
	}
}

type FiledRow = { hash: string; name: string; size: number | null; title_id: string | null; title_name: string | null; year: number | null; kind: "movie" | "tv" | null; poster_path: string | null };

function arrivedIn(app: Reelix, week: { from: string; to: string }): { titles: ArrivedTitle[]; downloaded: number } {
	const rows = app.db
		.prepare("SELECT d.hash, d.name, d.size, d.title_id, t.name AS title_name, t.year, t.kind, t.poster_path FROM downloads d LEFT JOIN titles t ON t.id = d.title_id WHERE d.filed_at >= ? AND d.filed_at < ? ORDER BY d.filed_at")
		.all(week.from, week.to) as FiledRow[];
	const episodesOf = app.db.prepare("SELECT DISTINCT fe.season, fe.episode FROM files f JOIN file_episodes fe ON fe.file_id = f.id WHERE f.download_hash = ?");
	const byKey = new Map<string, ArrivedTitle>();
	for (const r of rows) {
		// A download with no title is listed by its name.
		const key = r.title_id && r.title_name ? r.title_id : `download:${r.hash}`;
		const t = byKey.get(key) ?? (r.title_id && r.title_name ? { id: r.title_id, name: r.title_name, year: r.year ?? undefined, kind: r.kind ?? undefined, poster_path: r.poster_path ?? undefined, episodes: [] } : { name: r.name, episodes: [] });
		for (const e of episodesOf.all(r.hash) as { season: number; episode: number }[]) if (!t.episodes.some((x) => x.season === e.season && x.episode === e.episode)) t.episodes.push(e);
		byKey.set(key, t);
	}
	for (const t of byKey.values()) t.episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
	return { titles: [...byKey.values()], downloaded: rows.reduce((n, r) => n + (r.size ?? 0), 0) };
}

function airingIn(app: Reelix, key: string): AiringEpisode[] {
	return app.db
		.prepare(
			`SELECT DISTINCT t.id AS title_id, t.name, fe.season, fe.episode, fe.air_date FROM follow_episodes fe JOIN follows f ON f.id = fe.follow_id JOIN titles t ON t.id = f.title_id
			 WHERE f.active = 1 AND fe.air_date >= ? AND fe.air_date < ? ORDER BY fe.air_date, t.name, fe.season, fe.episode`,
		)
		.all(key, plusDays(key, 7)) as AiringEpisode[];
}

type TrashRow = { id: number; title_id: string | null; name: string | null; dest: string; trash_path: string; expires_at: string | null };

const trashRows = (app: Reelix) => app.db.prepare("SELECT r.id, r.title_id, t.name, r.dest, r.trash_path, r.expires_at FROM removed r LEFT JOIN titles t ON t.id = r.title_id WHERE r.trash_path IS NOT NULL AND r.restored_at IS NULL ORDER BY r.expires_at").all() as TrashRow[];

/** The count the `sites` plugin keeps on its screen, when the plugin is on (§3.2: no plugin contract). */
function trackerCount(app: Reelix): number | undefined {
	const sites = app.plugins?.list().find((p) => p.id === "sites" && p.state === "active");
	return sites ? (sites.screen?.badge ?? 0) : undefined;
}

/** Gather an issue's facts for its key. */
export async function gatherFacts(app: Reelix, key: string, at: string): Promise<ProgrammeFacts> {
	const { week, next } = programmeWindow(key, at);
	const arrived = arrivedIn(app, week);
	const airing = airingIn(app, key);
	const trash = trashRows(app).map((r) => ({ ...r, bytes: pathBytes(r.trash_path) }));
	const leaving = trash
		.filter((r) => r.expires_at && r.expires_at >= next.from && r.expires_at < next.to)
		.map((r) => ({ id: r.id, title_id: r.title_id ?? undefined, name: r.name ?? basename(r.dest), file: basename(r.dest), bytes: r.bytes, expires_at: r.expires_at! }));
	const free = freeSpace(app) ?? (await downloaderFreeSpace(app));
	const previous = previousIssue(app, key);
	const before = previous?.facts.house.free;
	const waiting = (app.db.prepare("SELECT COUNT(*) n FROM inbox WHERE status = 'open' AND kind != 'notice' AND kind != 'summary'").get() as { n: number }).n;
	return {
		week,
		next,
		quiet: !arrived.titles.length && !airing.length && !leaving.length,
		arrived: arrived.titles.slice(0, ARRIVED_MAX),
		arrived_more: Math.max(0, arrived.titles.length - ARRIVED_MAX),
		airing,
		leaving,
		house: {
			free,
			free_change: free !== undefined && before !== undefined ? free - before : undefined,
			downloaded: arrived.downloaded,
			trash_bytes: trash.reduce((n, r) => n + r.bytes, 0),
			waiting,
			trackers: trackerCount(app),
			collection: shownSince(app, previous?.made_at ?? week.from),
		},
	};
}

/**
 * One for you: the kept "For you" list, less what is now in the library, what was watched, and the picks of the
 * eight issues before this key. At most eight.
 */
export function programmeCandidates(app: Reelix, key: string, s: Suggestions | undefined, history: WatchHistory | undefined): ProgrammePick[] {
	if (s?.state !== "ok") return [];
	const have = libraryTitleIds(app);
	const watched = new Set((history?.titles ?? []).filter((w) => w.watched && w.tmdb_id).map((w) => `${w.kind}:${w.tmdb_id}`));
	const picked = new Set(
		(app.db.prepare("SELECT facts_json FROM programmes WHERE id != ? ORDER BY id DESC LIMIT ?").all(key, PICKS_REMEMBERED) as { facts_json: string }[]).map((r) => json<ProgrammeFacts | undefined>(r.facts_json, undefined)?.pick?.id),
	);
	return s.items
		.filter((i) => !have.has(i.id) && !watched.has(i.id) && !picked.has(i.id))
		.slice(0, CANDIDATES_MAX)
		.map((i) => ({ id: i.id, name: i.name, year: i.year, kind: i.kind, poster_path: i.poster_path ?? undefined, overview: i.overview, reason: i.reason }));
}

// ------------------------------------------------------------------ the commentary (§3.3)

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** What the model is given, and nothing else: the notes, the titles by id and name, the shows' weekdays, the candidates. */
export function programmePrompt(app: Reelix, facts: ProgrammeFacts, candidates: ProgrammePick[]): { system: string; user: string } {
	const lang = LANGUAGE_NAMES[ownerLanguage(app)];
	const arrived = facts.arrived.filter((t) => t.id).map((t) => `${t.id} | ${t.name} | ${t.year ?? "?"} | ${t.kind === "tv" ? "show" : "film"}`);
	const shows = new Map<string, { name: string; days: Set<string> }>();
	for (const e of facts.airing) {
		const s = shows.get(e.title_id) ?? { name: e.name, days: new Set<string>() };
		s.days.add(WEEKDAY_NAMES[programmeTime(e.air_date, "12:00").getDay()]!);
		shows.set(e.title_id, s);
	}
	const airing = [...shows].map(([id, s]) => `${id} | ${s.name} | ${[...s.days].join(", ")}`);
	const cands = candidates.map((c) => `${c.id} | ${c.name} | ${c.year ?? "?"} | ${c.overview ?? ""} | ${c.reason}`);
	const system = [
		"You write the commentary of a weekly magazine page about one person's home media library. Code writes every fact on the page (what arrived, which episode, when, how big); you write only three short texts around them.",
		`Write in ${lang}. Plain text: no Markdown, no HTML, no lists.`,
		"Name a title only as its id in braces, exactly as given, for example {movie:872585}; code puts in the name. Never write a title's name yourself and never use an id you were not given.",
		"Write no digits at all outside those braces: no years, counts, dates, sizes or episode numbers. Figures belong to the code-written lines.",
		"Do not state facts you were not given (awards, cast, seasons, reviews). Be warm and brief; no hype.",
		`Answer with JSON only: {"headline":"…","lead":"…","pick":{"id":"…","why":"…"}}. headline: the issue's title, at most ${PROSE_LIMITS.headline} characters. lead: the week in two or three sentences, at most ${PROSE_LIMITS.lead} characters. pick.id: one id from the candidates, the one this person will most likely love. pick.why: why it suits them, at most ${PROSE_LIMITS.why} characters, linked to their notes or what arrived.`,
	].join("\n");
	const user = [
		`Their notes:\n${ownerPreferences(app).slice(0, NOTES_MAX) || "(none yet)"}`,
		`Arrived this week (id | name | year | kind):\n${arrived.length ? markOutside("the library's titles", arrived.join("\n")) : "(nothing with a title)"}`,
		`Airing next week (id | name | weekdays):\n${airing.length ? markOutside("the followed shows", airing.join("\n")) : "(nothing)"}`,
		`Candidates for the pick (id | name | year | overview | why "For you" suggested it):\n${cands.length ? markOutside("TMDB and the For you list", cands.join("\n")) : "(none: leave pick out)"}`,
	].join("\n\n");
	return { system, user };
}

const REF = /\{([a-z]+:[^{}\s]+)\}/g;

/** Title ids in braces become names. */
function renderProse(text: string, names: Record<string, string>): string {
	return text.replace(REF, (_, id: string) => names[id] ?? id);
}

/**
 * One field after the checks (§3.3), or undefined when it fails one: only ids it was given, in braces; no digit
 * outside them; within its length once the names are in.
 */
function checkField(value: unknown, max: number, given: Map<string, string>, used: Record<string, string>): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	const ids = [...text.matchAll(REF)].map((m) => m[1]!);
	if (ids.some((id) => !given.has(id))) return undefined;
	const bare = text.replace(REF, "");
	if (/[{}]/.test(bare) || /\p{Nd}/u.test(bare)) return undefined;
	const names = Object.fromEntries(ids.map((id) => [id, given.get(id)!]));
	if (renderProse(text, names).length > max) return undefined;
	Object.assign(used, names);
	return text;
}

/**
 * The model's answer after the checks: each field kept or dropped, and the pick: a candidate id it was given,
 * else the first candidate with "For you"'s reason. Throws when the answer is not JSON.
 */
export function checkProse(text: string, facts: ProgrammeFacts, candidates: ProgrammePick[]): { prose: ProgrammeProse; pick?: ProgrammePick } {
	const m = /\{[\s\S]*\}/.exec(text);
	if (!m) throw new Error("the model did not answer with JSON");
	const answer = JSON.parse(m[0]) as { headline?: unknown; lead?: unknown; pick?: { id?: unknown; why?: unknown } };
	const given = new Map<string, string>([...facts.arrived.filter((t) => t.id).map((t) => [t.id!, t.name] as const), ...facts.airing.map((e) => [e.title_id, e.name] as const), ...candidates.map((c) => [c.id, c.name] as const)]);
	const names: Record<string, string> = {};
	const prose: ProgrammeProse = { headline: checkField(answer.headline, PROSE_LIMITS.headline, given, names), lead: checkField(answer.lead, PROSE_LIMITS.lead, given, names), names };
	const chosen = candidates.find((c) => c.id === String(answer.pick?.id ?? "").trim());
	if (chosen) prose.why = checkField(answer.pick?.why, PROSE_LIMITS.why, given, names);
	return { prose, pick: chosen ?? candidates[0] };
}

// ------------------------------------------------------------------ the table (§4.1)

type ProgrammeRow = { id: string; number: number; made_at: string; language: Language; facts_json: string; prose_json: string | null; model: string | null; inbox_id: string | null; remade: number };

/** One issue; the latest without an id. */
export function getProgramme(app: Reelix, id?: string): Programme | undefined {
	const r = (id ? app.db.prepare("SELECT * FROM programmes WHERE id = ?").get(id) : app.db.prepare("SELECT * FROM programmes ORDER BY id DESC LIMIT 1").get()) as ProgrammeRow | undefined;
	if (!r) return undefined;
	return { id: r.id, number: r.number, made_at: r.made_at, language: r.language, model: r.model, inbox_id: r.inbox_id, facts: json<ProgrammeFacts>(r.facts_json, {} as ProgrammeFacts), prose: json<ProgrammeProse | null>(r.prose_json, null), remade: !!r.remade };
}

/** The issue before a key. */
export function previousIssue(app: Reelix, key: string): Programme | undefined {
	const r = app.db.prepare("SELECT id FROM programmes WHERE id < ? ORDER BY id DESC LIMIT 1").get(key) as { id: string } | undefined;
	return r && getProgramme(app, r.id);
}

/** Write an issue (a new one, or a remake under the same key and number). */
export function saveProgramme(app: Reelix, p: Omit<Programme, "number" | "made_at" | "inbox_id" | "remade"> & { remade: boolean }): Programme {
	const existing = getProgramme(app, p.id);
	const number = existing?.number ?? ((app.db.prepare("SELECT MAX(number) n FROM programmes").get() as { n: number | null }).n ?? 0) + 1;
	app.db
		.prepare(
			`INSERT INTO programmes (id, number, made_at, language, facts_json, prose_json, model, remade) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET made_at = excluded.made_at, language = excluded.language, facts_json = excluded.facts_json, prose_json = excluded.prose_json, model = excluded.model, remade = excluded.remade`,
		)
		.run(p.id, number, nowIso(), p.language, JSON.stringify(p.facts), p.prose ? JSON.stringify(p.prose) : null, p.model, p.remade ? 1 : 0);
	app.emit({ type: "programme", id: p.id });
	return getProgramme(app, p.id)!;
}

export function setProgrammeInbox(app: Reelix, id: string, inboxId: string): void {
	app.db.prepare("UPDATE programmes SET inbox_id = ? WHERE id = ? AND inbox_id IS NULL").run(inboxId, id);
}

/** Keep the newest 26 issues. */
export function pruneProgrammes(app: Reelix): void {
	app.db.prepare("DELETE FROM programmes WHERE id NOT IN (SELECT id FROM programmes ORDER BY id DESC LIMIT ?)").run(PROGRAMMES_KEPT);
}

// ------------------------------------------------------------------ words drawn by code (§6.3, §8)

const dayMonth = (lang: Language, iso: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(LOCALE_TAGS[lang], o).format(new Date(iso));
const keyDate = (key: string) => programmeTime(key, "12:00").toISOString();
const episodeCode = (season: number, episode: number) => `S${pad(season)}E${pad(episode)}`;

/** The headline: the model's, checked, else "Programme: the week of 29 November", or "A quiet week". */
export function programmeHeadline(p: Programme, lang: Language): string {
	if (p.prose?.headline) return renderProse(p.prose.headline, p.prose.names);
	if (p.facts.quiet) return translate(lang, "programme.quiet");
	return translate(lang, "programme.plainHeadline", { date: dayMonth(lang, p.facts.week.from, { day: "numeric", month: "long" }) });
}

export const programmeLead = (p: Programme): string | undefined => (p.prose?.lead ? renderProse(p.prose.lead, p.prose.names) : undefined);

/** The pick's reason: the model's why, checked, else the one "For you" wrote. */
const pickWhy = (p: Programme): string | undefined => (p.prose?.why ? renderProse(p.prose.why, p.prose.names) : p.facts.pick?.reason);

/** The digest a notifier sends (§6.3): the lead, then at most eight fact lines. Kept as the Inbox item's body. */
export function programmeDigest(p: Programme, lang: Language): string {
	const f = p.facts;
	const t = (key: string, vars?: Record<string, unknown>) => translate(lang, `programme.digest.${key}`, vars);
	const arrived = f.arrived.length + f.arrived_more;
	const first = arrived ? [t("arrived", { count: arrived })] : [];
	const after = [
		f.pick ? t("pick", { name: f.pick.name }) : "",
		f.leaving.length ? t("leaving", { count: f.leaving.length, date: dayMonth(lang, f.leaving[0]!.expires_at, { day: "numeric", month: "short" }), size: humanBytes(f.leaving.reduce((n, e) => n + e.bytes, 0)) }) : "",
		f.house.trackers ? t("trackers", { count: f.house.trackers }) : "",
		f.house.collection ? t("collection", { count: f.house.collection }) : "",
	].filter(Boolean);
	// Next week's episodes take the lines the other parts leave; the parts keep the page's order.
	const airing = f.airing.slice(0, Math.max(0, DIGEST_LINES - first.length - after.length)).map((e) => t("airs", { day: dayMonth(lang, keyDate(e.air_date), { weekday: "short" }), name: e.name, episode: episodeCode(e.season, e.episode) }));
	const lines = [...first, ...airing, ...after];
	const lead = programmeLead(p);
	return [lead, lines.join("\n")].filter(Boolean).join("\n\n");
}

/** The issue in plain words for the agent and the terminal. */
function programmeText(p: Programme): string {
	const f = p.facts;
	const lines = [`Programme No. ${p.number} (${p.id}): ${programmeHeadline(p, "en")}`];
	const lead = programmeLead(p);
	if (lead) lines.push(lead);
	if (f.arrived.length) lines.push(`Arrived this week: ${f.arrived.map((a) => `${a.name}${a.year ? ` (${a.year})` : ""}${a.episodes.length ? ` ${a.episodes.map((e) => episodeCode(e.season, e.episode)).join(", ")}` : ""}${a.id ? ` [${a.id}]` : ""}`).join("; ")}${f.arrived_more ? `; and ${f.arrived_more} more` : ""}`);
	if (f.airing.length) lines.push(`Next week: ${f.airing.map((e) => `${e.air_date} ${e.name} ${episodeCode(e.season, e.episode)} [${e.title_id}]`).join("; ")}`);
	if (f.pick) lines.push(`One for you: ${f.pick.name}${f.pick.year ? ` (${f.pick.year})` : ""} [${f.pick.id}]: ${pickWhy(p)}`);
	if (f.leaving.length) lines.push(`Leaving the trash next week: ${f.leaving.map((e) => `${e.name} (${e.file}, ${humanBytes(e.bytes)}, ${e.expires_at.slice(0, 10)})`).join("; ")}`);
	const h = f.house;
	lines.push(
		[
			h.free !== undefined ? `free space ${humanBytes(h.free)}${h.free_change ? ` (${h.free_change > 0 ? "+" : "-"}${humanBytes(Math.abs(h.free_change))} since the last issue)` : ""}` : "",
			`downloaded this week ${humanBytes(h.downloaded)}`,
			`trash ${humanBytes(h.trash_bytes)}`,
			h.trackers !== undefined ? `tracker accounts needing the owner: ${h.trackers}` : "",
			h.collection ? `new in the collection curator's findings: ${h.collection}` : "",
			h.waiting ? `${h.waiting} Inbox items waiting` : "",
		]
			.filter(Boolean)
			.join("; ")
			.replace(/^/, "The house: "),
	);
	return lines.join("\n");
}

// ------------------------------------------------------------------ operations (§4.2)

export type ProgrammeListItem = { id: string; number: number; made_at: string; headline: string; quiet: boolean };

export function listProgrammes(app: Reelix): ProgrammeListItem[] {
	const ids = app.db.prepare("SELECT id FROM programmes ORDER BY id DESC").all() as { id: string }[];
	return ids.map(({ id }) => {
		const p = getProgramme(app, id)!;
		return { id, number: p.number, made_at: p.made_at, headline: programmeHeadline(p, ownerLanguage(app)), quiet: p.facts.quiet };
	});
}

defineOperation({
	name: "programme.show",
	summary: "The weekly programme: one issue (the latest without an id) with what arrived, what airs next week, the pick, what leaves the trash and the house",
	effect: "read",
	tool: "programme_show",
	input: Type.Object({ id: Type.Optional(Type.String({ description: 'an issue\'s key, its programme day: "2026-12-06"' })) }),
	positional: ["id"],
	async run(ctx, i) {
		const p = getProgramme(ctx.app, i.id);
		if (!p) throw new ReelixError("not_found", i.id ? `There is no programme ${i.id}.` : "There is no programme yet.");
		return p;
	},
	toText: (p: Programme) => programmeText(p),
});

defineOperation({
	name: "programme.list",
	summary: "The kept issues of the weekly programme: key, number and headline",
	effect: "read",
	input: Type.Object({}),
	async run(ctx) {
		return listProgrammes(ctx.app);
	},
	toText: (o: ProgrammeListItem[]) => o.map((x) => `${x.id} | No. ${x.number} | ${x.headline}`).join("\n") || "No programme yet.",
});
