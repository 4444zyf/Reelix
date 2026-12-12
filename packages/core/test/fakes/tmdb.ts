import { sendJson, startServer } from "./server.ts";

/**
 * A fake TMDB v3 API with a few canned titles. Overviews are made up for tests.
 * Localised fields follow the `language` parameter (zh-CN or English).
 */

type Canned = {
	kind: "movie" | "tv";
	id: number;
	title: string; // English
	zh: string;
	original: string;
	original_language: string;
	origin_country: string[];
	date: string;
	runtime?: number;
	episode_run_time?: number[];
	genres: { id: number; en: string; zh: string }[];
	imdb: string;
	alt: string[];
	overview: string;
	popularity: number;
	seasons?: { season_number: number; episode_count: number; air_date: string }[];
	status?: string;
	/** Overviews by language (en, zh, fr, ru); a language not listed has none. */
	overviews?: Record<string, string>;
};

const ANIMATION = { id: 16, en: "Animation", zh: "动画" };
const FANTASY = { id: 14, en: "Fantasy", zh: "奇幻" };
const DRAMA = { id: 18, en: "Drama", zh: "剧情" };
const HISTORY = { id: 36, en: "History", zh: "历史" };
const MYSTERY = { id: 9648, en: "Mystery", zh: "悬疑" };

export const CANNED: Canned[] = [
	{
		kind: "movie",
		id: 45745,
		title: "Sintel",
		zh: "辛特尔",
		original: "Sintel",
		original_language: "en",
		origin_country: ["NL"],
		date: "2010-09-27",
		runtime: 15,
		genres: [ANIMATION, FANTASY],
		imdb: "tt1727587",
		alt: ["Durian"],
		overview: "A short test overview: a young woman searches far and wide for a small creature she once looked after.",
		popularity: 12.5,
	},
	{
		kind: "movie",
		id: 872585,
		title: "Oppenheimer",
		zh: "奥本海默",
		original: "Oppenheimer",
		original_language: "en",
		origin_country: ["US"],
		date: "2023-07-19",
		runtime: 181,
		genres: [DRAMA, HISTORY],
		imdb: "tt15398776",
		alt: [],
		overview: "A test overview about a physicist and a very large wartime project.",
		popularity: 80.1,
	},
	{
		kind: "tv",
		id: 95396,
		title: "Severance",
		zh: "人生切割术",
		original: "Severance",
		original_language: "en",
		origin_country: ["US"],
		date: "2022-02-17",
		episode_run_time: [55],
		genres: [DRAMA, MYSTERY],
		imdb: "tt11280740",
		alt: [],
		overview: "A test overview about office workers whose work and home memories are kept apart.",
		popularity: 60.3,
		seasons: [
			{ season_number: 1, episode_count: 9, air_date: "2022-02-17" },
			{ season_number: 2, episode_count: 10, air_date: "2025-01-16" },
		],
		status: "Returning Series",
	},
	{
		kind: "tv",
		id: 209867,
		title: "Frieren: Beyond Journey's End",
		zh: "葬送的芙莉莲",
		original: "葬送のフリーレン",
		original_language: "ja",
		origin_country: ["JP"],
		date: "2023-09-29",
		episode_run_time: [24],
		genres: [ANIMATION, FANTASY],
		imdb: "tt22248376",
		alt: ["Sousou no Frieren", "Frieren"],
		overview: "A test overview about an elf who outlives her companions and sets out again.",
		popularity: 45.2,
		seasons: [{ season_number: 1, episode_count: 28, air_date: "2023-09-29" }],
		status: "Returning Series",
	},
];

/**
 * The collection curator's world (docs/collection-curator.md), made up for tests: a collection of three released
 * films and one to come, and a director with four released films and one to come. Sintel is in the collection.
 */
type CuratorFilm = { id: number; title: string; zh: string; date: string; collection?: number; directors: number[] };
const COLLECTIONS: Record<number, { en: string; zh: string }> = { 9001: { en: "Open Movies Collection", zh: "开放电影系列" } };
const PEOPLE: Record<number, string> = { 7001: "Ada Director", 7002: "Colin Levy", 7003: "Sacha Goedegebure", 7004: "Ian Hubert" };
export const CURATOR_FILMS: CuratorFilm[] = [
	{ id: 45745, title: "Sintel", zh: "辛特尔", date: "2010-09-27", collection: 9001, directors: [7002] },
	{ id: 10378, title: "Big Buck Bunny", zh: "大雄兔", date: "2008-05-30", collection: 9001, directors: [7003] },
	{ id: 133701, title: "Tears of Steel", zh: "钢之泪", date: "2012-09-26", collection: 9001, directors: [7004] },
	{ id: 990001, title: "Spring Again", zh: "又是春天", date: "2099-01-01", collection: 9001, directors: [7004] },
	{ id: 800001, title: "Ada Film One", zh: "阿达一", date: "2001-01-01", directors: [7001] },
	{ id: 800002, title: "Ada Film Two", zh: "阿达二", date: "2003-01-01", directors: [7001] },
	{ id: 800003, title: "Ada Film Three", zh: "阿达三", date: "2005-01-01", directors: [7001] },
	{ id: 800004, title: "Ada Film Four", zh: "阿达四", date: "2007-01-01", directors: [7001] },
	{ id: 800005, title: "Ada Film Five", zh: "阿达五", date: "2099-06-01", directors: [7001] },
];

