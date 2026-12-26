import { http, expectOk } from "../http.ts";
import { ReelixError } from "../util.ts";

export type TmdbKind = "movie" | "tv";

export type TmdbSearchItem = {
	id: number;
	media_type?: string;
	title?: string;
	name?: string;
	original_title?: string;
	original_name?: string;
	release_date?: string;
	first_air_date?: string;
	overview?: string;
	poster_path?: string | null;
	popularity?: number;
	vote_average?: number;
	original_language?: string;
	genre_ids?: number[];
	origin_country?: string[];
};

/**
 * TMDB's genres by id, in English: the names TMDB gives follow the metadata language, but library
 * rules (docs/library-folders.md) and the anime check compare them, so they are stored in English.
 */
const TMDB_GENRES: Record<number, string> = {
	28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime", 99: "Documentary", 18: "Drama", 10751: "Family",
	14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music", 9648: "Mystery", 10749: "Romance", 878: "Science Fiction",
	10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western", 10759: "Action & Adventure", 10762: "Kids", 10763: "News",
	10764: "Reality", 10765: "Sci-Fi & Fantasy", 10766: "Soap", 10767: "Talk", 10768: "War & Politics",
};

export type TmdbDetails = {
	id: number;
	kind: TmdbKind;
	title: string; // localised
	original_title: string;
	english_title?: string;
	year?: number;
	/** Exact TMDB release_date (movie) or first_air_date (tv), YYYY-MM-DD when known. */
	release_date?: string;
	runtime?: number;
	episode_run_time?: number[];
	overview?: string;
	poster_path?: string | null;
	vote_average?: number;
	original_language?: string;
	/** In English (TMDB_GENRES), whatever the metadata language. */
	genres: string[];
	origin_country?: string[];
	imdb_id?: string;
	names: string[];
	/** The Simplified Chinese title, if TMDB has one (for Chinese subtitle sites). */
	zh_title?: string;
	seasons?: { season_number: number; episode_count: number; air_date?: string | null; name?: string; poster_path?: string; overview?: string }[];
	status?: string;
	next_episode_to_air?: { season_number: number; episode_number: number; air_date: string } | null;
	episode_groups?: { id: string; name: string; type: number; group_count: number; episode_count: number }[];
	raw: Record<string, unknown>;
};

/** One season of a show as TMDB gives it (the fields Reelix reads). */
export type TmdbSeason = {
	season_number: number;
	name?: string;
	overview?: string;
	poster_path?: string | null;
	air_date?: string | null;
	episodes: { episode_number: number; air_date: string | null; name: string; overview?: string; runtime?: number | null; still_path?: string | null }[];
};

/** One person in TMDB's credits: who plays whom (docs/watch-along.md §4.2). */
export type TmdbCastMember = { name: string; character?: string; profile_path?: string | null; order?: number };

/** TMDB's genre id for an English genre name (TMDB_GENRES), or undefined. */
export const tmdbGenreId = (name: string): number | undefined => {
	const hit = Object.entries(TMDB_GENRES).find(([, n]) => n.toLowerCase() === name.trim().toLowerCase());
	return hit ? Number(hit[0]) : undefined;
};

/** TMDB's genres of films, in English. */
export const FILM_GENRES: readonly string[] = ["Action", "Adventure", "Animation", "Comedy", "Crime", "Documentary", "Drama", "Family", "Fantasy", "History", "Horror", "Music", "Mystery", "Romance", "Science Fiction", "TV Movie", "Thriller", "War", "Western"];

/** A film's facts as TMDB gives them in one language (docs/film-night.md §4.4): what a guest is shown. */
export type TmdbFilmFacts = { title: string; overview: string; genres: string[]; runtime?: number; year?: number; poster_path: string | null };

/** A film as a collection or a person's credits list it: `release_date` empty when TMDB has none. */
export type TmdbFilm = { id: number; title: string; release_date: string; poster_path: string | null };

/** A film's collection and directors (docs/collection-curator.md §4.3). */
export type TmdbMakers = { collection: { id: number; name: string } | null; directors: { id: number; name: string }[] };

const toFilm = (p: { id: number; title?: string; release_date?: string; poster_path?: string | null }): TmdbFilm => ({ id: p.id, title: p.title ?? String(p.id), release_date: p.release_date ?? "", poster_path: p.poster_path ?? null });

export class TmdbClient {
	base: string;
	key: string;
	language: string;
	proxy?: string;

	constructor(opts: { key: string; baseUrl?: string; language?: string; proxy?: string }) {
		if (!opts.key) throw new ReelixError("tmdb_no_key", "No TMDB API key is set. Add one with `reelix secret set tmdb.api_key` or in Settings.");
		this.base = (opts.baseUrl ?? "https://api.themoviedb.org/3").replace(/\/+$/, "");
		this.key = opts.key;
		this.language = opts.language ?? "zh-CN";
		this.proxy = opts.proxy;
	}

