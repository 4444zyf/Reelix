import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ServerItem } from "@reelix/plugin";
import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import type { TmdbFilm, TmdbMakers } from "./clients/tmdb.ts";
import { hasAnyCollectionItem, hasPlayableFiles } from "./collections.ts";
import { json, kvGet, kvSet } from "./db.ts";
import { LANGUAGE_NAMES, ownerLanguage } from "./i18n.ts";
import { type CleanupEstimate, cleanupEstimate } from "./library-storage.ts";
import { keptLookup, lookup } from "./lookups.ts";
import { activeMediaServer } from "./media-server.ts";
import { markOutside } from "./outside.ts";
import { defineOperation } from "./registry.ts";
import { titleSeason } from "./seasons.ts";
import { type TitleRow, rowToTitle } from "./titles.ts";
import { type Complete, historyText, libraryText, ownerPreferences, watchHistory } from "./trends.ts";
import { ReelixError, errorMessage, humanBytes, nowIso } from "./util.ts";

/*
 * The collection curator (docs/collection-curator.md): once a week code works out what the shelf lacks (a part of a
 * film series, a film of a director the owner collects, a season) and which films nobody has played for two years,
 * and one model call chooses the few worth showing, with a sentence each. Nothing is downloaded or removed here.
 * The job, the cap check and the model call are the server's (packages/server/src/curator.ts).
 */

/** TMDB's answers are kept this long in `lookups`. */
const LOOKUP_DAYS = 90;
/** Films whose collection and directors are read from TMDB in one look; the rest wait for the next. */
const MAKERS_PER_LOOK = 100;
/** A director counts once the library has this many of their films. */
const MAKER_FLOOR = 3;
const NEW_PER_LOOK = 5;
const OPEN_MAX = 12;
const PROMPT_MAX = 60;
const WHY_MAX = 300;
const LOOK_EVERY_DAYS = 7;
const CULL_MONTHS = 24;
const RECENT_DOWNLOAD_DAYS = 30;
/** Every question to the media server asks for at most this many films; an answer this long may be cut off. */
export const SERVER_LIMIT = 5000;

export type FindingKind = "collection_gap" | "maker_gap" | "season_gap" | "user_collection_gap" | "cull";
export type FindingState = "candidate" | "shown" | "dismissed" | "done";

/** A title as a card shows it; `title_id` opens its page. */
type Shown = { title_id: string; name: string; year?: number; poster_path?: string | null };

/** A missing film: `group` is the collection or the director; `have` the library's films of it; `total` its released films. */
export type GapFacts = { film: Shown; group: { id: number; name: string }; have: Shown[]; total: number };
/** `missing`: the aired episodes of the season the library lacks; all of them when `whole`. */
export type SeasonFacts = { show: Shown; season: number; whole: boolean; missing: number[]; episodes: number; have_seasons: number[]; seasons: number; airing: boolean; followable: boolean };
/** An unowned released/aired title inside one or more owner collections (docs/collections.md §6.1). */
export type UserCollectionGapFacts = { title: Shown; primary: { id: string; name: string }; also_in: { id: string; name: string }[] };
export type CullRefusal = "unproven" | "not_listed" | "played" | "favourite" | "young" | "followed" | "downloaded" | "gone" | "in_collection";
/** Space figures are estimates; `unknown` when they cannot be worked out (§3.3). */
export type CullFacts = {
	film: Shown;
	last_played?: string;
	/** Months since the last play, or since its files were recorded when it was never played. */
	months: number;
	entry: { bytes: number; unknown: boolean; after_days: number };
	data: { bytes: number; unknown: boolean };
	/** Why the finding closed when it was checked again before removing. */
	closed?: CullRefusal;
};
/** A wider "not interested": every finding of a collection, a director, a show, or a user collection. `key`: the finding it was given on. */
export type ScopeFacts = { scope: "collection" | "maker" | "show" | "user_collection"; name: string; key: string };
export type FindingFacts = GapFacts | SeasonFacts | UserCollectionGapFacts | CullFacts | ScopeFacts;

export type Finding = { key: string; kind: FindingKind; title_id: string; state: FindingState; facts: FindingFacts; why: string | null; why_language: string | null; first_seen: string; shown_at: string | null; closed_at: string | null };

type Row = Omit<Finding, "facts"> & { facts_json: string };
const toFinding = ({ facts_json, ...r }: Row): Finding => ({ ...r, facts: json<FindingFacts>(facts_json, {} as FindingFacts) });

const isScope = (key: string) => key.startsWith("dismiss:");
const userCollectionIds = (f: UserCollectionGapFacts) => [f.primary.id, ...(f.also_in ?? []).map((c) => c.id)];
const userCollectionScope = (id: string) => `dismiss:user_collection:${id}`;

/** The wider dismissal a finding belongs to, if it has one. */
function scopeOf(f: { key: string; kind: FindingKind; title_id: string; facts: FindingFacts }): { key: string; scope: ScopeFacts["scope"]; name: string } | undefined {
	if (f.kind === "collection_gap" || f.kind === "maker_gap") {
		const g = (f.facts as GapFacts).group;
		const scope = f.kind === "collection_gap" ? "collection" : "maker";
		return { key: `dismiss:${scope}:${g.id}`, scope, name: g.name };
	}
	if (f.kind === "season_gap") return { key: `dismiss:show:${f.title_id}`, scope: "show", name: (f.facts as SeasonFacts).show.name };
	if (f.kind === "user_collection_gap") {
		const u = f.facts as UserCollectionGapFacts;
		return { key: userCollectionScope(u.primary.id), scope: "user_collection", name: u.primary.name };
	}
	return undefined;
}

// ------------------------------------------------------------------ the look's code part (§3, §4.1)

type Computed = { key: string; kind: FindingKind; title_id: string; facts: FindingFacts };

const today = () => new Date().toISOString().slice(0, 10);
const released = (f: TmdbFilm) => !!f.release_date && f.release_date <= today();
const yearOf = (date: string) => Number(date.slice(0, 4)) || undefined;
const filmShown = (f: TmdbFilm): Shown => ({ title_id: `movie:${f.id}`, name: f.title, year: yearOf(f.release_date), poster_path: f.poster_path });
const rowShown = (r: { id: string; name: string; year: number | null; poster_path: string | null }): Shown => ({ title_id: r.id, name: r.name, year: r.year ?? undefined, poster_path: r.poster_path });

const IN_LIBRARY = "(t.library_folder IS NOT NULL OR EXISTS (SELECT 1 FROM files f WHERE f.title_id = t.id))";

function libraryRows(app: Reelix, kind: "movie" | "tv"): TitleRow[] {
	return app.db.prepare(`SELECT t.* FROM titles t WHERE t.kind = ? AND t.tmdb_id IS NOT NULL AND ${IN_LIBRARY} ORDER BY t.updated_at DESC`).all(kind) as TitleRow[];
}

/** A TMDB answer kept for 90 days; a title TMDB does not have is kept as null. */
async function tmdbLookup<T>(app: Reelix, key: string, fetch: () => Promise<T>): Promise<T | null> {
	return lookup<T | null>(app, key, LOOKUP_DAYS, () => fetch().catch((e) => (e instanceof ReelixError && e.code === "not_found" ? null : Promise.reject(e))));
}

