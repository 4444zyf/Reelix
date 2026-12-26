import { useQuery } from "@tanstack/react-query";
import { ChevronRight, FolderCheck, FolderInput, FolderSearch, Library, Newspaper, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState } from "../components/common/States";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { endpoints } from "../lib/api";
import { CollectionTab } from "../components/media/CollectionTab";
import { CollectionsTab } from "../components/media/CollectionsTab";
import { useFollows } from "../components/media/Follows";
import { MEDIA_GRID, MediaCard, type MediaCardItem } from "../components/media/MediaCard";
import { cn } from "../lib/utils";
import { useShortPath } from "../lib/paths";
import { OPENED_KEY } from "./ProgrammeScreen";

type Item = MediaCardItem;

/** How long the line about the latest programme stays at the top: a week, and a day's grace for a late issue. */
const PROGRAMME_LINE_MS = 8 * 86_400_000;

/**
 * This week's programme at the top of the Library, until the next issue (docs/weekly-programme.md §6.2); once this
 * browser has opened it, a small link.
 */
function ProgrammeLine() {
	const { t } = useTranslation("library");
	const { data } = useQuery({ queryKey: ["programmes"], queryFn: endpoints.programmes, staleTime: 5 * 60_000 });
	const latest = data?.[0];
	if (!latest || latest.quiet || Date.now() - Date.parse(latest.made_at) > PROGRAMME_LINE_MS) return null;
	let opened = false;
	try {
		opened = localStorage.getItem(OPENED_KEY) === latest.id;
	} catch {
		// No storage: the full line.
	}
	if (opened)
		return (
			<Link to="/programme" className="mb-4 inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
				<Newspaper className="size-3.5" />
				{t("programme.lineShort")}
			</Link>
		);
	return (
		<Link to="/programme" className="surface-card mb-6 flex items-center gap-3 rounded-xl p-3 transition-colors hover:bg-surface-hover">
			<Newspaper className="size-5 shrink-0 text-primary" />
			<span className="display min-w-0 text-lg leading-snug">{t("programme.line", { headline: latest.headline })}</span>
			<ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground" />
		</Link>
	);
}

