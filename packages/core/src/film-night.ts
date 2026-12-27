import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import { consumeApproval } from "./approvals.ts";
import { FILM_GENRES, type TmdbFilmFacts, type TmdbSearchItem, tmdbGenreId } from "./clients/tmdb.ts";
import { LANGUAGES, type Language, TMDB_LOCALES } from "./config.ts";
import { json, kvGet } from "./db.ts";
import { downloader } from "./downloader.ts";
import { addDownload, getDownload, requestIntentHash, resumeAdd } from "./downloads.ts";
import { hasPlayableFiles } from "./collections.ts";
import { tr } from "./i18n.ts";
import { addInbox } from "./inbox.ts";
import { markOutside } from "./outside.ts";
import { defineOperation } from "./registry.ts";
import { activeHidden, getHandle, searchReleases } from "./releases.ts";
import { type TitleRow, fetchTitle, getTitle, normaliseTitleId, requireTitle, rowToTitle } from "./titles.ts";
import { watchHistory } from "./trends.ts";
import { ReelixError, errorMessage, newId, nowIso } from "./util.ts";

/*
 * Film night (docs/film-night.md): a plan for one evening, three films chosen by the agent among candidates code
 * offered, a vote by invitation, and the winner made ready before the evening. Everything that must be exact is
 * here: the limits, who may open and decide, the count, the deadlines, which ballot a token reaches, and what an
 * attempt may download. The guest listener, the tick and the agent's jobs are the server's (packages/server/src/film-night*.ts).
 */

export type FilmNightState = "draft" | "voting" | "decided" | "ready" | "done" | "cancelled";
export type FilmLimits = { max_minutes?: number; exclude_genres?: string[]; collection_id?: string; collection_name?: string; include_watched?: boolean };
export type Availability = "yes" | "no" | "unknown" | "owned";
export type AttemptState = "choosing" | "downloading" | "filed" | "gave_up";

/** A candidate code offered: the agent picks among these only. */
export type PoolFilm = { id: string; name: string; year?: number; runtime?: number; genres: string[]; owned: boolean; source: "library" | "collection" | "discover" | "recommended" | "trending"; overview?: string };

/** What a guest is shown of one film, in one language (§4.4). */
export type GuestFilm = { title: string; overview: string; genres: string[] };
export type FilmFacts = { year?: number; runtime?: number; poster_path: string | null; langs: Record<Language, GuestFilm> };

const LIVE: FilmNightState[] = ["voting", "decided", "ready"];
const OPEN: FilmNightState[] = ["draft", ...LIVE];
const MAX_POOL = 40;
const PICKS_MIN = 3;
const PICKS_MAX = 5;
const VOTED = 3;
/** Between the end of voting and the evening, and the shortest vote (§5.4). */
const CLOSE_GAP_MIN_MS = 6 * 3600_000;
const CLOSE_GAP_DEFAULT_MS = 24 * 3600_000;
const VOTE_MIN_MS = 3600_000;
/** After this the plan is over and every invitation dead (§3). */
export const AFTER_START_MS = 6 * 3600_000;
export const FILM_FETCH_CUTOFF_MS = 2 * 3600_000;
const DRAFT_DAYS = 7;
const BALLOTS_KEPT_DAYS = 30;
export const NAME_MAX = 24;

// ------------------------------------------------------------------ rows

type PlanRow = {
	id: string;
	sentence: string;
	wishes: string | null;
	starts_at: string;
	closes_at: string;
	guests: number;
	limits_json: string;
	pool_json: string;
	left_out_json: string;
	state: FilmNightState;
	revision: number;
	order_json: string | null;
	count_json: string | null;
	nobody_voted: number | null;
	current: number | null;
	why: string | null;
	notified_json: string;
	thread_id: string | null;
	created_at: string;
	opened_at: string | null;
	decided_at: string | null;
	ended_at: string | null;
};
type CandidateRow = { plan: string; position: number; title_id: string; reason: string; by_owner: number; breaks_json: string; owned: number; available: Availability; available_note: string | null; facts_json: string | null };
type InviteRow = { plan: string; number: number; token_hash: string | null; name: string | null; ticks_json: string | null; favourite: number | null; cast_at: string | null; changed_at: string | null };
export type AttemptRow = { id: number; plan: string; position: number; title_id: string; state: AttemptState; job_run_id: string | null; hash: string | null; why: string | null; created_at: string; ended_at: string | null };

export type FilmNightPlan = Omit<PlanRow, "limits_json" | "pool_json" | "left_out_json" | "order_json" | "count_json" | "nobody_voted" | "notified_json"> & {
	limits: FilmLimits;
	left_out: Record<string, number>;
	order: number[] | null;
	nobody_voted: boolean;
};

export type PlanCandidate = { position: number; title_id: string; name: string; year?: number; runtime?: number; genres: string[]; poster_path: string | null; overview?: string; reason: string; by_owner: boolean; breaks: string[]; owned: boolean; available: Availability; available_note: string | null };
export type Ballot = { number: number; owner: boolean; invited: boolean; name: string | null; ticks: number[]; favourite: number | null; cast_at: string | null };
export type Count = { order: number[]; ticks: Record<number, number>; favourites: Record<number, number>; ballots: number; nobody: boolean };
export type FilmNightView = { plan: FilmNightPlan; candidates: PlanCandidate[]; ballots: Ballot[]; count: Count; attempts: AttemptRow[]; /** The plan's steps in the ledger, as the Activity view shows them. */
	record: { id: number; op: string; actor: string; status: string; error: string | null; title_id: string | null; title_name: string | null; started_at: string; finished_at: string | null; input_json: string }[]; time_zone: string };

const toPlan = ({ limits_json, pool_json: _pool, left_out_json, order_json, count_json: _count, nobody_voted, notified_json: _n, ...r }: PlanRow): FilmNightPlan => ({ ...r, limits: json(limits_json, {}), left_out: json(left_out_json, {}), order: json(order_json, null), nobody_voted: !!nobody_voted });

const planRow = (app: Reelix, id: string) => app.db.prepare("SELECT * FROM film_nights WHERE id = ?").get(id) as PlanRow | undefined;

function requirePlan(app: Reelix, id: string): PlanRow {
	const p = planRow(app, id.trim());
	if (!p) throw new ReelixError("not_found", `No film night ${id}.`);
	return p;
}

const candidateRows = (app: Reelix, plan: string) => app.db.prepare("SELECT * FROM film_night_candidates WHERE plan = ? ORDER BY position").all(plan) as CandidateRow[];
const inviteRows = (app: Reelix, plan: string) => app.db.prepare("SELECT * FROM film_night_invites WHERE plan = ? ORDER BY number").all(plan) as InviteRow[];
export const attemptsOf = (app: Reelix, plan: string) => app.db.prepare("SELECT * FROM film_night_attempts WHERE plan = ? ORDER BY id").all(plan) as AttemptRow[];
export const attemptAt = (app: Reelix, plan: string, position: number) => app.db.prepare("SELECT * FROM film_night_attempts WHERE plan = ? AND position = ?").get(plan, position) as AttemptRow | undefined;

/** The server's own zone: the evening is said in it (§3). */
export const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Tell the web app and the guest listener that a plan changed. */
function changed(app: Reelix, id: string): void {
	const p = planRow(app, id);
	app.emit({ type: "film_night", id, state: p?.state });
}

/** The plans not yet over: the tick looks at these, and the listener runs while one is live. */
export const openPlans = (app: Reelix) => (app.db.prepare(`SELECT * FROM film_nights WHERE state IN (${OPEN.map(() => "?").join(",")}) ORDER BY created_at`).all(...OPEN) as PlanRow[]).map(toPlan);
export const livePlan = (app: Reelix) => openPlans(app).find((p) => LIVE.includes(p.state));

