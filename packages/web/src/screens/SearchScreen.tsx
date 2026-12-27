import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Info, MessageCircleQuestion, Popcorn, RefreshCw, Search, Sparkles, Star, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { CandidatesCard } from "../components/cards/CandidatesCard";
import { TitleCard } from "../components/cards/TitleCard";
import { AskAbout } from "../components/common/AskAbout";
import { Poster } from "../components/common/Poster";
import { Screen, ScreenAnchor } from "../components/common/Screen";
import { toast } from "../components/hooks/use-toast";
import { FindingCard } from "../components/media/FindingCard";
import { QuietLine } from "../components/media/QuietLine";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { IndexerLine, ReleaseList } from "../components/media/ReleaseList";
import { Button } from "../components/ui/button";
import { Select } from "../components/ui/select";
import { Input } from "../components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { endpoints } from "../lib/api";
import { useChat } from "../lib/chat";
import { useCuratorFindings } from "../lib/curator";
import type { Finding, Suggestion, Title, TrendItem } from "../lib/types";
import { cn, formatNumber, posterUrl, timeAgo, titleLabel } from "../lib/utils";

const SORTS = [
	{ value: "", label: "search.sortBest" },
	{ value: "seeders", label: "search.sortSeeders" },
	{ value: "size", label: "search.sortSize" },
	{ value: "date", label: "search.sortDate" },
] as const;

/** A whole number from the address, or nothing. */
const whole = (v: string | null) => (v !== null && /^\d+$/.test(v) ? Number(v) : undefined);

/** How title_find settled a search, for the ones the owner typed (picking a candidate needs no explanation). */
const HOW: Record<string, "search.how.tmdbId" | "search.how.imdbId" | "search.how.nameYear"> = { "TMDB ID": "search.how.tmdbId", "IMDb ID": "search.how.imdbId", "exact name and year": "search.how.nameYear" };

/** `start`: the season and episode to search first, from the address (an episode's "Find releases" on the title page). */
function Releases({ title, start }: { title: Title; start: { season?: number; episode?: number } }) {
	const { t } = useTranslation(["media", "common"]);
	const isShow = title.kind === "tv";
	const [season, setSeason] = useState(isShow && start.season !== undefined ? String(start.season) : "");
	const [episode, setEpisode] = useState(isShow && start.season !== undefined && start.episode !== undefined ? String(start.episode) : "");
	const [sort, setSort] = useState("");
	const [submitted, setSubmitted] = useState<{ season?: number; episode?: number; sort?: string }>(isShow && start.season !== undefined ? { season: start.season, episode: start.episode } : {});
	const q = useQuery({
		queryKey: ["releases", title.id, submitted],
		queryFn: () => endpoints.releaseSearch({ title_id: title.id, ...submitted, limit: 50 }),
		staleTime: 5 * 60_000,
		retry: false,
	});
	const releases = q.data?.all?.length ? q.data.all : (q.data?.releases ?? []);
	return (
		<div className="space-y-3">
			<form
				className="flex flex-wrap items-end gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					setSubmitted({ season: season ? Number(season) : undefined, episode: episode ? Number(episode) : undefined, sort: sort || undefined });
				}}
			>
				{isShow && (
					<>
						<label className="text-xs text-muted-foreground">
							{t("shared.season")}
							<Input value={season} onChange={(e) => setSeason(e.target.value.replace(/\D/g, ""))} placeholder={t("search.any")} inputMode="numeric" className="mt-1 h-9 w-20" />
						</label>
						<label className="text-xs text-muted-foreground">
							{t("search.episode")}
							<Input value={episode} onChange={(e) => setEpisode(e.target.value.replace(/\D/g, ""))} placeholder={t("search.any")} inputMode="numeric" className="mt-1 h-9 w-20" disabled={!season} />
						</label>
					</>
				)}
				<div className="grid gap-1 text-xs text-muted-foreground">
					<label htmlFor="search-sort">{t("search.sort")}</label>
					<Select id="search-sort" value={sort} onValueChange={setSort} className="w-44" options={SORTS.map((s) => ({ value: s.value, label: t(s.label) }))} />
				</div>
				<Button type="submit" size="sm" className="h-9" disabled={q.isFetching}>
					{q.isFetching ? <Spinner /> : <RefreshCw />}
					{t("search.searchReleases")}
				</Button>
				<AskAbout className="ml-auto" text={t("search.askFind", { title: titleLabel(title), id: title.id })} label={t("shared.letAgentChoose")} />
			</form>
			{q.isLoading ? (
				<Loading label={t("search.askingIndexers")} />
			) : q.error ? (
				<ErrorState error={q.error} onRetry={() => q.refetch()} />
			) : q.data ? (
				<>
					<IndexerLine indexers={q.data.indexers} total={q.data.total} />
					{q.data.queries?.length ? <p className="text-xs text-muted-foreground">{t("search.searchedFor", { queries: q.data.queries.join(" · ") })}</p> : null}
					{releases.length === 0 ? <Empty icon={<Search />} title={t("search.noReleases")} /> : <ReleaseList releases={releases} titleId={title.id} />}
				</>
			) : null}
		</div>
	);
}

