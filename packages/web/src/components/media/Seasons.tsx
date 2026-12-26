import { useQuery } from "@tanstack/react-query";
import { Captions, Check, Search, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router";
import { endpoints } from "../../lib/api";
import type { PlayTarget, SeasonInfo, TitleShow } from "../../lib/types";
import { cn, formatAirDate, posterUrl } from "../../lib/utils";
import { Badge } from "../common/Badge";
import { Poster } from "../common/Poster";
import { Spinner } from "../common/States";
import { useFollows } from "./Follows";
import { PlayButton } from "./PlayButton";

type SeasonRow = { number: number; name?: string; poster?: string; air?: string | null; total: number };
type State = "have" | "downloading" | "missing" | "upcoming" | "fileMissing";
type Ep = { episode: number; name?: string; overview?: string; air_date: string | null; runtime?: number | null; still_path?: string | null; state: State; subtitles: boolean; play?: PlayTarget };
const FILTERS = ["all", "have", "missing"] as const;
type Filter = (typeof FILTERS)[number];

const pad = (n: number) => String(n).padStart(2, "0");
const year = (d?: string | null) => d?.slice(0, 4);

/** The seasons TMDB lists, and any season only the files know; specials last (docs/title-page.md). */
function seasonsOf(data: TitleShow): SeasonRow[] {
	const fromFiles = new Set(data.files.flatMap((f) => f.episodes.map((e) => e.season)));
	const listed = (data.title.seasons ?? []).filter((s) => s.episode_count > 0 || fromFiles.has(s.season_number));
	const rows: SeasonRow[] = listed.map((s) => ({ number: s.season_number, name: s.name, poster: s.poster_path, air: s.air_date, total: s.episode_count }));
	for (const n of fromFiles) if (!rows.some((r) => r.number === n)) rows.push({ number: n, total: 0 });
	return rows.sort((a, b) => Number(a.number === 0) - Number(b.number === 0) || a.number - b.number);
}

/** What can be watched, as playback counts it: a video file or a disc folder. */
const PLAYABLE = new Set(["video", "disc"]);

/** Episodes of one season in the library: those with a playable file that is on disk. */
const haveIn = (data: TitleShow, season: number) => new Set(data.files.filter((f) => PLAYABLE.has(f.kind) && f.exists).flatMap((f) => f.episodes.filter((e) => e.season === season).map((e) => e.episode))).size;

/** The season's episodes from TMDB, with any only the files know, each with where it stands. */
function episodesOf(data: TitleShow, season: number, info: SeasonInfo | undefined, grabbed: Set<number>, play: PlayTarget | undefined): Ep[] {
	const files = data.files.filter((f) => f.episodes.some((e) => e.season === season));
	const known = new Map((info?.episodes ?? []).map((e) => [e.episode, e]));
	for (const f of files) for (const e of f.episodes) if (e.season === season && !known.has(e.episode)) known.set(e.episode, { episode: e.episode, air_date: null });
	const today = new Date().toISOString().slice(0, 10);
	return [...known.values()]
		.sort((a, b) => a.episode - b.episode)
		.map((e) => {
			const mine = files.filter((f) => f.episodes.some((x) => x.season === season && x.episode === e.episode));
			const videos = mine.filter((f) => PLAYABLE.has(f.kind));
			const state: State = videos.some((f) => f.exists) ? "have" : videos.length ? "fileMissing" : grabbed.has(e.episode) ? "downloading" : !e.air_date || e.air_date > today ? "upcoming" : "missing";
			const links = play?.episodes?.find((x) => x.season === season && x.episode === e.episode);
			// Play and CC only for files that are on disk: a link to a file that is gone would not play.
			return { ...e, state, subtitles: mine.some((f) => f.kind === "subtitle" && f.exists), play: state === "have" && links && play ? { ...play, season, episode: e.episode, links: links.links } : undefined };
		});
}

function SeasonCard({ s, title, have, active, onSelect }: { s: SeasonRow; title: TitleShow["title"]; have: number; active: boolean; onSelect: () => void }) {
	const { t } = useTranslation("library");
	const name = s.name || (s.number === 0 ? t("seasons.specials") : t("seasons.season", { n: s.number }));
	const complete = s.total > 0 && have >= s.total;
	return (
		<button type="button" aria-pressed={active} onClick={onSelect} className="group w-28 shrink-0 text-left focus-visible:outline-none sm:w-32">
			<div className={cn("relative overflow-hidden rounded-lg ring-2 ring-offset-2 ring-offset-background transition-all group-focus-visible:ring-ring", active ? "ring-primary" : "ring-transparent group-hover:ring-line")}>
				<Poster path={s.poster ?? title.poster_path} alt="" size="w342" className="rounded-none" />
				{!s.poster && (
					<span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent p-2 pt-6">
						<span className="display block text-sm leading-tight text-white">{name}</span>
					</span>
				)}
			</div>
			{/* Without its own poster the name is already over the picture; the caption keeps its line so the strip stays aligned. */}
			<span className={cn("mt-2 block truncate text-sm font-medium", active && "text-primary", !s.poster && "invisible")}>{name}</span>
			<span className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
				{[year(s.air), s.total ? t("seasons.have", { have, total: s.total }) : t("seasons.haveOnly", { count: have })].filter(Boolean).join(" · ")}
				{complete && <Check className="size-3.5 text-success" aria-label={t("seasons.complete")} />}
			</span>
		</button>
	);
}

function Still({ e, poster }: { e: Ep; poster?: string | null }) {
	const [failed, setFailed] = useState(false);
	const src = !failed && e.still_path ? posterUrl(e.still_path, "w300") : undefined;
	return (
		<div className="relative aspect-video overflow-hidden rounded-lg bg-muted">
			<div className={cn("absolute inset-0", (e.state === "missing" || e.state === "upcoming") && "opacity-60")}>
				{src ? (
					<img src={src} alt="" loading="lazy" onError={() => setFailed(true)} className="size-full object-cover" />
				) : (
					<div className="flex size-full items-center justify-center bg-cover bg-center" style={poster ? { backgroundImage: `url(${posterUrl(poster, "w185")})` } : undefined}>
						<span className="absolute inset-0 bg-muted/85 backdrop-blur-sm" />
						<span className="display relative text-xl text-muted-foreground sm:text-3xl">E{pad(e.episode)}</span>
					</div>
				)}
			</div>
			{e.play && (
				<span className="absolute inset-0 flex items-center justify-center opacity-90 transition-opacity sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100">
					<PlayButton target={e.play} compact className="size-11 sm:size-12" />
				</span>
			)}
		</div>
	);
}

/** The synopsis, clamped to two lines; a More button opens it only when there is more to show. */
function Synopsis({ text }: { text: string }) {
	const { t } = useTranslation("library");
	const ref = useRef<HTMLParagraphElement>(null);
	const [open, setOpen] = useState(false);
	const [clamped, setClamped] = useState(false);
	useEffect(() => {
		const el = ref.current;
		if (!el || open) return;
		const check = () => setClamped(el.scrollHeight > el.clientHeight + 1);
		check();
		const ro = new ResizeObserver(check);
		ro.observe(el);
		return () => ro.disconnect();
	}, [open, text]);
	return (
		<div className="mt-1.5 max-w-prose text-sm text-muted-foreground">
			<p ref={ref} className={cn(!open && "line-clamp-2")}>
				{text}
			</p>
			{(clamped || open) && (
				<button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="mt-0.5 rounded-sm text-xs font-medium text-foreground hover:underline">
					{open ? t("seasons.less") : t("seasons.more")}
				</button>
			)}
		</div>
	);
}

function EpisodeCard({ e, season, titleId, poster }: { e: Ep; season: number; titleId: string; poster?: string | null }) {
	const { t } = useTranslation("library");
	const meta = [e.air_date ? formatAirDate(e.air_date) : null, e.runtime ? t("seasons.minutes", { n: e.runtime }) : null].filter(Boolean).join(" · ");
	return (
		<li className="group grid grid-cols-[7.5rem_minmax(0,1fr)] items-start gap-3 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:gap-4">
			<Still e={e} poster={poster} />
			<div className="min-w-0">
				<h3 className="text-sm font-medium leading-snug sm:text-base">
					{e.episode}. {e.name || t("seasons.episode", { n: e.episode })}
				</h3>
				<p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs tabular-nums text-muted-foreground">
					{meta}
					{e.subtitles && (
						<span className="inline-flex items-center gap-1" title={t("seasons.subtitles")}>
							<Captions className="size-3.5" aria-hidden />
							<span className="sr-only">{t("seasons.subtitles")}</span>
							CC
						</span>
					)}
				</p>
				{e.overview && <Synopsis text={e.overview} />}
				{e.state !== "have" && (
					<div className="mt-2 flex flex-wrap items-center gap-2">
						{e.state === "downloading" && <Badge tone="primary">{t("seasons.state.downloading")}</Badge>}
						{e.state === "upcoming" && <Badge tone="muted">{e.air_date ? t("seasons.state.airs", { date: formatAirDate(e.air_date) }) : t("seasons.state.notAired")}</Badge>}
						{e.state === "fileMissing" && (
							<Badge tone="warning">
								<TriangleAlert className="size-3" /> {t("seasons.state.fileMissing")}
							</Badge>
						)}
						{e.state === "missing" && (
							<>
								<Badge tone="warning">{t("seasons.state.missing")}</Badge>
								<Link to={`/discover?title=${encodeURIComponent(titleId)}&season=${season}&episode=${e.episode}`} className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
									<Search className="size-3.5" /> {t("seasons.findReleases")}
								</Link>
							</>
						)}
					</div>
				)}
			</div>
		</li>
	);
}

/** A show's seasons and episodes, the main part of its page (docs/title-page.md). */
export function SeasonsAndEpisodes({ data, play }: { data: TitleShow; play?: PlayTarget }) {
	const { t } = useTranslation("library");
	const title = data.title;
	const [params, setParams] = useSearchParams();
	const [filter, setFilter] = useState<Filter>("all");
	const follows = useFollows();
	const seasons = seasonsOf(data);
	const asked = params.get("season");
	// The latest season with something in the library (specials only when nothing else has), else the first season.
	const withFiles = seasons.filter((s) => haveIn(data, s.number) > 0);
	const fallback = [...withFiles].reverse().find((s) => s.number > 0) ?? withFiles[0] ?? seasons.find((s) => s.number > 0) ?? seasons[0];
	const current = seasons.find((s) => String(s.number) === asked) ?? fallback;
	const n = current?.number;
	const info = useQuery({ queryKey: ["season", title.id, n], queryFn: () => endpoints.titleSeason(title.id, n!), enabled: !!title.tmdb_id && n !== undefined, staleTime: 10 * 60_000, retry: false });
	if (!current || n === undefined) return <p className="text-sm text-muted-foreground">{t("seasons.none")}</p>;

	const grabbed = new Set((follows.data ?? []).filter((f) => f.title_id === title.id).flatMap((f) => f.episodes.filter((e) => e.season === n && e.state === "grabbed").map((e) => e.episode)));
	const all = episodesOf(data, n, info.data, grabbed, play);
	const shown = all.filter((e) => filter === "all" || (filter === "have" ? e.state === "have" : e.state === "missing" || e.state === "fileMissing"));
	const count = (f: Filter) => all.filter((e) => f === "all" || (f === "have" ? e.state === "have" : e.state === "missing" || e.state === "fileMissing")).length;
	const select = (s: number) => {
		setFilter("all");
		setParams((p) => (p.set("season", String(s)), p), { replace: true });
	};
	const have = haveIn(data, n);
	const name = info.data?.name || current.name || (n === 0 ? t("seasons.specials") : t("seasons.season", { n }));

	return (
		<section aria-labelledby="seasons-heading" className="space-y-4">
			<h2 id="seasons-heading" className="sr-only">
				{t("seasons.heading")}
			</h2>
			{seasons.length > 1 ? (
				<div className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-2 pt-1 md:-mx-0 md:flex-wrap md:overflow-visible md:px-0">
					{seasons.map((s) => (
						<SeasonCard key={s.number} s={s} title={title} have={haveIn(data, s.number)} active={s.number === n} onSelect={() => select(s.number)} />
					))}
				</div>
			) : null}
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
				<div className="flex min-w-0 items-center gap-3">
					{seasons.length === 1 && <Poster path={current.poster ?? title.poster_path} alt="" size="w185" className="hidden w-12 shrink-0 rounded-md sm:block" />}
					<p className="min-w-0">
						<span className="display text-lg">{name}</span>
						<span className="ml-2 text-sm tabular-nums text-muted-foreground">{[year(info.data?.air_date ?? current.air), current.total ? t("seasons.haveEpisodes", { have, count: current.total }) : null].filter(Boolean).join(" · ")}</span>
					</p>
				</div>
				<div role="group" aria-label={t("seasons.filterLabel")} className="flex flex-wrap gap-1.5">
					{FILTERS.map((f) => (
						<button
							key={f}
							type="button"
							aria-pressed={filter === f}
							onClick={() => setFilter(f)}
							className={cn("inline-flex h-8 items-center gap-1.5 rounded-control border px-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", filter === f ? "border-primary/60 bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:bg-surface-hover hover:text-foreground")}
						>
							{t(`seasons.filters.${f}`)}
							<span className={cn("text-xs tabular-nums", filter === f ? "text-foreground" : "text-muted-foreground")}>{count(f)}</span>
						</button>
					))}
				</div>
			</div>
			{info.isLoading ? (
				<Spinner />
			) : shown.length === 0 ? (
				<p className="text-sm text-muted-foreground">{all.length ? t("seasons.noneInFilter") : t("seasons.noEpisodes")}</p>
			) : (
				<ul className="grid gap-5 2xl:grid-cols-2 2xl:gap-x-8">
					{shown.map((e) => (
						<EpisodeCard key={`${n}:${e.episode}`} e={e} season={n} titleId={title.id} poster={current.poster ?? title.poster_path} />
					))}
				</ul>
			)}
		</section>
	);
}