/** One change to a plan at a time: a fetch, a cancel, a close and the tick's steps wait for each other (§6.1). */
const locks = new Map<string, Promise<unknown>>();
export async function withPlan<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
	const before = locks.get(id) ?? Promise.resolve();
	const run = before.then(fn, fn);
	const tail = run.catch(() => undefined);
	locks.set(id, tail);
	try {
		return await run;
	} finally {
		if (locks.get(id) === tail) locks.delete(id);
	}
}

// ------------------------------------------------------------------ the exact limits (§4.1)

/** The limits a film breaks, in words; empty when it fits. A film with no running time fails a running-time limit. */
export function limitBreaks(limits: FilmLimits, f: { runtime?: number | null; genres: string[] }): string[] {
	const out: string[] = [];
	if (limits.max_minutes) {
		if (!f.runtime) out.push("no running time in TMDB");
		else if (f.runtime > limits.max_minutes) out.push(`over ${limits.max_minutes} minutes`);
	}
	for (const g of limits.exclude_genres ?? []) if (f.genres.some((x) => x.toLowerCase() === g.toLowerCase())) out.push(`genre ${g}`);
	return out;
}

function checkLimits(app: Reelix, l: FilmLimits): FilmLimits {
	const exclude = [...new Set((l.exclude_genres ?? []).map((g) => g.trim()).filter(Boolean))];
	for (const g of exclude) if (!FILM_GENRES.some((x) => x.toLowerCase() === g.toLowerCase())) throw new ReelixError("invalid_input", `"${g}" is not one of TMDB's film genres: ${FILM_GENRES.join(", ")}.`);
	let collection_id: string | undefined;
	let collection_name: string | undefined;
	if (l.collection_id?.trim()) {
		const row = app.db.prepare("SELECT id, name FROM collections WHERE id = ?").get(l.collection_id.trim()) as { id: string; name: string } | undefined;
		if (!row) throw new ReelixError("not_found", `Collection "${l.collection_id}" was not found.`);
		collection_id = row.id;
		collection_name = row.name;
	}
	return {
		...(l.max_minutes ? { max_minutes: l.max_minutes } : {}),
		...(exclude.length ? { exclude_genres: exclude.map((g) => FILM_GENRES.find((x) => x.toLowerCase() === g.toLowerCase())!) } : {}),
		...(collection_id ? { collection_id, collection_name } : {}),
		...(l.include_watched ? { include_watched: true } : {}),
	};
}

// ------------------------------------------------------------------ candidates (§4.2)

const IN_LIBRARY = "(t.library_folder IS NOT NULL OR EXISTS (SELECT 1 FROM files f WHERE f.title_id = t.id))";
const ownedNow = (app: Reelix, titleId: string) => !!app.db.prepare(`SELECT 1 FROM titles t WHERE t.id = ? AND ${IN_LIBRARY}`).get(titleId);

/** A film is ready when a video of it is on disk (§6.2). */
export function filmOnDisk(app: Reelix, titleId: string): boolean {
	const files = app.db.prepare("SELECT dest FROM files WHERE title_id = ? AND kind IN ('video', 'disc')").all(titleId) as { dest: string }[];
	return files.some((f) => existsSync(f.dest));
}

const poolOf = (r: TitleRow, source: PoolFilm["source"], owned: boolean): PoolFilm => {
	const t = rowToTitle(r);
	return { id: t.id, name: t.name, year: t.year ?? undefined, runtime: t.runtime_min ?? undefined, genres: t.genres, owned, source, overview: t.overview?.slice(0, 200) || undefined };
};

/** Up to 40 films that pass the exact limits: unwatched owned films, TMDB's discover, recommendations for the seeds, this week's trending. */
export async function filmCandidates(app: Reelix, limits: FilmLimits, seeds: string[]): Promise<{ pool: PoolFilm[]; left_out: Record<string, number> }> {
	const tmdb = app.tmdb();
	const history = await watchHistory(app).catch(() => undefined);
	const watched = new Set((history?.titles ?? []).filter((w) => w.kind === "movie" && w.watched && w.tmdb_id).map((w) => `movie:${w.tmdb_id}`));
	const pool: PoolFilm[] = [];
	const left_out: Record<string, number> = {};
	const seen = new Set<string>();
	const leave = (why: string[]) => {
		for (const w of why) left_out[w] = (left_out[w] ?? 0) + 1;
	};
	const take = (f: PoolFilm) => {
		const why = limitBreaks(limits, f);
		if (why.length) return leave(why);
		pool.push(f);
	};

	if (limits.collection_id) {
		const members = app.db
			.prepare(
				`SELECT t.* FROM collection_items ci
				 JOIN titles t ON t.id = ci.title_id
				 WHERE ci.collection_id = ?
				 ORDER BY ci.position ASC, ci.title_id ASC`,
			)
			.all(limits.collection_id) as TitleRow[];
		for (const r of members) {
			if (r.kind !== "movie") {
				leave(["not a film"]);
				continue;
			}
			if (r.tmdb_id === null) {
				leave(["local title (no TMDB id)"]);
				continue;
			}
			if (!limits.include_watched && watched.has(r.id)) {
				leave(["already watched"]);
				continue;
			}
			if (!r.runtime_min) await fetchTitle(app, "movie", r.tmdb_id).catch(() => undefined);
			const fresh = app.db.prepare("SELECT * FROM titles WHERE id = ?").get(r.id) as TitleRow | undefined;
			if (!fresh) continue;
			const why = limitBreaks(limits, { runtime: fresh.runtime_min, genres: rowToTitle(fresh).genres });
			if (why.length) {
				leave(why);
				continue;
			}
			if (pool.length < MAX_POOL) pool.push(poolOf(fresh, "collection", hasPlayableFiles(app, r.id)));
		}
		return { pool, left_out };
	}

	const owned = app.db.prepare(`SELECT t.* FROM titles t WHERE t.kind = 'movie' AND t.tmdb_id IS NOT NULL AND ${IN_LIBRARY} ORDER BY t.updated_at DESC`).all() as TitleRow[];
	for (const r of owned) {
		if (pool.length >= MAX_POOL) return { pool, left_out };
		seen.add(r.id);
		if (watched.has(r.id)) continue;
		// An older row without its running time is read again from TMDB.
		if (!r.runtime_min) await fetchTitle(app, "movie", r.tmdb_id!).catch(() => undefined);
		take(poolOf(app.db.prepare("SELECT * FROM titles WHERE id = ?").get(r.id) as TitleRow, "library", true));
	}

	const without = (limits.exclude_genres ?? []).map(tmdbGenreId).filter((x): x is number => x !== undefined);
	const lists: { source: PoolFilm["source"]; items: Promise<TmdbSearchItem[]> }[] = [
		{ source: "discover", items: tmdb.discoverFilms({ maxMinutes: limits.max_minutes, withoutGenres: without }) },
		...seeds.map((s) => {
			const m = /^(movie|tv):(\d+)$/.exec(s.trim());
			return { source: "recommended" as const, items: m ? tmdb.recommendations(m[1] as "movie" | "tv", Number(m[2])) : Promise.resolve([]) };
		}),
		{ source: "trending", items: tmdb.trending("movie", "week") },
	];
	for (const l of lists) {
		const items = await l.items.catch(() => [] as TmdbSearchItem[]);
		for (const x of items.filter((i) => i.media_type === "movie")) {
			if (pool.length >= MAX_POOL) break;
			const id = `movie:${x.id}`;
			if (seen.has(id) || watched.has(id)) continue;
			seen.add(id);
			// A genre to leave out is seen in the list already; the running time needs the film's own page.
			const listed = (x.genre_ids ?? []).map((g) => FILM_GENRES.find((n) => tmdbGenreId(n) === g)).filter((n): n is string => !!n);
			const early = limitBreaks({ exclude_genres: limits.exclude_genres }, { genres: listed });
			if (early.length) {
				leave(early);
				continue;
			}
			try {
				const t = getTitle(app, id)?.runtime_min ? getTitle(app, id)! : await fetchTitle(app, "movie", x.id);
				take({ id, name: t.name, year: t.year ?? undefined, runtime: t.runtime_min ?? undefined, genres: t.genres, owned: ownedNow(app, id), source: l.source, overview: t.overview?.slice(0, 200) || undefined });
			} catch {
				leave(["TMDB did not answer"]);
			}
		}
	}
	return { pool, left_out };
}

