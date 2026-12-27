import { useQuery } from "@tanstack/react-query";
import { Compass, FolderCheck, FolderInput, FolderSearch, Library, Search, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router";
import { FilterPills } from "../components/common/FilterPills";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState } from "../components/common/States";
import { CleanupHint } from "../components/media/CleanupHint";
import { CollectionsTab } from "../components/media/CollectionsTab";
import { useFollows } from "../components/media/Follows";
import { MEDIA_GRID, MediaCard } from "../components/media/MediaCard";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { ResponsiveDialog } from "../components/ui/responsive-dialog";
import { Select } from "../components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { endpoints } from "../lib/api";
import { intlLocale } from "../lib/i18n";
import { useShortPath } from "../lib/paths";
import type { LibraryTitle } from "../lib/types";
import { cn } from "../lib/utils";

type View = "shelf" | "collections";
type Type = "all" | "movie" | "show" | "anime";
type Sort = "recent" | "name" | "year";
const TYPES: Type[] = ["all", "movie", "show", "anime"];
const SORTS: Sort[] = ["recent", "name", "year"];
const SHELF_BATCH = 120;
const pick = <T extends string>(v: string | null, all: readonly T[], fallback: T): T => (v && (all as readonly string[]).includes(v) ? (v as T) : fallback);

/** Newest arrivals first (`last_filed_at`, never registered or restored files), then the server's own order. */
function sorted(list: LibraryTitle[], sort: Sort): LibraryTitle[] {
	const out = [...list];
	if (sort === "name") {
		const collator = new Intl.Collator(intlLocale(), { sensitivity: "base", numeric: true });
		out.sort((a, b) => collator.compare(a.name, b.name));
	} else if (sort === "year") out.sort((a, b) => (b.year ?? -1) - (a.year ?? -1));
	else out.sort((a, b) => (b.last_filed_at ? Date.parse(b.last_filed_at) : 0) - (a.last_filed_at ? Date.parse(a.last_filed_at) : 0));
	return out;
}

/**
 * The Library (docs/ui-redesign-opus.md §5.1): Level 1 switches Shelf | Collections; under Shelf, Level 2 filters the
 * media type, sorts (Recently added first) and searches names, original names and aliases. All of it in the address,
 * so Back and Forward return to the same view. The cleanup hint is the only intelligence surface, and only when unseen.
 */
