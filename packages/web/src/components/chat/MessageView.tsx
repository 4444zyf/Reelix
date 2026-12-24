import { AlertTriangle, Bot, FileText, Image as ImageIcon, Info, Send as SendIcon, Volume2 } from "lucide-react";
import { memo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatItem } from "../../lib/chat";
import { replyCards } from "../../lib/reply-cards";
import { speak, spokenPart } from "../../lib/speak";
import { cn, formatBytes } from "../../lib/utils";
import { ChatCard } from "../cards/ChatCard";
import { Markdown } from "../common/Markdown";
import { FailureNote, FallbackNote } from "../common/ModelFailure";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { ToolLines } from "./ToolLine";

/** Reads the first paragraph of an answer with the device's voice; a second tap stops it (docs/voice.md §6.2). */
function SpeakButton({ text }: { text: string }) {
	const { t, i18n } = useTranslation("chat");
	const part = spokenPart(text);
	if (!part) return null;
	return (
		<Button
			variant="ghost"
			size="icon"
			className="-ml-2 h-8 w-8 text-muted-foreground pointer-coarse:size-11"
			aria-label={t("voice.speak")}
			title={t("voice.speak")}
			onClick={() => {
				const missing = speak(part, i18n.language).missing;
				if (missing) toast({ title: t("voice.noVoice", { language: missing }) });
			}}
		>
			<Volume2 />
		</Button>
	);
}

function isSafeUserImageUrl(url: string): boolean {
	return url.startsWith("/api/threads/") || /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(url);
}

function UserMessageBubble({ item }: { item: Extract<ChatItem, { role: "user" }> }) {
	const { t } = useTranslation("chat");
	const [broken, setBroken] = useState(() => new Set<string>());
	const [zoom, setZoom] = useState<string>();
	const thumbnail = useRef<HTMLButtonElement>(null);
	const validAttachments = (item.attachments ?? []).filter(({ url }) => isSafeUserImageUrl(url) && !broken.has(url));
	const multiple = validAttachments.length > 1;
	const missingCount = Math.max(0, (item.images ?? 0) - validAttachments.length);
	const imageAlt = t("message.imageAlt");
	return (
		<div className="flex justify-end">
			<div className={cn("user-msg min-w-0 max-w-[85%] space-y-1.5", item.local && "opacity-70")}>
				{item.from && item.from !== "web" && <p className="text-[10px] uppercase tracking-wide text-muted-foreground">{t("message.from", { source: item.from })}</p>}
				{item.text && <p className="user-text whitespace-pre-wrap break-words">{item.text}</p>}
				{validAttachments.length > 0 && (
					<div className={multiple ? "grid grid-cols-2 gap-1.5" : undefined}>
						{validAttachments.map((att, i) => (
							<button
								key={att.id ?? i}
								type="button"
								aria-haspopup="dialog"
								className="block min-w-0 max-w-full cursor-zoom-in justify-self-start rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
								onClick={(e) => {
									thumbnail.current = e.currentTarget;
									setZoom(att.url);
								}}
							>
								<img
									src={att.url}
									alt={imageAlt}
									className={cn("max-w-full rounded-lg border border-border/40", multiple ? "h-28 w-28 object-cover sm:h-32 sm:w-32" : "max-h-56 object-contain")}
									onError={() => setBroken((urls) => new Set(urls).add(att.url))}
								/>
							</button>
						))}
					</div>
				)}
				{item.files && item.files.length > 0 && (
					<div className="flex min-w-0 flex-wrap gap-1.5">
						{item.files.map((file, i) => (
							<div key={i} className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border/40 bg-background/60 px-2 py-1 font-sans text-xs not-italic">
								<FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
								<span className="min-w-0 truncate" title={file.name}>{file.name}</span>
								{file.size !== undefined && <span className="shrink-0 whitespace-nowrap text-muted-foreground">{formatBytes(file.size)}</span>}
							</div>
						))}
					</div>
				)}
				{(missingCount > 0 || item.queued) && (
					<p className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
						{missingCount > 0 && (
							<span className="inline-flex items-center gap-1">
								<ImageIcon className="h-3 w-3 shrink-0" /> {t("message.images", { count: missingCount })}
							</span>
						)}
						{item.queued && (
							<span className="inline-flex items-center gap-1">
								<SendIcon className="h-3 w-3 shrink-0" /> {t("message.queued")}
							</span>
						)}
					</p>
				)}
			</div>
			<Dialog open={!!zoom} onOpenChange={(open) => { if (!open) setZoom(undefined); }}>
				<DialogContent
					aria-describedby={undefined}
					className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-5xl justify-items-center overflow-y-auto rounded-xl px-3 pb-3 pt-10"
					onCloseAutoFocus={(e) => {
						e.preventDefault();
						thumbnail.current?.focus();
					}}
				>
					<DialogTitle className="sr-only">{imageAlt}</DialogTitle>
					{zoom && <img src={zoom} alt={imageAlt} className="max-h-[85dvh] max-w-full rounded-lg object-contain" />}
				</DialogContent>
			</Dialog>
		</div>
	);
}

export const MessageView = memo(function MessageView({ item, threadId, live, readOnly }: { item: ChatItem; threadId: string; live: boolean; readOnly?: boolean }) {
	const { t } = useTranslation("chat");
	switch (item.role) {
		case "user":
			return <UserMessageBubble item={item} />;
		case "answer":
			return (
				<div className="flex justify-end">
					<div className="max-w-[85%] rounded-control border border-primary/30 px-3.5 py-1.5 text-xs text-muted-foreground">{t("message.answered", { text: item.text })}</div>
				</div>
			);
		case "notice":
			return (
				item.failure ? (
					<div className="flex justify-center">
						<FailureNote failure={item.failure} className="max-w-[85%] rounded-md bg-destructive/20 px-2.5 py-1.5 text-destructive-foreground" />
					</div>
				) : (
					<div className={cn("flex items-center justify-center gap-1.5 text-xs", item.level === "error" ? "text-destructive-foreground" : "text-muted-foreground")}>
						{item.level === "error" ? <AlertTriangle className="h-3 w-3" /> : <Info className="h-3 w-3" />}
						<span>{item.text}</span>
					</div>
				)
			);
		case "assistant": {
			const cards = replyCards([...item.tools.filter((t) => t.card).map((t) => ({ key: t.id, card: t.card! })), ...item.cards.map((c, i) => ({ key: `c${i}`, card: c }))]);
			return (
				<div className="flex gap-2.5">
					<div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
						<Bot className="h-4 w-4" />
					</div>
					<div className="min-w-0 flex-1 space-y-2">
						{item.fallback && <FallbackNote failure={item.fallback} to={item.model} />}
						<ToolLines tools={item.tools} live={live} workedMs={item.workedMs} />
						{cards.map(({ key, card }) => (
							<ChatCard key={key} card={card} threadId={threadId} readOnly={readOnly} />
						))}
						{item.text && <Markdown text={item.text} />}
						{item.text && !item.streaming && <SpeakButton text={item.text} />}
						{item.failure ? (
							<FailureNote failure={item.failure} className="rounded-md bg-destructive/20 px-2.5 py-1.5 text-destructive-foreground" />
						) : item.error && (
							<p className="flex items-start gap-1.5 rounded-md bg-destructive/20 px-2.5 py-1.5 text-xs text-destructive-foreground">
								<AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
								{item.error}
							</p>
						)}
					</div>
				</div>
			);
		}
	}
});