/** Collection and director gaps. `complete`: every library film's makers are known, so a gap not found again is gone. */
async function filmGaps(app: Reelix): Promise<{ found: Computed[]; complete: boolean; seen: Set<string> }> {
	let tmdb: ReturnType<Reelix["tmdb"]>;
	try {
		tmdb = app.tmdb();
	} catch {
		// No TMDB key: nothing can be worked out, and nothing is closed for it.
		return { found: [], complete: false, seen: new Set() };
	}
	const films = libraryRows(app, "movie");
	const have = new Map(films.map((r) => [r.tmdb_id!, r]));
	const makers = new Map<number, TmdbMakers | null>();
	let fetched = 0;
	let complete = true;
	for (const r of films) {
		const key = `tmdb:movie-makers:${r.tmdb_id}:${tmdb.language}`;
		const kept = keptLookup<TmdbMakers | null>(app, key);
		if (kept) {
			makers.set(r.tmdb_id!, kept.value);
			continue;
		}
		if (fetched >= MAKERS_PER_LOOK) {
			complete = false;
			continue;
		}
		fetched++;
		try {
			makers.set(r.tmdb_id!, await tmdbLookup(app, key, () => tmdb.movieMakers(r.tmdb_id!)));
		} catch {
			complete = false;
		}
	}
	const found: Computed[] = [];
	/** The collections and directors worked out this time: their findings are known to hold or not. */
	const seen = new Set<string>();
	const collections = new Map<number, string>();
	const people = new Map<number, { name: string; films: number }>();
	for (const m of makers.values()) {
		if (m?.collection) collections.set(m.collection.id, m.collection.name);
		for (const d of m?.directors ?? []) people.set(d.id, { name: d.name, films: (people.get(d.id)?.films ?? 0) + 1 });
	}
	for (const [id] of collections) {
		const c = await tmdbLookup(app, `tmdb:collection:${id}:${tmdb.language}`, () => tmdb.collection(id)).catch(() => undefined);
		if (c === undefined) {
			complete = false;
			continue;
		}
		seen.add(`collection:${id}`);
		const parts = (c?.parts ?? []).filter(released);
		const owned = parts.filter((p) => have.has(p.id)).map((p) => rowShown(have.get(p.id)!));
		for (const p of parts.filter((x) => !have.has(x.id))) found.push({ key: `collection:${id}:${p.id}`, kind: "collection_gap", title_id: `movie:${p.id}`, facts: { film: filmShown(p), group: { id, name: c!.name }, have: owned, total: parts.length } });
	}
	for (const [id, p] of people) {
		if (p.films < MAKER_FLOOR) continue;
		const directed = await tmdbLookup(app, `tmdb:person-films:${id}:${tmdb.language}`, () => tmdb.personFilms(id)).catch(() => undefined);
		if (directed === undefined) {
			complete = false;
			continue;
		}
		seen.add(`maker:${id}`);
		const parts = (directed ?? []).filter(released);
		const owned = parts.filter((x) => have.has(x.id)).map((x) => rowShown(have.get(x.id)!));
		for (const f of parts.filter((x) => !have.has(x.id))) {
			// A film missing from a series is said once, as the series' gap.
			if (found.some((g) => g.kind === "collection_gap" && g.title_id === `movie:${f.id}`)) continue;
			found.push({ key: `maker:${id}:${f.id}`, kind: "maker_gap", title_id: `movie:${f.id}`, facts: { film: filmShown(f), group: { id, name: p.name }, have: owned, total: parts.length } });
		}
	}
	return { found, complete, seen };
}

/** Missing seasons and episodes of the shows in the library (§3, §7). `seen`: the shows worked out this time. */
async function seasonGaps(app: Reelix): Promise<{ found: Computed[]; seen: Set<string> }> {
	const found: Computed[] = [];
	const seen = new Set<string>();
	const filedOf = app.db.prepare("SELECT DISTINCT fe.season, fe.episode FROM file_episodes fe JOIN files f ON f.id = fe.file_id WHERE f.title_id = ?");
	const followsOf = app.db.prepare("SELECT season FROM follows WHERE title_id = ?");
	const day = today();
	for (const row of libraryRows(app, "tv")) {
		const t = rowToTitle(row);
		const filed = filedOf.all(t.id) as { season: number; episode: number }[];
		if (!filed.length) continue;
		const follows = followsOf.all(t.id) as { season: number | null }[];
		// A whole-show follow covers every season; a paused one is the owner's own decision.
		if (follows.some((f) => f.season === null)) {
			seen.add(t.id);
			continue;
		}
		const covered = new Set(follows.map((f) => f.season));
		const seasons = t.seasons.filter((s) => s.season_number > 0 && s.air_date && s.air_date < day).sort((a, b) => a.season_number - b.season_number);
		const newest = seasons.at(-1);
		try {
			const aired = new Map<number, number[]>();
			let airing = false;
			for (const s of seasons) {
				const have = filed.filter((e) => e.season === s.season_number).length;
				const last = s === newest;
				// Every episode filed: nothing to ask TMDB, unless it is the newest season and may still be airing.
				if (have >= s.episode_count && s.episode_count > 0 && !last) continue;
				const info = await titleSeason(app, t, s.season_number);
				const done = info.episodes.length > 0 && info.episodes.every((e) => e.air_date && e.air_date < day);
				if (!done) {
					if (last) airing = true;
					continue;
				}
				aired.set(s.season_number, info.episodes.map((e) => e.episode));
			}
			const haveSeasons = [...new Set(filed.map((e) => e.season))].filter((n) => n > 0).sort((a, b) => a - b);
			for (const [n, eps] of aired) {
				if (covered.has(n)) continue;
				const missing = eps.filter((e) => !filed.some((f) => f.season === n && f.episode === e));
				if (!missing.length) continue;
				found.push({ key: `season:${t.id}:${n}`, kind: "season_gap", title_id: t.id, facts: { show: rowShown(row), season: n, whole: missing.length === eps.length, missing, episodes: eps.length, have_seasons: haveSeasons, seasons: seasons.length, airing, followable: airing && !follows.length } });
			}
			seen.add(t.id);
		} catch {
			// TMDB did not answer for this show: its findings stay as they were.
		}
	}
	return { found, seen };
}

/** Missing released/aired titles from user collections (docs/collections.md §6.1), deduplicated with dismissal-aware deterministic primary selection. */
const USER_GAP_LOOKUPS_PER_LOOK = 50;

function eligibleCollectionsForTitle(app: Reelix, titleId: string, dismissedScopes: Set<string>): { id: string; name: string }[] {
	const rows = app.db
		.prepare(
			`SELECT c.id, c.name FROM collection_items ci
			 JOIN collections c ON c.id = ci.collection_id
			 WHERE ci.title_id = ?
			 ORDER BY c.locked DESC, c.created_at ASC, c.id ASC`,
		)
		.all(titleId) as { id: string; name: string }[];
	return rows.filter((c) => !dismissedScopes.has(`dismiss:user_collection:${c.id}`));
}