// ------------------------------------------------------------------ the deadline (§5.4)

/** A time the owner gave: "2026-12-11T20:00" is the server's local time. */
function parseTime(s: string, what: string): Date {
	const d = new Date(s.trim());
	if (Number.isNaN(d.getTime())) throw new ReelixError("invalid_input", `${what} "${s}" is not a date and time (use 2026-12-11T20:00, the server's local time).`);
	return d;
}

/** When voting ends: the given time if it keeps 6 hours before the evening and an hour of voting; otherwise the day before, or 6 hours before. */
export function closingTime(starts: Date, given: Date | undefined, now = new Date()): Date {
	const latest = starts.getTime() - CLOSE_GAP_MIN_MS;
	const earliest = now.getTime() + VOTE_MIN_MS;
	if (given) {
		if (given.getTime() > latest) throw new ReelixError("invalid_input", "Voting must close at least 6 hours before the evening, so the winner can be fetched.");
		if (given.getTime() < earliest) throw new ReelixError("too_late", "Voting must last at least an hour.");
		return given;
	}
	const usual = starts.getTime() - CLOSE_GAP_DEFAULT_MS;
	if (usual >= earliest) return new Date(usual);
	if (latest >= earliest) return new Date(latest);
	throw new ReelixError("too_late", "Too late for a vote: voting needs an hour and must end 6 hours before the evening. Offer no vote; choose the film with the owner here in chat.");
}

// ------------------------------------------------------------------ availability (§4.3)

/** One release search: `yes` when a visible release exists, `no` when every site answered without one, else `unknown`. */
export async function availability(app: Reelix, titleId: string): Promise<{ available: Availability; note: string | null }> {
	try {
		const r = await searchReleases(app, { title: requireTitle(app, titleId), limit: 1 });
		if (r.total > 0) return { available: "yes", note: null };
		const failed = r.indexers.filter((i) => !i.ok).length;
		if (r.indexers.length && !failed) return { available: "no", note: null };
		return { available: "unknown", note: r.indexers.length ? tr(app, "film_night.indexersMissing", { failed, total: r.indexers.length }) : tr(app, "film_night.indexersNone") };
	} catch (e) {
		return { available: "unknown", note: tr(app, "film_night.indexersError", { error: errorMessage(e) }) };
	}
}

// ------------------------------------------------------------------ the count (§5.4)

const ticksOf = (r: Pick<InviteRow, "ticks_json">) => json<number[]>(r.ticks_json, []);

/** Most ticks wins; then most favourites; then the film placed higher. Nobody voted: the first film. */
export function countVotes(ballots: { ticks: number[]; favourite: number | null; cast_at: string | null }[]): Count {
	const ticks: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
	const favourites: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
	const cast = ballots.filter((b) => b.cast_at);
	for (const b of cast) {
		for (const p of new Set(b.ticks)) if (p in ticks) ticks[p]!++;
		if (b.favourite && b.favourite in favourites) favourites[b.favourite]!++;
	}
	const order = [1, 2, 3].sort((a, b) => ticks[b]! - ticks[a]! || favourites[b]! - favourites[a]! || a - b);
	return { order, ticks, favourites, ballots: cast.length, nobody: !cast.length };
}

const ballotOf = (r: InviteRow): Ballot => ({ number: r.number, owner: r.number === 0, invited: !!r.token_hash, name: r.name, ticks: ticksOf(r), favourite: r.favourite, cast_at: r.cast_at });

// ------------------------------------------------------------------ reading a plan

function candidateView(app: Reelix, c: CandidateRow): PlanCandidate {
	const t = getTitle(app, c.title_id);
	const breaks = json<string[]>(c.breaks_json, []).map((reason) => {
		const minutes = /^over (\d+) minutes$/.exec(reason)?.[1];
		if (minutes) return tr(app, "film_night.overMinutes", { minutes });
		if (reason === "no running time in TMDB") return tr(app, "film_night.missingRuntime");
		return reason.startsWith("genre ") ? tr(app, "film_night.excludedGenre", { genre: reason.slice(6) }) : reason;
	});
	return { position: c.position, title_id: c.title_id, name: t?.name ?? c.title_id, year: t?.year ?? undefined, runtime: t?.runtime_min ?? undefined, genres: t?.genres ?? [], poster_path: t?.poster_path ?? null, overview: t?.overview ?? undefined, reason: c.reason, by_owner: !!c.by_owner, breaks, owned: !!c.owned, available: c.available, available_note: c.available_note };
}

export function filmNightView(app: Reelix, id: string): FilmNightView {
	const p = requirePlan(app, id);
	const ballots = inviteRows(app, p.id).map(ballotOf);
	const record = app.db
		.prepare(
			`SELECT a.id, a.op, a.actor, a.status, a.error, a.title_id, t.name AS title_name, a.started_at, a.finished_at, a.input_json FROM actions a LEFT JOIN titles t ON t.id = a.title_id
			 WHERE a.op LIKE 'film_night.%' AND (json_extract(a.input_json, '$.id') = ? OR json_extract(a.input_json, '$.plan') = ?) ORDER BY a.id`,
		)
		.all(p.id, p.id) as FilmNightView["record"];
	return { plan: toPlan(p), candidates: candidateRows(app, p.id).map((c) => candidateView(app, c)), ballots, count: json<Count | null>(p.count_json, null) ?? countVotes(ballots), attempts: attemptsOf(app, p.id), record, time_zone: timeZone() };
}

const when = (iso: string) => `${new Date(iso).toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })} (${timeZone()})`;

/** The plan as the agent and the chat channels read it: never a token; guests' names as outside text. */
export function filmNightText(v: FilmNightView, includeGuestNames = false): string {
	const p = v.plan;
	const lines = [`Film night ${p.id}: ${when(p.starts_at)}, ${p.guests} people. State: ${p.state} (revision ${p.revision}).`];
	if (p.state === "draft" || p.state === "voting") lines.push(`Voting closes ${when(p.closes_at)}.`);
	const limits = [p.limits.max_minutes ? `at most ${p.limits.max_minutes} minutes` : "", p.limits.exclude_genres?.length ? `no ${p.limits.exclude_genres.join(", ")}` : ""].filter(Boolean);
	if (limits.length) lines.push(`Limits: ${limits.join("; ")}.`);
	for (const c of v.candidates) {
		const facts = [c.year, c.runtime ? `${c.runtime} min` : "", c.owned ? "in the library" : `available: ${c.available}${c.available_note ? ` (${c.available_note})` : ""}`, ...c.breaks.map((b) => `breaks the limit: ${b}`)].filter(Boolean).join(", ");
		lines.push(`${c.position <= VOTED ? c.position : `reserve ${c.position}`}. ${c.name} [${c.title_id}] (${facts})${p.state !== "draft" && c.position <= VOTED ? `: ${v.count.ticks[c.position]} ticks, ${v.count.favourites[c.position]} favourites` : ""}`);
	}
	if (p.state === "voting") {
		lines.push(`Ballots: ${v.count.ballots} of ${v.ballots.length} cast.`);
		lines.push("Invitations are copied by the owner in the web app only; you never see them.");
	}
	if (includeGuestNames) {
		const guests = v.ballots.filter((b) => !b.owner && b.name);
		if (guests.length) lines.push(`Guests' names:\n${markOutside("guests", guests.map((b) => `${b.number}: ${b.name}`).join("\n"), 2000)}`);
	}
	if (p.state === "draft") lines.push("Voting is opened by the owner alone, with Open voting on the card in the web app.");
	if (p.order) lines.push(`Count: ${p.order.join(" > ")}${p.nobody_voted ? " (nobody voted; the first pick won)" : ""}. Being made ready: ${p.current ?? "-"}.`);
	for (const a of v.attempts) lines.push(`Attempt for ${a.position}: ${a.state}${a.hash ? ` (download ${a.hash.slice(0, 10)})` : ""}${a.why ? `: ${a.why}` : ""}`);
	if (p.why) lines.push(`Note: ${p.why}`);
	return lines.join("\n");
}