export function LibraryScreen() {
	const { t: tr } = useTranslation(["library", "common"]);
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["library"], queryFn: () => endpoints.libraryList() });
	const [params, setParams] = useSearchParams();
	const view = pick<View>(params.get("view"), ["shelf", "collections"], "shelf");
	const type = pick<Type>(params.get("type"), TYPES, "all");
	const sort = pick<Sort>(params.get("sort"), SORTS, "recent");
	const q = params.get("q") ?? "";
	// A view, type or sort is a step Back returns to; typing a filter replaces the entry instead.
	const setParam = (k: string, v: string, none: string, replace = false) =>
		setParams(
			(p) => {
				if (v === none) p.delete(k);
				else p.set(k, v);
				if (k === "view") p.delete("q");
				return p;
			},
			{ replace },
		);
	const [showUntracked, setShowUntracked] = useState(false);
	const [searchOpen, setSearchOpen] = useState(!!q);
	const [moreOpen, setMoreOpen] = useState(false);
	const [visibleCount, setVisibleCount] = useState(SHELF_BATCH);
	useEffect(() => {
		setVisibleCount(SHELF_BATCH);
	}, [view, type, sort, q]);
	const follows = useFollows();
	const short = useShortPath();
	// Fetched ahead so a poster's button opens the player within the tap itself.
	const play = useQuery({ queryKey: ["play-links"], queryFn: endpoints.playLinks, staleTime: 60_000, enabled: view === "shelf" });
	const followed = useMemo(() => new Set((follows.data ?? []).filter((f) => Number(f.active)).map((f) => f.title_id)), [follows.data]);
	const all = data?.titles ?? [];
	const counts = useMemo(() => {
		const c: Record<Type, number> = { all: all.length, movie: 0, show: 0, anime: 0 };
		for (const t of all) if (t.media_class === "movie" || t.media_class === "show" || t.media_class === "anime") c[t.media_class]++;
		return c;
	}, [all]);
	const titles = useMemo(() => {
		const needle = q.trim().toLowerCase();
		const pool = all.filter((t) => (type === "all" || t.media_class === type) && (!needle || [t.name, t.original_name, ...(t.names ?? [])].some((n) => n?.toLowerCase().includes(needle))));
		return sorted(pool, sort);
	}, [all, type, q, sort]);
	const untracked = data?.untracked_folders ?? [];
	const shelf = view === "shelf";

	const sortSelect = <Select value={sort} onValueChange={(v) => setParam("sort", v, "recent")} aria-label={tr("wall.sortLabel")} className="h-10 w-auto min-w-40" options={SORTS.map((s) => ({ value: s, label: tr(`wall.sorts.${s}`) }))} />;
	const searchInput = (className?: string) => (
		<Input
			type="search"
			aria-label={shelf ? tr("wall.filter") : tr("collections.filter")}
			value={q}
			onChange={(e) => setParam("q", e.target.value, "", true)}
			placeholder={shelf ? tr("wall.filter") : tr("collections.filter")}
			className={cn("h-10", className)}
		/>
	);

	return (
		<Screen
			title={tr("wall.title")}
			subtitle={data ? `${tr("wall.titles", { count: data.titles.length })}${untracked.length ? ` · ${tr("wall.untrackedShort", { count: untracked.length })}` : ""}` : tr("wall.subtitleEmpty")}
			actions={(scrolled) => (
				<>
					<Button asChild variant="outline" size={scrolled ? "sm" : "default"}>
						<Link to="/library/adopt" aria-label={tr("wall.adopt")}>
							<FolderInput />
							<span className="sr-only lg:not-sr-only">{tr("wall.adopt")}</span>
						</Link>
					</Button>
					<Button asChild size={scrolled ? "sm" : "default"}>
						<Link to="/discover" aria-label={tr("wall.find")}>
							<Search />
							<span className="sr-only sm:not-sr-only">{tr("wall.find")}</span>
						</Link>
					</Button>
				</>
			)}
			toolbar={
				<div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
					<Tabs value={view} onValueChange={(v) => setParam("view", v, "shelf")}>
						<TabsList aria-label={tr("wall.viewLabel")}>
							<TabsTrigger value="shelf">{tr("wall.views.shelf")}</TabsTrigger>
							<TabsTrigger value="collections">{tr("wall.views.collections")}</TabsTrigger>
						</TabsList>
					</Tabs>
					{shelf ? (
						<>
							<span aria-hidden className="h-6 w-px bg-line max-sm:hidden" />
							<FilterPills
								label={tr("wall.typeLabel")}
								value={type}
								onChange={(v) => setParam("type", v, "all")}
								options={TYPES.map((k) => ({ value: k, label: tr(`wall.tabs.${k}`), count: data ? counts[k] : undefined }))}
								className="max-sm:-mx-4 max-sm:order-last max-sm:w-[calc(100%+2rem)] max-sm:px-4"
							/>
							<div className="ml-auto flex items-center gap-2">
								<div className="max-sm:hidden">{sortSelect}</div>
								{searchInput("w-60 max-[1100px]:w-50 max-sm:hidden")}
								<Button variant="outline" size="icon" className="size-10 sm:hidden" aria-label={tr("wall.filter")} aria-expanded={searchOpen} onClick={() => setSearchOpen((o) => !o)}>
									{searchOpen ? <X /> : <Search />}
								</Button>
								<Button variant="outline" size="icon" className="size-10 sm:hidden" aria-label={tr("wall.sortAndMore")} onClick={() => setMoreOpen(true)}>
									<SlidersHorizontal />
								</Button>
							</div>
							{searchOpen && <div className="w-full sm:hidden">{searchInput("w-full")}</div>}
						</>
					) : (
						<div className="ml-auto w-full sm:w-60">{searchInput("w-full")}</div>
					)}
				</div>
			}
		>
			{!shelf ? (
				<CollectionsTab query={q} />
			) : error ? (
				<ErrorState error={error} onRetry={() => refetch()} />
			) : isLoading ? (
				<div className={MEDIA_GRID}>
					{Array.from({ length: 12 }).map((_, i) => (
						<div key={i} className="aspect-[2/3] w-full animate-pulse rounded-lg bg-muted" />
					))}
				</div>
			) : (
				<>
					<CleanupHint />
					{titles.length === 0 ? (
						all.length ? (
							<Empty icon={<Library />} title={tr("wall.noMatch")}>
								{tr("wall.noMatchHint")}
							</Empty>
						) : (
							<Empty icon={<Library />} title={tr("wall.empty")}>
								<p>{tr("wall.emptyHint")}</p>
								<div className="mt-4 flex flex-wrap justify-center gap-2">
									<Button asChild>
										<Link to="/discover">
											<Compass />
											{tr("wall.discoverSomething")}
										</Link>
									</Button>
									<Button asChild variant="outline">
										<Link to="/library/register">
											<FolderCheck />
											{tr("wall.registerFolders")}
										</Link>
									</Button>
								</div>
							</Empty>
						)
					) : (
						<>
							<div className={MEDIA_GRID}>
								{titles.slice(0, visibleCount).map((t) => (
									<MediaCard key={t.id} t={t} followed={followed.has(t.id)} play={play.data?.targets[t.id]} showNew hideKind={type === "show" || type === "anime"} />
								))}
							</div>
							{titles.length > visibleCount && (
								<div className="mt-6 flex justify-center">
									<Button type="button" variant="outline" onClick={() => setVisibleCount((n) => n + SHELF_BATCH)}>
										{tr("wall.showMore", { count: titles.length - visibleCount })}
									</Button>
								</div>
							)}
						</>
					)}
				</>
			)}

			{shelf && untracked.length > 0 && (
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

			<ResponsiveDialog open={moreOpen} onOpenChange={setMoreOpen} title={tr("wall.sortAndMore")}>
				<div className="space-y-4">
					<div role="radiogroup" aria-label={tr("wall.sortLabel")} className="grid gap-1">
						{SORTS.map((s) => (
							<label key={s} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-surface-hover">
								<input type="radio" name="library-sort" checked={sort === s} onChange={() => setParam("sort", s, "recent")} />
								<span className="text-sm">{tr(`wall.sorts.${s}`)}</span>
							</label>
						))}
					</div>
					<div className="grid gap-2 border-t border-line pt-4">
						<Button asChild variant="outline">
							<Link to="/library/adopt">
								<FolderInput />
								{tr("wall.adopt")}
							</Link>
						</Button>
						<Button asChild variant="outline">
							<Link to="/library/register">
								<FolderCheck />
								{tr("wall.registerFolders")}
							</Link>
						</Button>
					</div>
				</div>
			</ResponsiveDialog>
		</Screen>
	);
}