async function userCollectionGaps(app: Reelix, dismissedScopes: Set<string>): Promise<{ found: Computed[]; complete: boolean; checked: Set<string> }> {
	const members = app.db
		.prepare(
			`SELECT DISTINCT t.*
			 FROM collection_items ci
			 JOIN titles t ON t.id = ci.title_id
			 WHERE t.id NOT LIKE 'local:%'
			   AND NOT EXISTS (SELECT 1 FROM files f WHERE f.title_id = t.id AND f.kind IN ('video', 'disc'))
			   AND NOT EXISTS (SELECT 1 FROM follows fo WHERE fo.title_id = t.id AND fo.season IS NULL)
			 ORDER BY t.id ASC`,
		)
		.all() as TitleRow[];
	let tmdb: ReturnType<Reelix["tmdb"]> | undefined;
	try {
		tmdb = app.tmdb();
	} catch {
		tmdb = undefined;
	}
	const day = today();
	const currentYear = Number(day.slice(0, 4));
	let fetched = 0;
	let complete = true;
	const found: Computed[] = [];
	const checked = new Set<string>();

	for (const row of members) {
		const cols = eligibleCollectionsForTitle(app, row.id, dismissedScopes);
		if (!cols.length) {
			checked.add(row.id);
			continue;
		}
		let isReleased: boolean | undefined;
		if (row.kind === "movie") {
			if (row.release_date) isReleased = row.release_date <= day;
			else if (row.year != null && row.year < currentYear) isReleased = true;
			else if (row.year != null && row.year > currentYear) isReleased = false;
			else if (row.tmdb_id && tmdb) {
				const key = `tmdb:release-date:movie:${row.tmdb_id}`;
				const kept = keptLookup<string | null>(app, key);
				let date: string | null | undefined = kept?.value;
				if (!kept) {
					if (fetched >= USER_GAP_LOOKUPS_PER_LOOK) {
						complete = false;
						continue;
					}
					fetched++;
					date = await tmdbLookup(app, key, async () => (await tmdb!.details("movie", row.tmdb_id!)).release_date ?? null).catch(() => undefined);
					if (date === undefined) {
						complete = false;
						continue;
					}
				}
				if (date) {
					app.db.prepare("UPDATE titles SET release_date = COALESCE(release_date, ?) WHERE id = ?").run(date, row.id);
					isReleased = date <= day;
				} else {
					isReleased = false;
				}
			} else {
				// Without positive release evidence for a current-year or undated movie, do not guess.
				isReleased = false;
				if (row.tmdb_id && !tmdb) complete = false;
			}
		} else {
			const seasons = json<{ season_number: number; air_date?: string | null }[]>(row.seasons_json, []);
			if (seasons.length) {
				isReleased = seasons.some((s) => s.season_number > 0 && !!s.air_date && s.air_date < day);
			} else if (row.tmdb_id && tmdb) {
				const key = `tmdb:tv-aired:${row.tmdb_id}`;
				const kept = keptLookup<string | null>(app, key);
				let earliest: string | null | undefined = kept?.value;
				if (!kept) {
					if (fetched >= USER_GAP_LOOKUPS_PER_LOOK) {
						complete = false;
						continue;
					}
					fetched++;
					earliest = await tmdbLookup(app, key, async () => {
						const d = await tmdb!.details("tv", row.tmdb_id!);
						if (d.seasons?.length) {
							app.db.prepare("UPDATE titles SET seasons_json = ? WHERE id = ?").run(JSON.stringify(d.seasons), row.id);
						}
						const dates = (d.seasons ?? []).filter((s) => s.season_number > 0 && s.air_date).map((s) => s.air_date!).sort();
						return dates[0] ?? null;
					}).catch(() => undefined);
					if (earliest === undefined) {
						complete = false;
						continue;
					}
				}
				isReleased = !!earliest && earliest < day;
			} else {
				isReleased = false;
				if (row.tmdb_id && !tmdb) complete = false;
			}
		}
		checked.add(row.id);
		if (!isReleased) continue;
		const primary = cols[0]!;
		const also_in = cols.slice(1);
		found.push({
			key: `user_collection:${row.id}`,
			kind: "user_collection_gap",
			title_id: row.id,
			facts: { title: rowShown(row), primary, also_in } satisfies UserCollectionGapFacts,
		});
	}
	return { found, complete, checked };
}

// ------------------------------------------------------------------ culls: only on positive evidence (§3.3)

/** What every active user of the media server played, marked as favourite, and can see, read in full; or why not. */
export type WatchEvidence = { listed: Set<number>; played: Map<number, string | null>; favourite: Set<number> } | { unproven: string };

export async function watchEvidence(app: Reelix): Promise<WatchEvidence> {
	const server = activeMediaServer(app);
	if (!server) return { unproven: "no media server" };
	try {
		const users = (await server.call("users", [])).filter((u) => u.active);
		if (!users.length) return { unproven: "the media server has no active user" };
		const listed = new Set<number>();
		const played = new Map<number, string | null>();
		const favourite = new Set<number>();
		const full = (items: ServerItem[]) => {
			if (items.length >= SERVER_LIMIT) throw new Error(`an answer reached its limit of ${SERVER_LIMIT}`);
			return items;
		};
		// `whole`: the server refuses when it has more than it gave, so a short page is never taken for everything.
		const films = { kinds: ["movie" as const], limit: SERVER_LIMIT, whole: true };
		for (const u of users) {
			const [all, plays, favs] = await Promise.all([
				server.call("items", [{ userId: u.id, ...films }]),
				server.call("items", [{ userId: u.id, ...films, filter: "played" }]),
				server.call("items", [{ userId: u.id, ...films, filter: "favourite" }]),
			]);
			for (const i of full(all)) if (i.ids.tmdb) listed.add(i.ids.tmdb);
			for (const i of full(plays)) {
				if (!i.ids.tmdb) continue;
				// A play with no date cannot prove an old one.
				const before = played.get(i.ids.tmdb);
				const at = i.lastPlayedAt ?? null;
				played.set(i.ids.tmdb, before === null || at === null ? null : before === undefined || at > before ? at : before);
			}
			for (const i of full(favs)) if (i.ids.tmdb) favourite.add(i.ids.tmdb);
		}
		return { listed, played, favourite };
	} catch (e) {
		return { unproven: app.redact(errorMessage(e)).slice(0, 200) };
	}
}

const monthsAgo = (months: number, now = new Date()) => {
	const d = new Date(now);
	d.setMonth(d.getMonth() - months);
	return d.toISOString();
};
const monthsSince = (iso: string, now = Date.now()) => Math.max(0, Math.floor((now - Date.parse(iso)) / (30.44 * 86_400_000)));

type FileOf = { dest: string; source: string | null; linked: number; kind: string; download_hash: string | null; created_at: string };