/**
 * Film night's world (docs/film-night.md §4), made up for tests: films with running times and genres that the exact
 * limits keep or drop. Overviews follow the language asked for where one is given; the Russian one is missing on purpose.
 */
const COMEDY = { id: 35, en: "Comedy", zh: "喜剧" };
const HORROR = { id: 27, en: "Horror", zh: "恐怖" };
const FAMILY = { id: 10751, en: "Family", zh: "家庭" };
const nightFilm = (id: number, title: string, runtime: number | undefined, genres: Canned["genres"], popularity: number): Canned => ({
	kind: "movie",
	id,
	title,
	zh: `${title}（中）`,
	original: title,
	original_language: "en",
	origin_country: ["GB"],
	date: "2019-03-01",
	runtime,
	genres,
	imdb: `tt9${id}`,
	alt: [],
	overview: `A made-up overview of ${title}.`,
	overviews: { en: `A made-up overview of ${title}.`, zh: `${title} 的虚构简介。`, fr: `Un résumé inventé de ${title}.` },
	popularity,
});
export const FILM_NIGHT_FILMS: Canned[] = [
	nightFilm(700001, "Paddle Bear", 104, [FAMILY, COMEDY], 90),
	nightFilm(700002, "The Grey House", 127, [HORROR, MYSTERY], 85),
	nightFilm(700003, "Hotel Budapesto", 100, [COMEDY, DRAMA], 80),
	nightFilm(700004, "Knives Within", 130, [COMEDY, MYSTERY], 75),
	nightFilm(700005, "Get Away", 104, [HORROR], 70),
	nightFilm(700006, "Signals", 116, [DRAMA, FANTASY], 65),
	nightFilm(700007, "Amelie Street", 118, [COMEDY], 60),
	nightFilm(700008, "No Clock", undefined, [DRAMA], 55),
];

export type FakeTmdb = { url: string; apiKey: string; requests: string[]; close(): Promise<void> };

