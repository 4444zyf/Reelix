import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Bell, Check, ClipboardCheck, ClipboardList, HardDrive, Hourglass, Inbox, KeyRound, MessageCircleQuestion, MessageSquare, Newspaper, Popcorn, Search, Send, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useSearchParams } from "react-router";
import { CleanupSheetHost } from "../components/media/CleanupHint";
import { FreeSpaceText } from "../components/media/FreeSpace";
import { RestoreList } from "../components/media/RestoreList";
import { BrowserHandoffCard } from "../components/browser/BrowserHandoffCard";
import { ProposalCard } from "../components/cards/ProposalCard";
import { StrategyPlanCard } from "../components/cards/StrategyPlanCard";
import { PluginProposalCard } from "../components/settings/PluginInstall";
import { AskAbout } from "../components/common/AskAbout";
import { StateBadge } from "../components/common/Badge";
import { Markdown } from "../components/common/Markdown";
import { SaveImage } from "../components/common/SaveImage";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { ApiError, endpoints } from "../lib/api";
import { useChat } from "../lib/chat";
import { useFreeSpace } from "../lib/library";
import type { CleanupPayload, InboxItem, TrashExpiringPayload } from "../lib/types";
import { cn, fileUrl, formatBytes, formatDateTime, timeAgo } from "../lib/utils";

/** Items whose folded original is the question itself; for the others it is the technical detail. */
const ORIGINAL = new Set(["question", "verification", "plan"]);
/** Kinds that wait for the owner while open; the rest (summaries, notices) only tell. */
const NEEDS = new Set(["question", "plan", "verification", "proposal"]);
const KINDS = ["question", "plan", "verification", "proposal", "summary", "notice"] as const;

const ICONS: Record<string, React.ElementType> = { question: MessageSquare, plan: ClipboardList, verification: KeyRound, summary: Newspaper, notice: Bell, proposal: ClipboardCheck };

