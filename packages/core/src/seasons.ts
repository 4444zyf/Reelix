import type { Reelix } from "./app.ts";
import type { TmdbSeason } from "./clients/tmdb.ts";
import { json } from "./db.ts";
import { type Title } from "./titles.ts";
import { ReelixError, nowIso } from "./util.ts";

/** A season for the title page (docs/title-page.md): what TMDB says about it and each episode. */
export type SeasonInfo = {
	season: number;
	name?: string;
	overview?: string;
	poster_path?: string | null;
	air_date?: string | null;
	episodes: { episode: number; name?: string; overview?: string; air_date: string | null; runtime?: number | null; still_path?: string | null }[];
};

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Kept 12 hours while it airs or aired in the last 60 days (episodes, names and stills still change); 30 days after. */
function freshFor(s: TmdbSeason, now: number): number {
	const dates = s.episodes.map((e) => (e.air_date ? Date.parse(e.air_date) : Number.NaN));
	const last = Math.max(...dates.filter((d) => !Number.isNaN(d)));
	const settled = s.episodes.length > 0 && dates.every((d) => !Number.isNaN(d)) && now - last > 60 * DAY;
	return settled ? 30 * DAY : 12 * HOUR;
}

/** A season answer worth keeping: TMDB sometimes answers 200 with an error body, which must not replace a good copy. */
const usable = (s: unknown): s is TmdbSeason => Array.isArray((s as TmdbSeason | null)?.episodes) && (s as TmdbSeason).episodes.every((e) => typeof e?.episode_number === "number");

function toInfo(s: TmdbSeason, season: number): SeasonInfo {
	return {
		season,
		name: s.name || undefined,
		overview: s.overview || undefined,
		poster_path: s.poster_path ?? null,
		air_date: s.air_date ?? null,
		episodes: s.episodes.map((e) => ({ episode: e.episode_number, name: e.name || undefined, overview: e.overview || undefined, air_date: e.air_date ?? null, runtime: e.runtime ?? null, still_path: e.still_path ?? null })),
	};
}

/** One season of a show from TMDB, through the `tmdb_seasons` cache; the last copy when TMDB cannot be reached. */
export async function titleSeason(app: Reelix, t: Title, season: number, opts?: { signal?: AbortSignal }): Promise<SeasonInfo> {
	if (t.kind !== "tv") throw new ReelixError("invalid_input", `${t.id} is a film: it has no seasons.`);
	if (!t.tmdb_id) throw new ReelixError("not_found", `${t.id} is not linked to TMDB, so its seasons are known only from its files.`);
	const tmdb = app.tmdb();
	const key = [t.tmdb_id, season, tmdb.language] as const;
	const row = app.db.prepare("SELECT json, fetched_at FROM tmdb_seasons WHERE tmdb_id = ? AND season = ? AND language = ?").get(...key) as { json: string; fetched_at: string } | undefined;
	const kept = row ? json<unknown>(row.json, null) : null;
	const cached = usable(kept) ? kept : null;
	const now = Date.now();
	if (cached && row && now - Date.parse(row.fetched_at) < freshFor(cached, now)) return toInfo(cached, season);
	const signal = opts?.signal;
	signal?.throwIfAborted();
	try {
		const fresh = await tmdb.season(t.tmdb_id, season, signal);
		signal?.throwIfAborted();
		if (!usable(fresh)) throw new ReelixError("tmdb_bad_answer", `TMDB's answer for ${t.id} season ${season} has no episode list.`);
		app.db
			.prepare("INSERT INTO tmdb_seasons (tmdb_id, season, language, json, fetched_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(tmdb_id, season, language) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at")
			.run(...key, JSON.stringify(fresh), nowIso());
		return toInfo(fresh, season);
	} catch (e) {
		if (signal?.aborted) throw signal.reason;
		if (cached) return toInfo(cached, season);
		throw e;
	}
}

export function seasonText(s: SeasonInfo): string {
	const eps = s.episodes.map((e) => `  E${e.episode}${e.name ? ` ${e.name}` : ""}${e.air_date ? ` (${e.air_date})` : ""}${e.runtime ? `, ${e.runtime} min` : ""}`).join("\n");
	return `Season ${s.season}${s.name ? ` — ${s.name}` : ""}${s.air_date ? ` (${s.air_date})` : ""}: ${s.episodes.length} episodes\n${eps}`;
}