// ------------------------------------------------------------------ the owner's decisions

/** Only the owner decides (§7): an owner actor, or the owner's yes to exactly this request. */
function ownerDecides(ctx: { app: Reelix; actor: string }, op: string, input: unknown): void {
	if (ctx.actor.startsWith("owner:") || consumeApproval(ctx.app, op, input, ctx.actor)) return;
	throw new ReelixError("owner_only", `${op} is the owner's decision: they use the card, or say so and confirm.`);
}

/** Decide the vote: count, set the film to make ready. Once only, and only from `voting`. */
export function decide(app: Reelix, id: string): boolean {
	const ballots = inviteRows(app, id).map(ballotOf);
	const count = countVotes(ballots);
	const res = app.db
		.prepare("UPDATE film_nights SET state = 'decided', order_json = ?, count_json = ?, nobody_voted = ?, current = ?, decided_at = ? WHERE id = ? AND state = 'voting'")
		.run(JSON.stringify(count.order), JSON.stringify(count), count.nobody ? 1 : 0, count.order[0]!, nowIso(), id);
	if (!Number(res.changes)) return false;
	const v = filmNightView(app, id);
	const film = v.candidates.find((c) => c.position === count.order[0]);
	notice(app, id, "decided", {
		title: tr(app, "film_night.decidedTitle", { name: film?.name ?? "?" }),
		body: count.nobody ? tr(app, "film_night.nobodyVoted") : tr(app, "film_night.decidedBody", { name: film?.name ?? "?", ticks: count.ticks[count.order[0]!], ballots: count.ballots }),
	});
	changed(app, id);
	return true;
}

type NoticeKey = "all_voted" | "decided" | "fell_back" | "ready" | "nothing" | "subtitle" | "cap";

/** What was said about a plan already, by key. */
export const notifiedOf = (app: Reelix, id: string) => json<Record<string, string>>(requirePlan(app, id).notified_json, {});

/** Remember a fact about what was said (the ready notice found no subtitle). */
export function markNotified(app: Reelix, id: string, key: string): void {
	app.db.prepare("UPDATE film_nights SET notified_json = ? WHERE id = ?").run(JSON.stringify({ ...notifiedOf(app, id), [key]: nowIso() }), id);
}

/** One notice of each kind per plan, through the dispatcher; it opens the plan's page (§1). */
export function notice(app: Reelix, id: string, key: NoticeKey | `${NoticeKey}:${string}`, n: { title: string; body: string; options?: string[]; urgent?: boolean; close?: boolean; jobRunId?: string }): boolean {
	const sent = notifiedOf(app, id);
	if (sent[key]) return false;
	const it = addInbox(app, { kind: n.options?.length ? "question" : "notice", title: n.title, body: n.body, options: n.options, source: "film_night", job_run_id: n.jobRunId, payload: { filmNight: id, ...(n.close ? { filmNightClose: id } : {}), ...(key === "nothing" ? { filmNightContinue: true } : {}), urgent: !!n.urgent } });
	sent[key] = it.id;
	app.db.prepare("UPDATE film_nights SET notified_json = ? WHERE id = ?").run(JSON.stringify(sent), id);
	return true;
}

/** A plan's film by position, by name. */
export const filmName = (app: Reelix, id: string, position: number) => getTitle(app, (app.db.prepare("SELECT title_id FROM film_night_candidates WHERE plan = ? AND position = ?").get(id, position) as { title_id: string } | undefined)?.title_id ?? "")?.name ?? String(position);

// ------------------------------------------------------------------ guests (§5.2): only through the guest listener

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** New tokens for every invitation of an open plan; the old ones stop working. The tokens are returned once and kept nowhere. */
export function replaceInvitations(app: Reelix, id: string): { number: number; token: string }[] {
	const p = requirePlan(app, id);
	if (p.state !== "voting" || Date.parse(p.closes_at) <= Date.now()) throw new ReelixError("invalid_input", "Invitations exist only while voting is open.");
	const set = app.db.prepare("UPDATE film_night_invites SET token_hash = ? WHERE plan = ? AND number = ?");
	const out: { number: number; token: string }[] = [];
	app.db.exec("BEGIN");
	try {
		for (const r of inviteRows(app, p.id).filter((r) => r.number > 0)) {
			const token = randomBytes(16).toString("base64url");
			set.run(hashToken(token), p.id, r.number);
			out.push({ number: r.number, token });
		}
		app.db.exec("COMMIT");
	} catch (e) {
		app.db.exec("ROLLBACK");
		throw e;
	}
	return out;
}

/** The invitation a token belongs to while it works (§5.2); undefined for an unknown or dead one alike. */
export function guestInvite(app: Reelix, token: string, now = Date.now()): { plan: PlanRow; invite: InviteRow } | undefined {
	if (!/^[A-Za-z0-9_-]{22}$/.test(token)) return undefined;
	const invite = app.db.prepare("SELECT * FROM film_night_invites WHERE token_hash = ? AND number > 0").get(hashToken(token)) as InviteRow | undefined;
	const plan = invite && planRow(app, invite.plan);
	if (!invite || !plan || !LIVE.includes(plan.state) || now >= Date.parse(plan.starts_at) + AFTER_START_MS) return undefined;
	return { plan, invite };
}

export type GuestView = {
	starts_at: string;
	time_zone: string;
	state: "voting" | "decided" | "ready";
	closes_at: string;
	films: ({ position: number; year?: number; runtime?: number; poster: boolean } & GuestFilm)[];
	ballot: { name: string | null; ticks: number[]; favourite: number | null; cast_at: string | null };
	result?: { winner: number; ticks: Record<number, number> };
};

/** What one invitation shows: only the stored TMDB facts, the dates, its own ballot, and the result (§4.4). */
export function guestView(app: Reelix, g: { plan: PlanRow; invite: InviteRow }, lang: Language): GuestView {
	const films = candidateRows(app, g.plan.id)
		.filter((c) => c.position <= VOTED)
		.map((c) => {
			const f = json<FilmFacts | null>(c.facts_json, null);
			const words = f?.langs[lang] ?? f?.langs.en ?? { title: "", overview: "", genres: [] };
			return { position: c.position, year: f?.year, runtime: f?.runtime, poster: !!f?.poster_path, title: words.title, overview: words.overview, genres: words.genres };
		});
	const state = g.plan.state as GuestView["state"];
	const order = json<number[] | null>(g.plan.order_json, null);
	const count = json<Count | null>(g.plan.count_json, null);
	return {
		starts_at: g.plan.starts_at,
		time_zone: timeZone(),
		state,
		closes_at: g.plan.closes_at,
		films,
		ballot: { name: g.invite.name, ticks: ticksOf(g.invite), favourite: g.invite.favourite, cast_at: g.invite.cast_at },
		...(order ? { result: { winner: order[0]!, ticks: count?.ticks ?? countVotes(inviteRows(app, g.plan.id).map(ballotOf)).ticks } } : {}),
	};
}

