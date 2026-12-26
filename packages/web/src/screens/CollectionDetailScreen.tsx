import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowDown,
	ArrowLeft,
	ArrowUp,
	Check,
	GripVertical,
	Image as ImageIcon,
	LayoutGrid,
	List,
	Lock,
	MessageSquarePlus,
	Plus,
	Search,
	Sparkles,
	Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams } from "react-router";
import { Badge } from "../components/common/Badge";
import { ConfirmDialog } from "../components/common/ConfirmDialog";
import { Poster } from "../components/common/Poster";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { CollectionCover } from "../components/media/CollectionCover";
import { MEDIA_GRID, MediaCard } from "../components/media/MediaCard";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Select } from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { ApiError, endpoints } from "../lib/api";
import { useChat } from "../lib/chat";
import type { CollectionDetail, CollectionItemView, Title } from "../lib/types";
import { cn } from "../lib/utils";

type ViewMode = "grid" | "list";
type SortMode = "custom" | "year" | "name";
type FilterMode = "all" | "owned" | "missing";

function ItemNoteEditor({ collectionId, item }: { collectionId: string; item: CollectionItemView }) {
	const { t } = useTranslation("library");
	const qc = useQueryClient();
	const [draft, setDraft] = useState(item.note);
	const [editing, setEditing] = useState(false);

	useEffect(() => {
		if (!editing) setDraft(item.note);
	}, [item.note, editing]);

	const save = useMutation({
		mutationFn: () => endpoints.addCollectionItems(collectionId, [{ title_id: item.title_id, note: draft.trim() }]),
		onSuccess: () => {
			setEditing(false);
			void qc.invalidateQueries({ queryKey: ["collection-detail", collectionId] });
		},
		onError: (e) => toast({ title: t("collections.saveFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	if (!editing) {
		return (
			<button
				type="button"
				onClick={() => setEditing(true)}
				className="text-left text-xs text-muted-foreground hover:text-foreground"
			>
				{item.note ? item.note : <span className="italic opacity-70">{t("collections.addItemNote")}</span>}
			</button>
		);
	}
	return (
		<form
			className="flex flex-wrap items-center gap-1.5"
			onSubmit={(e) => {
				e.preventDefault();
				save.mutate();
			}}
		>
			<Input
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
				maxLength={300}
				placeholder={t("collections.itemNotePlaceholder")}
				className="h-8 flex-1 text-xs"
				autoFocus
			/>
			<Button type="submit" size="sm" className="h-8" disabled={save.isPending}>
				{save.isPending ? <Spinner /> : t("collections.save")}
			</Button>
			<Button type="button" size="sm" variant="ghost" className="h-8" onClick={() => setEditing(false)}>
				{t("collections.cancel")}
			</Button>
		</form>
	);
}

function AddTitleDialog({
	open,
	onOpenChange,
	detail,
}: {
	open: boolean;
	onOpenChange: (o: boolean) => void;
	detail: CollectionDetail;
}) {
	const { t } = useTranslation("library");
	const qc = useQueryClient();
	const [query, setQuery] = useState("");
	const [debounced, setDebounced] = useState("");

	useEffect(() => {
		const timer = setTimeout(() => setDebounced(query.trim()), 350);
		return () => clearTimeout(timer);
	}, [query]);

	const library = useQuery({ queryKey: ["library"], queryFn: endpoints.libraryList, enabled: open, staleTime: 30_000 });
	const tmdb = useQuery({
		queryKey: ["collection-find", debounced],
		queryFn: () => endpoints.titleFind({ query: debounced }),
		enabled: open && debounced.length >= 2,
		staleTime: 60_000,
		retry: false,
	});

	const existing = useMemo(() => new Set(detail.items.map((i) => i.title_id)), [detail.items]);

	const localHits = useMemo(() => {
		const titles = library.data?.titles ?? [];
		const needle = query.trim().toLowerCase();
		if (!needle) return titles.slice(0, 12);
		return titles.filter((x) => [x.name, x.original_name, ...(x.names ?? [])].some((n) => n?.toLowerCase().includes(needle))).slice(0, 20);
	}, [library.data, query]);

	const tmdbHits = useMemo(() => {
		if (!tmdb.data) return [];
		const raw = tmdb.data.resolved ? [tmdb.data.resolved, ...tmdb.data.candidates] : tmdb.data.candidates;
		const seen = new Set<string>();
		const out: Pick<Title, "id" | "name" | "year" | "poster_path" | "kind">[] = [];
		for (const x of raw) {
			if (seen.has(x.id)) continue;
			seen.add(x.id);
			out.push({ id: x.id, name: x.name, year: x.year ?? null, poster_path: x.poster_path ?? null, kind: x.kind });
		}
		return out.slice(0, 15);
	}, [tmdb.data]);

	const add = useMutation({
		mutationFn: (titleId: string) => endpoints.addCollectionItems(detail.id, [{ title_id: titleId }]),
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: ["collection-detail", detail.id] });
			void qc.invalidateQueries({ queryKey: ["collections"] });
		},
		onError: (e) => toast({ title: t("collections.saveFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	const renderRow = (item: { id: string; name: string; year?: number | null; poster_path?: string | null; kind?: string }) => {
		const added = existing.has(item.id);
		return (
			<li key={item.id} className="flex items-center gap-3 rounded-lg border border-border p-2">
				<Poster path={item.poster_path} alt={item.name} size="w154" className="w-9 shrink-0 rounded" />
				<div className="min-w-0 flex-1">
					<p className="truncate text-sm font-medium">{item.name}</p>
					<p className="text-xs text-muted-foreground">{[item.year, item.id].filter(Boolean).join(" · ")}</p>
				</div>
				<Button size="sm" variant={added ? "ghost" : "outline"} disabled={added || add.isPending} onClick={() => add.mutate(item.id)}>
					{added ? <Check className="h-4 w-4 text-success" /> : <Plus className="h-4 w-4" />}
					{added ? t("collections.added") : t("collections.add")}
				</Button>
			</li>
		);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="surface-card max-h-[85vh] max-w-lg overflow-y-auto rounded-xl">
				<DialogHeader>
					<DialogTitle>{t("collections.addTitle")}</DialogTitle>
				</DialogHeader>
				<Input
					type="search"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					placeholder={t("collections.addTitlePlaceholder")}
					autoFocus
				/>
				<div className="space-y-4">
					<section className="space-y-2">
						<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("collections.fromLibrary")}</h3>
						{library.isLoading ? (
							<Spinner />
						) : library.error ? (
							<ErrorState error={library.error} onRetry={() => library.refetch()} />
						) : localHits.length === 0 ? (
							<p className="text-xs text-muted-foreground">{t("collections.noLocalMatch")}</p>
						) : (
							<ul className="space-y-1.5">{localHits.map(renderRow)}</ul>
						)}
					</section>
					{debounced.length >= 2 && (
						<section className="space-y-2 border-t border-border pt-3">
							<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("collections.fromTmdb")}</h3>
							{tmdb.isFetching ? (
								<Spinner />
							) : tmdb.error ? (
								<ErrorState error={tmdb.error} onRetry={() => tmdb.refetch()} />
							) : tmdbHits.length === 0 ? (
								<p className="text-xs text-muted-foreground">{t("collections.noTmdbMatch")}</p>
							) : (
								<ul className="space-y-1.5">{tmdbHits.map(renderRow)}</ul>
							)}
						</section>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

const PAGE_SIZE = 500;

/** Collection detail page (`/library/collections/:id`, docs/collections.md §7.3). */
export function CollectionDetailScreen() {
	const { t } = useTranslation(["library", "common"]);
	const { id = "" } = useParams();
	const collectionId = decodeURIComponent(id);
	const navigate = useNavigate();
	const qc = useQueryClient();
	const { askAbout } = useChat();
	const [offset, setOffset] = useState(0);

	const { data, isLoading, error, refetch } = useQuery({
		queryKey: ["collection-detail", collectionId, offset],
		queryFn: () => endpoints.collectionDetail(collectionId, { limit: PAGE_SIZE, offset }),
	});
	const play = useQuery({ queryKey: ["play-links"], queryFn: endpoints.playLinks, staleTime: 60_000 });

	const [view, setView] = useState<ViewMode>("grid");
	const [sort, setSort] = useState<SortMode>("custom");
	const [filter, setFilter] = useState<FilterMode>("all");
	const [addOpen, setAddOpen] = useState(false);
	const [coverOpen, setCoverOpen] = useState(false);
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [editHeader, setEditHeader] = useState(false);
	const [nameDraft, setNameDraft] = useState("");
	const [notesDraft, setNotesDraft] = useState("");
	const [dragId, setDragId] = useState<string | null>(null);

	useEffect(() => {
		setEditHeader(false);
		setDeleteOpen(false);
		setCoverOpen(false);
		setAddOpen(false);
		setDragId(null);
		setOffset(0);
	}, [collectionId]);

	useEffect(() => {
		if (data && !editHeader) {
			setNameDraft(data.name);
			setNotesDraft(data.notes);
		}
	}, [data, editHeader]);

	const refresh = () => {
		void qc.invalidateQueries({ queryKey: ["collection-detail", collectionId] });
		void qc.invalidateQueries({ queryKey: ["collections"] });
		void qc.invalidateQueries({ queryKey: ["collection"] });
		void qc.invalidateQueries({ queryKey: ["suggestions"] });
	};

	const update = useMutation({
		mutationFn: (patch: { name?: string; notes?: string; locked?: boolean; cover_title_id?: string | null }) =>
			endpoints.updateCollection({ id: collectionId, ...patch }),
		onSuccess: () => {
			setEditHeader(false);
			setCoverOpen(false);
			refresh();
		},
		onError: (e) => toast({ title: t("collections.saveFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	const removeItem = useMutation({
		mutationFn: (titleId: string) => endpoints.removeCollectionItems(collectionId, [titleId]),
		onSuccess: () => refresh(),
		onError: (e) => toast({ title: t("collections.saveFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	const reorder = useMutation({
		mutationFn: (titleIds: string[]) => endpoints.reorderCollectionItems(collectionId, titleIds),
		onSuccess: () => refresh(),
		onError: (e) => toast({ title: t("collections.saveFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	const organize = useMutation({
		mutationFn: () => endpoints.organizeCollections(),
		onSuccess: (res) => {
			toast({
				title: res.deferred ? t("collections.organizeDeferred") : t("collections.organized"),
				description: res.text,
				variant: res.reason === "error" ? "destructive" : "default",
			});
			refresh();
		},
		onError: (e) => toast({ title: t("collections.organizeFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	const canReorder = !!data && sort === "custom" && filter === "all" && data.total_items <= data.items.length;
	const reorderEnabled = canReorder && !reorder.isPending;
	const autoPosters = useMemo(
		() => (data?.items ?? []).map((i) => i.poster_path).filter((p): p is string => !!p).slice(0, 4),
		[data?.items],
	);

	const visible = useMemo(() => {
		const items = [...(data?.items ?? [])];
		const filtered = items.filter((it) => (filter === "all" ? true : filter === "owned" ? it.in_library : !it.in_library));
		if (sort === "year") filtered.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.position - b.position);
		else if (sort === "name") filtered.sort((a, b) => a.name.localeCompare(b.name));
		return filtered;
	}, [data, filter, sort]);

	const moveItem = (fromId: string, delta: number) => {
		if (!data || !reorderEnabled) return;
		const order = data.items.map((i) => i.title_id);
		const idx = order.indexOf(fromId);
		const nextIdx = idx + delta;
		if (idx < 0 || nextIdx < 0 || nextIdx >= order.length) return;
		order.splice(idx, 1);
		order.splice(nextIdx, 0, fromId);
		reorder.mutate(order);
	};

	const moveToTarget = (fromId: string, targetId: string) => {
		if (!data || !reorderEnabled || fromId === targetId) return;
		const order = data.items.map((i) => i.title_id);
		const fromIdx = order.indexOf(fromId);
		const toIdx = order.indexOf(targetId);
		if (fromIdx < 0 || toIdx < 0) return;
		order.splice(fromIdx, 1);
		order.splice(toIdx, 0, fromId);
		reorder.mutate(order);
	};

	const back = (
		<Button asChild variant="ghost" size="icon" className="shrink-0">
			<Link to="/library?tab=collections" aria-label={t("collections.backToCollections")}>
				<ArrowLeft />
			</Link>
		</Button>
	);

	if (isLoading) {
		return (
			<Screen title={t("wall.tabs.collections")} back={back}>
				<Loading />
			</Screen>
		);
	}
	if (error || !data) {
		return (
			<Screen title={t("wall.tabs.collections")} back={back}>
				{error instanceof ApiError && error.code === "not_found" ? (
					<ErrorState error={t("collections.notFound")} />
				) : (
					<ErrorState error={error ?? t("collections.notFound")} onRetry={() => refetch()} />
				)}
			</Screen>
		);
	}

	return (
		<Screen
			title={data.name}
			subtitle={t("collections.progressDetail", { owned: data.owned_count, total: data.total_items, missing: data.missing_count })}
			back={back}
			actions={(scrolled) => (
				<>
					{data.missing_count > 0 && (
						<Button
							variant="outline"
							size={scrolled ? "sm" : "default"}
							onClick={() => askAbout(t("collections.fillMissingPrompt", { name: data.name, id: data.id }))}
						>
							<Search />
							<span className="hidden sm:inline">{t("collections.fillMissing")}</span>
						</Button>
					)}
					<Button size={scrolled ? "sm" : "default"} onClick={() => setAddOpen(true)}>
						<Plus />
						{t("collections.addTitle")}
					</Button>
				</>
			)}
		>
			<div className="space-y-6">
				{/* Header summary & controls */}
				<div className="surface-card flex flex-col gap-4 rounded-xl p-4 sm:flex-row">
					<button
						type="button"
						onClick={() => setCoverOpen(true)}
						className="group relative w-28 shrink-0 self-start overflow-hidden rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:w-32"
						title={t("collections.changeCover")}
						aria-label={t("collections.changeCover")}
					>
						<CollectionCover name={data.name} coverPosterPath={data.cover_poster_path} posters={data.cover_posters} className="w-full" />
						<span className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-black/70 py-1 text-[11px] font-medium text-white opacity-90 transition-opacity group-hover:opacity-100 sm:opacity-0">
							<ImageIcon className="h-3 w-3" />
							{t("collections.cover")}
						</span>
					</button>

					<div className="flex min-w-0 flex-1 flex-col gap-3">
						{editHeader ? (
							<form
								className="space-y-2.5"
								onSubmit={(e) => {
									e.preventDefault();
									if (nameDraft.trim()) update.mutate({ name: nameDraft.trim(), notes: notesDraft });
								}}
							>
								<Input value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} maxLength={120} aria-label={t("collections.nameLabel")} />
								<textarea
									value={notesDraft}
									onChange={(e) => setNotesDraft(e.target.value)}
									rows={3}
									maxLength={4000}
									placeholder={t("collections.notesPlaceholder")}
									className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
								/>
								<div className="flex gap-2">
									<Button type="submit" size="sm" disabled={!nameDraft.trim() || update.isPending}>
										{update.isPending && <Spinner />}
										{t("collections.save")}
									</Button>
									<Button type="button" size="sm" variant="ghost" onClick={() => setEditHeader(false)}>
										{t("collections.cancel")}
									</Button>
								</div>
							</form>
						) : (
							<div className="space-y-1.5">
								<div className="flex flex-wrap items-center gap-2">
									{data.locked && (
										<Badge tone="warning">
											<Lock className="h-3 w-3" />
											{t("collections.locked")}
										</Badge>
									)}
									<Badge tone={data.missing_count === 0 && data.total_items > 0 ? "success" : "muted"}>
										{t("collections.progress", { owned: data.owned_count, total: data.total_items })}
									</Badge>
									<Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setEditHeader(true)}>
										{t("collections.editDetails")}
									</Button>
								</div>
								{data.notes ? (
									<p className="whitespace-pre-wrap text-sm text-muted-foreground">{data.notes}</p>
								) : (
									<p className="text-sm text-muted-foreground/70">{t("collections.noNotes")}</p>
								)}
							</div>
						)}

						<div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
							<label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border px-2.5 py-1.5 text-xs">
								<Switch checked={data.locked} disabled={update.isPending} onCheckedChange={(locked) => update.mutate({ locked })} />
								<span title={t("collections.lockedHelp")}>{t("collections.locked")}</span>
							</label>
							<Button size="sm" variant="ghost" onClick={() => askAbout(t("collections.askPrompt", { name: data.name, id: data.id }))}>
								<MessageSquarePlus />
								{t("collections.ask")}
							</Button>
							<Button size="sm" variant="ghost" disabled={organize.isPending} onClick={() => organize.mutate()}>
								{organize.isPending ? <Spinner /> : <Sparkles />}
								{t("collections.organize")}
							</Button>
							<Button size="sm" variant="ghost" className="ml-auto text-destructive-foreground hover:bg-destructive/15" onClick={() => setDeleteOpen(true)}>
								<Trash2 />
								{t("collections.delete")}
							</Button>
						</div>
					</div>
				</div>

				{/* Toolbar */}
				<div className="flex flex-wrap items-center gap-2">
					<div className="inline-flex rounded-lg border border-border p-0.5">
						<Button size="sm" variant={view === "grid" ? "default" : "ghost"} className="h-8 px-2.5" onClick={() => setView("grid")}>
							<LayoutGrid className="h-4 w-4" />
							<span className="hidden sm:inline">{t("collections.views.grid")}</span>
						</Button>
						<Button size="sm" variant={view === "list" ? "default" : "ghost"} className="h-8 px-2.5" onClick={() => setView("list")}>
							<List className="h-4 w-4" />
							<span className="hidden sm:inline">{t("collections.views.list")}</span>
						</Button>
					</div>
					<Select
						value={sort}
						onValueChange={(v) => setSort(v as SortMode)}
						className="h-9 w-36"
						aria-label={t("collections.sortLabel")}
						options={[
							{ value: "custom", label: t("collections.sorts.custom") },
							{ value: "year", label: t("collections.sorts.year") },
							{ value: "name", label: t("collections.sorts.name") },
						]}
					/>
					<Select
						value={filter}
						onValueChange={(v) => setFilter(v as FilterMode)}
						className="h-9 w-32"
						aria-label={t("collections.filterLabel")}
						options={[
							{ value: "all", label: t("collections.filters.all") },
							{ value: "owned", label: t("collections.filters.owned") },
							{ value: "missing", label: t("collections.filters.missing") },
						]}
					/>
					{view === "list" && !canReorder && data.items.length > 1 && (
						<p className="text-xs text-muted-foreground">
							{data.total_items > data.items.length ? t("collections.reorderTooLargeHint") : t("collections.reorderDisabledHint")}
						</p>
					)}
				</div>

				{/* Items */}
				{visible.length === 0 ? (
					<Empty title={data.items.length ? t("collections.noFilterMatch") : t("collections.emptyItems")} />
				) : view === "grid" ? (
					<div className={MEDIA_GRID}>
						{visible.map((it) => (
							<MediaCard
								key={it.title_id}
								t={{ id: it.title_id, name: it.name, year: it.year, poster_path: it.poster_path, file_count: it.file_count, media_class: it.media_class, original_name: it.original_name }}
								dimmed={!it.in_library}
								to={it.in_library ? `/library/${encodeURIComponent(it.title_id)}` : `/trends?title=${encodeURIComponent(it.title_id)}`}
								play={it.in_library ? play.data?.targets[it.title_id] : undefined}
								badge={
									!it.in_library ? (
										<span className="absolute right-2 top-2 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-warning">
											{t("collections.missingBadge")}
										</span>
									) : undefined
								}
								footer={
									!it.in_library ? (
										<Button asChild variant="outline" size="sm" className="mt-1.5 h-8 w-full text-xs">
											<Link to={`/trends?title=${encodeURIComponent(it.title_id)}`}>
												<Search className="h-3.5 w-3.5" />
												{t("collections.findReleases")}
											</Link>
										</Button>
									) : undefined
								}
							/>
						))}
					</div>
				) : (
					<ol className="space-y-2">
						{visible.map((it, idx) => (
							<li
								key={it.title_id}
								draggable={reorderEnabled}
								onDragStart={() => {
									if (reorderEnabled) setDragId(it.title_id);
								}}
								onDragOver={(e) => {
									if (reorderEnabled && dragId && dragId !== it.title_id) e.preventDefault();
								}}
								onDrop={() => {
									if (reorderEnabled && dragId) moveToTarget(dragId, it.title_id);
									setDragId(null);
								}}
								onDragEnd={() => setDragId(null)}
								className={cn("surface-card flex items-start gap-3 rounded-xl p-2.5", dragId === it.title_id && "opacity-60")}
							>
								<div className="flex shrink-0 items-center gap-1 pt-2 text-muted-foreground">
									{canReorder && <GripVertical className="h-4 w-4 cursor-grab" aria-hidden />}
									<span className="w-6 text-center text-xs font-medium tabular-nums">#{it.position + 1}</span>
								</div>
								<Link to={it.in_library ? `/library/${encodeURIComponent(it.title_id)}` : `/trends?title=${encodeURIComponent(it.title_id)}`} className={cn("w-12 shrink-0", !it.in_library && "opacity-60")}>
									<Poster path={it.poster_path} alt={it.name} size="w154" className="rounded" />
								</Link>
								<div className="flex min-w-0 flex-1 flex-col gap-1">
									<div className="flex flex-wrap items-center gap-2">
										<Link to={it.in_library ? `/library/${encodeURIComponent(it.title_id)}` : `/trends?title=${encodeURIComponent(it.title_id)}`} className="display text-lg leading-tight hover:underline">
											{it.name}
										</Link>
										{it.year && <span className="text-xs text-muted-foreground">{it.year}</span>}
										<Badge tone="muted">{t(`kinds.${it.media_class}`, { defaultValue: it.media_class })}</Badge>
										<Badge tone={it.in_library ? "success" : "warning"}>{it.in_library ? t("collections.inLibrary") : t("collections.missingBadge")}</Badge>
									</div>
									<ItemNoteEditor collectionId={data.id} item={it} />
									{!it.in_library && (
										<Link to={`/trends?title=${encodeURIComponent(it.title_id)}`} className="inline-flex w-fit items-center gap-1 text-xs text-primary hover:underline">
											<Search className="h-3 w-3" />
											{t("collections.findReleases")}
										</Link>
									)}
								</div>
								<div className="flex shrink-0 items-center gap-0.5">
									{canReorder && (
										<>
											<Button size="icon" variant="ghost" className="h-8 w-8" disabled={idx === 0 || reorder.isPending} onClick={() => moveItem(it.title_id, -1)} aria-label={t("collections.moveUp")}>
												<ArrowUp className="h-4 w-4" />
											</Button>
											<Button size="icon" variant="ghost" className="h-8 w-8" disabled={idx === visible.length - 1 || reorder.isPending} onClick={() => moveItem(it.title_id, 1)} aria-label={t("collections.moveDown")}>
												<ArrowDown className="h-4 w-4" />
											</Button>
										</>
									)}
									<Button size="icon" variant="ghost" className="h-8 w-8 text-muted-foreground hover:text-destructive-foreground" disabled={removeItem.isPending} onClick={() => removeItem.mutate(it.title_id)} aria-label={t("collections.removeItem")}>
										<Trash2 className="h-4 w-4" />
									</Button>
								</div>
							</li>
						))}
					</ol>
				)}

				{data.total_items > PAGE_SIZE && (
					<div className="flex flex-wrap items-center justify-between gap-2 pt-2">
						<p className="text-xs text-muted-foreground">
							{t("collections.pageRange", {
								start: data.items.length ? offset + 1 : 0,
								end: offset + data.items.length,
								total: data.total_items,
							})}
						</p>
						<div className="flex gap-2">
							<Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}>
								{t("collections.prevPage")}
							</Button>
							<Button size="sm" variant="outline" disabled={offset + PAGE_SIZE >= data.total_items} onClick={() => setOffset((o) => o + PAGE_SIZE)}>
								{t("collections.nextPage")}
							</Button>
						</div>
					</div>
				)}
			</div>

			<AddTitleDialog open={addOpen} onOpenChange={setAddOpen} detail={data} />

			<Dialog open={coverOpen} onOpenChange={setCoverOpen}>
				<DialogContent className="surface-card max-h-[80vh] max-w-lg overflow-y-auto rounded-xl">
					<DialogHeader>
						<DialogTitle>{t("collections.changeCover")}</DialogTitle>
					</DialogHeader>
					<div className="space-y-3">
						<button
							type="button"
							onClick={() => update.mutate({ cover_title_id: null })}
							className={cn("flex w-full items-center gap-3 rounded-lg border p-2 text-left text-sm hover:bg-surface-hover", data.cover_title_id === null ? "border-primary bg-primary/10" : "border-border")}
						>
							<CollectionCover name={data.name} posters={autoPosters} size="w154" className="w-10 shrink-0" />
							<span className="font-medium">{t("collections.autoCover")}</span>
							{data.cover_title_id === null && <Check className="ml-auto h-4 w-4 text-primary" />}
						</button>
						<div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
							{data.items.filter((i) => i.poster_path).map((it) => (
								<button
									key={it.title_id}
									type="button"
									onClick={() => update.mutate({ cover_title_id: it.title_id })}
									className={cn("relative overflow-hidden rounded-lg border-2 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary", data.cover_title_id === it.title_id ? "border-primary" : "border-transparent hover:border-border")}
									title={it.name}
								>
									<Poster path={it.poster_path} alt={it.name} size="w154" className="rounded-none" />
									{data.cover_title_id === it.title_id && (
										<span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-primary text-primary-foreground">
											<Check className="h-3 w-3" />
										</span>
									)}
								</button>
							))}
						</div>
					</div>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={deleteOpen}
				onOpenChange={setDeleteOpen}
				title={t("collections.deleteTitle", { name: data.name })}
				description={t("collections.deleteDesc")}
				confirmLabel={t("collections.delete")}
				destructive
				onConfirm={async () => {
					await endpoints.deleteCollection(data.id);
					void qc.invalidateQueries({ queryKey: ["collections"] });
					void qc.invalidateQueries({ queryKey: ["collection"] });
					void qc.invalidateQueries({ queryKey: ["suggestions"] });
					navigate("/library?tab=collections", { replace: true });
				}}
			/>
		</Screen>
	);
}