	private async get<T>(path: string, params: Record<string, string | number | undefined> = {}, signal?: AbortSignal): Promise<T> {
		const qs = new URLSearchParams();
		const bearer = this.key.startsWith("eyJ");
		if (!bearer) qs.set("api_key", this.key);
		for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
		const headers: Record<string, string> = { accept: "application/json" };
		if (bearer) headers.authorization = `Bearer ${this.key}`;
		try {
			const res = await http(`${this.base}${path}?${qs}`, { headers, proxy: this.proxy, timeoutMs: 15_000, signal });
			if (res.status === 404) throw new ReelixError("not_found", `TMDB has no ${path}`);
			if (res.status === 401) throw new ReelixError("tmdb_auth", "TMDB rejected the API key.");
			await expectOk(res, `TMDB ${path}`);
			return await res.json<T>();
		} catch (e) {
			if (signal?.aborted) throw signal.reason;
			throw e;
		}
	}

	async search(query: string, kind?: TmdbKind, year?: number, signal?: AbortSignal): Promise<TmdbSearchItem[]> {
		if (kind === "movie") {
			const r = await this.get<{ results: TmdbSearchItem[] }>("/search/movie", { query, language: this.language, year, include_adult: "false" }, signal);
			return r.results.map((x) => ({ ...x, media_type: "movie" }));
		}
		if (kind === "tv") {
			const r = await this.get<{ results: TmdbSearchItem[] }>("/search/tv", { query, language: this.language, first_air_date_year: year, include_adult: "false" }, signal);
			return r.results.map((x) => ({ ...x, media_type: "tv" }));
		}
		const r = await this.get<{ results: TmdbSearchItem[] }>("/search/multi", { query, language: this.language, include_adult: "false" }, signal);
		return r.results.filter((x) => x.media_type === "movie" || x.media_type === "tv");
	}

	/** TMDB's trending list (films and shows only), in the client's language. */
	async trending(kind: "all" | TmdbKind = "all", window: "day" | "week" = "week"): Promise<TmdbSearchItem[]> {
		const r = await this.get<{ results: TmdbSearchItem[] }>(`/trending/${kind}/${window}`, { language: this.language });
		return r.results.map((x) => (kind === "all" ? x : { ...x, media_type: kind })).filter((x) => x.media_type === "movie" || x.media_type === "tv");
	}

	/** Titles TMDB recommends for people who liked this one. */
	async recommendations(kind: TmdbKind, id: number): Promise<TmdbSearchItem[]> {
		const r = await this.get<{ results: TmdbSearchItem[] }>(`/${kind}/${id}/recommendations`, { language: this.language });
		return r.results.map((x) => ({ ...x, media_type: x.media_type ?? kind })).filter((x) => x.media_type === "movie" || x.media_type === "tv");
	}

	/** Popular films within the limits (docs/film-night.md §4.2): `maxMinutes` and genre ids to leave out, with a floor on the vote count. */
	async discoverFilms(o: { maxMinutes?: number; withoutGenres: number[] }): Promise<TmdbSearchItem[]> {
		const r = await this.get<{ results: TmdbSearchItem[] }>("/discover/movie", {
			language: this.language,
			sort_by: "popularity.desc",
			"vote_count.gte": 300,
			include_adult: "false",
			"with_runtime.lte": o.maxMinutes,
			without_genres: o.withoutGenres.length ? o.withoutGenres.join(",") : undefined,
		});
		return r.results.map((x) => ({ ...x, media_type: "movie" }));
	}

	/** One film's facts in the given TMDB language ("fr-FR"), whatever the client's own. */
	async filmFacts(id: number, language: string): Promise<TmdbFilmFacts> {
		const raw = await this.get<{ title?: string; overview?: string; genres?: { name: string }[]; runtime?: number; release_date?: string; poster_path?: string | null }>(`/movie/${id}`, { language });
		return { title: raw.title ?? "", overview: raw.overview ?? "", genres: (raw.genres ?? []).map((g) => g.name), runtime: raw.runtime || undefined, year: Number(raw.release_date?.slice(0, 4)) || undefined, poster_path: raw.poster_path ?? null };
	}

	async find(externalId: string, source: "imdb_id" | "tvdb_id", signal?: AbortSignal): Promise<{ kind: TmdbKind; id: number } | undefined> {
		const r = await this.get<{ movie_results: { id: number }[]; tv_results: { id: number }[] }>(`/find/${encodeURIComponent(externalId)}`, { external_source: source }, signal);
		if (r.movie_results[0]) return { kind: "movie", id: r.movie_results[0].id };
		if (r.tv_results[0]) return { kind: "tv", id: r.tv_results[0].id };
		return undefined;
	}