/** Every file a library file stands for: itself, or what a disc folder holds. */
function pathsOf(dest: string): string[] {
	try {
		if (!statSync(dest).isDirectory()) return [dest];
		return readdirSync(dest, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
	} catch {
		return [];
	}
}

/** What removing would free (§3.3): by the entry alone, and with the data. */
function spaceEstimates(app: Reelix, titleId: string, files: FileOf[]): Pick<CullFacts, "entry" | "data"> {
	const entry = { bytes: 0, unknown: false, after_days: app.config.limits.trash_days };
	for (const f of files) {
		for (const p of pathsOf(f.dest)) {
			const st = statSync(p);
			// The download still holds it: removing the entry frees nothing.
			if (f.linked === 1 && st.nlink === 2 && f.source && existsSync(f.source)) continue;
			// The last copy goes to the trash and is freed after it.
			if (st.nlink === 1) entry.bytes += st.size;
			else entry.unknown = true;
		}
	}
	const data = { bytes: 0, unknown: false };
	const videos = files.filter((f) => f.kind === "video" || f.kind === "disc");
	if (!videos.length || videos.some((f) => !f.download_hash)) data.unknown = true;
	for (const hash of new Set(files.map((f) => f.download_hash).filter((h): h is string => !!h))) {
		const d = app.db.prepare("SELECT size, title_id FROM downloads WHERE hash = ?").get(hash) as { size: number | null; title_id: string | null } | undefined;
		const shared = app.db.prepare("SELECT 1 FROM files WHERE download_hash = ? AND (title_id IS NULL OR title_id != ?) LIMIT 1").get(hash, titleId);
		if (!d?.size || shared || (d.title_id && d.title_id !== titleId)) data.unknown = true;
		else data.bytes += d.size;
	}
	return { entry, data };
}

/** The six tests of §3.3 for one film, against evidence read in full. */
function cullTests(app: Reelix, row: TitleRow, ev: WatchEvidence): { facts: CullFacts } | { refused: CullRefusal } {
	if ("unproven" in ev) return { refused: "unproven" };
	const files = app.db.prepare("SELECT dest, source, linked, kind, download_hash, created_at FROM files WHERE title_id = ?").all(row.id) as FileOf[];
	const present = files.filter((f) => existsSync(f.dest));
	if (!present.some((f) => f.kind === "video" || f.kind === "disc")) return { refused: "gone" };
	const id = row.tmdb_id!;
	if (!ev.listed.has(id)) return { refused: "not_listed" };
	const floor = monthsAgo(CULL_MONTHS);
	const last = ev.played.get(id);
	if (last === null || (last !== undefined && last > floor)) return { refused: "played" };
	if (ev.favourite.has(id)) return { refused: "favourite" };
	if (files.some((f) => f.created_at > floor)) return { refused: "young" };
	if (app.db.prepare("SELECT 1 FROM follows WHERE title_id = ?").get(row.id)) return { refused: "followed" };
	if (app.db.prepare("SELECT 1 FROM downloads WHERE title_id = ? AND added_at > ?").get(row.id, new Date(Date.now() - RECENT_DOWNLOAD_DAYS * 86_400_000).toISOString())) return { refused: "downloaded" };
	if (hasAnyCollectionItem(app, row.id)) return { refused: "in_collection" };
	const oldest = files.map((f) => f.created_at).sort()[0]!;
	return { facts: { film: rowShown(row), last_played: last, months: monthsSince(last ?? oldest), ...spaceEstimates(app, row.id, present) } };
}

async function culls(app: Reelix): Promise<{ found: Computed[]; proven: boolean }> {
	const ev = await watchEvidence(app);
	if ("unproven" in ev) return { found: [], proven: false };
	const found: Computed[] = [];
	for (const row of libraryRows(app, "movie")) {
		const r = cullTests(app, row, ev);
		if ("facts" in r) found.push({ key: `cull:${row.id}`, kind: "cull", title_id: row.id, facts: r.facts });
	}
	return { found, proven: true };
}

// ------------------------------------------------------------------ the table (§4.1)

const openFindings = (app: Reelix) => (app.db.prepare("SELECT * FROM curator_findings WHERE state IN ('candidate','shown') AND key NOT LIKE 'dismiss:%'").all() as Row[]).map(toFinding);
const inLibrary = (app: Reelix, titleId: string) => !!app.db.prepare(`SELECT 1 FROM titles t WHERE t.id = ? AND ${IN_LIBRARY}`).get(titleId);

/**
 * A cull is on the tab only on evidence read in full at the last look (§3.3): when that cannot be had, the culls
 * shown go back to candidates, and the next look that proves them may show them again.
 */
function unproveCulls(app: Reelix): void {
	app.db.prepare("UPDATE curator_findings SET state = 'candidate', why = NULL, why_language = NULL, shown_at = NULL WHERE kind = 'cull' AND state = 'shown'").run();
}

/** What needs no question to TMDB or the media server: a missing film now there, a cull gone, culls with no media server. */
function settleFindings(app: Reelix): void {
	const now = nowIso();
	const close = app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ? WHERE key = ?");
	const closeCull = app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ?, facts_json = ? WHERE key = ?");
	const updateFacts = app.db.prepare("UPDATE curator_findings SET facts_json = ? WHERE key = ?");
	const dismissedScopes = new Set((app.db.prepare("SELECT key FROM curator_findings WHERE key LIKE 'dismiss:%' AND state = 'dismissed'").all() as { key: string }[]).map((r) => r.key));
	for (const f of openFindings(app)) {
		if (f.kind === "cull") {
			if (!inLibrary(app, f.title_id)) close.run(now, f.key);
			else if (hasAnyCollectionItem(app, f.title_id)) closeCull.run(now, JSON.stringify({ ...f.facts, closed: "in_collection" }), f.key);
			continue;
		}
		if (f.kind === "user_collection_gap") {
			if (hasPlayableFiles(app, f.title_id) || app.db.prepare("SELECT 1 FROM follows WHERE title_id = ? AND season IS NULL").get(f.title_id)) {
				close.run(now, f.key);
				continue;
			}
			const cols = eligibleCollectionsForTitle(app, f.title_id, dismissedScopes);
			if (!cols.length) {
				close.run(now, f.key);
				continue;
			}
			const cur = f.facts as UserCollectionGapFacts;
			const nextPrimary = cols[0]!;
			const nextAlso = cols.slice(1);
			if (cur.primary?.id !== nextPrimary.id || cur.primary?.name !== nextPrimary.name || JSON.stringify(cur.also_in ?? []) !== JSON.stringify(nextAlso)) {
				updateFacts.run(JSON.stringify({ ...cur, primary: nextPrimary, also_in: nextAlso }), f.key);
			}
			continue;
		}
		const owned = inLibrary(app, f.title_id);
		if ((f.kind === "collection_gap" || f.kind === "maker_gap") && owned) close.run(now, f.key);
	}
	if (!activeMediaServer(app)) unproveCulls(app);
}

/**
 * The look's code part: work every finding out again, insert new candidates, reopen what holds again, close what no
 * longer does. A finding is closed only when its fact was worked out this time, or its title settles it.
 * `culls`: the media server's answers were complete, so every open cull was proven this time; when not, none is
 * left shown, and none may be shown.
 */
export async function refreshFindings(app: Reelix): Promise<{ culls: boolean }> {
	const dismissedScopes = new Set((app.db.prepare("SELECT key FROM curator_findings WHERE key LIKE 'dismiss:%' AND state = 'dismissed'").all() as { key: string }[]).map((r) => r.key));
	const userGaps = await userCollectionGaps(app, dismissedScopes);
	const gaps = await filmGaps(app);
	const seasons = await seasonGaps(app);
	const cull = await culls(app);
	const activeUserGapTitles = new Set(userGaps.found.map((f) => f.title_id));
	// Also respect previously open user_collection_gap findings when user gap lookup was incomplete.
	for (const f of openFindings(app)) {
		if (f.kind === "user_collection_gap" && !userGaps.complete && !userGaps.checked.has(f.title_id)) activeUserGapTitles.add(f.title_id);
	}
	const dedupedFilmGaps = gaps.found.filter((g) => !activeUserGapTitles.has(g.title_id));
	const found = [...userGaps.found, ...dedupedFilmGaps, ...seasons.found, ...cull.found];
	const now = nowIso();
	const upsert = app.db.prepare(
		`INSERT INTO curator_findings (key, kind, title_id, facts_json, state, first_seen) VALUES (?, ?, ?, ?, 'candidate', ?)
		 ON CONFLICT(key) DO UPDATE SET title_id = excluded.title_id, facts_json = excluded.facts_json,
		   state = CASE WHEN state = 'done' THEN 'candidate' ELSE state END,
		   why = CASE WHEN state = 'done' THEN NULL ELSE why END,
		   why_language = CASE WHEN state = 'done' THEN NULL ELSE why_language END,
		   shown_at = CASE WHEN state = 'done' THEN NULL ELSE shown_at END,
		   closed_at = CASE WHEN state = 'done' THEN NULL ELSE closed_at END`,
	);
	const kept = new Set<string>();
	for (const c of found) {
		const scope = scopeOf(c);
		if (c.kind !== "user_collection_gap" && scope && dismissedScopes.has(scope.key)) continue;
		upsert.run(c.key, c.kind, c.title_id, JSON.stringify(c.facts), now);
		kept.add(c.key);
	}
	const worked = (f: Finding): boolean => {
		if (f.kind === "user_collection_gap") {
			return userGaps.complete || userGaps.checked.has(f.title_id) || hasPlayableFiles(app, f.title_id) || !eligibleCollectionsForTitle(app, f.title_id, dismissedScopes).length;
		}
		if (f.kind === "collection_gap" || f.kind === "maker_gap") {
			if (activeUserGapTitles.has(f.title_id)) return true;
			const g = (f.facts as GapFacts).group;
			return gaps.complete || gaps.seen.has(`${f.kind === "collection_gap" ? "collection" : "maker"}:${g.id}`) || inLibrary(app, f.title_id);
		}
		if (f.kind === "season_gap") return seasons.seen.has(f.title_id) || !inLibrary(app, f.title_id);
		return cull.proven || !inLibrary(app, f.title_id) || hasAnyCollectionItem(app, f.title_id);
	};
	const close = app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ? WHERE key = ?");
	const closeCull = app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ?, facts_json = ? WHERE key = ?");
	for (const f of openFindings(app)) {
		// Always close open duplicate TMDB gaps superseded by an active user_collection_gap, even if TMDB was incomplete.
		if ((f.kind === "collection_gap" || f.kind === "maker_gap") && activeUserGapTitles.has(f.title_id)) {
			close.run(now, f.key);
			continue;
		}
		if (f.kind === "cull" && hasAnyCollectionItem(app, f.title_id)) {
			closeCull.run(now, JSON.stringify({ ...f.facts, closed: "in_collection" }), f.key);
			continue;
		}
		if (!kept.has(f.key) && worked(f)) close.run(now, f.key);
	}
	if (!cull.proven) unproveCulls(app);
	return { culls: cull.proven };
}

const shownCount = (app: Reelix) => (app.db.prepare("SELECT COUNT(*) n FROM curator_findings WHERE state = 'shown'").get() as { n: number }).n;

/** Places for new findings this look: 12 less those shown and still open, and never more than 5. */
export function curatorPlaces(app: Reelix): number {
	return Math.max(0, Math.min(NEW_PER_LOOK, OPEN_MAX - shownCount(app)));
}

/**
 * At most 60 candidates for the model: the oldest of each kind first, then the oldest of all, in the order they were
 * found. `culls`: this look proved them; without that no cull is offered, so none can be shown.
 */
export function promptCandidates(app: Reelix, culls: boolean): Finding[] {
	const all = (app.db.prepare("SELECT * FROM curator_findings WHERE state = 'candidate' ORDER BY first_seen, key").all() as Row[]).map(toFinding).filter((f) => culls || f.kind !== "cull");
	const chosen = new Set<string>();
	for (const kind of ["user_collection_gap", "collection_gap", "maker_gap", "season_gap", "cull"] as FindingKind[]) {
		const first = all.find((f) => f.kind === kind);
		if (first) chosen.add(first.key);
	}
	for (const f of all) {
		if (chosen.size >= PROMPT_MAX) break;
		chosen.add(f.key);
	}
	return all.filter((f) => chosen.has(f.key));
}

// ------------------------------------------------------------------ the model's part (§3.1)

/** One line per candidate: key, kind, name and year, the collection's or director's name, "have N of M", the months unplayed. */
function candidateLine(f: Finding): string {
	const named = (s: Shown) => `${s.name} (${s.year ?? "?"})`;
	if (f.kind === "collection_gap" || f.kind === "maker_gap") {
		const g = f.facts as GapFacts;
		return `${f.key} | ${f.kind === "collection_gap" ? "missing part of a film series" : "missing film by a director they collect"} | ${named(g.film)} | ${f.kind === "collection_gap" ? "series" : "director"}: ${g.group.name} | have ${g.have.length} of ${g.total}`;
	}
	if (f.kind === "season_gap") {
		const s = f.facts as SeasonFacts;
		return `${f.key} | missing ${s.whole ? "season" : "episodes of a season"} | ${named(s.show)} | season ${s.season}${s.whole ? "" : `: have ${s.episodes - s.missing.length} of ${s.episodes} episodes`} | have seasons ${s.have_seasons.length} of ${s.seasons}`;
	}
	if (f.kind === "user_collection_gap") {
		const u = f.facts as UserCollectionGapFacts;
		const also = u.also_in?.length ? ` (+${u.also_in.map((a) => a.name).join(", ")})` : "";
		return `${f.key} | missing title from your collection | ${named(u.title)} | collection: ${u.primary.name}${also}`;
	}
	const c = f.facts as CullFacts;
	return `${f.key} | could be deleted to free space | ${named(c.film)} | ${c.last_played ? `not played for ${c.months} months` : `never played in ${c.months} months`}`;
}

/** What the model is given, and nothing else: the notes, the summaries "For you" builds, one line per candidate. */
export function curatorPrompt(app: Reelix, candidates: Finding[], places: number, history: Awaited<ReturnType<typeof watchHistory>>): { system: string; user: string } {
	const lang = LANGUAGE_NAMES[ownerLanguage(app)];
	const system = [
		"You look at one person's home media library as a collection. Code found the candidates below: films missing from a series, films by a director they keep, seasons missing from a show, and films nobody has played for two years that could be deleted to free space.",
		`Choose at most ${places} that this person would most want to hear about this week, best first. Skip what looks like chance (a director's one-off documentary, the seventh sequel of a series they dropped). Fewer is fine.`,
		`For each, write one sentence in ${lang}, at most 200 characters, plain text, saying why it matters to THEM, from their notes and what they watch and keep. Speak only of taste: never state facts (dates, counts, cast, awards, reviews); code shows the facts.`,
		'Answer with JSON only: {"picks":[{"key":"…","why":"…"}]}. Use the keys exactly as given.',
	].join("\n");
	const user = [
		`Their notes:\n${ownerPreferences(app) || "(none yet)"}`,
		`Watched on their media server, most recent first:\n${markOutside("media-server watch history", historyText(history))}`,
		`In their library or followed:\n${markOutside("library and follows", libraryText(app))}`,
		`Candidates (key | what | title | series or director | how much they have):\n${markOutside("TMDB and the library", candidates.map(candidateLine).join("\n"))}`,
	].join("\n\n");
	return { system, user: app.redact(user) };
}

/**
 * The model's picks: keys it was given, once each, at most `places`, each with its sentence as plain text. An empty
 * list is an answer ("none of these"). Throws, with the reason in plain words, when the answer is none: no JSON, JSON
 * that does not parse (cut off), no list of picks, or picks of which not one names a key it was given.
 */
export function parseCuratorAnswer(text: string, candidates: Finding[], places: number): { key: string; why: string }[] {
	const m = /\{[\s\S]*\}/.exec(text);
	const broken = "its JSON does not parse; it may have been cut off";
	if (!m) throw new Error(text.includes("{") ? broken : "it held no JSON");
	let picks: unknown;
	try {
		picks = JSON.parse(m[0]).picks;
	} catch {
		throw new Error(broken);
	}
	if (!Array.isArray(picks)) throw new Error("its JSON has no list of picks");
	const given = new Set(candidates.map((c) => c.key));
	const out: { key: string; why: string }[] = [];
	for (const p of picks as { key?: unknown; why?: unknown }[]) {
		const key = String(p?.key ?? "").trim();
		if (!given.has(key) || out.some((o) => o.key === key)) continue;
		out.push({ key, why: String(p.why ?? "").replace(/\s+/g, " ").trim().slice(0, WHY_MAX) });
		if (out.length >= places) break;
	}
	if (picks.length && !out.length) throw new Error(`none of its ${picks.length} pick(s) names a finding it was given`);
	return out;
}

// ------------------------------------------------------------------ the look and its weekly rule (§4.4)

const LOOKED = "curator.looked_at";

const pad = (n: number) => String(n).padStart(2, "0");
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** When the last look was, the day of the next, and whether one is due: seven or more days after the last, by the calendar. */
export function lookSchedule(app: Reelix, now = new Date()): { looked_at?: string; next_look?: string; due: boolean } {
	const looked = kvGet(app.db, LOOKED);
	if (!looked) return { due: true };
	const next = new Date(looked);
	next.setDate(next.getDate() + LOOK_EVERY_DAYS);
	next.setHours(0, 0, 0, 0);
	return { looked_at: looked, next_look: next.toISOString(), due: localDay(now) >= localDay(next) };
}

export type LookResult = { counted: boolean; shown: string[]; text: string };

/**
 * One look (§4.4): the code part, the places left, the cap, one model call, the picks shown. A look stopped at the
 * cap, whose model could not answer, or whose answer could not be used, is not counted: the next morning tries again.
 */
export async function curatorLook(app: Reelix, o: { complete: Complete; capReached: () => boolean }): Promise<LookResult> {
	const counted = (shown: string[], text: string): LookResult => {
		kvSet(app.db, LOOKED, nowIso());
		app.emit({ type: "collection" });
		return { counted: true, shown, text };
	};
	const { culls } = await refreshFindings(app);
	const places = curatorPlaces(app);
	const candidates = promptCandidates(app, culls);
	if (!places) return counted([], "No place left: twelve findings are open.");
	if (!candidates.length) return counted([], "Nothing new to suggest.");
	if (o.capReached()) {
		app.emit({ type: "collection" });
		return { counted: false, shown: [], text: "The background spending cap is reached; the look is tried again tomorrow." };
	}
	let answer: { text: string; model: string };
	try {
		const { system, user } = curatorPrompt(app, candidates, places, await watchHistory(app).catch(() => undefined));
		answer = await o.complete(system, user);
	} catch (e) {
		app.emit({ type: "collection" });
		return { counted: false, shown: [], text: `No model could answer (${app.redact(errorMessage(e)).slice(0, 200)}); the look is tried again tomorrow.` };
	}
	let picks: { key: string; why: string }[];
	try {
		picks = parseCuratorAnswer(answer.text, candidates, places);
	} catch (e) {
		// An answer that cannot be used is a failed look, not a week with nothing to show: it is not counted.
		const why = errorMessage(e);
		console.warn(`Curator: the answer of ${answer.model} could not be used (${why}; ${answer.text.length} characters, ${candidates.length} candidates)`);
		app.emit({ type: "collection" });
		return { counted: false, shown: [], text: `The model's answer could not be used (${why}); the look is not counted and is tried again tomorrow.` };
	}
	const now = nowIso();
	const applied: string[] = [];
	app.db.exec("BEGIN");
	try {
		settleFindings(app);
		const remaining = curatorPlaces(app);
		const show = app.db.prepare("UPDATE curator_findings SET state = 'shown', why = ?, why_language = ?, shown_at = ? WHERE key = ? AND state = 'candidate'");
		for (const p of picks) {
			if (applied.length >= remaining) break;
			if (Number(show.run(p.why || null, ownerLanguage(app), now, p.key).changes) > 0) applied.push(p.key);
		}
		app.db.exec("COMMIT");
	} catch (e) {
		try {
			app.db.exec("ROLLBACK");
		} catch {}
		throw e;
	}
	return counted(
		applied,
		applied.length ? `${applied.length} new finding(s) shown.` : `The model chose none of the ${candidates.length} candidate(s).`,
	);
}

// ------------------------------------------------------------------ operations (§4.3)

const getFinding = (app: Reelix, key: string): Finding | undefined => {
	const r = app.db.prepare("SELECT * FROM curator_findings WHERE key = ?").get(key) as Row | undefined;
	return r && toFinding(r);
};

function requireFinding(app: Reelix, key: string): Finding {
	const f = getFinding(app, key);
	if (!f) throw new ReelixError("not_found", `There is no finding ${key}.`);
	return f;
}

export type CollectionFindings = { looked_at?: string; next_look?: string; due: boolean; media_server: boolean; cleanup?: CleanupEstimate; findings: Finding[] };

/** A finding in plain words, for the agent and the terminal. */
function findingText(f: Finding): string {
	if (isScope(f.key)) {
		const s = f.facts as ScopeFacts;
		const who = s.scope === "maker" ? "director" : s.scope === "user_collection" ? "collection" : s.scope;
		return `${f.key} | not interested in anything more from the ${who} ${s.name}`;
	}
	const line = candidateLine(f).split(" | ").slice(1).join(" | ");
	const space = f.kind === "cull" ? (f.facts as CullFacts) : undefined;
	const detail = f.kind === "season_gap" ? ` | missing episodes: ${(f.facts as SeasonFacts).missing.join(", ")}`
		: f.kind === "user_collection_gap" ? ` | primary collection ID: ${(f.facts as UserCollectionGapFacts).primary.id} | also in collection IDs: ${((f.facts as UserCollectionGapFacts).also_in ?? []).map((c) => c.id).join(", ") || "none"}` : "";
	const est = space ? ` | about ${space.data.unknown ? "an unknown amount" : humanBytes(space.data.bytes)} freed with its data, ${space.entry.unknown ? "an unknown amount" : space.entry.bytes ? `${humanBytes(space.entry.bytes)} after ${space.entry.after_days} days` : "nothing"} by the entry alone` : "";
	return `${f.key} [${f.state}] | ${f.title_id} | ${line}${detail}${est}${f.why ? ` | comment: ${f.why}` : ""}`;
}

defineOperation({
	name: "collection.findings",
	summary: "The collection curator's findings: films missing from a series or by a director the owner collects, missing seasons, and films nobody played for two years that could be deleted",
	description: "Shown findings by default; `all` adds candidates not yet chosen and dismissed ones. A cull is only a suggestion: removing is library.remove with `cull` set to the finding's key, which runs its tests again at that moment, and requires the owner’s approval.",
	effect: "read",
	tool: "collection_findings",
	input: Type.Object({
		kind: Type.Optional(Type.Union([Type.Literal("user_collection_gap"), Type.Literal("collection_gap"), Type.Literal("maker_gap"), Type.Literal("season_gap"), Type.Literal("cull")])),
		all: Type.Optional(Type.Boolean()),
		state: Type.Optional(Type.Union([Type.Literal("shown"), Type.Literal("dismissed"), Type.Literal("all")])),
		collection_id: Type.Optional(Type.String({ minLength: 1 })),
	}),
	async run(ctx, i) {
		settleFindings(ctx.app);
		const state = i.state ?? (i.all ? "all" : "shown");
		const states = state === "all" ? ["candidate", "shown", "dismissed"] : [state];
		const rows = (ctx.app.db.prepare(`SELECT * FROM curator_findings WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY shown_at DESC, first_seen DESC`).all(...states) as Row[]).map(toFinding);
		return { ...lookSchedule(ctx.app), media_server: !!activeMediaServer(ctx.app), cleanup: cleanupEstimate(ctx.app), findings: rows.filter((f) => {
			if (i.kind && f.kind !== i.kind) return false;
			if (!i.collection_id) return true;
			if (f.kind !== "user_collection_gap") return false;
			if (isScope(f.key)) return f.key === userCollectionScope(i.collection_id);
			if (f.state === "dismissed") {
				return !!ctx.app.db.prepare("SELECT 1 FROM collection_items WHERE collection_id = ? AND title_id = ?").get(i.collection_id, f.title_id);
			}
			return userCollectionIds(f.facts as UserCollectionGapFacts).includes(i.collection_id);
		}) } satisfies CollectionFindings;
	},
	toText: (o: CollectionFindings) =>
		[
			o.looked_at ? `Last look ${o.looked_at.slice(0, 10)}; next ${o.due ? "is due" : `on ${o.next_look!.slice(0, 10)}`}.` : "No look yet.",
			o.media_server ? "" : "No media server: culls are impossible.",
			o.findings.map(findingText).join("\n") || "No findings.",
		]
			.filter(Boolean)
			.join("\n"),
});

defineOperation({
	name: "collection.dismiss",
	summary: 'Dismiss a finding or mute a whole collection, director or show. For a user collection gap with multiple collections, specify collection_id. On a cull this means "Keep".',
	effect: "write",
	tool: "collection_dismiss",
	input: Type.Object({ key: Type.String(), scope: Type.Optional(Type.Boolean()), collection_id: Type.Optional(Type.String({ minLength: 1 })) }),
	positional: ["key"],
	async run(ctx, i) {
		const f = requireFinding(ctx.app, i.key);
		if (isScope(f.key)) throw new ReelixError("invalid_input", `${f.key} is already a dismissal.`);
		const now = nowIso();
		if (i.collection_id !== undefined && (!i.scope || f.kind !== "user_collection_gap")) {
			throw new ReelixError("invalid_input", "collection_id applies only to a user collection gap with scope=true.");
		}
		let dismissed = f.key;
		if (i.scope) {
			let scope = scopeOf(f);
			if (f.kind === "user_collection_gap") {
				const ids = userCollectionIds(f.facts as UserCollectionGapFacts);
				const id = i.collection_id ?? (ids.length === 1 ? ids[0] : undefined);
				if (!id || !ids.includes(id)) throw new ReelixError("invalid_input", "Choose a collection_id from this finding's primary or secondary collections.");
				const collection = eligibleCollectionsForTitle(ctx.app, f.title_id, new Set()).find((c) => c.id === id);
				if (!collection) throw new ReelixError("invalid_input", "The title is no longer in that collection.");
				scope = { key: userCollectionScope(id), scope: "user_collection", name: collection.name };
			}
			if (!scope) throw new ReelixError("invalid_input", "A cull has no wider dismissal: Keep is for this film.");
			dismissed = scope.key;
			const facts: ScopeFacts = { scope: scope.scope, name: scope.name, key: f.key };
			ctx.app.db
				.prepare("INSERT INTO curator_findings (key, kind, title_id, facts_json, state, first_seen, closed_at) VALUES (?, ?, ?, ?, 'dismissed', ?, ?) ON CONFLICT(key) DO UPDATE SET facts_json = excluded.facts_json, state = 'dismissed', closed_at = excluded.closed_at")
				.run(scope.key, f.kind, f.title_id, JSON.stringify(facts), now, now);
			if (f.kind === "user_collection_gap") {
				const dismissedScopes = new Set((ctx.app.db.prepare("SELECT key FROM curator_findings WHERE key LIKE 'dismiss:%' AND state = 'dismissed'").all() as { key: string }[]).map((r) => r.key));
				const updateFacts = ctx.app.db.prepare("UPDATE curator_findings SET facts_json = ? WHERE key = ?");
				const close = ctx.app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ? WHERE key = ?");
				for (const o of openFindings(ctx.app)) {
					if (o.kind !== "user_collection_gap" || !userCollectionIds(o.facts as UserCollectionGapFacts).some((id) => userCollectionScope(id) === scope.key)) continue;
					const cols = eligibleCollectionsForTitle(ctx.app, o.title_id, dismissedScopes);
					if (cols.length > 0) {
						updateFacts.run(JSON.stringify({ ...(o.facts as UserCollectionGapFacts), primary: cols[0]!, also_in: cols.slice(1) }), o.key);
					} else {
						close.run(now, o.key);
					}
				}
			} else {
				// Mark the initiating row and its siblings as scope-closed ('done'), keeping explicit per-item dismissals distinct.
				ctx.app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ? WHERE key = ?").run(now, f.key);
				for (const o of openFindings(ctx.app)) if (scopeOf(o)?.key === scope.key) ctx.app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ? WHERE key = ?").run(now, o.key);
			}
		} else {
			ctx.app.db.prepare("UPDATE curator_findings SET state = 'dismissed', closed_at = ? WHERE key = ?").run(now, f.key);
		}
		ctx.app.emit({ type: "collection" });
		return { dismissed };
	},
	toText: (o: { dismissed: string }) => `Dismissed ${o.dismissed}.`,
});

defineOperation({
	name: "collection.restore",
	tool: "collection_restore",
	summary: "Undo a dismissal of the collection curator",
	description: "A finding that was shown goes back on the tab while fewer than twelve are open; otherwise, and for every cull, it is a candidate again and a later look may show it.",
	effect: "write",
	input: Type.Object({ key: Type.String() }),
	positional: ["key"],
	async run(ctx, i) {
		const f = requireFinding(ctx.app, i.key);
		if (f.state !== "dismissed") throw new ReelixError("invalid_input", `${f.key} is not dismissed.`);
		// Back on the tab only if it was there, a place is left among the twelve, and it is not a cull: a cull's evidence
		// is as old as its dismissal, so it waits as a candidate for a look to prove it again (§3.3).
		const back = (key: string) => {
			const was = getFinding(ctx.app, key);
			if (!was) return;
			// Only reopen rows closed by the scope itself ('done'); leave explicit individual dismissals untouched.
			if (isScope(f.key) ? was.state !== "done" : was.state !== "dismissed") return;
			if (was.kind === "user_collection_gap") {
				const dismissedScopes = new Set((ctx.app.db.prepare("SELECT key FROM curator_findings WHERE key LIKE 'dismiss:%' AND state = 'dismissed'").all() as { key: string }[]).map((r) => r.key));
				const cols = eligibleCollectionsForTitle(ctx.app, was.title_id, dismissedScopes);
				if (hasPlayableFiles(ctx.app, was.title_id) || !!ctx.app.db.prepare("SELECT 1 FROM follows WHERE title_id = ? AND season IS NULL").get(was.title_id) || !cols.length) {
					ctx.app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ? WHERE key = ?").run(nowIso(), key);
					return;
				}
				const nextFacts: UserCollectionGapFacts = { ...(was.facts as UserCollectionGapFacts), primary: cols[0]!, also_in: cols.slice(1) };
				ctx.app.db.prepare("UPDATE curator_findings SET facts_json = ? WHERE key = ?").run(JSON.stringify(nextFacts), key);
			}
			if (was.shown_at && was.kind !== "cull" && shownCount(ctx.app) < OPEN_MAX) ctx.app.db.prepare("UPDATE curator_findings SET state = 'shown', closed_at = NULL WHERE key = ?").run(key);
			else ctx.app.db.prepare("UPDATE curator_findings SET state = 'candidate', why = NULL, why_language = NULL, shown_at = NULL, closed_at = NULL WHERE key = ?").run(key);
		};
		if (isScope(f.key)) {
			ctx.app.db.prepare("DELETE FROM curator_findings WHERE key = ?").run(f.key);
			back((f.facts as ScopeFacts).key);
		} else {
			const parent = scopeOf(f);
			if (parent && f.kind !== "user_collection_gap" && getFinding(ctx.app, parent.key)?.state === "dismissed") {
				throw new ReelixError("invalid_input", "Restore the wider dismissal first.");
			}
			back(f.key);
		}
		ctx.app.emit({ type: "collection" });
		const now = getFinding(ctx.app, isScope(f.key) ? (f.facts as ScopeFacts).key : f.key);
		return { restored: f.key, shown: now?.state === "shown" };
	},
	toText: (o: { restored: string; shown: boolean }) => `Restored ${o.restored}${o.shown ? "" : "; it is a candidate again, for a later look to choose"}.`,
});

export type CullCheck = { ok: true; facts: CullFacts } | { ok: false; reason: CullRefusal | "not_shown" };

/** A finding that is a cull, or a refusal. */
function requireCullFinding(app: Reelix, key: string): Finding {
	const f = requireFinding(app, key);
	if (f.kind !== "cull" || isScope(f.key)) throw new ReelixError("invalid_input", `${f.key} is not a cull.`);
	return f;
}

/** §3.3 again for one cull, with evidence read now: its facts are renewed, or the finding closes and says why. */
async function checkCull(app: Reelix, f: Finding): Promise<CullCheck> {
	const evidence = await watchEvidence(app);
	const live = getFinding(app, f.key);
	if (!live || live.state !== "shown") return { ok: false, reason: (live?.facts as CullFacts | undefined)?.closed ?? "not_shown" };
	const row = app.db.prepare("SELECT * FROM titles WHERE id = ?").get(f.title_id) as TitleRow | undefined;
	const r = row && row.tmdb_id ? cullTests(app, row, evidence) : { refused: "gone" as const };
	if ("facts" in r) {
		app.db.prepare("UPDATE curator_findings SET facts_json = ? WHERE key = ?").run(JSON.stringify(r.facts), f.key);
		return { ok: true, facts: r.facts };
	}
	app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ?, facts_json = ? WHERE key = ?").run(nowIso(), JSON.stringify({ ...f.facts, closed: r.refused }), f.key);
	app.emit({ type: "collection" });
	return { ok: false, reason: r.refused };
}

/**
 * What `library.remove` requires when the removal acts on a cull: the finding is on the tab and about this title,
 * and every test holds at this moment, whatever a dialog checked earlier. A refusal's code is `cull_<reason>`.
 */
export async function requireCull(app: Reelix, key: string, titleId: string): Promise<void> {
	const f = requireCullFinding(app, key);
	if (f.title_id !== titleId) throw new ReelixError("invalid_input", `${key} is about ${f.title_id}, not ${titleId}.`);
	if (hasAnyCollectionItem(app, titleId) || (f.state === "done" && (f.facts as CullFacts).closed === "in_collection")) {
		if (f.state !== "done" && f.state !== "dismissed") {
			app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ?, facts_json = ? WHERE key = ?").run(nowIso(), JSON.stringify({ ...f.facts, closed: "in_collection" }), f.key);
			app.emit({ type: "collection" });
		}
		throw new ReelixError("cull_in_collection", "The cull no longer holds (in_collection); nothing was removed and the finding is closed.");
	}
	if (f.state !== "shown") throw new ReelixError("cull_not_shown", "The cull is no longer an open cleanup suggestion; nothing was removed.");
	const r = await checkCull(app, f);
	if (!r.ok) throw new ReelixError(`cull_${r.reason}`, `The cull no longer holds (${r.reason}); nothing was removed and the finding is closed.`);
}

defineOperation({
	name: "collection.cull_check",
	tool: "collection_cull_check",
	summary: "Check a cull again before removing: every test is run for this one film; when one no longer holds the finding closes and says why",
	effect: "read",
	input: Type.Object({ key: Type.String() }),
	positional: ["key"],
	async run(ctx, i): Promise<CullCheck> {
		const finding = requireCullFinding(ctx.app, i.key);
		if (finding.state !== "shown") return { ok: false, reason: (finding.facts as CullFacts).closed ?? "not_shown" };
		return checkCull(ctx.app, finding);
	},
	toText: (o: CullCheck) => o.ok
		? `The cull still holds. Estimated with its data: ${humanBytes(o.facts.data.bytes)}${o.facts.data.unknown ? " (some sizes unknown)" : ""}. Estimated for the entry alone: ${humanBytes(o.facts.entry.bytes)} after ${o.facts.entry.after_days} days${o.facts.entry.unknown ? " (some sizes unknown)" : ""}. Pass this key as cull to library_remove for approval.`
		: `This cull is unavailable for removal (${o.reason}).`,
});