/** The poster of one of the three films, by position, for the listener to send from the poster cache. */
export function guestPosterPath(app: Reelix, g: { plan: PlanRow }, position: number): string | undefined {
	if (!(position >= 1 && position <= VOTED)) return undefined;
	const c = app.db.prepare("SELECT facts_json FROM film_night_candidates WHERE plan = ? AND position = ?").get(g.plan.id, position) as { facts_json: string | null } | undefined;
	return json<FilmFacts | null>(c?.facts_json, null)?.poster_path ?? undefined;
}

export type BallotInput = { name?: unknown; ticks?: unknown; favourite?: unknown };

/** A ballot's fields, checked: ticks and the favourite are positions 1 to 3, the favourite among the ticks, the name plain text. */
export function checkBallot(b: BallotInput, withName: boolean): { name: string | null; ticks: number[]; favourite: number | null } {
	const ticks = Array.isArray(b.ticks) ? b.ticks : null;
	if (!ticks || ticks.length > VOTED || !ticks.every((t) => Number.isInteger(t) && t >= 1 && t <= VOTED) || new Set(ticks).size !== ticks.length) throw new ReelixError("invalid_input", "Ticks are films 1 to 3, each once.");
	const favourite = b.favourite === undefined || b.favourite === null ? null : b.favourite;
	if (favourite !== null && !(Number.isInteger(favourite) && ticks.includes(favourite as number))) throw new ReelixError("invalid_input", "The favourite must be one of the ticked films.");
	let name: string | null = null;
	if (withName && b.name !== undefined && b.name !== null && b.name !== "") {
		if (typeof b.name !== "string") throw new ReelixError("invalid_input", "The name is text.");
		name = b.name.normalize("NFC").replace(/\s+/g, " ").trim();
		if (/[\u0000-\u001f\u007f-\u009f<>]/.test(name) || [...name].length > NAME_MAX) throw new ReelixError("invalid_input", `A first name of at most ${NAME_MAX} characters, as plain text.`);
		name ||= null;
	}
	return { name, ticks: (ticks as number[]).sort((a, b) => a - b), favourite: favourite as number | null };
}

/** Write a ballot only while the plan is voting and before it closes: one statement, so a vote and the close never cross. */
function writeBallot(app: Reelix, plan: string, number: number, b: { name: string | null; ticks: number[]; favourite: number | null }, tokenHash: string | null): boolean {
	const now = nowIso();
	const res = app.db
		.prepare(
			`UPDATE film_night_invites SET name = ?, ticks_json = ?, favourite = ?, cast_at = COALESCE(cast_at, ?), changed_at = ?
			 WHERE plan = ? AND number = ? AND token_hash IS ?
			 AND EXISTS (SELECT 1 FROM film_nights n WHERE n.id = plan AND n.state = 'voting' AND n.closes_at > ?)`,
		)
		.run(b.name, JSON.stringify(b.ticks), b.favourite, now, now, plan, number, tokenHash, now);
	return Number(res.changes) === 1;
}

/** A guest's vote, through the listener. False when voting has closed. */
export function guestVote(app: Reelix, g: { plan: PlanRow; invite: InviteRow }, input: BallotInput): boolean {
	const b = checkBallot(input, true);
	const ok = !!g.invite.token_hash && writeBallot(app, g.plan.id, g.invite.number, b, g.invite.token_hash);
	if (ok) {
		changed(app, g.plan.id);
		allVoted(app, g.plan.id);
	}
	return ok;
}

/** Every ballot is in: one notice with Close now; nothing closes by itself (§5.4). */
function allVoted(app: Reelix, id: string): void {
	const rows = inviteRows(app, id);
	if (rows.length && rows.every((r) => r.cast_at)) notice(app, id, "all_voted", { title: tr(app, "film_night.allVotedTitle"), body: tr(app, "film_night.allVotedBody"), options: [tr(app, "film_night.closeNow")], close: true });
}

// ------------------------------------------------------------------ fetching (§6.1)

/** The film-night attempt a job run was started for, if any: such a job adds a download only through film_night.fetch. */
export const attemptOfJob = (app: Reelix, actor: string) => (actor.startsWith("job:") ? (app.db.prepare("SELECT * FROM film_night_attempts WHERE job_run_id = ?").get(actor.slice(4)) as AttemptRow | undefined) : undefined);

/** End an attempt that is still under way, with why; a job of it still waiting to start does not start. False when it had already ended. */
export function giveUp(app: Reelix, attempt: number, why: string): boolean {
	const row = app.db.prepare("UPDATE film_night_attempts SET state = 'gave_up', why = ?, ended_at = ? WHERE id = ? AND state IN ('choosing', 'downloading') RETURNING job_run_id").get(why, nowIso(), attempt) as { job_run_id: string | null } | undefined;
	if (!row) return false;
	if (row.job_run_id) {
		const ended = app.db.prepare("UPDATE job_runs SET state = 'interrupted', summary = ?, finished_at = ?, lease_until = NULL WHERE id = ? AND state IN ('queued', 'running', 'parked') RETURNING kind").get(`film night attempt ended: ${why}`, nowIso(), row.job_run_id) as { kind: string } | undefined;
		if (ended) app.emit({ type: "job", id: row.job_run_id, state: "interrupted", kind: ended.kind });
	}
	return true;
}

// ------------------------------------------------------------------ privacy (§8)

/** Guests' names and ballots go 30 days after the plan ended; the plan and its result stay. */
export function forgetOldBallots(app: Reelix): number {
	const before = new Date(Date.now() - BALLOTS_KEPT_DAYS * 86_400_000).toISOString();
	return Number(app.db.prepare("DELETE FROM film_night_invites WHERE plan IN (SELECT id FROM film_nights WHERE ended_at IS NOT NULL AND ended_at < ?)").run(before).changes);
}

/** A draft nobody opened in 7 days is cancelled. */
export function dropOldDrafts(app: Reelix): void {
	const before = new Date(Date.now() - DRAFT_DAYS * 86_400_000).toISOString();
	for (const r of app.db.prepare("UPDATE film_nights SET state = 'cancelled', why = ?, ended_at = ? WHERE state = 'draft' AND created_at < ? RETURNING id").all(tr(app, "film_night.whyExpiredDraft"), nowIso(), before) as { id: string }[]) changed(app, r.id);
}

/** End a plan: `done` after the evening, `cancelled` by the owner. Invitations die with it. */
export function endPlan(app: Reelix, id: string, state: "done" | "cancelled", why?: string): void {
	app.db.prepare("UPDATE film_nights SET state = ?, why = COALESCE(?, why), ended_at = ? WHERE id = ?").run(state, why ?? null, nowIso(), id);
	app.db.prepare("UPDATE film_night_invites SET token_hash = NULL WHERE plan = ?").run(id);
	changed(app, id);
}

// ------------------------------------------------------------------ operations (§7)

const Id = Type.String({ description: "the plan's id, fn_…" });
const TicksIn = Type.Array(Type.Integer({ minimum: 1, maximum: VOTED }), { description: "positions 1 to 3 you would happily watch" });