const nm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export async function startFakeTmdb(opts: { apiKey?: string } = {}): Promise<FakeTmdb> {
	const apiKey = opts.apiKey ?? "tmdb-test-key";
	const requests: string[] = [];

	const localTitle = (c: Canned, lang: string) => (lang.startsWith("zh") ? c.zh : c.title);
	const searchItem = (c: Canned, lang: string) => {
		const common = {
			id: c.id,
			overview: c.overview,
			poster_path: `/${c.id}.jpg`,
			popularity: c.popularity,
			vote_average: 7.5,
			original_language: c.original_language,
			genre_ids: c.genres.map((g) => g.id),
		};
		return c.kind === "movie"
			? { ...common, title: localTitle(c, lang), original_title: c.original, release_date: c.date }
			: { ...common, name: localTitle(c, lang), original_name: c.original, first_air_date: c.date, origin_country: c.origin_country };
	};
	const matches = (c: Canned, query: string) => {
		const q = nm(query);
		return !!q && [c.title, c.zh, c.original, ...c.alt].some((n) => nm(n).includes(q));
	};

	const server = await startServer((req, res) => {
		requests.push(req.url.pathname + req.url.search);
		const sp = req.url.searchParams;
		const bearer = String(req.headers.authorization ?? "");
		if (sp.get("api_key") !== apiKey && bearer !== `Bearer ${apiKey}`) return sendJson(res, 401, { status_code: 7, status_message: "Invalid API key: You must be granted a valid key.", success: false });
		const lang = sp.get("language") ?? "en-US";
		const p = req.url.pathname.replace(/^\/3/, "");
		const notFound = () => sendJson(res, 404, { status_code: 34, status_message: "The resource you requested could not be found.", success: false });
		const page = (items: unknown[]) => sendJson(res, 200, { page: 1, results: items, total_pages: 1, total_results: items.length });
		let m: RegExpExecArray | null;

		if (p === "/search/movie" || p === "/search/tv" || p === "/search/multi") {
			const query = sp.get("query") ?? "";
			const kind = p === "/search/movie" ? "movie" : p === "/search/tv" ? "tv" : undefined;
			const year = Number(sp.get(kind === "tv" ? "first_air_date_year" : "year")) || undefined;
			const hits = CANNED.filter((c) => (!kind || c.kind === kind) && matches(c, query) && (!year || c.date.startsWith(String(year))));
			return page(hits.map((c) => (kind ? searchItem(c, lang) : { ...searchItem(c, lang), media_type: c.kind })));
		}
		// Film night's discover (docs/film-night.md §4.2): every film, whatever the limits asked, so the code's own check is tested.
		if (p === "/discover/movie") return page(FILM_NIGHT_FILMS.map((c) => searchItem(c, lang)));
		if ((m = /^\/trending\/(all|movie|tv)\/(day|week)$/.exec(p))) {
			const hits = CANNED.filter((c) => m![1] === "all" || c.kind === m![1]).sort((a, b) => (m![2] === "day" ? a.popularity - b.popularity : b.popularity - a.popularity));
			return page(hits.map((c) => (m![1] === "all" ? { ...searchItem(c, lang), media_type: c.kind } : searchItem(c, lang))));
		}
		if ((m = /^\/(movie|tv)\/(\d+)\/recommendations$/.exec(p))) {
			const c = CANNED.find((x) => x.kind === m![1] && x.id === Number(m![2]));
			if (!c) return notFound();
			// Titles sharing a genre, as TMDB would roughly do.
			const hits = CANNED.filter((x) => x !== c && x.genres.some((g) => c.genres.includes(g)));
			return page(hits.map((x) => ({ ...searchItem(x, lang), media_type: x.kind })));
		}
		if ((m = /^\/find\/(tt\d+)$/.exec(p))) {
			const hits = sp.get("external_source") === "imdb_id" ? CANNED.filter((c) => c.imdb === m![1]) : [];
			return sendJson(res, 200, {
				movie_results: hits.filter((c) => c.kind === "movie").map((c) => ({ ...searchItem(c, lang), media_type: "movie" })),
				tv_results: hits.filter((c) => c.kind === "tv").map((c) => ({ ...searchItem(c, lang), media_type: "tv" })),
				person_results: [],
				tv_episode_results: [],
				tv_season_results: [],
			});
		}
		// Credits (docs/watch-along.md §4.2): a film's cast, and one episode's cast and guests. Made up for tests.
		if ((m = /^\/movie\/(\d+)\/credits$/.exec(p))) {
			if (!CANNED.some((x) => x.kind === "movie" && x.id === Number(m![1]))) return notFound();
			return sendJson(res, 200, {
				id: Number(m[1]),
				cast: [
					{ name: "Halina Reijn", character: "Sintel (voice)", profile_path: "/halina.jpg", order: 0 },
					{ name: "Thom Hoffman", character: "Shaman", profile_path: null, order: 1 },
					{ name: "Surprise Guest", character: "Dragon Mother", profile_path: "/guest.jpg", order: 2 },
					{ name: "Extra", character: "Al", order: 3 },
				],
				crew: [],
			});
		}
		if ((m = /^\/collection\/(\d+)$/.exec(p))) {
			const c = COLLECTIONS[Number(m[1])];
			if (!c) return notFound();
			const parts = CURATOR_FILMS.filter((f) => f.collection === Number(m![1])).map((f) => ({ id: f.id, title: lang.startsWith("zh") ? f.zh : f.title, release_date: f.date, poster_path: `/${f.id}.jpg` }));
			return sendJson(res, 200, { id: Number(m[1]), name: lang.startsWith("zh") ? c.zh : c.en, parts });
		}
		if ((m = /^\/person\/(\d+)\/movie_credits$/.exec(p))) {
			const id = Number(m[1]);
			if (!PEOPLE[id]) return notFound();
			const crew = CURATOR_FILMS.filter((f) => f.directors.includes(id)).map((f) => ({ id: f.id, title: lang.startsWith("zh") ? f.zh : f.title, release_date: f.date, poster_path: `/${f.id}.jpg`, job: "Director", department: "Directing" }));
			return sendJson(res, 200, { id, cast: [], crew: [...crew, ...crew.slice(0, 1).map((f) => ({ ...f, job: "Writer", department: "Writing" }))] });
		}
		if ((m = /^\/tv\/(\d+)\/season\/(\d+)\/episode\/(\d+)\/credits$/.exec(p))) {
			if (!CANNED.some((x) => x.kind === "tv" && x.id === Number(m![1]))) return notFound();
			const e = Number(m[3]);
			const guest = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliett"][(e - 1) % 10];
			return sendJson(res, 200, { id: e, cast: [{ name: "Adam Scott", character: "Mark Scout", profile_path: "/adam.jpg", order: 0 }], guest_stars: [{ name: `Guest ${e}`, character: `${guest} Visitor`, profile_path: null, order: 1 }], crew: [] });
		}
		if ((m = /^\/tv\/(\d+)\/season\/(\d+)$/.exec(p))) {
			const c = CANNED.find((x) => x.kind === "tv" && x.id === Number(m![1]));
			const s = c?.seasons?.find((x) => x.season_number === Number(m![2]));
			if (!c || !s) return notFound();
			const start = Date.parse(s.air_date);
			return sendJson(res, 200, {
				id: c.id * 100 + s.season_number,
				season_number: s.season_number,
				name: `Season ${s.season_number}`,
				overview: "",
				poster_path: null,
				air_date: s.air_date,
				episodes: Array.from({ length: s.episode_count }, (_, i) => ({
					episode_number: i + 1,
					season_number: s.season_number,
					name: `Episode ${i + 1}`,
					overview: `What happens in episode ${i + 1} of ${c.title}, told in two short sentences. Nothing is given away.`,
					still_path: null,
					air_date: new Date(start + i * 7 * 86400_000).toISOString().slice(0, 10),
					runtime: c.episode_run_time?.[0] ?? null,
				})),
			});
		}
		if ((m = /^\/(movie|tv)\/(\d+)$/.exec(p))) {
			const c = [...CANNED, ...FILM_NIGHT_FILMS].find((x) => x.kind === m![1] && x.id === Number(m![2]));
			const append = new Set((sp.get("append_to_response") ?? "").split(",").filter(Boolean));
			const film = m[1] === "movie" ? CURATOR_FILMS.find((f) => f.id === Number(m![2])) : undefined;
			const makers = film && {
				belongs_to_collection: film.collection ? { id: film.collection, name: lang.startsWith("zh") ? COLLECTIONS[film.collection]!.zh : COLLECTIONS[film.collection]!.en, poster_path: null } : null,
				...(append.has("credits") ? { credits: { cast: [], crew: film.directors.flatMap((d) => [{ id: d, name: PEOPLE[d], job: "Director", department: "Directing" }, { id: d, name: PEOPLE[d], job: "Writer", department: "Writing" }]) } } : {}),
			};
			if (!c && film) return sendJson(res, 200, { id: film.id, title: lang.startsWith("zh") ? film.zh : film.title, original_title: film.title, release_date: film.date, poster_path: `/${film.id}.jpg`, genres: [], ...makers });
			if (!c) return notFound();
			const zh = lang.startsWith("zh");
			const body: Record<string, unknown> = {
				id: c.id,
				overview: c.overviews ? (c.overviews[lang.slice(0, 2)] ?? "") : c.overview,
				poster_path: `/${c.id}.jpg`,
				vote_average: 7.5,
				original_language: c.original_language,
				origin_country: c.origin_country,
				genres: c.genres.map((g) => ({ id: g.id, name: zh ? g.zh : g.en })),
				status: c.status ?? "Released",
				...makers,
			};
			if (c.kind === "movie") Object.assign(body, { title: localTitle(c, lang), original_title: c.original, release_date: c.date, runtime: c.runtime, imdb_id: c.imdb });
			else
				Object.assign(body, {
					name: localTitle(c, lang),
					original_name: c.original,
					first_air_date: c.date,
					episode_run_time: c.episode_run_time ?? [],
					number_of_seasons: c.seasons?.length ?? 0,
					seasons: (c.seasons ?? []).map((s) => ({ ...s, id: c.id * 100 + s.season_number, name: `Season ${s.season_number}` })),
					next_episode_to_air: null,
				});
			const altKey = c.kind === "movie" ? "titles" : "results";
			if (append.has("alternative_titles")) body.alternative_titles = { [altKey]: c.alt.map((t) => ({ iso_3166_1: "US", title: t, type: "" })) };
			if (append.has("translations"))
				body.translations = {
					translations: [
						{ iso_639_1: "en", iso_3166_1: "US", data: { [c.kind === "movie" ? "title" : "name"]: c.title } },
						{ iso_639_1: "zh", iso_3166_1: "CN", data: { [c.kind === "movie" ? "title" : "name"]: c.zh } },
					],
				};
			if (append.has("translations"))
				body.translations = {
					translations: [
						{ iso_3166_1: "US", iso_639_1: "en", name: "English", data: c.kind === "movie" ? { title: c.title, overview: c.overview } : { name: c.title, overview: c.overview } },
						{ iso_3166_1: "CN", iso_639_1: "zh", name: "普通话", data: c.kind === "movie" ? { title: c.zh, overview: "" } : { name: c.zh, overview: "" } },
					],
				};
			if (append.has("external_ids")) body.external_ids = { imdb_id: c.imdb, tvdb_id: null, wikidata_id: null };
			if (append.has("episode_groups")) body.episode_groups = { results: [] };
			return sendJson(res, 200, body);
		}
		return notFound();
	});
	return { url: server.url, apiKey, requests, close: server.close };
}