	async details(kind: TmdbKind, id: number, signal?: AbortSignal): Promise<TmdbDetails> {
		const append = kind === "movie" ? "alternative_titles,translations,external_ids" : "alternative_titles,translations,external_ids,episode_groups";
		const raw = await this.get<Record<string, any>>(`/${kind}/${id}`, { language: this.language, append_to_response: append }, signal);
		const names = new Set<string>();
		const add = (s?: string) => s && s.trim() && names.add(s.trim());
		add(raw.title ?? raw.name);
		add(raw.original_title ?? raw.original_name);
		for (const t of raw.alternative_titles?.titles ?? raw.alternative_titles?.results ?? []) add(t.title);
		let english: string | undefined;
		const translations: any[] = raw.translations?.translations ?? [];
		// The Simplified Chinese title goes first: Chinese subtitle sites search by it, whatever the owner's language.
		const zh = translations.find((t) => t.iso_639_1 === "zh" && t.iso_3166_1 === "CN") ?? translations.find((t) => t.iso_639_1 === "zh");
		const zhTitle: string | undefined = zh?.data?.title || zh?.data?.name || undefined;
		const ordered = new Set<string>();
		if (zhTitle) ordered.add(zhTitle.trim());
		for (const t of translations) {
			const tt = t.data?.title ?? t.data?.name;
			add(tt);
			if (t.iso_639_1 === "en" && tt) english = tt;
		}
		const date: string | undefined = raw.release_date ?? raw.first_air_date;
		return {
			id,
			kind,
			title: raw.title ?? raw.name,
			original_title: raw.original_title ?? raw.original_name,
			english_title: english,
			year: date ? Number(date.slice(0, 4)) || undefined : undefined,
			release_date: date || undefined,
			runtime: raw.runtime ?? undefined,
			episode_run_time: raw.episode_run_time,
			overview: raw.overview,
			poster_path: raw.poster_path,
			vote_average: raw.vote_average,
			original_language: raw.original_language,
			genres: (raw.genres ?? []).map((g: { id: number; name: string }) => TMDB_GENRES[g.id] ?? g.name),
			origin_country: raw.origin_country,
			imdb_id: raw.external_ids?.imdb_id ?? raw.imdb_id ?? undefined,
			names: [...new Set([...ordered, ...names])],
			zh_title: zhTitle,
			seasons: raw.seasons?.map((s: any) => ({ season_number: s.season_number, episode_count: s.episode_count, air_date: s.air_date, name: s.name, poster_path: s.poster_path ?? undefined, overview: s.overview || undefined })),
			status: raw.status,
			next_episode_to_air: raw.next_episode_to_air,
			episode_groups: raw.episode_groups?.results,
			raw,
		};
	}

	async season(tvId: number, season: number, signal?: AbortSignal): Promise<TmdbSeason> {
		return this.get(`/tv/${tvId}/season/${season}`, { language: this.language }, signal);
	}

	/** A film's cast, or one episode's (`ep`, needed for a show): its regular cast and its guests. */
	async credits(kind: TmdbKind, id: number, ep?: { season: number; episode: number }): Promise<TmdbCastMember[]> {
		if (kind === "tv" && !ep) throw new ReelixError("invalid_input", "A show's credits are asked for one episode.");
		const path = kind === "movie" ? `/movie/${id}/credits` : `/tv/${id}/season/${ep!.season}/episode/${ep!.episode}/credits`;
		const r = await this.get<{ cast?: TmdbCastMember[]; guest_stars?: TmdbCastMember[] }>(path, { language: this.language });
		return [...(r.cast ?? []), ...(r.guest_stars ?? [])].map((c) => ({ name: c.name, character: c.character || undefined, profile_path: c.profile_path ?? null, order: c.order }));
	}

	/** The collection a film belongs to and who directed it, in one request (docs/collection-curator.md §4.3). */
	async movieMakers(id: number): Promise<TmdbMakers> {
		const r = await this.get<{ belongs_to_collection?: { id: number; name: string } | null; credits?: { crew?: { id: number; name: string; job?: string }[] } }>(`/movie/${id}`, { language: this.language, append_to_response: "credits" });
		const directors = (r.credits?.crew ?? []).filter((c) => c.job === "Director").map((c) => ({ id: c.id, name: c.name }));
		return { collection: r.belongs_to_collection ? { id: r.belongs_to_collection.id, name: r.belongs_to_collection.name } : null, directors: directors.filter((d, i) => directors.findIndex((x) => x.id === d.id) === i) };
	}

	/** A collection's name and its parts. */
	async collection(id: number): Promise<{ id: number; name: string; parts: TmdbFilm[] }> {
		const r = await this.get<{ id: number; name: string; parts?: { id: number; title?: string; release_date?: string; poster_path?: string | null }[] }>(`/collection/${id}`, { language: this.language });
		return { id: r.id, name: r.name, parts: (r.parts ?? []).map(toFilm) };
	}

	/** The films a person directed. */
	async personFilms(id: number): Promise<TmdbFilm[]> {
		const r = await this.get<{ crew?: { id: number; title?: string; release_date?: string; poster_path?: string | null; job?: string }[] }>(`/person/${id}/movie_credits`, { language: this.language });
		const films = (r.crew ?? []).filter((c) => c.job === "Director").map(toFilm);
		return films.filter((f, i) => films.findIndex((x) => x.id === f.id) === i);
	}

	async episodeGroup(groupId: string): Promise<{ groups: { name: string; order: number; episodes: { season_number: number; episode_number: number; order: number; air_date?: string }[] }[] }> {
		return this.get(`/tv/episode_group/${groupId}`, { language: this.language });
	}
}