defineOperation({
	name: "film_night.plan",
	summary: "Plan a film night from the owner's sentence: a draft with the evening, the number of people and the exact limits, and up to 40 candidate films from the library and TMDB that pass them",
	description:
		"Then pick three films and two reserves among the candidates (by the wishes and the preferences note) with film_night_propose. Exact limits are TMDB's own figures: max_minutes and exclude_genres (TMDB's English genre names). Wishes in words go in `wishes`. `seeds`: title ids from title_find whose recommendations to add. starts_at in the server's local time, e.g. 2026-12-11T20:00. Voting closes a day before unless closes_at says otherwise; refused with too_late when there is no time for a vote: then choose with the owner in chat.",
	effect: "write",
	tool: "film_night_plan",
	input: Type.Object({
		sentence: Type.String({ description: "the owner's words as they said them" }),
		starts_at: Type.String({ description: "the evening, local time: 2026-12-11T20:00" }),
		guests: Type.Integer({ minimum: 2, maximum: 20, description: "people, the owner included" }),
		max_minutes: Type.Optional(Type.Integer({ minimum: 30, maximum: 600 })),
		exclude_genres: Type.Optional(Type.Array(Type.String(), { description: `among ${FILM_GENRES.join(", ")}` })),
		collection_id: Type.Optional(Type.String({ description: "restrict candidates strictly to movies inside this collection (col_...)" })),
		include_watched: Type.Optional(Type.Boolean({ description: "allow already-watched movies when planning from a collection" })),
		wishes: Type.Optional(Type.String({ description: "wishes in words, e.g. something light" })),
		seeds: Type.Optional(Type.Array(Type.String(), { description: "title ids whose TMDB recommendations to add" })),
		closes_at: Type.Optional(Type.String({ description: "end of voting, local time; at least 6 hours before the evening" })),
		thread_id: Type.Optional(Type.String()),
	}),
	async run(ctx, i) {
		const live = livePlan(ctx.app);
		if (live) throw new ReelixError("exists", `Film night ${live.id} (${live.starts_at.slice(0, 10)}) is still under way: one at a time. Cancel it first, or wait until it is over.`);
		const starts = parseTime(i.starts_at, "starts_at");
		if (starts.getTime() <= Date.now()) throw new ReelixError("invalid_input", "The evening is in the past.");
		const closes = closingTime(starts, i.closes_at ? parseTime(i.closes_at, "closes_at") : undefined);
		const limits = checkLimits(ctx.app, { max_minutes: i.max_minutes, exclude_genres: i.exclude_genres, collection_id: i.collection_id, include_watched: i.include_watched });
		const { pool, left_out } = await filmCandidates(ctx.app, limits, i.seeds ?? []);
		if (limits.collection_id && pool.length < VOTED) {
			const detail = Object.entries(left_out).map(([why, n]) => `${n} ${why}`).join("; ");
			throw new ReelixError("too_few_candidates", `Collection "${limits.collection_name ?? limits.collection_id}" has only ${pool.length} eligible film(s) (need at least ${VOTED})${detail ? `; left out: ${detail}` : ""}.`);
		}
		const id = newId("fn_");
		ctx.app.db
			.prepare("INSERT INTO film_nights (id, sentence, wishes, starts_at, closes_at, guests, limits_json, pool_json, left_out_json, state, thread_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)")
			.run(id, i.sentence.slice(0, 500), i.wishes?.slice(0, 500) ?? null, starts.toISOString(), closes.toISOString(), i.guests, JSON.stringify(limits), JSON.stringify(pool), JSON.stringify(left_out), i.thread_id ?? (ctx.actor.startsWith("agent:") ? ctx.actor.slice(6) : null), nowIso());
		changed(ctx.app, id);
		return { id, starts_at: starts.toISOString(), closes_at: closes.toISOString(), limits, candidates: pool, left_out };
	},
	toText: (o: { id: string; starts_at: string; closes_at: string; candidates: PoolFilm[]; left_out: Record<string, number> }) => {
		const left = Object.entries(o.left_out).map(([why, n]) => `${n} ${why}`);
		return [
			`Draft film night ${o.id}: ${when(o.starts_at)}; voting would close ${when(o.closes_at)}.`,
			`Candidates (id | name | year | minutes | genres | where):`,
			...o.candidates.map((c) => `${c.id} | ${c.name} | ${c.year ?? "?"} | ${c.runtime ?? "?"} | ${c.genres.join(", ")} | ${c.owned ? "OWNED" : c.source}${c.overview ? ` | ${c.overview}` : ""}`),
			left.length ? `Left out by the limits: ${left.join("; ")}.` : "",
			"Pick three and two reserves among these ids with film_night_propose, each with one sentence of why. A film the owner names that is not listed: title_find it, then pass by_owner=true.",
		]
			.filter(Boolean)
			.join("\n");
	},
});