/** As many poster columns as fit (#6): two on a phone, more on a wider pane, never oversized posters. */
const GRID = "grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-4";

/** A poster that opens the title: its library page when Reelix has it, else its releases here. */
function TrendPoster({ item, onOpen }: { item: TrendItem; onOpen: (id: string) => void }) {
	const { t } = useTranslation("media");
	const [failed, setFailed] = useState(false);
	const image = !!item.poster_path && !failed;
	const inner = (
		<div className="relative overflow-hidden rounded-xl shadow-[0_12px_30px_rgb(0_0_0/0.3)] transition-all group-hover:-translate-y-1 group-hover:ring-2 group-hover:ring-primary/50 group-focus-visible:ring-2 group-focus-visible:ring-primary">
			<Poster path={item.poster_path} alt={item.name} className="rounded-none" onFailed={() => setFailed(true)} />
			{/* Over a poster, white on a dark scrim; with none, the themed plate's own text colours (no black slab in Paper). */}
			<div className={cn("absolute inset-x-0 bottom-0 p-2 pt-8 text-left", image ? "bg-gradient-to-t from-black/90 via-black/50 to-transparent" : "")}>
				<p className={cn("display line-clamp-2 text-base leading-tight", image ? "text-white" : "text-foreground")}>{item.name}</p>
				<div className={cn("mt-0.5 flex items-center gap-2 text-[11px]", image ? "text-gray-300" : "text-muted-foreground")}>
					<span>{item.year ?? "—"}</span>
					{item.rating ? (
						<span className="inline-flex items-center gap-0.5">
							<Star className="h-3 w-3 text-rating" />
							{formatNumber(item.rating, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
						</span>
					) : null}
					<span className="ml-auto">{item.kind === "tv" ? t("trends.show") : t("trends.film")}</span>
				</div>
			</div>
			{item.in_library && <span className="absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">{t("trends.inLibrary")}</span>}
		</div>
	);
	return item.in_library ? (
		<Link to={`/library/${encodeURIComponent(item.id)}`} className="group block focus-visible:outline-none">
			{inner}
		</Link>
	) : (
		<button type="button" onClick={() => onOpen(item.id)} className="group block w-full focus-visible:outline-none">
			{inner}
		</button>
	);
}

/** Suggestions the owner said "Not for me" to, on this device: hidden until a refresh brings them back. */
const HIDDEN_KEY = "reelix.suggestions.hidden";
function readHidden(): Set<string> {
	try {
		const v = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]");
		return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}
function writeHidden(ids: Set<string>) {
	try {
		localStorage.setItem(HIDDEN_KEY, JSON.stringify([...ids].slice(-300)));
	} catch {
		// A private window: hidden for this visit only.
	}
}

/** The editorial lead of For you (docs/ui-redesign-opus.md §5.2): one `.feature`, the same DOM in both themes. */
function Spotlight({ item, onOpen, onHide }: { item: Suggestion; onOpen: (id: string) => void; onHide: (id: string) => void }) {
	const { t } = useTranslation("media");
	const { askAbout } = useChat();
	const art = posterUrl(item.poster_path, "w780");
	return (
		<article aria-labelledby="spotlight-title" className="feature spotlight relative isolate overflow-hidden p-5 md:col-span-12 md:p-6 min-[1100px]:col-span-8 min-[1100px]:row-span-3 min-[1100px]:min-h-[340px]">
			{/* Marquee lights it like a projector: the art washed by the card's colour. Paper drops the wash (global.css). */}
			{art && <div aria-hidden className="spotlight-art absolute inset-y-0 left-[36%] right-0 -z-10 bg-cover bg-center opacity-75" style={{ backgroundImage: `url(${art})` }} />}
			{art && <div aria-hidden className="spotlight-wash absolute inset-0 -z-10" />}
			<div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-5 max-md:grid-cols-1">
				<button type="button" onClick={() => onOpen(item.id)} className="spotlight-poster w-[150px] shrink-0 focus-visible:outline-none max-md:w-24" aria-label={item.name}>
					<Poster path={item.poster_path} alt={item.name} size="w342" className="shadow-[0_18px_40px_rgb(0_0_0/0.45)]" />
				</button>
				<div className="min-w-0">
					<p className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.12em] text-primary">
						<Star aria-hidden className="size-3.5" />
						{t("discover.spotlight")}
					</p>
					<h3 id="spotlight-title" className="display mt-1 text-[40px] leading-[1.05] max-md:text-[30px]">
						<button type="button" onClick={() => onOpen(item.id)} className="text-left hover:underline">
							{item.name}
						</button>
					</h3>
					<p className="mt-1.5 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
						<span className="tabular-nums">{item.year ?? "—"}</span>
						<span aria-hidden>·</span>
						<span>{item.kind === "tv" ? t("trends.show") : t("trends.film")}</span>
						{item.rating ? (
							<>
								<span aria-hidden>·</span>
								<span className="inline-flex items-center gap-1 tabular-nums">
									<Star aria-hidden className="size-3.5 text-rating" />
									{formatNumber(item.rating, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
								</span>
							</>
						) : null}
					</p>
					<p className="spotlight-quote mt-3 max-w-prose">{item.reason}</p>
					<div className="mt-4 flex flex-wrap items-center gap-2">
						<Button onClick={() => onOpen(item.id)}>
							<Search />
							{t("discover.findReleases")}
						</Button>
						<Button variant="outline" onClick={() => askAbout(t("discover.askPrompt", { id: item.id }))}>
							<MessageCircleQuestion />
							{t("discover.ask")}
						</Button>
						<Button variant="ghost" className="text-muted-foreground" onClick={() => onHide(item.id)}>
							{t("discover.notForMe")}
						</Button>
					</div>
				</div>
			</div>
		</article>
	);
}

/** "For you": picked by a model from TMDB's lists, using the owner's notes and library (docs/trends.md §2). */
function ForYou({ onOpen }: { onOpen: (id: string) => void }) {
	const { t } = useTranslation(["media", "common"]);
	const q = useQuery({
		queryKey: ["suggestions"],
		queryFn: endpoints.suggestions,
		refetchInterval: (query) => (query.state.data?.working ? 3000 : false),
		staleTime: 60_000,
	});
	// What the owner has now: a list kept while refreshing must never spotlight a title already on the shelf.
	const library = useQuery({ queryKey: ["library", "titles"], queryFn: () => endpoints.libraryList({ untracked: false }), staleTime: 60_000 });
	const owned = useMemo(() => new Set((library.data?.titles ?? []).map((x) => x.id)), [library.data]);
	const [hidden, setHidden] = useState(readHidden);
	const [refreshing, setRefreshing] = useState(false);
	const working = refreshing || !!q.data?.working;
	const s = q.data?.suggestions;
	const refresh = async () => {
		setRefreshing(true);
		try {
			await endpoints.refreshSuggestions();
			await q.refetch();
		} finally {
			setRefreshing(false);
		}
	};
	const hide = (id: string) => {
		const next = new Set([...hidden, id]);
		writeHidden(next);
		setHidden(next);
		toast({
			title: t("discover.notForMeDone"),
			action: {
				label: t("common:dismissed.undo"),
				icon: "undo",
				onClick: () =>
					setHidden((h) => {
						const back = new Set(h);
						back.delete(id);
						writeHidden(back);
						return back;
					}),
			},
		});
	};
	const eligible = (s?.items ?? []).filter((it) => !it.in_library && !owned.has(it.id) && !hidden.has(it.id));
	const [lead, ...rest] = eligible;

	const noModel = s?.state === "no_model";
	let content: ReactNode;
	if (q.error)
		content = (
			<p className="text-sm text-destructive-foreground">
				{q.error instanceof Error ? q.error.message : String(q.error)}{" "}
				<button type="button" className="underline underline-offset-4" onClick={() => void q.refetch()}>
					{t("common:actions.retry")}
				</button>
			</p>
		);
	else if (!s)
		content = (
			<div aria-label={t("trends.picking")} className="grid grid-cols-1 gap-3 md:grid-cols-12">
				<div className="h-[260px] animate-pulse rounded-xl bg-muted md:col-span-12 min-[1100px]:col-span-8 min-[1100px]:row-span-3 min-[1100px]:h-[340px]" />
				{Array.from({ length: 7 }).map((_, i) => (
					<div key={i} className={cn("h-[104px] animate-pulse rounded-xl bg-muted md:col-span-6", i < 3 ? "min-[1100px]:col-span-4" : "min-[1100px]:col-span-3")} />
				))}
			</div>
		);
	else if (noModel)
		content = (
			<p className="text-sm text-muted-foreground">
				{t("trends.noModel")}{" "}
				<Link to="/settings/models" className="text-primary underline underline-offset-4">
					{t("trends.noModelLink")}
				</Link>
			</p>
		);
	else if (s.state === "failed") content = <p className="text-sm text-muted-foreground">{t("trends.failed", { error: s.error ?? "" })}</p>;
	else if (!lead)
		content = (
			<div className="surface-card rounded-xl">
				<Empty icon={<Sparkles />} title={t("discover.forYouEmpty")}>
					<p>{s.state === "nothing_known" ? t("trends.nothingKnown") : t("discover.forYouEmptyHint")}</p>
					<div className="mt-4 flex flex-wrap justify-center gap-2">
						<Button onClick={refresh} disabled={working}>
							{working ? <Spinner /> : <RefreshCw />}
							{t("discover.makePicks")}
						</Button>
						{s.state === "nothing_known" && <AskAbout text={t("trends.tellTastePrompt")} label={t("trends.tellTaste")} />}
					</div>
				</Empty>
			</div>
		);
	else
		content = (
			<div className="grid grid-cols-1 gap-3 md:grid-cols-12">
				<Spotlight item={lead} onOpen={onOpen} onHide={hide} />
				{rest.map((it, i) => (
					<SuggestionCard key={it.id} item={it} onOpen={onOpen} onHide={hide} rail={i < 3} />
				))}
			</div>
		);

	return (
		<section className="mb-8" aria-labelledby="for-you">
			<div className="section-ruled mb-3 flex flex-wrap items-center gap-2">
				<Sparkles aria-hidden className="h-4 w-4 text-primary" />
				<h2 id="for-you" className="display text-xl">
					{t("trends.forYou")}
				</h2>
				{s?.made_at && s.state === "ok" && <span className="text-xs text-muted-foreground">{t("trends.madeAgo", { ago: timeAgo(s.made_at) })}</span>}
				{s?.history && <span className="text-xs text-muted-foreground max-md:basis-full">{s.history.error ? t("trends.historyError", { error: s.history.error }) : t("trends.fromHistory", { users: s.history.users.join(", "), count: s.history.titles })}</span>}
				<Button variant="ghost" size="sm" className="ml-auto h-8" onClick={refresh} disabled={working || noModel} aria-busy={working}>
					{working ? <Spinner /> : <RefreshCw />}
					{t("trends.refresh")}
				</Button>
			</div>
			{content}
		</section>
	);
}

/** A pick after the Spotlight: three in the rail beside it, the rest in a row below. */
function SuggestionCard({ item, onOpen, onHide, rail }: { item: Suggestion; onOpen: (id: string) => void; onHide: (id: string) => void; rail: boolean }) {
	const { t } = useTranslation("media");
	const { askAbout } = useChat();
	return (
		<div className={cn("suggestion-card surface-card flex gap-3 rounded-xl p-3 md:col-span-6", rail ? "min-[1100px]:col-span-4" : "min-[1100px]:col-span-3")}>
			<button type="button" onClick={() => onOpen(item.id)} className={cn("shrink-0 focus-visible:outline-none", rail ? "w-14" : "w-[72px]")} aria-label={item.name}>
				<Poster path={item.poster_path} alt={item.name} size="w185" />
			</button>
			<div className="flex min-w-0 flex-1 flex-col">
				<button type="button" onClick={() => onOpen(item.id)} className="text-left">
					<p className="line-clamp-2 text-sm font-semibold leading-tight hover:underline">{item.name}</p>
				</button>
				<p className="text-[11px] text-muted-foreground">
					{item.year ?? "?"} · {item.kind === "tv" ? t("trends.show") : t("trends.film")}
				</p>
				<p className={cn("suggestion-why mt-1 text-xs leading-snug", rail ? "line-clamp-2" : "line-clamp-3")} title={item.reason}>
					{item.reason}
				</p>
				<div className="-ml-2 mt-auto flex items-center gap-0.5 pt-1">
					<Button variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground hover:text-foreground" onClick={() => askAbout(t("discover.askPrompt", { id: item.id }))}>
						<MessageCircleQuestion />
						{t("discover.ask")}
					</Button>
					<Button variant="ghost" size="icon" className="ml-auto size-7 text-muted-foreground max-md:size-10" aria-label={t("discover.notForMe")} title={t("discover.notForMe")} onClick={() => onHide(item.id)}>
						<X />
					</Button>
				</div>
			</div>
		</div>
	);
}

/**
 * Complete your shelf (`#complete`, docs/ui-redesign-opus.md §5.2): films missing from series and directors the owner
 * keeps, deliberately quieter than For you. Only dismissed ones left: one quiet line that owns the anchor. None: nothing.
 */
function CompleteShelf() {
	const { t } = useTranslation("media");
	const { byKind, dismissedByKind, isSuccess } = useCuratorFindings();
	const gaps = byKind.collectionGaps as Extract<Finding, { kind: "collection_gap" | "maker_gap" }>[];
	const dismissed = dismissedByKind.discover;
	if (!isSuccess) return null;
	if (!gaps.length) return dismissed.length ? <QuietLine id="complete" items={dismissed} lead={t("discover.completeShelf.nothing")} className="mb-8" /> : null;
	return (
		<section id="complete" aria-labelledby="complete-title" className="mb-8 scroll-mt-[var(--screen-header)]">
			<div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
				<h2 id="complete-title" tabIndex={-1} className="display text-[17px] focus-visible:outline-none">
					{t("discover.completeShelf.title")}
				</h2>
				<span className="text-xs text-muted-foreground">{t("discover.completeShelf.count", { count: gaps.length })}</span>
				{dismissed.length > 0 && <QuietLine items={dismissed} className="ml-auto" />}
			</div>
			<ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,26rem),1fr))] gap-3">
				{gaps.map((f) => (
					<FindingCard key={f.key} f={f} />
				))}
			</ul>
		</section>
	);
}