const needsYou = (it: InboxItem) => {
	if (it.status !== "open") return false;
	const trash = (it.payload as { trashExpiring?: { ids?: unknown } } | undefined)?.trashExpiring;
	return NEEDS.has(it.kind) || (!!trash && Array.isArray(trash.ids) && trash.ids.length > 0);
};
/** The first line of an item's text without Markdown marks, for its row. */
const snippet = (it: InboxItem) =>
	(it.answer ? "" : (it.summary ?? it.body ?? ""))
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*_`#>|]/g, "")
		.replace(/\s+/g, " ")
		.trim();

/** Today, yesterday or earlier, by the owner's calendar. */
function dayOf(iso: string): "today" | "yesterday" | "earlier" {
	const start = new Date();
	start.setHours(0, 0, 0, 0);
	const t = new Date(iso).getTime();
	if (t >= start.getTime()) return "today";
	return t >= start.getTime() - 86_400_000 ? "yesterday" : "earlier";
}

/** The list (20rem) and a readable item side by side need this much of the page's own width (px). */
const WIDE = 760;
/**
 * Whether the Inbox's own pane, not the window, is wide enough for the list and the open item side by side: the
 * chat dock beside it narrows the pane without changing the window.
 */
function useWide(): [boolean, (el: HTMLDivElement | null) => void] {
	const [wide, setWide] = useState(() => typeof window === "undefined" || window.innerWidth >= 1024);
	const observer = useRef<ResizeObserver>(undefined);
	const ref = useCallback((el: HTMLDivElement | null) => {
		observer.current?.disconnect();
		if (!el) return;
		observer.current = new ResizeObserver(() => setWide(el.clientWidth >= WIDE));
		observer.current.observe(el);
	}, []);
	return [wide, ref];
}

/** How many expiring files the notice lists before "+N more in chat" (docs/ui-rearchitecture.md §5.3). */
const TRASH_PREVIEW = 15;

/**
 * The nightly expiring-trash notice (docs/ui-redesign-opus.md §5.6): details read live by id when it opens, never
 * baked strings; per-file Restore and Restore all, outcomes counted. The server closes the notice once nothing is left.
 */
function TrashExpiringView({ item, data }: { item: InboxItem; data: TrashExpiringPayload }) {
	const { t } = useTranslation(["activity", "library"]);
	const { askAbout } = useChat();
	const open = item.status === "open";
	const previewIds = data.ids.slice(0, TRASH_PREVIEW);
	const live = useQuery({
		queryKey: ["removed", "expiring", previewIds.join(",")],
		queryFn: () => (previewIds.length ? endpoints.removed({ ids: previewIds, limit: 200 }) : Promise.resolve([])),
		enabled: open && previewIds.length > 0,
		staleTime: 30_000,
		retry: false,
	});
	const byId = new Map((live.data ?? []).map((e) => [e.id, e]));
	const ids = live.data ? [...previewIds].sort((a, b) => (byId.get(a)?.expires_at ?? "~").localeCompare(byId.get(b)?.expires_at ?? "~")) : previewIds;
	const shown = ids.slice(0, TRASH_PREVIEW);
	const more = Math.max(0, data.ids.length - shown.length);
	return (
		<div className="space-y-4">
			<p className="text-xs text-muted-foreground">{t("inbox.trash.eyebrow", { time: formatDateTime(item.created_at) })}</p>
			<p className="md">{t("inbox.trash.lead", { size: formatBytes(data.bytes) })}</p>
			{open && (
				<>
					<RestoreList rows={shown.map((id) => ({ id, entry: byId.get(id) }))} loading={live.isLoading} bulkLabel={t("inbox.trash.restoreAll", { count: shown.length })} />
					{more > 0 && (
						<p className="text-xs text-muted-foreground">
							{t("inbox.trash.showing", { shown: shown.length })}{" "}
							<button type="button" className="font-medium text-primary underline-offset-4 hover:underline" onClick={() => askAbout(t("inbox.trash.morePrompt"))}>
								{t("inbox.trash.more", { count: more })}
							</button>
						</p>
					)}
				</>
			)}
			<Button size="sm" variant="ghost" onClick={() => askAbout(t("inbox.trash.reviewPrompt"))}>
				<MessageCircleQuestion />
				{t("inbox.trash.reviewInChat")}
			</Button>
		</div>
	);
}

/** Under a nightly summary when space is low and cleanup suggestions exist: structured numbers, never model prose. */
function CleanupCard({ data }: { data: CleanupPayload }) {
	const { t } = useTranslation(["activity", "library"]);
	const { askAbout } = useChat();
	const [open, setOpen] = useState(false);
	const free = useFreeSpace(data.free_bytes === undefined);
	const storage = data.free_bytes !== undefined ? { free_bytes: data.free_bytes, free_scope: "downloads" as const } : free.data;
	const parts = [
		t("inbox.cleanup.films", { count: data.count }),
		data.data_bytes > 0 ? t("inbox.cleanup.data", { size: formatBytes(data.data_bytes) }) : "",
		data.entry_bytes > 0 ? t("inbox.cleanup.entry", { size: formatBytes(data.entry_bytes) }) : "",
		data.unknown_count > 0 ? t("inbox.cleanup.unknown", { count: data.unknown_count }) : "",
	].filter(Boolean);
	return (
		<section aria-labelledby="inbox-cleanup" className="surface-card space-y-2 rounded-xl p-4">
			<h3 id="inbox-cleanup" className="flex flex-wrap items-center gap-2 text-sm font-semibold">
				<HardDrive aria-hidden className="size-4 text-warning" />
				{storage && storage.free_scope !== "unknown" && storage.free_bytes !== undefined ? (
					<span className="inline-flex flex-wrap items-center gap-1">
						{t("inbox.cleanup.lowSpace")} <FreeSpaceText storage={storage} />
					</span>
				) : (
					t("inbox.cleanup.lowSpaceUnknown")
				)}
			</h3>
			<p className="text-[13px] text-muted-foreground tabular-nums">{parts.join(" · ")}</p>
			<div className="flex flex-wrap items-center gap-2 pt-1">
				<Button size="sm" onClick={() => setOpen(true)}>
					{t("inbox.cleanup.review")}
				</Button>
				<Button size="sm" variant="ghost" onClick={() => askAbout(t("library:cleanup.prompt"))}>
					<MessageCircleQuestion />
					{t("library:cleanup.reviewInChat")}
				</Button>
				<span className="text-xs text-muted-foreground">{t("inbox.cleanup.never")}</span>
			</div>
			<CleanupSheetHost open={open} onOpenChange={setOpen} />
		</section>
	);
}

/** One item, opened: what it asks, its answers and actions, the folded original. */
function InboxItemView({ item }: { item: InboxItem }) {
	const { t } = useTranslation(["activity", "common", "library", "filmnight"]);
	const qc = useQueryClient();
	const navigate = useNavigate();
	const { activeId, setActive, askAbout, reload } = useChat();
	const [busy, setBusy] = useState<string>();
	const [text, setText] = useState("");
	const open = item.status === "open";

	const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
		setBusy(key);
		try {
			await fn();
			if (done) toast({ title: done });
			qc.invalidateQueries({ queryKey: ["inbox"] });
			qc.invalidateQueries({ queryKey: ["status"] });
		} catch (e) {
			toast({ title: t("inbox.failed"), description: e instanceof ApiError && e.code === "job_running" ? t("inbox.jobRunning") : e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(undefined);
		}
	};

	const continueInChat = () =>
		run("continue", async () => {
			const th = await endpoints.continueInbox(item.id);
			qc.invalidateQueries({ queryKey: ["threads"] });
			if (activeId === th.id) await reload(th.id);
			setActive(th.id);
			navigate(`/chat/${encodeURIComponent(th.id)}`);
		});

	const handoffPayload = item.payload as { handoffId?: unknown; handoffState?: unknown } | undefined;
	const handoffId = typeof handoffPayload?.handoffId === "string" ? handoffPayload.handoffId : undefined;
	const handoffState = typeof handoffPayload?.handoffState === "string" ? handoffPayload.handoffState : undefined;
	const wantsText = open && !handoffId && (item.kind === "verification" || (item.kind === "question" && !item.options.length));
	const proposalId = (item.payload as { proposal?: unknown } | undefined)?.proposal;
	const strategyPlanId = (item.payload as { strategyPlan?: unknown } | undefined)?.strategyPlan;
	// A tracker strategy plan is decided in its card only (docs/tracker-strategy.md §7.1); it counts as a proposal here.
	const proposal = typeof proposalId === "string" ? proposalId : typeof strategyPlanId === "string" ? strategyPlanId : undefined;
	const strategyPlan = typeof strategyPlanId === "string";
	const pluginProposalId = (item.payload as { pluginProposal?: unknown } | undefined)?.pluginProposal;
	const pluginProposal = typeof pluginProposalId === "string" ? pluginProposalId : undefined;
	const tells = item.kind === "notice" || item.kind === "summary";
	// Structured nightly parts (docs/ui-rearchitecture.md §5.3). A historical weekly programme reads as its summary and body only.
	const trashExpiring = (item.payload as { trashExpiring?: TrashExpiringPayload } | undefined)?.trashExpiring;
	const trash = trashExpiring && Array.isArray(trashExpiring.ids) ? trashExpiring : undefined;
	const cleanupPayload = (item.payload as { cleanup?: CleanupPayload } | undefined)?.cleanup;
	const cleanup = cleanupPayload && typeof cleanupPayload.count === "number" && cleanupPayload.count > 0 ? cleanupPayload : undefined;
	const filmNightId = (item.payload as { filmNight?: unknown } | undefined)?.filmNight;
	const filmNight = typeof filmNightId === "string" ? filmNightId : undefined;
	const filmNightContinue = filmNight && (item.payload as { filmNightContinue?: unknown }).filmNightContinue === true;

	return (
		<article id={`inbox-${item.id}`} aria-labelledby={`inbox-${item.id}-title`} className="space-y-4">
			<div className="space-y-2">
				<p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
					<StateBadge state={item.status} />
					<span>{t(`inbox.kind.${item.kind}` as "inbox.kind.question", { defaultValue: item.kind })}</span>
					<span aria-hidden>·</span>
					<time dateTime={item.created_at}>{timeAgo(item.created_at)}</time>
					{item.source_name && (
						<>
							<span aria-hidden>·</span>
							<span>{t("inbox.from", { source: item.source_name })}</span>
						</>
					)}
				</p>
				<h2 id={`inbox-${item.id}-title`} className="display text-balance text-2xl leading-tight md:text-3xl">
					{trash ? t("inbox.trash.title", { count: trash.count }) : item.title}
				</h2>
			</div>
			{trash ? <TrashExpiringView item={item} data={trash} /> : proposal && strategyPlan ? <StrategyPlanCard id={proposal} /> : proposal ? <ProposalCard id={proposal} /> : item.summary ? <Markdown text={item.summary} /> : item.body && <Markdown text={item.body} />}
			{cleanup && <CleanupCard data={cleanup} />}
			{pluginProposal && <PluginProposalCard id={pluginProposal} open={open} />}
			{filmNight && (
				<Button asChild variant={item.options.length ? "outline" : "default"}>
					<Link to={`/film-night/${encodeURIComponent(filmNight)}`}>
						<Popcorn />
						{t("filmnight:open")}
					</Link>
				</Button>
			)}
			{item.image_path && (
				<div className="space-y-2">
					<a href={fileUrl(item.image_path)} target="_blank" rel="noreferrer" className="block">
						<img src={fileUrl(item.image_path)} alt="" className="max-h-80 max-w-full rounded-lg border border-line bg-white" />
					</a>
					<SaveImage url={fileUrl(item.image_path)} />
				</div>
			)}
			{item.answer && (
				<p className="flex items-center gap-1.5 text-sm text-success">
					<Check className="size-4" /> {t("inbox.answer", { answer: item.answer })}
				</p>
			)}

			{handoffId && (
				<BrowserHandoffCard
					handoffId={handoffId}
					fallbackTitle={item.title}
					fallbackState={handoffState}
				/>
			)}
			{open && !handoffId && item.options.length > 0 && (
				<div className="flex flex-wrap gap-2">
					{item.options.map((o, i) => (
						<Button key={o} variant={i === 0 ? "default" : "outline"} disabled={!!busy} onClick={() => run(o, () => endpoints.answerInbox(item.id, o), t("inbox.answered"))}>
							{busy === o && <Spinner />}
							{o}
						</Button>
					))}
				</div>
			)}
			{wantsText && (
				<form
					className="flex max-w-md gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (text.trim()) void run("text", () => endpoints.answerInbox(item.id, text.trim()), t("inbox.answered"));
					}}
				>
					<Input value={text} onChange={(e) => setText(e.target.value)} placeholder={item.kind === "verification" ? t("inbox.code") : t("inbox.yourAnswer")} aria-label={item.kind === "verification" ? t("inbox.code") : t("inbox.yourAnswer")} />
					<Button type="submit" disabled={!!busy || !text.trim()}>
						{busy === "text" ? <Spinner /> : <Send />}
						{t("inbox.send")}
					</Button>
				</form>
			)}

			{/* What to act on stays above; the long original folds below it (#7). */}
			{!proposal && !trash && item.summary && item.body && (
				<details className="rounded-md border border-line">
					<summary className="min-h-9 select-none px-3 text-xs text-muted-foreground hover:text-foreground">{ORIGINAL.has(item.kind) ? t("inbox.viewOriginal") : t("inbox.technicalDetails")}</summary>
					<div className="overflow-x-auto border-t border-line px-3 py-2 text-sm">
						<Markdown text={item.body} />
					</div>
				</details>
			)}

			<div className="flex flex-wrap items-center gap-1 border-t border-line pt-3">
				{item.job_run_id && !item.source?.startsWith("mcp:") && (
					<Button size="sm" variant="secondary" disabled={!!busy} onClick={continueInChat}>
						{busy === "continue" ? <Spinner /> : <MessageSquare />}
						{t("inbox.continueInChat")}
					</Button>
				)}
				{filmNightContinue && !item.job_run_id && (
					<Button size="sm" variant="secondary" onClick={() => askAbout(t("filmnight:continuePrompt", { id: filmNight }))}>
						<MessageSquare /> {t("inbox.continueInChat")}
					</Button>
				)}
				{open && !proposal && !pluginProposal && (
					<Button size="sm" variant="ghost" className="text-muted-foreground" disabled={!!busy} onClick={() => run("dismiss", () => endpoints.dismissInbox(item.id), t("inbox.dismissed"))}>
						{busy === "dismiss" ? <Spinner /> : tells ? <Check /> : <X />}
						{tells ? t("inbox.done") : t("common:actions.dismiss")}
					</Button>
				)}
				<AskAbout className="ml-auto" text={t("inbox.askAbout", { title: item.title, id: item.id, kind: item.kind })} />
			</div>
		</article>
	);
}

/** One line of the list: open dot, kind, sender, title, first line, age, and the state of a handled one. What waits for the owner is in the "Needs you" group, so its rows say no more. */
function InboxRow({ item, selected, onSelect }: { item: InboxItem; selected: boolean; onSelect: () => void }) {
	const { t } = useTranslation("activity");
	const Icon = (item.payload as { trashExpiring?: unknown } | undefined)?.trashExpiring ? Hourglass : (ICONS[item.kind] ?? Bell);
	const open = item.status === "open";
	const waits = needsYou(item);
	const ref = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (selected) ref.current?.scrollIntoView({ block: "nearest" });
	}, [selected]);
	return (
		<li>
			<button
				ref={ref}
				type="button"
				aria-current={selected ? "true" : undefined}
				onClick={onSelect}
				className={cn(
					"grid w-full grid-cols-[0.5rem_2rem_minmax(0,1fr)_auto] items-start gap-x-3 border-b border-line px-3 py-3 text-left transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
					selected && "bg-primary/10 hover:bg-primary/15",
				)}
			>
				<span aria-hidden className={cn("mt-3.5 size-2 rounded-full", open && "bg-primary")} />
				<span aria-hidden className={cn("mt-0.5 flex size-8 items-center justify-center rounded-full", waits ? "bg-primary/15 text-primary" : "bg-surface-hover text-muted-foreground")}>
					<Icon className="size-4" />
				</span>
				<span className="min-w-0">
					{item.source_name && <span className="block truncate text-xs text-muted-foreground">{item.source_name}</span>}
					<span className={cn("block truncate", open ? "font-semibold" : "font-medium text-muted-foreground")}>{item.title}</span>
					<span className="block truncate text-sm text-muted-foreground">{item.answer ? t("inbox.answer", { answer: item.answer }) : snippet(item)}</span>
				</span>
				<span className="text-right text-xs text-muted-foreground">
					<time dateTime={item.created_at} className="block whitespace-nowrap tabular-nums">
						{timeAgo(item.created_at)}
					</time>
					{!open && <StateBadge state={item.status} className="mt-1" />}
				</span>
			</button>
		</li>
	);
}

const INBOX_PAGE = 100;

/**
 * The Inbox as a mailbox (docs/web-app.md, "Inbox"): status tabs, search, sender and kind filters; the list, with what
 * waits for the owner first and the rest by day; the chosen item beside it, or on its own page on a narrow screen.
 */
export function InboxScreen() {
	const { t } = useTranslation("activity");
	const [params, setParams] = useSearchParams();
	const wanted = params.get("item");
	const wantedHandoff = params.get("handoff");
	const [wide, pane] = useWide();
	const [status, setStatus] = useState("open");
	const [query, setQuery] = useState("");
	const [kinds, setKinds] = useState<Set<string>>(new Set());
	const [source, setSource] = useState("");
	const { data, isLoading, error, refetch, fetchNextPage, hasNextPage, isFetchingNextPage } = useInfiniteQuery({
		queryKey: ["inbox", status],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => endpoints.inbox(status, { limit: INBOX_PAGE, before: pageParam }),
		getNextPageParam: (lastPage) => {
			if (lastPage.length < INBOX_PAGE) return undefined;
			const last = lastPage.at(-1);
			return last ? `${last.created_at}|${last.id}` : undefined;
		},
	});
	const items = useMemo(() => {
		const seen = new Set<string>();
		const out: InboxItem[] = [];
		for (const page of data?.pages ?? []) {
			for (const it of page) {
				if (seen.has(it.id)) continue;
				seen.add(it.id);
				out.push(it);
			}
		}
		return out;
	}, [data]);
	// A notification opens its item; one already handled is found under "all".
	useEffect(() => {
		if (!data || status !== "open") return;
		if (wanted && !items.some((it) => it.id === wanted)) setStatus("all");
		else if (wantedHandoff && !items.some((it) => (it.payload as { handoffId?: unknown } | undefined)?.handoffId === wantedHandoff)) setStatus("all");
	}, [wanted, wantedHandoff, status, data, items]);
	const sources = useMemo(() => [...new Set(items.map((it) => it.source_name).filter((s): s is string => !!s))].sort(), [items]);
	const q = query.trim().toLowerCase();
	const shown = items.filter((it) => (!kinds.size || kinds.has(it.kind)) && (!source || it.source_name === source) && (!q || [it.title, it.summary, it.body, it.source_name, it.answer].some((x) => x?.toLowerCase().includes(q))));
	const filtering = !!q || kinds.size > 0 || !!source;
	const groups = [
		{ id: "needsYou" as const, items: shown.filter(needsYou) },
		...(["today", "yesterday", "earlier"] as const).map((d) => ({ id: d, items: shown.filter((it) => !needsYou(it) && dayOf(it.created_at) === d) })),
	].filter((g) => g.items.length);
	const ordered = groups.flatMap((g) => g.items);
	// Beside the list the first item is open; on a narrow screen the list shows until one is chosen.
	const selected = ordered.find((it) => it.id === wanted)
		?? (wantedHandoff ? ordered.find((it) => (it.payload as { handoffId?: unknown } | undefined)?.handoffId === wantedHandoff) : undefined)
		?? (wide ? ordered[0] : undefined);
	const select = (id?: string) => setParams(id ? { item: id } : {}, { replace: wide });
	const clear = () => (setQuery(""), setKinds(new Set()), setSource(""));
	const toggleKind = (k: string) =>
		setKinds((s) => {
			const next = new Set(s);
			if (!next.delete(k)) next.add(k);
			return next;
		});
	const count = (k: string) => items.filter((it) => it.kind === k).length;

	const filters = (
		<div className="space-y-3">
			<div className="flex flex-wrap items-center gap-2">
				<Tabs value={status} onValueChange={setStatus}>
					<TabsList>
						<TabsTrigger value="open">{t("inbox.tabs.open")}</TabsTrigger>
						<TabsTrigger value="answered">{t("inbox.tabs.answered")}</TabsTrigger>
						<TabsTrigger value="dismissed">{t("inbox.tabs.dismissed")}</TabsTrigger>
						<TabsTrigger value="all">{t("inbox.tabs.all")}</TabsTrigger>
					</TabsList>
				</Tabs>
				<label className="relative min-w-0 flex-1 basis-48 sm:max-w-xs">
					<Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
					<Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("inbox.search")} aria-label={t("inbox.search")} className="pl-9" />
				</label>
				{sources.length > 1 && (
					<Select value={source} onValueChange={setSource} aria-label={t("inbox.fromLabel")} className="w-auto max-w-56" options={[{ value: "", label: t("inbox.fromAnyone") }, ...sources.map((s) => ({ value: s, label: t("inbox.from", { source: s }) }))]} />
				)}
			</div>
			<div role="group" aria-label={t("inbox.kindLabel")} className="flex flex-wrap gap-1.5">
				{KINDS.filter((k) => count(k) || kinds.has(k)).map((k) => {
					const Icon = ICONS[k]!;
					return (
						<button
							key={k}
							type="button"
							aria-pressed={kinds.has(k)}
							onClick={() => toggleKind(k)}
							className={cn("inline-flex h-9 shrink-0 items-center gap-1.5 rounded-control border px-3 text-sm transition-colors", kinds.has(k) ? "border-primary/60 bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:bg-surface-hover hover:text-foreground")}
						>
							<Icon className="size-4" />
							{t(`inbox.kinds.${k}`)}
							<span className="text-xs tabular-nums text-muted-foreground">{count(k)}</span>
						</button>
					);
				})}
				{filtering && (
					<Button type="button" variant="link" size="sm" className="shrink-0" onClick={clear}>
						{t("inbox.clearFilters")}
					</Button>
				)}
			</div>
		</div>
	);

	const list = (
		<nav aria-label={t("inbox.listLabel")} className="surface-card overflow-clip rounded-xl lg:sticky lg:top-[var(--screen-header,11rem)] lg:max-h-[calc(100dvh-var(--screen-header,11rem)-1.5rem)] lg:overflow-y-auto">
			{groups.map((g) => (
				<section key={g.id} aria-labelledby={`inbox-group-${g.id}`}>
					<h2 id={`inbox-group-${g.id}`} className={cn("sticky top-[var(--screen-header,0px)] z-[1] lg:top-0 flex items-center gap-2 border-b border-line bg-card px-3 py-2 text-xs font-semibold", g.id === "needsYou" ? "text-primary" : "text-muted-foreground")}>
						{t(`inbox.groups.${g.id}`)}
						<span className="tabular-nums text-muted-foreground">{g.items.length}</span>
					</h2>
					<ul>
						{g.items.map((it) => (
							<InboxRow key={it.id} item={it} selected={it.id === selected?.id} onSelect={() => select(it.id)} />
						))}
					</ul>
				</section>
			))}
			{hasNextPage && (
				<div className="border-t border-line p-3">
					<Button type="button" variant="outline" size="sm" className="w-full" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
						{isFetchingNextPage && <Spinner />}
						{t("inbox.loadMore")}
					</Button>
				</div>
			)}
		</nav>
	);

	return (
		// On a narrow screen an opened item has the page to itself: the filters return with the list (design §7.1).
		<Screen title={t("inbox.title")} subtitle={t("inbox.subtitle")} toolbar={!wide && selected ? undefined : filters}>
			<div ref={pane}>
			{isLoading ? (
				<Loading />
			) : error ? (
				<ErrorState error={error} onRetry={() => refetch()} />
			) : !items.length ? (
				<Empty icon={<Inbox />} title={status === "open" ? t("inbox.emptyOpen") : t("inbox.empty")}>
					{status === "open" ? t("inbox.emptyOpenHint") : null}
				</Empty>
			) : !shown.length ? (
				<Empty icon={<Search />} title={t("inbox.noMatch")}>
					<Button variant="outline" onClick={clear}>
						{t("inbox.clearFilters")}
					</Button>
				</Empty>
			) : wide ? (
				<div className="grid grid-cols-[minmax(20rem,26rem)_minmax(0,1fr)] items-start gap-6">
					{list}
					<div className="surface-card min-w-0 rounded-xl p-6 xl:p-8">{selected && <InboxItemView key={selected.id} item={selected} />}</div>
				</div>
			) : selected ? (
				<div className="space-y-4">
					<Button variant="ghost" size="sm" className="-ml-2" onClick={() => select()}>
						<ArrowLeft /> {t("inbox.back")}
					</Button>
					<InboxItemView key={selected.id} item={selected} />
				</div>
			) : (
				list
			)}
			</div>
		</Screen>
	);
}
