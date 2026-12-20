import { useQueryClient } from "@tanstack/react-query";
import { Bot, ListTree, Loader2, MessageSquare, MoreHorizontal, Pencil, Plus, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import { cn } from "../../lib/utils";
import { ErrorState, Loading, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { WatchLine } from "../watch/WatchPanel";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { AskPanel } from "./AskPanel";
import { Composer, DropZone, useAttachments } from "./Composer";
import { MessageView } from "./MessageView";
import { RenameThreadDialog, ThreadList, useThreads } from "./ThreadList";

const SUGGESTIONS = ["downloading", "newSeason", "doctor", "lastNight"] as const;

function Welcome() {
	const { t } = useTranslation("chat");
	const { setDraft } = useChat();
	return (
		<div className="flex h-full flex-col items-center justify-center gap-4 px-4 text-center">
			<div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/15 text-primary">
				<Bot className="h-6 w-6" />
			</div>
			<div>
				<h2 className="display text-3xl">{t("welcome.title")}</h2>
				<p className="text-sm text-muted-foreground">{t("welcome.subtitle")}</p>
			</div>
			<div className="flex max-w-lg flex-wrap justify-center gap-2">
				{SUGGESTIONS.map((k) => t(`welcome.suggestions.${k}`)).map((s) => (
					<button key={s} type="button" onClick={() => setDraft(s)} className="rounded-control border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground">
						{s}
					</button>
				))}
			</div>
		</div>
	);
}

/**
 * In place of the composer, in a background job's conversation: it is read here, and the owner takes it over with
 * Continue in chat, once the job has stopped (docs/2026-11-17-reelix-design.md §4.5).
 */
function JobBar({ threadId, running }: { threadId: string; running: boolean }) {
	const { t } = useTranslation("chat");
	const qc = useQueryClient();
	const { reload } = useChat();
	const [busy, setBusy] = useState(false);
	const take = async () => {
		setBusy(true);
		try {
			await endpoints.continueThread(threadId);
			await reload(threadId);
			for (const key of ["threads", "jobs", "inbox", "status"]) qc.invalidateQueries({ queryKey: [key] });
		} catch (e) {
			toast({ title: t("job.failed"), description: e instanceof ApiError && e.code === "job_running" ? t("job.working") : e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3">
			<p className="min-w-0 flex-[1_1_16rem] text-sm text-muted-foreground">{running ? t("job.working") : t("job.readOnly")}</p>
			<Button onClick={take} disabled={running || busy}>
				{busy ? <Spinner /> : <MessageSquare />}
				{t("job.continue")}
			</Button>
		</div>
	);
}

/** The conversation, its open question and the composer. Used by the Chat screen and the dock. */
export function ChatPane({ variant, onClose }: { variant: "screen" | "dock"; onClose?: () => void }) {
	const { t } = useTranslation("chat");
	const { activeId, thread, newChat } = useChat();
	const { data: threads } = useThreads();
	const meta = threads?.find((t) => t.id === activeId);
	// A job's conversation is not in the chat list: what the server said about it names it.
	const job = !!activeId && thread?.row?.id === activeId && thread.row.kind === "job";
	const attachments = useAttachments();
	const scroller = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	const [listOpen, setListOpen] = useState(false);
	const [rename, setRename] = useState(false);

	useEffect(() => {
		stick.current = true;
	}, [activeId]);

	useLayoutEffect(() => {
		const el = scroller.current;
		if (el && stick.current) el.scrollTop = el.scrollHeight;
	});

	const Heading = variant === "screen" ? "h1" : "h2";
	const items = thread?.items ?? [];
	const last = items[items.length - 1];
	// Everything after the owner's last message belongs to the answer being made: a notice in between does not end it.
	const turnStart = items.map((i) => i.role).lastIndexOf("user");
	const lastIsAssistant = last?.role === "assistant";
	// A reply streams in piece by piece, which a live region would read as fragments: it is read once, when it is done.
	// A trailing space alternates, so a reply with the same text as the last one still changes the region and is read.
	const [said, setSaid] = useState("");
	const wasRunning = useRef(false);
	useEffect(() => {
		if (wasRunning.current && !thread?.running && last?.role === "assistant") setSaid((was) => (last.error ?? last.text) + (was.endsWith("\u00a0") ? "" : "\u00a0"));
		wasRunning.current = !!thread?.running;
	}, [thread?.running, last]);
	useEffect(() => setSaid(""), [activeId]);

	return (
		<DropZone attachments={attachments} className="flex h-full min-h-0 flex-col">
			<div className={cn("flex items-center gap-2 border-b border-line px-3 py-2", variant === "screen" && "md:px-6 md:py-3")}>
				{variant === "screen" && (
					<Button variant="ghost" size="icon" className="h-9 w-9 pointer-coarse:size-11 md:hidden" onClick={() => setListOpen(true)} aria-label={t("pane.conversations")}>
						<ListTree />
					</Button>
				)}
				{variant === "dock" && (
					<Button variant="ghost" size="icon" className="h-8 w-8 pointer-coarse:size-11" onClick={() => setListOpen(true)} aria-label={t("pane.conversations")}>
						<ListTree />
					</Button>
				)}
				<div className="min-w-0 flex-1">
					{/* The Chat screen's heading; in the dock, a heading inside the page it sits beside. */}
					<Heading className={cn("truncate", variant === "screen" ? "display text-lg md:text-xl" : "text-sm font-semibold")}>{activeId ? (meta?.name ?? thread?.row?.name ?? t("pane.conversation")) : t("pane.newChat")}</Heading>
					<div role="status">
						{job && !thread?.running && <p className="text-[11px] text-muted-foreground">{t("pane.jobConversation")}</p>}
						{thread?.running && (
							<p className="flex items-center gap-1 text-[11px] text-primary">
								<Loader2 className="h-3 w-3 animate-spin" /> {t("pane.working")}
							</p>
						)}
					</div>
				</div>
				{activeId && meta && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button variant="ghost" size="icon" className="h-8 w-8 pointer-coarse:size-11" aria-label={t("pane.actions")}>
								<MoreHorizontal />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							<DropdownMenuItem onClick={() => setRename(true)}>
								<Pencil className="mr-2 h-4 w-4" /> {t("pane.rename")}
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
				<Button variant="ghost" size="icon" className="h-8 w-8 pointer-coarse:size-11" onClick={newChat} title={t("pane.newChat")} aria-label={t("pane.newChat")}>
					<Plus />
				</Button>
				{onClose && (
					<Button variant="ghost" size="icon" className="h-8 w-8 pointer-coarse:size-11" onClick={onClose} aria-label={t("pane.close")}>
						<X />
					</Button>
				)}
			</div>

			<div
				ref={scroller}
				onScroll={(e) => {
					const el = e.currentTarget;
					stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
				}}
				className="min-h-0 flex-1 overflow-y-auto"
			>
				{!activeId ? (
					<Welcome />
				) : thread?.loadError ? (
					<div className="p-4">
						<ErrorState error={thread.loadError} />
					</div>
				) : !thread?.loaded ? (
					<Loading />
				) : (
					<div role="log" aria-live="off" aria-label={t("pane.conversation")} className={cn("mx-auto w-full space-y-4 px-3 py-4", variant === "screen" && "max-w-3xl space-y-6 md:px-6")}>
						{items.length === 0 && <p className="py-10 text-center text-sm text-muted-foreground">{t("pane.noMessages")}</p>}
						{items.map((it, i) => (
							<MessageView key={i} item={it} threadId={activeId} readOnly={job} live={!!thread.running && i > turnStart} />
						))}
						{thread.running && !thread.pending && (!lastIsAssistant || thread.thinking) && (
							<div className="flex items-center gap-1 pl-10 text-muted-foreground" aria-label={t("pane.thinking")}>
								<span className="typing-dot h-1.5 w-1.5 rounded-full bg-current" />
								<span className="typing-dot h-1.5 w-1.5 rounded-full bg-current [animation-delay:0.2s]" />
								<span className="typing-dot h-1.5 w-1.5 rounded-full bg-current [animation-delay:0.4s]" />
							</div>
						)}
					</div>
				)}
			</div>

			<div aria-live="polite" className="sr-only">
				{said}
			</div>
			<div className={cn("space-y-2 px-3 pb-3 pt-1", variant === "screen" && "mx-auto w-full max-w-3xl md:px-6")}>
				{job ? (
					<JobBar threadId={activeId!} running={!!thread?.running} />
				) : (
					<>
						{thread?.pending && <AskPanel ask={thread.pending} />}
						<WatchLine />
						<Composer attachments={attachments} compact={variant === "dock"} />
					</>
				)}
			</div>

			<Dialog open={listOpen} onOpenChange={setListOpen}>
				<DialogContent className="surface-card flex max-h-[80dvh] w-[calc(100%-2rem)] max-w-md flex-col rounded-xl px-0 pb-2">
					<DialogHeader className="px-4">
						<DialogTitle>{t("pane.conversations")}</DialogTitle>
					</DialogHeader>
					<ThreadList className="min-h-0 flex-1" onOpen={() => setListOpen(false)} />
				</DialogContent>
			</Dialog>
			{meta && <RenameThreadDialog thread={meta} open={rename} onOpenChange={setRename} />}
		</DropZone>
	);
}