/**
 * Where the Curator tab's suggestions went, said once after the old `?tab=curator` address and only when Discover
 * itself has no open gaps while other places do (docs/ui-redesign-opus.md §5.2).
 */
function MigrationHint({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation("media");
	const { byKind, isSuccess } = useCuratorFindings();
	if (!isSuccess || byKind.collectionGaps.length) return null;
	const seasons = new Set(byKind.seasonGaps.map((g) => g.title_id)).size;
	const gaps = byKind.userCollectionGaps.length;
	const culls = byKind.culls.length;
	if (!seasons && !gaps && !culls) return null;
	return (
		<div role="status" data-tone="primary" className="context-banner mb-6 grid grid-cols-[auto_1fr_auto] gap-x-3 rounded-lg p-3.5">
			<Info aria-hidden className="mt-0.5 size-4 text-primary" />
			<div className="min-w-0">
				<p className="text-sm font-semibold">{t("discover.migration.title")}</p>
				<ul className="mt-1 space-y-0.5 text-[13px]">
					{seasons > 0 && (
						<li>
							<Link to="/following#missing" className="text-primary underline-offset-4 hover:underline">
								{t("discover.migration.seasons", { count: seasons })}
							</Link>
						</li>
					)}
					{gaps > 0 && (
						<li>
							<Link to="/library?view=collections" className="text-primary underline-offset-4 hover:underline">
								{t("discover.migration.collections", { count: gaps })}
							</Link>
						</li>
					)}
					{culls > 0 && (
						<li>
							<Link to="/settings/library?maintenance=open" className="text-primary underline-offset-4 hover:underline">
								{t("discover.migration.cleanup", { count: culls })}
							</Link>
						</li>
					)}
				</ul>
			</div>
			<Button variant="ghost" size="icon" className="-mr-1 -mt-1 size-8" aria-label={t("discover.migration.dismiss")} onClick={onClose}>
				<X />
			</Button>
		</div>
	);
}

function Trending({ onOpen }: { onOpen: (id: string) => void }) {
	const { t } = useTranslation("media");
	const [kind, setKind] = useState<"all" | "movie" | "tv">("all");
	const [span, setSpan] = useState<"day" | "week">("week");
	const q = useQuery({ queryKey: ["trending", kind, span], queryFn: () => endpoints.trending(kind, span), staleTime: 30 * 60_000, retry: false });
	return (
		<section>
			<div className="mb-3 flex flex-wrap items-center gap-2">
				<h2 className="display mr-auto text-xl">{t("trends.trending")}</h2>
				{/* The two filters stay together: side by side, and on a narrow phone one under the other at the same left edge. */}
				<div className="flex w-full flex-wrap gap-2 sm:w-auto">
					<Tabs value={kind} onValueChange={(v) => setKind(v as typeof kind)}>
						<TabsList aria-label={t("trends.kindLabel")}>
							<TabsTrigger value="all">{t("trends.all")}</TabsTrigger>
							<TabsTrigger value="movie">{t("trends.films")}</TabsTrigger>
							<TabsTrigger value="tv">{t("trends.shows")}</TabsTrigger>
						</TabsList>
					</Tabs>
					<Tabs value={span} onValueChange={(v) => setSpan(v as typeof span)}>
						<TabsList aria-label={t("trends.spanLabel")}>
							<TabsTrigger value="day">{t("trends.today")}</TabsTrigger>
							<TabsTrigger value="week">{t("trends.thisWeek")}</TabsTrigger>
						</TabsList>
					</Tabs>
				</div>
			</div>
			{q.isLoading ? (
				<div className={GRID}>
					{Array.from({ length: 12 }).map((_, i) => (
						<div key={i} className="aspect-[2/3] w-full animate-pulse rounded-lg bg-muted" />
					))}
				</div>
			) : q.error ? (
				<ErrorState error={q.error} onRetry={() => q.refetch()} />
			) : !q.data?.items.length ? (
				<Empty icon={<Search />} title={t("trends.nothingTrending")} />
			) : (
				<div className={GRID}>
					{q.data.items.map((it) => (
						<TrendPoster key={it.id} item={it} onOpen={onOpen} />
					))}
				</div>
			)}
		</section>
	);
}

/**
 * Discover (docs/ui-redesign-opus.md §5.2): search on top, For you with its Spotlight, Complete your shelf (`#complete`)
 * and Trending. A search (`?q=` or `?title=`) replaces the body and always wins over `#complete`. The old `/trends` and
 * `/search` addresses redirect here with their query and hash.
 */
export function DiscoverScreen() {
	const { t } = useTranslation(["media", "common", "filmnight"]);
	const { askAbout } = useChat();
	const navigate = useNavigate();
	const { hash } = useLocation();
	const [params, setParams] = useSearchParams();
	const titleParam = params.get("title");
	const qParam = params.get("q") ?? "";
	const kindParam = params.get("kind") ?? "";
	const [text, setText] = useState(qParam);
	const [kind, setKind] = useState(kindParam);
	// The address is the truth: Back/Forward and same-title season links bring the fields along.
	useEffect(() => setText(qParam), [qParam]);
	useEffect(() => setKind(kindParam), [kindParam]);
	const searching = !!titleParam || !!qParam;
	const findings = useCuratorFindings();
	// From the old Curator tab: say once where things went, then drop `from` so Back or a reload never says it again.
	const fromCurator = hash.includes("from=curator") || params.get("from") === "curator";
	const [migrating, setMigrating] = useState(fromCurator);
	useEffect(() => {
		if (!fromCurator) return;
		setMigrating(true);
		const next = new URLSearchParams(params);
		next.delete("from");
		const rest = next.toString();
		navigate({ pathname: "/discover", search: rest ? `?${rest}` : "", hash: "#complete" }, { replace: true });
	}, [fromCurator]);
	const open = (id: string) => setParams(new URLSearchParams({ title: id }));

	const find = useQuery({
		queryKey: ["find", titleParam ? { id: titleParam } : { query: qParam, kind: kindParam }],
		queryFn: () => endpoints.titleFind(titleParam ? { id: titleParam } : { query: qParam, kind: kindParam || undefined }),
		enabled: searching,
		staleTime: 5 * 60_000,
		retry: false,
	});
	const resolved = find.data?.resolved;
	const season = whole(params.get("season"));
	const episode = whole(params.get("episode"));

	return (
		<Screen
			title={t("discover.title")}
			subtitle={t("discover.subtitle")}
			actions={(scrolled) => (
				// A draft sentence for the chat: the owner finishes it and sends it (docs/film-night.md §7).
				<Button size={scrolled ? "sm" : "default"} onClick={() => askAbout(t("filmnight:trends.draft"))} aria-label={t("filmnight:trends.plan")}>
					<Popcorn />
					<span className="sr-only sm:not-sr-only">{t("filmnight:trends.plan")}</span>
				</Button>
			)}
			toolbar={
				<form
					role="search"
					className="flex max-w-[760px] gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (!text.trim()) return;
						const next = new URLSearchParams({ q: text.trim() });
						if (kind) next.set("kind", kind);
						setParams(next);
					}}
				>
					<Select
						value={kind}
						onValueChange={setKind}
						aria-label={t("search.kind")}
						className="w-32 shrink-0 max-sm:w-auto"
						options={[
							{ value: "", label: t("search.anyKind") },
							{ value: "movie", label: t("search.film") },
							{ value: "tv", label: t("search.tvAnime") },
						]}
					/>
					<div className="relative min-w-0 flex-1">
						<Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
						<Input type="search" enterKeyHint="search" value={text} onChange={(e) => setText(e.target.value)} placeholder={t("search.placeholder")} aria-label={t("search.label")} className="pl-9 [&::-webkit-search-cancel-button]:appearance-none" />
					</div>
					<Button type="submit" variant="secondary" disabled={!text.trim()} className="max-sm:hidden">
						{t("search.find")}
					</Button>
				</form>
			}
		>
			{!searching ? (
				<>
					{migrating && <MigrationHint onClose={() => setMigrating(false)} />}
					<ScreenAnchor id="complete" ready={findings.isSuccess} enabled={!searching} />
					<ForYou onOpen={open} />
					<CompleteShelf />
					<Trending onOpen={open} />
				</>
			) : (
				<div className="space-y-4">
					<Button type="button" variant="ghost" size="sm" className="-ml-2" onClick={() => setParams(new URLSearchParams())}>
						<ArrowLeft />
						{t("discover.back")}
					</Button>
					{find.isLoading ? (
						<Loading label={t("search.lookingUp")} />
					) : find.error ? (
						<ErrorState error={find.error} onRetry={() => find.refetch()} />
					) : resolved ? (
						<div className="space-y-4">
							<TitleCard title={resolved} />
							{!titleParam && find.data?.how && HOW[find.data.how] && <p className="text-xs text-muted-foreground">{t("search.matchedBy", { how: t(HOW[find.data.how]!) })}</p>}
							<Releases key={`${resolved.id}:${season ?? ""}:${episode ?? ""}`} title={resolved} start={{ season, episode }} />
						</div>
					) : !find.data?.candidates.length ? (
						<p className="text-sm text-muted-foreground">{t("search.foundNone")}</p>
					) : (
						<div className="space-y-3">
							<p className="text-sm text-muted-foreground">{t("search.pick")}</p>
							<CandidatesCard
								candidates={find.data.candidates}
								onPick={(c) => {
									setParams(new URLSearchParams({ title: c.id }));
								}}
							/>
						</div>
					)}
				</div>
			)}
		</Screen>
	);
}