/** The poster wall (what Dashboard was). */
export function LibraryScreen() {
	const { t: tr } = useTranslation(["library", "common"]);
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["library"], queryFn: endpoints.libraryList });
	// In the address, so going back to the Library returns to the same tab and filter (docs/web-app.md, "Touch and the Home Screen app").
	const [params, setParams] = useSearchParams();
	// Normalize legacy `?tab=collection` alias to `curator` before Tabs, rendering, and search input visibility.
	const rawTab = params.get("tab") ?? "all";
	const cls = rawTab === "collection" ? "curator" : rawTab;
	const q = params.get("q") ?? "";
	const setParam = (k: string, v: string, none: string) =>
		setParams(
			(p) => {
				if (v === none) p.delete(k);
				else p.set(k, v);
				return p;
			},
			{ replace: true },
		);
	const setCls = (v: string) => setParam("tab", v, "all");
	const setQ = (v: string) => setParam("q", v, "");
	const [showUntracked, setShowUntracked] = useState(false);
	const follows = useFollows();
	const short = useShortPath();
	// Fetched ahead so a poster's button opens the player within the tap itself.
	const play = useQuery({ queryKey: ["play-links"], queryFn: endpoints.playLinks, staleTime: 60_000 });
	const active = useMemo(() => (follows.data ?? []).filter((f) => Number(f.active)), [follows.data]);
	const followed = useMemo(() => new Set(active.map((f) => f.title_id)), [active]);
	const titles = useMemo(() => {
		const needle = q.trim().toLowerCase();
		const inLibrary: Item[] = data?.titles ?? [];
		const inLibraryIds = new Set(inLibrary.map((t) => t.id));
		// Following is built from the follows, so a followed show with nothing filed yet is on it too.
		const pool: Item[] =
			cls === "following"
				? [
						...inLibrary.filter((t) => followed.has(t.id)),
						...[...new Map(active.filter((f) => !inLibraryIds.has(f.title_id)).map((f) => [f.title_id, { ...f.title, file_count: 0 }])).values()],
					]
				: inLibrary.filter((t) => cls === "all" || t.media_class === cls);
		return pool.filter((t) => !needle || [t.name, t.original_name, ...(t.names ?? [])].some((n) => n?.toLowerCase().includes(needle)));
	}, [data, cls, q, followed, active]);
	const untracked = data?.untracked_folders ?? [];

	return (
		<Screen
			title={tr("wall.title")}
			subtitle={data ? `${tr("wall.titles", { count: data.titles.length })}${untracked.length ? ` · ${tr("wall.untrackedShort", { count: untracked.length })}` : ""}` : tr("wall.subtitleEmpty")}
			actions={(scrolled) => (
				<>
				<Button asChild variant="outline" size={scrolled ? "sm" : "default"}>
					<Link to="/library/adopt">
						<FolderInput />
						<span className="sr-only lg:not-sr-only">{tr("wall.adopt")}</span>
					</Link>
				</Button>
				<Button asChild size={scrolled ? "sm" : "default"}>
					<Link to="/trends">
						<Search />
						<span className={cn(scrolled && "hidden sm:inline")}>{tr("wall.find")}</span>
					</Link>
				</Button>
				</>
			)}
			toolbar={
				<div className="flex flex-wrap items-center gap-2">
					<Tabs value={cls} onValueChange={setCls}>
						<TabsList className="max-w-full justify-start overflow-x-auto">
							<TabsTrigger value="all">{tr("wall.tabs.all")}</TabsTrigger>
							<TabsTrigger value="movie">{tr("wall.tabs.movie")}</TabsTrigger>
							<TabsTrigger value="show">{tr("wall.tabs.show")}</TabsTrigger>
							<TabsTrigger value="anime">{tr("wall.tabs.anime")}</TabsTrigger>
							<TabsTrigger value="following">{tr("wall.tabs.following")}</TabsTrigger>
							<TabsTrigger value="collections">{tr("wall.tabs.collections")}</TabsTrigger>
							<TabsTrigger value="curator">{tr("wall.tabs.curator")}</TabsTrigger>
						</TabsList>
					</Tabs>
					{cls !== "curator" && <Input type="search" aria-label={cls === "collections" ? tr("collections.filter") : tr("wall.filter")} value={q} onChange={(e) => setQ(e.target.value)} placeholder={cls === "collections" ? tr("collections.filter") : tr("wall.filter")} className="h-10 w-full sm:w-60" />}
				</div>
			}
		>
			<ProgrammeLine />
			{cls === "collections" ? (
				<CollectionsTab query={q} />
			) : cls === "curator" ? (
				<CollectionTab />
			) : error ? (
				<ErrorState error={error} onRetry={() => refetch()} />
			) : isLoading ? (
				<div className={MEDIA_GRID}>
					{Array.from({ length: 12 }).map((_, i) => (
						<div key={i} className="aspect-[2/3] w-full animate-pulse rounded-lg bg-muted" />
					))}
				</div>
			) : titles.length === 0 ? (
				cls === "following" && !active.length ? (
					<Empty icon={<Library />} title={tr("wall.noFollows")} />
				) : (
					<Empty icon={<Library />} title={data?.titles.length || cls === "following" ? tr("wall.noMatch") : tr("wall.empty")}>
						{data?.titles.length || cls === "following" ? null : tr("wall.emptyHint")}
					</Empty>
				)
			) : (
				<div className={MEDIA_GRID}>
					{titles.map((t) => (
						<MediaCard key={t.id} t={t} followed={followed.has(t.id)} play={play.data?.targets[t.id]} />
					))}
				</div>
			)}

			{untracked.length > 0 && cls !== "curator" && cls !== "collections" && (
				<div className="surface-card mt-8 rounded-xl p-4">
					<div className="flex flex-wrap items-center gap-2">
						<FolderSearch className="h-4 w-4 text-warning" />
						<p className="text-sm font-semibold">{tr("wall.untracked", { count: untracked.length })}</p>
						<Button variant="ghost" size="sm" className="h-8" onClick={() => setShowUntracked((s) => !s)}>
							{showUntracked ? tr("common:actions.hide") : tr("common:actions.show")}
						</Button>
						<Button asChild variant="outline" size="sm" className="ml-auto h-8">
							<Link to="/library/register">
								<FolderCheck />
								{tr("wall.register")}
							</Link>
						</Button>
					</div>
					{showUntracked && (
						<ul className="mt-2 max-h-72 space-y-0.5 overflow-y-auto text-xs text-muted-foreground">
							{untracked.map((f) => (
								<li key={f} className="break-all">
									{short(f)}
								</li>
							))}
						</ul>
					)}
				</div>
			)}
		</Screen>
	);
}
