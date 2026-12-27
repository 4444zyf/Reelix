import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowDown,
	ArrowLeft,
	ArrowUp,
	BellOff,
	Check,
	Ellipsis,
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
	Undo2,
	X,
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
import { useDismissFinding } from "../components/media/FindingCard";
import { MEDIA_GRID, MediaCard } from "../components/media/MediaCard";
import { useRestoreFinding } from "../components/media/QuietLine";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Select } from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { ApiError, endpoints } from "../lib/api";
import { useChat } from "../lib/chat";
import { collectionsOf, discoverHref, useCuratorFindings } from "../lib/curator";
import type { CollectionDetail, CollectionItemView, Finding, Title } from "../lib/types";
import { cn } from "../lib/utils";

type ViewMode = "grid" | "list";
type SortMode = "custom" | "year" | "name";
type FilterMode = "all" | "owned" | "released" | "missing";
type Gap = Extract<Finding, { kind: "user_collection_gap" }>;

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

	const library = useQuery({ queryKey: ["library", "titles"], queryFn: () => endpoints.libraryList({ untracked: false }), enabled: open, staleTime: 30_000 });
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

/** Under a missing poster: the curator's one-line reason, Find, and Not interested (this title only). Muted: Find only. */
function MissingFooter({ gap, titleId }: { gap?: Gap; titleId: string }) {
	const { t } = useTranslation("library");
	const dismiss = useDismissFinding();
	return (
		<div className="mt-1.5 space-y-1">
			{gap?.why && (
				<p className="line-clamp-2 text-[11px] text-muted-foreground" title={gap.why}>
					{gap.why}
				</p>
			)}
			<div className="flex items-center gap-1">
				<Button asChild variant="outline" size="sm" className="h-8 flex-1 text-xs">
					<Link to={discoverHref(titleId)}>
						<Search className="h-3.5 w-3.5" />
						{t("collections.findReleases")}
					</Link>
				</Button>
				{gap && (
					<Button variant="ghost" size="icon" className="size-8 text-muted-foreground" aria-label={t("collection.notInterested")} title={t("collection.notInterested")} disabled={dismiss.isPending} onClick={() => dismiss.mutate({ key: gap.key, scope: false })}>
						<X />
					</Button>
				)}
			</div>
		</div>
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
	// This collection's open released gaps and whether its reminders are muted (docs/ui-rearchitecture.md §4.2, §4.4).
	const findings = useCuratorFindings();
	const scopeKey = `dismiss:user_collection:${collectionId}`;
	const muted = findings.scopes.some((s) => s.key === scopeKey);
	const gaps = useMemo(() => findings.byKind.userCollectionGaps.filter((f) => collectionsOf(f).includes(collectionId)), [findings.byKind.userCollectionGaps, collectionId]);
	const gapByTitle = useMemo(() => new Map<string, Gap>(gaps.map((f) => [f.title_id, f])), [gaps]);
	const dismiss = useDismissFinding();
	const unmute = useRestoreFinding();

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

	const totalItems = data?.total_items;
	useEffect(() => {
		if (totalItems === undefined) return;
		if (totalItems === 0 && offset > 0) setOffset(0);
		else if (totalItems > 0 && offset >= totalItems) setOffset(Math.floor((totalItems - 1) / PAGE_SIZE) * PAGE_SIZE);
	}, [totalItems, offset]);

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

	const released = gaps.length;
	useEffect(() => {
		if (filter === "released" && findings.isSuccess && (muted || released === 0)) setFilter("all");
	}, [filter, findings.isSuccess, muted, released]);
	const otherMissing = Math.max(0, (data?.missing_count ?? 0) - (muted ? 0 : released));
	const jumpToReleased = () => {
		setFilter("released");
		setView("grid");
		requestAnimationFrame(() => document.getElementById("collection-items")?.scrollIntoView({ behavior: "smooth", block: "start" }));
	};
	const canReorder = !!data && sort === "custom" && filter === "all" && data.total_items <= data.items.length;
	const reorderEnabled = canReorder && !reorder.isPending;
	const autoPosters = useMemo(
		() => (data?.items ?? []).map((i) => i.poster_path).filter((p): p is string => !!p).slice(0, 4),
		[data?.items],
	);

	const visible = useMemo(() => {
		const items = [...(data?.items ?? [])];
		let filtered = items.filter((it) => (filter === "all" ? true : filter === "owned" ? it.in_library : filter === "released" ? !it.in_library && gapByTitle.has(it.title_id) : !it.in_library));
		if (filter === "released") {
			const present = new Set(items.map((it) => it.title_id));
			for (const g of gaps) {
				if (present.has(g.title_id)) continue;
				filtered.push({
					title_id: g.title_id, position: Number.MAX_SAFE_INTEGER, note: "", note_by: "owner", added_by: "owner", added_at: "",
					kind: g.title_id.startsWith("tv:") ? "tv" : "movie", media_class: g.title_id.startsWith("tv:") ? "show" : "movie",
					name: g.facts.title.name, original_name: g.facts.title.name, year: g.facts.title.year ?? null,
					poster_path: g.facts.title.poster_path ?? null, in_library: false, file_count: 0,
				});
			}
		}
		if (sort === "year") filtered.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.position - b.position);
		else if (sort === "name") filtered.sort((a, b) => a.name.localeCompare(b.name));
		return filtered;
	}, [data, filter, sort, gapByTitle, gaps]);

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
			<Link to="/library?view=collections" aria-label={t("collections.backToCollections")}>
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
			subtitle={
				<span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
					<span className="tabular-nums">{t("collections.progressLine", { owned: data.owned_count, total: data.total_items })}</span>
					{released > 0 && !muted && (
						<>
							<span aria-hidden>·</span>
							<button type="button" aria-controls="collection-items" onClick={jumpToReleased} className="inline-flex items-center gap-1.5 font-semibold text-foreground underline decoration-primary/50 underline-offset-4">
								<span aria-hidden className="size-[7px] rounded-full bg-primary" />
								{t("collections.releasedMissing", { count: released })}
							</button>
						</>
					)}
					{otherMissing > 0 && (
						<>
							<span aria-hidden>·</span>
							<span className="tabular-nums">{released > 0 && !muted ? t("collections.moreMissing", { count: otherMissing }) : t("collections.missingCount", { count: otherMissing })}</span>
						</>
					)}
					{muted && (
						<span className="ml-1 inline-flex h-[26px] items-center gap-1.5 rounded-control border border-dashed border-border px-2 text-xs text-muted-foreground">
							<BellOff aria-hidden className="size-3" />
							{t("collections.muted")}
							<span aria-hidden>·</span>
							<button type="button" disabled={unmute.isPending} onClick={() => unmute.mutate(scopeKey)} className="font-medium text-primary underline-offset-4 hover:underline">
								{t("collections.undo")}
							</button>
						</span>
					)}
				</span>
			}
			back={back}
			actions={(scrolled) => (
				<>
					<Button
						size={scrolled ? "sm" : "default"}
						disabled={released === 0}
						title={released ? t("collections.fillMissingTitle", { count: released }) : t("collections.fillMissingNone")}
						onClick={() => askAbout(t("collections.fillPrompt", { id: data.id }))}
					>
						<Search />
						<span className="hidden sm:inline">{t("collections.fillMissing")}</span>
						{released > 0 && <span className="rounded-full bg-primary-foreground px-1.5 text-[11px] font-semibold leading-5 text-primary tabular-nums">{released}</span>}
					</Button>
					<Button size={scrolled ? "sm" : "default"} variant="outline" onClick={() => setAddOpen(true)} aria-label={t("collections.addTitle")}>
						<Plus />
						<span className="hidden sm:inline">{t("collections.addTitle")}</span>
					</Button>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button size="icon" variant="ghost" className={scrolled ? "size-9" : "size-10"} aria-label={t("collections.more")}>
								<Ellipsis />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-60">
							<DropdownMenuItem onClick={() => askAbout(t("collections.askPromptId", { id: data.id }))}>
								<MessageSquarePlus className="mr-2 size-4" />
								{t("collections.askAbout")}
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => setCoverOpen(true)}>
								<ImageIcon className="mr-2 size-4" />
								{t("collections.changeCover")}
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => update.mutate({ locked: !data.locked })}>
								<Lock className="mr-2 size-4" />
								{data.locked ? t("collections.unlock") : t("collections.lock")}
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							{muted ? (
								<DropdownMenuItem onClick={() => unmute.mutate(scopeKey)}>
									<Undo2 className="mr-2 size-4" />
									{t("collections.unmute")}
								</DropdownMenuItem>
							) : (
								<DropdownMenuItem disabled={!gaps.length || dismiss.isPending} onClick={() => gaps[0] && dismiss.mutate({ key: gaps[0].key, scope: true, collection_id: collectionId })}>
									<BellOff className="mr-2 size-4" />
									{t("collections.mute")}
								</DropdownMenuItem>
							)}
							<DropdownMenuSeparator />
							<DropdownMenuItem className="text-destructive-foreground focus:text-destructive-foreground" onClick={() => setDeleteOpen(true)}>
								<Trash2 className="mr-2 size-4" />
								{t("collections.deleteEllipsis")}
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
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

						{data.total_items > 0 && (
							<div role="img" aria-label={t("collections.progressAria", { owned: data.owned_count, released, other: otherMissing })} className="flex h-1.5 w-full max-w-[420px] overflow-hidden rounded-full bg-muted">
								<span className="h-full bg-success" style={{ width: `${(data.owned_count / data.total_items) * 100}%` }} />
								<span className="h-full bg-primary/85" style={{ width: `${(Math.min(released, data.missing_count) / data.total_items) * 100}%` }} />
								<span className="progress-hatch h-full" style={{ width: `${(otherMissing / data.total_items) * 100}%` }} />
							</div>
						)}
						<div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
							<label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border px-2.5 py-1.5 text-xs">
								<Switch checked={data.locked} disabled={update.isPending} onCheckedChange={(locked) => update.mutate({ locked })} />
								<span title={t("collections.lockedHelp")}>{t("collections.locked")}</span>
							</label>
							<Button size="sm" variant="ghost" disabled={organize.isPending} onClick={() => organize.mutate()}>
								{organize.isPending ? <Spinner /> : <Sparkles />}
								{t("collections.organize")}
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
					<Tabs value={filter} onValueChange={(v) => setFilter(v as FilterMode)}>
						<TabsList aria-label={t("collections.filterLabel")} className="max-w-full justify-start overflow-x-auto">
							<TabsTrigger value="all">{t("collections.filters.all")}</TabsTrigger>
							<TabsTrigger value="owned">{t("collections.filters.owned")}</TabsTrigger>
							{released > 0 && <TabsTrigger value="released">{t("collections.filters.released")}</TabsTrigger>}
							<TabsTrigger value="missing">{t("collections.filters.missing")}</TabsTrigger>
						</TabsList>
					</Tabs>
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
					<div id="collection-items" className={cn(MEDIA_GRID, "scroll-mt-[var(--screen-header)]")}>
						{visible.map((it) => (
							<MediaCard
								key={it.title_id}
								t={{ id: it.title_id, name: it.name, year: it.year, poster_path: it.poster_path, file_count: it.file_count, media_class: it.media_class, original_name: it.original_name }}
								dimmed={!it.in_library}
								to={it.in_library ? `/library/${encodeURIComponent(it.title_id)}` : discoverHref(it.title_id)}
								play={it.in_library ? play.data?.targets[it.title_id] : undefined}
								className={!it.in_library ? "collection-missing" : undefined}
								badge={
									!it.in_library ? (
										<span className="absolute right-2 top-2 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
											{t("collections.missingBadge")}
										</span>
									) : undefined
								}
								footer={!it.in_library ? <MissingFooter gap={muted ? undefined : gapByTitle.get(it.title_id)} titleId={it.title_id} /> : undefined}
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
								<Link to={it.in_library ? `/library/${encodeURIComponent(it.title_id)}` : discoverHref(it.title_id)} className={cn("w-12 shrink-0", !it.in_library && "opacity-60")}>
									<Poster path={it.poster_path} alt={it.name} size="w154" className="rounded" />
								</Link>
								<div className="flex min-w-0 flex-1 flex-col gap-1">
									<div className="flex flex-wrap items-center gap-2">
										<Link to={it.in_library ? `/library/${encodeURIComponent(it.title_id)}` : discoverHref(it.title_id)} className="display text-lg leading-tight hover:underline">
											{it.name}
										</Link>
										{it.year && <span className="text-xs text-muted-foreground">{it.year}</span>}
										<Badge tone="muted">{t(`kinds.${it.media_class}`, { defaultValue: it.media_class })}</Badge>
										<Badge tone={it.in_library ? "success" : "warning"}>{it.in_library ? t("collections.inLibrary") : t("collections.missingBadge")}</Badge>
									</div>
									<ItemNoteEditor collectionId={data.id} item={it} />
									{!it.in_library && (
										<Link to={discoverHref(it.title_id)} className="inline-flex w-fit items-center gap-1 text-xs text-primary hover:underline">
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
					navigate("/library?view=collections", { replace: true });
				}}
			/>
		</Screen>
	);
}
