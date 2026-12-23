import { FileText, FileUp, Paperclip, Send, Square, X } from "lucide-react";
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useChat } from "../../lib/chat";
import { cn, formatBytes } from "../../lib/utils";
import { Spinner } from "../common/States";
import { Button } from "../ui/button";
import { ChatModelPicker, useChatModelState } from "./ChatModelPicker";
import { MicButton, RecordingBar, useMic } from "./Mic";

/** Shared by the composer and the drop zone around the conversation. */
export function useAttachments() {
	const { draftKey, attachmentState, setAttachments, addAttachmentFiles } = useChat();
	const addFiles = (files: File[]) => {
		const originKey = draftKey;
		addAttachmentFiles(originKey, files);
	};
	const removeImage = (index: number) => setAttachments(draftKey, (bucket) => ({ ...bucket, images: bucket.images.filter((_, i) => i !== index) }));
	const removeFile = (index: number) => setAttachments(draftKey, (bucket) => ({ ...bucket, files: bucket.files.filter((_, i) => i !== index) }));
	return { ...attachmentState, removeImage, removeFile, addFiles };
}

export type Attachments = ReturnType<typeof useAttachments>;

export function DropZone({ attachments, children, className }: { attachments: Attachments; children: React.ReactNode; className?: string }) {
	const { t } = useTranslation("chat");
	const [over, setOver] = useState(false);
	const depth = useRef(0);
	const isFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
	return (
		<div
			className={cn("relative", className)}
			onDragEnter={(e) => {
				if (!isFiles(e)) return;
				e.preventDefault();
				depth.current++;
				setOver(true);
			}}
			onDragOver={(e) => {
				if (isFiles(e)) e.preventDefault();
			}}
			onDragLeave={() => {
				depth.current = Math.max(0, depth.current - 1);
				if (!depth.current) setOver(false);
			}}
			onDrop={(e) => {
				if (!isFiles(e)) return;
				e.preventDefault();
				depth.current = 0;
				setOver(false);
				attachments.addFiles(Array.from(e.dataTransfer.files));
			}}
		>
			{children}
			{over && (
				<div className="pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/60 bg-background/80 text-sm text-primary">
					<FileUp className="h-8 w-8" />
					{t("composer.dropHint")}
				</div>
			)}
		</div>
	);
}