defineOperation({
	name: "film_night.propose",
	summary: "Set or swap a draft film night's films: three and up to two reserves, each among the plan's candidates, with one sentence of why",
	description: "An id that is not among the candidates is refused unless the owner named the film (by_owner, found with title_find). Every film not in the library is checked for a release by code: one with none on any site is replaced by the next reserve. Raises the plan's revision; the owner then opens voting from the card.",
	effect: "write",
	tool: "film_night_propose",
	input: Type.Object({
		id: Id,
		picks: Type.Array(Type.Object({ title_id: Type.String(), reason: Type.String({ description: "one sentence, for the owner" }), by_owner: Type.Optional(Type.Boolean({ description: "the owner named this film" })) }), { minItems: PICKS_MIN, maxItems: PICKS_MAX }),
	}),
	async run(ctx, i) {
		const app = ctx.app;
		const p = requirePlan(app, i.id);
		if (p.state !== "draft") throw new ReelixError("invalid_input", `Film night ${p.id} is ${p.state}: its films are fixed once voting opens.`);
		const pool = json<PoolFilm[]>(p.pool_json, []);
		const limits = json<FilmLimits>(p.limits_json, {});
		const picks = i.picks.map((pick) => ({ ...pick, title_id: normaliseTitleId(pick.title_id) }));
		if (new Set(picks.map((pick) => pick.title_id)).size !== picks.length) throw new ReelixError("invalid_input", "Each film once.");
		const checked: { title_id: string; reason: string; by_owner: boolean; breaks: string[]; owned: boolean; available: Availability; note: string | null }[] = [];
		for (const pick of picks) {
			const id = pick.title_id;
			const offered = pool.find((c) => c.id === id);
			if (limits.collection_id) {
				const member = app.db.prepare("SELECT 1 FROM collection_items WHERE collection_id = ? AND title_id = ?").get(limits.collection_id, id);
				if (!member) throw new ReelixError("invalid_input", `${id} is not in collection "${limits.collection_name ?? limits.collection_id}". A collection-scoped film night only accepts its members (even with by_owner=true).`);
			}
			if (!offered && !pick.by_owner) {
				throw new ReelixError("invalid_input", `${id} is not among this plan's candidates. Pick among them; a film the owner named goes in with by_owner=true.`);
			}
			const t = requireTitle(app, id);
			if (t.kind !== "movie") throw new ReelixError("invalid_input", `${id} is not a film: a film night is one sitting.`);
			if (limits.collection_id && t.tmdb_id === null) throw new ReelixError("invalid_input", `${id} is a local title without a TMDB id and cannot be used in a film night vote.`);
			const breaks = limitBreaks(limits, { runtime: t.runtime_min, genres: t.genres });
			if (breaks.length && !pick.by_owner) throw new ReelixError("invalid_input", `${id} no longer fits this plan's limits: ${breaks.join(", ")}.`);
			const owned = limits.collection_id ? hasPlayableFiles(app, id) : ownedNow(app, id);
			const a = owned ? { available: "owned" as const, note: null } : await availability(app, id);
			checked.push({ title_id: id, reason: pick.reason.trim().slice(0, 300), by_owner: !!pick.by_owner, breaks, owned, available: a.available, note: a.note });
		}
		const kept = checked.filter((c) => c.available !== "no");
		const dropped = checked.filter((c) => c.available === "no");
		if (kept.length < VOTED) throw new ReelixError("invalid_input", `Only ${kept.length} of these can be had: no site has ${dropped.map((d) => d.title_id).join(", ")}. Propose others.`);
		await withPlan(p.id, () => {
			if (requirePlan(app, p.id).state !== "draft") throw new ReelixError("invalid_input", "Voting opened meanwhile: the films are fixed.");
			app.db.exec("BEGIN");
			try {
				app.db.prepare("DELETE FROM film_night_candidates WHERE plan = ?").run(p.id);
				const ins = app.db.prepare("INSERT INTO film_night_candidates (plan, position, title_id, reason, by_owner, breaks_json, owned, available, available_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
				kept.forEach((c, n) => ins.run(p.id, n + 1, c.title_id, c.reason, c.by_owner ? 1 : 0, JSON.stringify(c.breaks), c.owned ? 1 : 0, c.available, c.note));
				app.db.prepare("UPDATE film_nights SET revision = revision + 1 WHERE id = ?").run(p.id);
				app.db.exec("COMMIT");
			} catch (e) {
				app.db.exec("ROLLBACK");
				throw e;
			}
		});
		changed(app, p.id);
		return { ...filmNightView(app, p.id), replaced: dropped.map((d) => d.title_id) };
	},
	toText: (o: FilmNightView & { replaced: string[] }) => `${filmNightText(o)}${o.replaced.length ? `\nNo site has ${o.replaced.join(", ")}: replaced by the next film.` : ""}\nShown to the owner as a card: they open voting there.`,
});

defineOperation({
	name: "film_night.open",
	summary: "Open voting on a film night: the films the owner saw (its revision) become the ballot, and one invitation per guest is made",
	description: "Only the signed-in owner in the web app can run it.",
	effect: "write",
	input: Type.Object({ id: Id, revision: Type.Integer() }),
	async run(ctx, i) {
		if (ctx.actor !== "owner:web") throw new ReelixError("owner_only", "Voting is opened by the owner in the web app alone, with Open voting on the film night's card.");
		const app = ctx.app;
		const p = requirePlan(app, i.id);
		if (p.state !== "draft") throw new ReelixError("invalid_input", `Film night ${p.id} is ${p.state}: voting opens once.`);
		if (p.revision !== i.revision) throw new ReelixError("changed", "The films changed since the card was shown: look at them again.");
		const live = livePlan(app);
		if (live) throw new ReelixError("exists", `Film night ${live.id} is still under way: one at a time.`);
		if (Date.parse(p.closes_at) < Date.now() + VOTE_MIN_MS) throw new ReelixError("too_late", "Too late to open voting: it needs an hour before it closes. Choose the film in chat.");
		const films = candidateRows(app, p.id).filter((c) => c.position <= VOTED);
		if (films.length < VOTED) throw new ReelixError("invalid_input", "The plan has no three films yet.");
		// TMDB's facts in the four languages, by code: all a guest is ever shown (§4.4).
		const tmdb = app.tmdb();
		const facts: FilmFacts[] = [];
		for (const c of films) {
			const tmdbId = requireTitle(app, c.title_id).tmdb_id;
			if (!tmdbId) throw new ReelixError("invalid_input", `${c.title_id} has no TMDB entry.`);
			const each = {} as Record<Language, TmdbFilmFacts>;
			for (const l of LANGUAGES) each[l] = await tmdb.filmFacts(tmdbId, TMDB_LOCALES[l]);
			const title = LANGUAGES.map((l) => each[l].title).find(Boolean);
			if (!title) throw new ReelixError("invalid_input", `TMDB did not give a title for ${c.title_id}. Choose another film.`);
			facts.push({ year: each.en.year, runtime: each.en.runtime, poster_path: each.en.poster_path, langs: Object.fromEntries(LANGUAGES.map((l) => [l, { title: each[l].title || title, overview: each[l].overview || each.en.overview, genres: each[l].genres.length ? each[l].genres : each.en.genres }])) as Record<Language, GuestFilm> });
		}
		await withPlan(p.id, () => {
			const now = requirePlan(app, p.id);
			if (now.state !== "draft" || now.revision !== i.revision) throw new ReelixError("changed", "The films changed meanwhile: look at them again.");
			const live = livePlan(app);
			if (live) throw new ReelixError("exists", `Film night ${live.id} is still under way: one at a time.`);
			if (Date.parse(now.closes_at) < Date.now() + VOTE_MIN_MS) throw new ReelixError("too_late", "Too late to open voting: it needs an hour before it closes. Choose the film in chat.");
			app.db.exec("BEGIN");
			try {
				films.forEach((c, n) => app.db.prepare("UPDATE film_night_candidates SET facts_json = ? WHERE plan = ? AND position = ?").run(JSON.stringify(facts[n]), p.id, c.position));
				const ins = app.db.prepare("INSERT INTO film_night_invites (plan, number) VALUES (?, ?)");
				for (let n = 0; n < p.guests; n++) ins.run(p.id, n);
				app.db.prepare("UPDATE film_nights SET state = 'voting', opened_at = ? WHERE id = ?").run(nowIso(), p.id);
				app.db.exec("COMMIT");
			} catch (e) {
				app.db.exec("ROLLBACK");
				throw e;
			}
		});
		changed(app, p.id);
		return { id: p.id, invitations: p.guests - 1, closes_at: p.closes_at };
	},
	toText: (o: { id: string; invitations: number; closes_at: string }) => `Voting is open on ${o.id} until ${when(o.closes_at)}: ${o.invitations} invitations.`,
});

defineOperation({
	name: "film_night.vote",
	summary: "The owner's own ballot on a film night: the films they would happily watch (positions 1 to 3) and one favourite",
	description: "The owner's decision: when they tell you how they vote, run it and Reelix asks them to confirm.",
	effect: "write",
	input: Type.Object({ id: Id, ticks: TicksIn, favourite: Type.Optional(Type.Integer({ minimum: 1, maximum: VOTED })) }),
	async run(ctx, i) {
		ownerDecides(ctx, "film_night.vote", i);
		const p = requirePlan(ctx.app, i.id);
		const b = checkBallot(i, false);
		if (!writeBallot(ctx.app, p.id, 0, b, null)) throw new ReelixError("invalid_input", "Voting is not open.");
		changed(ctx.app, p.id);
		allVoted(ctx.app, p.id);
		return { id: p.id, ticks: b.ticks, favourite: b.favourite };
	},
	toText: (o: { id: string; ticks: number[]; favourite: number | null }) => `The owner's ballot on ${o.id}: ${o.ticks.join(", ") || "none"}${o.favourite ? `, favourite ${o.favourite}` : ""}.`,
});

defineOperation({
	name: "film_night.close",
	summary: "Close voting on a film night now and decide the winner",
	description: "The owner's decision; otherwise voting closes by itself at its deadline.",
	effect: "write",
	input: Type.Object({ id: Id }),
	async run(ctx, i) {
		ownerDecides(ctx, "film_night.close", i);
		const p = requirePlan(ctx.app, i.id);
		const done = await withPlan(p.id, () => decide(ctx.app, p.id));
		if (!done) throw new ReelixError("invalid_input", `Film night ${p.id} is ${requirePlan(ctx.app, p.id).state}, not voting.`);
		const view = filmNightView(ctx.app, p.id);
		return { ...view, ballots: [] };
	},
	toText: (view) => filmNightText(view),
});

defineOperation({
	name: "film_night.cancel",
	summary: "Cancel a film night at any point: invitations stop working and an attempt under way is ended; a download already added is kept",
	effect: "write",
	input: Type.Object({ id: Id }),
	async run(ctx, i) {
		ownerDecides(ctx, "film_night.cancel", i);
		const app = ctx.app;
		const p = requirePlan(app, i.id);
		return withPlan(p.id, () => {
			const now = requirePlan(app, p.id);
			if (!OPEN.includes(now.state)) throw new ReelixError("invalid_input", `Film night ${p.id} is already ${now.state}.`);
			const attempts = attemptsOf(app, p.id);
			const kept = attempts.flatMap((a) => a.hash && a.state !== "filed" ? [a.hash] : []);
			for (const a of attempts) giveUp(app, a.id, tr(app, "film_night.whyCancelled"));
			endPlan(app, p.id, "cancelled", tr(app, "film_night.whyOwnerCancelled"));
			return { id: p.id, kept_downloads: kept };
		});
	},
	toText: (o: { id: string; kept_downloads: string[] }) => `Cancelled ${o.id}; its invitations no longer work.${o.kept_downloads.length ? ` The download already added is kept: ${o.kept_downloads.map((h) => h.slice(0, 10)).join(", ")}.` : ""}`,
});

defineOperation({
	name: "film_night.remove_ballot",
	summary: "Clear one invitation's ballot on a film night (a leaked or mistaken vote)",
	effect: "write",
	input: Type.Object({ id: Id, number: Type.Integer({ minimum: 0 }) }),
	async run(ctx, i) {
		ownerDecides(ctx, "film_night.remove_ballot", i);
		const p = requirePlan(ctx.app, i.id);
		const res = ctx.app.db.prepare("UPDATE film_night_invites SET name = NULL, ticks_json = NULL, favourite = NULL, cast_at = NULL, changed_at = NULL WHERE plan = ? AND number = ? AND EXISTS (SELECT 1 FROM film_nights n WHERE n.id = plan AND n.state = 'voting')").run(p.id, i.number);
		if (!Number(res.changes)) throw new ReelixError("invalid_input", "No such ballot on an open vote.");
		changed(ctx.app, p.id);
		return { id: p.id, number: i.number };
	},
	toText: (o: { id: string; number: number }) => `Cleared ballot ${o.number} of ${o.id}.`,
});

defineOperation({
	name: "film_night.fetch",
	summary: "Add the chosen release of a film night's current film: only from the background job started for that film",
	description: "Choose a release per the preferences note (release_search for the film), then call this with its handle. Refused, adding nothing, when the plan moved on, the attempt is not yours, the release is of another title, or a plugin hid it.",
	effect: "write",
	tool: "film_night_fetch",
	input: Type.Object({ plan: Id, handle: Type.String({ description: "release handle from release_search" }) }),
	async run(ctx, i) {
		const app = ctx.app;
		const p = requirePlan(app, i.plan);
		return withPlan(p.id, async () => {
			const plan = requirePlan(app, p.id);
			if (plan.state !== "decided" || plan.current === null) throw new ReelixError("refused", `Film night ${p.id} is ${plan.state}: nothing is to be fetched now.`);
			const attempt = attemptAt(app, p.id, plan.current);
			const run = ctx.actor.startsWith("job:") ? ctx.actor.slice(4) : undefined;
			if (!attempt || attempt.state !== "choosing" || !run || attempt.job_run_id !== run) throw new ReelixError("refused", "This is not the attempt under way for the plan's current film: add nothing. It may have been given up, the plan may have fallen back, or been cancelled.");
			if (!app.db.prepare("SELECT 1 FROM job_runs WHERE id = ? AND state = 'running'").get(run)) throw new ReelixError("refused", "This film night's job is no longer running: add nothing.");
			if (Date.now() >= Date.parse(plan.starts_at) - FILM_FETCH_CUTOFF_MS) throw new ReelixError("refused", "It is too late to download a film for this film night.");
			ctx.signal?.throwIfAborted();
			const payload = getHandle(app, i.handle);
			if (payload.titleId !== attempt.title_id) throw new ReelixError("refused", `This release is not of ${attempt.title_id}: search releases for that film and choose one of them.`);
			if (activeHidden(app, payload).length) throw new ReelixError("refused", "A plugin hid this release: choose another.");
			const out = await addDownload(app, { handle: i.handle, title_id: attempt.title_id, reason: `film night ${p.id}` }, { actor: ctx.actor, requestId: ctx.requestId, signal: ctx.signal, notAfter: Date.parse(plan.starts_at) - FILM_FETCH_CUTOFF_MS });
			app.db.prepare("UPDATE film_night_attempts SET state = 'downloading', hash = ? WHERE id = ?").run(out.hash, attempt.id);
			changed(app, p.id);
			return { plan: p.id, hash: out.hash, name: out.name };
		});
	},
	// A restart between the downloader taking the transfer and the attempt keeping its hash: the attempt of the job the
	// ledger recorded is settled from what the downloader holds, so the job cannot fetch a second release for the film.
	reconcile: (ctx, input) => withPlan(input.plan, async () => {
		const app = ctx.app;
		const plan = planRow(app, input.plan);
		const attempt = attemptOfJob(app, ctx.actor);
		if (!plan || !attempt || attempt.plan !== plan.id) return undefined;
		const hash = attempt.hash ?? requestIntentHash(kvGet(app.db, `req:${ctx.requestId}`));
		if (!hash) return undefined;
		const done = (name: string) => ({ status: "succeeded" as const, output: { plan: plan.id, hash, name } });
		if (attempt.hash) {
			const kept = getDownload(app, hash);
			return kept?.title_id === attempt.title_id ? done(kept.name) : undefined;
		}
		if (plan.state !== "decided" || plan.current !== attempt.position || attempt.state !== "choosing") return undefined;
		if (!getDownload(app, hash)) {
			const d = downloader(app);
			const there = await d.call("get", [hash]);
			if (!there) return { status: "failed" as const };
			// The downloader has it and Reelix never recorded it: it is finished from what the downloader holds, never by
			// fetching the release again, which could bring another torrent. One Reelix itself had added paused is
			// started, once its own file list has passed the checks again.
			if (!(await resumeAdd(app, d, there, { handle: input.handle, title_id: attempt.title_id, reason: `film night ${plan.id}` }, Date.parse(plan.starts_at) - FILM_FETCH_CUTOFF_MS))) return undefined;
		}
		const download = getDownload(app, hash);
		if (download?.title_id !== attempt.title_id || download.reason !== `film night ${plan.id}`) return undefined;
		app.db.prepare("UPDATE film_night_attempts SET state = 'downloading', hash = ? WHERE id = ?").run(hash, attempt.id);
		changed(app, plan.id);
		return done(download.name);
	}),
	toText: (o: { plan: string; hash: string; name: string }) => `Added ${o.name} (${o.hash.slice(0, 10)}) for film night ${o.plan}. Reelix follows it from here: end your turn.`,
});

defineOperation({
	name: "film_night.show",
	summary: "A film night: its films, the count, the ballots (guests' names as outside text), the attempts and its record; the latest plan without an id",
	description: "Never shows an invitation.",
	effect: "read",
	tool: "film_night_show",
	input: Type.Object({ id: Type.Optional(Id), guest_names: Type.Optional(Type.Boolean({ description: "only when the owner asks who voted or for the guests' names" })) }),
	async run(ctx, i) {
		const id = i.id ?? (ctx.app.db.prepare("SELECT id FROM film_nights ORDER BY created_at DESC LIMIT 1").get() as { id: string } | undefined)?.id;
		if (!id) throw new ReelixError("not_found", "No film night has been planned.");
		const view = filmNightView(ctx.app, id);
		if (ctx.actor.startsWith("owner:") || i.guest_names) return view;
		return { ...view, ballots: view.ballots.map((ballot) => ({ ...ballot, name: null })) };
	},
	toText: (view, input) => filmNightText(view, input.guest_names === true),
});

defineOperation({
	name: "film_night.list",
	summary: "Film nights, newest first",
	effect: "read",
	input: Type.Object({}),
	async run(ctx) {
		return (ctx.app.db.prepare("SELECT * FROM film_nights ORDER BY created_at DESC LIMIT 50").all() as PlanRow[]).map(toPlan);
	},
	toText: (o: FilmNightPlan[]) => o.map((p) => `${p.id} | ${p.starts_at.slice(0, 16)} | ${p.state}`).join("\n") || "No film nights.",
});