export function Composer({ attachments, compact }: { attachments: Attachments; compact?: boolean }) {
	const { t } = useTranslation("chat");
	const { draftKey, draft, setDraft, takeAttachments, releaseAttachments, restoreAttachments, dictate, send, sending, thread, abort, updatingModel } = useChat();
	const modelPicker = useChatModelState();
	const ref = useRef<HTMLTextAreaElement>(null);
	const fileRef = useRef<HTMLInputElement>(null);
	const [stopping, setStopping] = useState(false);
	const running = !!thread?.running;
	const { images, files, removeImage, removeFile, uploading } = attachments;
	const mic = useMic(thread?.id, dictate);
	const hasMessage = !!draft.trim() || images.length > 0 || files.length > 0;
	// With an empty draft, Send is the microphone (docs/voice.md §1). A waiting question is answered with a tap, never by voice.
	const showMic = mic.available && (mic.active || (!hasMessage && !sending && !uploading));

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, compact ? 160 : 240)}px`;
	}, [draft, compact]);

	// "Ask about this" fills the composer: put the cursor at the end.
	useEffect(() => {
		const el = ref.current;
		if (el && draft && document.activeElement !== el && window.matchMedia("(pointer: fine)").matches) {
			el.focus();
			el.setSelectionRange(draft.length, draft.length);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [draft.length > 0]);

	useEffect(() => {
		if (!running) setStopping(false);
	}, [running]);

	const submit = async () => {
		if (!hasMessage || uploading || sending || updatingModel) return;
		const originKey = draftKey;
		const pending = takeAttachments(originKey);
		if (!pending) return;
		const { images: imgs, files: attachedFiles } = pending;
		let threadId: string | undefined;
		try {
			const res = await send(draft, imgs, attachedFiles);
			threadId = res.threadId;
			if (!res.ok) restoreAttachments(threadId ?? originKey, pending);
		} finally {
			releaseAttachments(originKey, pending, threadId);
		}
	};

	const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia("(pointer: fine)").matches) {
			e.preventDefault();
			void submit();
		}
	};

	const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
		const files = Array.from(e.clipboardData.files);
		if (files.length) {
			e.preventDefault();
			attachments.addFiles(files);
		}
	};

	return (
		<div className="raised min-w-0 rounded-[min(var(--radius-control),1.75rem)] p-2 pl-3 focus-within:ring-2 focus-within:ring-ring">
			{(images.length > 0 || files.length > 0 || uploading > 0) && (
				<div className="mb-2 flex min-w-0 flex-wrap items-center gap-2 px-1">
					{images.map((img, i) => (
						<div key={i} className="relative">
							<img src={"preview" in img ? img.preview : `data:${img.mimeType};base64,${img.data}`} alt={img.name} className="h-14 w-14 rounded-md object-cover" />
							<button type="button" aria-label={t("composer.removeImage")} className="absolute -right-1.5 -top-1.5 rounded-full bg-background p-0.5 ring-1 ring-border" onClick={() => removeImage(i)}>
								<X className="h-3 w-3" />
							</button>
						</div>
					))}
					{files.map((file, i) => (
						<div key={i} className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border/40 bg-background/60 px-2 py-1 text-xs">
							<FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
							<span className="min-w-0 truncate" title={file.name}>{file.name}</span>
							<span className="shrink-0 whitespace-nowrap text-muted-foreground">{formatBytes(file.size)}</span>
							<button type="button" aria-label={t("composer.removeFile")} className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground" onClick={() => removeFile(i)}>
								<X className="h-3 w-3" />
							</button>
						</div>
					))}
					{uploading > 0 && (
						<div className="flex h-14 items-center gap-2 px-2 text-xs text-muted-foreground">
							<Spinner /> {t("composer.uploading")}
						</div>
					)}
				</div>
			)}
			{mic.active ? (
				<RecordingBar mic={mic} />
			) : (
				<textarea
					ref={ref}
					rows={1}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					onKeyDown={onKey}
					onPaste={onPaste}
					aria-label={t("composer.label")}
					placeholder={running ? t("composer.placeholderRunning") : thread?.pending && thread.pending.kind !== "secret" ? t("composer.placeholderAnswer") : t("composer.placeholder")}
					className="block max-h-60 min-h-9 w-full min-w-0 resize-none bg-transparent px-1 py-2 text-sm outline-none placeholder:text-muted-foreground md:text-[0.9375rem]"
				/>
			)}
			<div className="mt-1 flex min-w-0 items-center gap-1.5">
				<Button type="button" variant="ghost" size="icon" className="h-9 w-9 shrink-0 text-muted-foreground" title={t("composer.attach")} aria-label={t("composer.attach")} onClick={() => fileRef.current?.click()}>
					<Paperclip />
				</Button>
				<input
					ref={fileRef}
					type="file"
					multiple
					hidden
					onChange={(e) => {
						const files = Array.from(e.target.files ?? []);
						e.target.value = "";
						attachments.addFiles(files);
					}}
				/>
				<div className="ml-auto flex min-w-0 items-center gap-1.5">
					{modelPicker && <ChatModelPicker key={modelPicker.activeId} state={modelPicker} />}
					{running && (
						<Button
							type="button"
							variant="secondary"
							size="icon"
							className="h-9 w-9 shrink-0"
							title={t("composer.stop")}
							aria-label={t("composer.stop")}
							disabled={stopping}
							onClick={() => {
								setStopping(true);
								void abort();
							}}
						>
							{stopping ? <Spinner /> : <Square className="fill-current" />}
						</Button>
					)}
					{showMic ? (
						<MicButton mic={mic} className="h-9 w-9 rounded-control" blocked={thread?.pending ? t("voice.answerFirst") : undefined} />
					) : (
						<Button type="button" size="icon" className="h-9 w-9 shrink-0 rounded-control" title={t("composer.send")} aria-label={t("composer.send")} disabled={sending || updatingModel || uploading > 0 || !hasMessage} onClick={() => void submit()}>
							{sending ? <Spinner /> : <Send />}
						</Button>
					)}
				</div>
			</div>
			{modelPicker?.restingNote && <div className="px-1 pt-1 text-[11px] text-warning wrap-anywhere">{modelPicker.restingNote}</div>}
		</div>
	);
}
