import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { toast } from "../components/hooks/use-toast";
import { ApiError, endpoints, useEventStream } from "./api";
import i18n from "./i18n";
import { readsAloud, speak, spokenPart, wakeSpeech } from "./speak";
import type { Ask, Card, ModelFailure, Thread, ThreadDetail, ToolCall, UiAttachmentFile, UiAttachmentImage, UiEvent, UiMessage } from "./types";
import { formatBytes, newRequestId } from "./utils";

/**
 * Chat state lives above the routes (design §7): navigating between screens never cuts off a
 * live conversation. Each thread is rebuilt from `GET /api/threads/:id`, followed live through
 * `GET /api/threads/:id/events?after=<seq>`, and rebuilt again after `run_end`.
 */

type UserItem = Extract<UiMessage, { role: "user" }> & { queued?: boolean; local?: boolean; from?: string; localId?: string };

export type ChatItem =
	| UserItem
	| { role: "assistant"; text: string; tools: ToolCall[]; cards: Card[]; startedAt?: number; workedMs?: number; error?: string; streaming?: boolean; model?: string; failure?: ModelFailure; fallback?: ModelFailure }
	| { role: "notice"; text: string; level: "info" | "error"; failure?: ModelFailure }
	| { role: "answer"; text: string };

export type ThreadState = {
	id: string;
	loaded: boolean;
	/** The conversation as the server has it: its name and kind, which the chat list may not show (a job's). */
	row?: Thread;
	items: ChatItem[];
	seq: number;
	running: boolean;
	thinking: boolean;
	pending?: Ask;
	epoch: number;
	loadError?: string;
	/** The last run whose end the stream delivered: a send that answers after it does not mark the thread running again. */
	ended?: string;
};

const empty = (id: string): ThreadState => ({ id, loaded: false, items: [], seq: 0, running: false, thinking: false, epoch: 0 });

function fromMessages(messages: UiMessage[]): ChatItem[] {
	return messages.map((m) => (m.role === "user" ? { role: "user", text: m.text, images: m.images, attachments: m.attachments, files: m.files } : { role: "assistant", text: m.text, tools: m.tools.map((t) => ({ ...t, done: true })), cards: [], workedMs: m.workedMs, error: m.error, model: m.model, failure: m.failure, fallback: m.fallback }));
}

function imageCount(item: UserItem): number {
	return item.images ?? item.attachments?.length ?? 0;
}

function sameUserMessage(a: UserItem, b: UserItem): boolean {
	return a.text === b.text && imageCount(a) === imageCount(b) && (a.files?.length ?? 0) === (b.files?.length ?? 0)
		&& (a.files ?? []).every((file, i) => {
			const other = b.files?.[i];
			return other?.name === file.name && (file.size === undefined || other.size === undefined || file.size === other.size);
		});
}

type Action =
	| { type: "loaded"; id: string; detail: ThreadDetail; reset?: boolean }
	| { type: "loadError"; id: string; error: string }
	| { type: "event"; id: string; ev: UiEvent }
	| { type: "local"; id: string; item: ChatItem }
	| { type: "dropLocal"; id: string; localId: string }
	| { type: "patch"; id: string; patch: Partial<ThreadState> }
	| { type: "started"; id: string; runId: string }
	| { type: "prune"; keep: string[] };

const MAX_CACHED_THREADS = 8;

type Store = Record<string, ThreadState>;

function lastAssistant(items: ChatItem[]): { item: Extract<ChatItem, { role: "assistant" }>; index: number } | undefined {
	const i = items.length - 1;
	const it = items[i];
	return it?.role === "assistant" ? { item: it, index: i } : undefined;
}

function withAssistant(items: ChatItem[], fn: (a: Extract<ChatItem, { role: "assistant" }>) => Extract<ChatItem, { role: "assistant" }>): ChatItem[] {
	const last = lastAssistant(items);
	if (last) {
		const copy = items.slice();
		copy[last.index] = fn(last.item);
		return copy;
	}
	return [...items, fn({ role: "assistant", text: "", tools: [], cards: [], streaming: true })];
}

export function applyEvent(s: ThreadState, ev: UiEvent): ThreadState {
	if (typeof ev.seq === "number") {
		if (ev.seq <= s.seq) return s;
		s = { ...s, seq: ev.seq };
	}
	switch (ev.type) {
		case "run_start":
			return { ...s, running: true };
		case "run_end": {
			const items = s.items.map((it) => (it.role === "assistant" && it.streaming ? { ...it, streaming: false } : it));
			const state = ev.state as string;
			const extra: ChatItem[] = state === "interrupted" ? [{ role: "notice", text: i18n.t("chat:notices.stopped"), level: "info" }] : [];
			return { ...s, running: false, thinking: false, pending: undefined, items: [...items, ...extra], ended: ev.runId as string | undefined };
		}
		case "user_message": {
			const text = String(ev.text ?? "");
			const attachments = Array.isArray(ev.attachments) ? ev.attachments.flatMap<UiAttachmentImage>((att: unknown) => {
				if (!att || typeof att !== "object" || !("url" in att) || typeof att.url !== "string") return [];
				return [{ url: att.url, id: "id" in att && typeof att.id === "string" ? att.id : undefined }];
			}) : undefined;
			const files = Array.isArray(ev.files) ? ev.files.flatMap<UiAttachmentFile>((file: unknown) => {
				if (!file || typeof file !== "object" || !("name" in file) || typeof file.name !== "string") return [];
				return [{ name: file.name, size: "size" in file && typeof file.size === "number" ? file.size : undefined }];
			}) : undefined;
			const from = typeof ev.from === "string" ? ev.from : undefined;
			const message: UserItem = { role: "user", text, from, queued: !!ev.queued, images: typeof ev.images === "number" && ev.images > 0 ? ev.images : undefined, attachments, files };
			const candidates = !from || from === "web" ? s.items.filter((it): it is UserItem => it.role === "user" && !!it.local && it.text === text) : [];
			const local = candidates.find((it) => sameUserMessage(it, message)) ?? (candidates.length === 1 ? candidates[0] : undefined);
			if (!local) return { ...s, items: [...s.items, message] };
			return {
				...s,
				items: s.items.map((it) => it === local ? {
					...message,
					attachments: local.attachments?.length === imageCount(message) ? local.attachments : attachments,
					files: local.files ?? files,
				} : it),
			};
		}
		case "assistant_start":
			return {
				...s,
				thinking: false,
				items: withAssistant(s.items, (a) => ({
					...a,
					streaming: true,
					// The answer's clock starts at the model's first reply (the server's time, as the saved conversation has it).
					startedAt: a.startedAt ?? (typeof ev.at === "number" ? ev.at : undefined),
					text: a.text && !a.text.endsWith("\n\n") ? `${a.text}\n\n` : a.text,
					model: a.model ?? (ev.model as string | undefined),
					fallback: a.fallback ?? (ev.fallback as ModelFailure | undefined),
				})),
			};
		case "text_delta":
			return { ...s, thinking: false, items: withAssistant(s.items, (a) => ({ ...a, text: a.text + String(ev.delta ?? "") })) };
		case "thinking":
			return s.thinking ? s : { ...s, thinking: true };
		case "assistant_end": {
			const failed = ev.stopReason === "error" || !!ev.error || !!ev.failure;
			return {
				...s,
				thinking: false,
				items: withAssistant(s.items, (a) => ({
					...a,
					text: a.text.replace(/\n\n$/, ""),
					workedMs: a.startedAt && typeof ev.at === "number" ? ev.at - a.startedAt : a.workedMs,
					error: failed ? ((ev.error as string | undefined) ?? a.error) : undefined,
					failure: failed ? ((ev.failure as ModelFailure | undefined) ?? a.failure) : undefined,
				})),
			};
		}
		case "tool_start": {
			const tool: ToolCall = { id: String(ev.id), name: String(ev.name), label: String(ev.label ?? ev.name), ran: typeof ev.ran === "string" ? ev.ran : undefined, done: false };
			return { ...s, thinking: false, items: withAssistant(s.items, (a) => ({ ...a, tools: [...a.tools, tool] })) };
		}
		case "tool_end":
			return {
				...s,
				items: withAssistant(s.items, (a) => {
					const found = a.tools.some((t) => t.id === ev.id);
					const end = { isError: !!ev.isError, summary: ev.summary as string | undefined, done: true };
					const card = ev.card as Card | undefined;
					const tools = found
						? a.tools.map((t) => (t.id === ev.id ? { ...t, ...end, card: card ?? t.card } : t))
						: [...a.tools, { id: String(ev.id), name: String(ev.name), label: String(ev.name), ...end, card }];
					return { ...a, tools };
				}),
			};
		case "card": {
			const card = ev.card as Card;
			// A card shown by a running tool belongs to it (its tool_end repeats the card).
			return {
				...s,
				items: withAssistant(s.items, (a) => {
					const running = [...a.tools].reverse().find((t) => !t.done);
					if (running) return { ...a, tools: a.tools.map((t) => (t === running ? { ...t, card } : t)) };
					return { ...a, cards: [...a.cards, card] };
				}),
			};
		}
		case "ask": {
			const { id, question, kind, options, secret_key } = ev as unknown as Ask;
			return { ...s, thinking: false, pending: { id, question, kind, options, secret_key } };
		}
		case "ask_answered":
			return {
				...s,
				pending: s.pending?.id === ev.id ? undefined : s.pending,
				items: typeof ev.text === "string" && ev.text ? [...s.items, { role: "answer", text: ev.text }] : s.items,
			};
		case "notice": {
			const last = lastAssistant(s.items);
			const emptyAssistant = last && !last.item.text && !last.item.tools.length && !last.item.cards.length && !last.item.error && !last.item.failure && !last.item.fallback;
			const base = emptyAssistant ? s.items.slice(0, -1) : s.items;
			return { ...s, thinking: false, items: [...base, { role: "notice", text: String(ev.text ?? ""), level: "info" }] };
		}
		case "error":
			return { ...s, items: [...s.items, { role: "notice", text: String(ev.message ?? i18n.t("chat:notices.failed")), level: "error", failure: ev.failure as ModelFailure | undefined }] };
		default:
			return s;
	}
}

function reducer(store: Store, a: Action): Store {
	if (a.type === "prune") {
		const keep = new Set(a.keep);
		let changed = false;
		const next: Store = {};
		for (const [id, st] of Object.entries(store)) {
			if (keep.has(id) || st.running || st.pending) next[id] = st;
			else changed = true;
		}
		return changed ? next : store;
	}
	const cur = store[a.id] ?? empty(a.id);
	switch (a.type) {
		case "loaded": {
			const items = fromMessages(a.detail.messages);
			const saved = new Map<string, UserItem[]>();
			for (const item of items) {
				if (item.role !== "user") continue;
				const matches = saved.get(item.text);
				if (matches) matches.push(item);
				else saved.set(item.text, [item]);
			}
			const currentUsers = cur.items.filter((i) => i.role === "user");
			const known = new Set<UserItem>();
			// Match confirmed turns first so they cannot hide a new optimistic turn with the same content.
			for (const user of [...currentUsers.filter((i) => !i.local), ...currentUsers.filter((i) => i.local)]) {
				const matches = saved.get(user.text);
				if (!matches) continue;
				const index = matches.findIndex((i) => sameUserMessage(i, user));
				if (index < 0) continue;
				matches.splice(index, 1);
				known.add(user);
			}
			// The latest turn as seen live: if the saved conversation lacks it (a run that failed
			// before anything was saved), keep it; otherwise keep only its error lines.
			const lastUser = a.reset ? undefined : currentUsers.at(-1);
			const after = lastUser ? cur.items.slice(cur.items.lastIndexOf(lastUser)) : [];
			const turnSaved = lastUser && known.has(lastUser);
			const tail = turnSaved ? after.filter((i) => i.role === "notice" && i.level === "error") : after.map((i) => (i.role === "assistant" ? { ...i, streaming: false } : i));
			// Keep messages typed here that the saved conversation does not have yet.
			const unsent = currentUsers.filter((i) => i.local && !known.has(i) && !tail.includes(i));
			const seq = a.reset ? a.detail.seq : Math.max(cur.seq, a.detail.seq);
			// A history response can arrive after a newer model selection has already been saved.
			const row = !a.reset && cur.row && cur.row.updated_at > a.detail.thread.updated_at ? cur.row : a.detail.thread;
			return {
				...store,
				[a.id]: { ...cur, loaded: true, loadError: undefined, row, items: [...items, ...unsent, ...tail], seq, running: a.detail.running, pending: a.detail.pending, thinking: false, epoch: a.reset ? cur.epoch + 1 : cur.epoch },
			};
		}
		case "loadError":
			return { ...store, [a.id]: { ...cur, loadError: a.error } };
		case "event":
			return { ...store, [a.id]: applyEvent(cur, a.ev) };
		case "local":
			return { ...store, [a.id]: { ...cur, items: [...cur.items, a.item] } };
		case "dropLocal":
			return { ...store, [a.id]: { ...cur, items: cur.items.filter((i) => i.role !== "user" || !i.local || i.localId !== a.localId) } };
		case "patch":
			return { ...store, [a.id]: { ...cur, ...a.patch } };
		// The send answered; a run that failed at once may already have ended on the stream.
		case "started":
			return cur.ended === a.runId ? store : { ...store, [a.id]: { ...cur, running: true } };
	}
}

export type ImageAttachment = { name: string; mimeType: string } & (
	| { preview: string; attachmentId: string; sha256?: string }
	| { data: string }
);
export type FileAttachment = { path: string; name: string; size: number; mimeType?: string };

type DraftAttachments = { images: ImageAttachment[]; files: FileAttachment[] };
type AttachmentBucket = DraftAttachments & { uploading: number };
type AttachmentCounts = { images: number; files: number };
type SendResult = { ok: boolean; threadId?: string };

const EMPTY_ATTACHMENTS: AttachmentBucket = { images: [], files: [], uploading: 0 };
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_IMAGES = 4;
const MAX_FILES = 10;

function readPreview(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}

type ChatApi = {
	activeId: string | null;
	setActive: (id: string | null) => void;
	thread: ThreadState | undefined;
	modelSpec: string | undefined;
	setModelSpec: (modelSpec: string | null) => Promise<void>;
	updatingModel: boolean;
	draftKey: string;
	draft: string;
	setDraft: (s: string | ((prev: string) => string)) => void;
	attachmentState: AttachmentBucket;
	setAttachments: (key: string, update: (bucket: AttachmentBucket) => AttachmentBucket) => void;
	addAttachmentFiles: (originKey: string, files: File[]) => void;
	takeAttachments: (originKey: string) => DraftAttachments | undefined;
	releaseAttachments: (originKey: string, attachments: DraftAttachments, threadId?: string) => void;
	restoreAttachments: (key: string, attachments: DraftAttachments) => void;
	/** Words heard from the microphone: they go after the draft, to be checked and sent; the answer is then read aloud. */
	dictate: (text: string) => void;
	send: (text: string, images?: ImageAttachment[], files?: FileAttachment[]) => Promise<SendResult>;
	/** A card action already ran an operation: tell the agent what the owner did. */
	note: (threadId: string, text: string) => Promise<void>;
	answer: (value: string) => Promise<boolean>;
	abort: () => Promise<void>;
	newChat: () => void;
	/** Open the chat with an item described in the composer ("ask about this"). */
	askAbout: (text: string) => void;
	dockOpen: boolean;
	setDockOpen: (open: boolean) => void;
	/** Set by the shell: how to show the chat (dock on desktop, the Chat screen on a phone). */
	registerOpener: (fn: () => void) => void;
	sending: boolean;
	/** Read the open conversation again from the server (after it was continued from a job). */
	reload: (id: string) => Promise<void>;
};

const ChatContext = createContext<ChatApi | null>(null);

export function useChat(): ChatApi {
	const c = useContext(ChatContext);
	if (!c) throw new Error("useChat outside ChatProvider");
	return c;
}

export function ChatProvider({ children }: { children: ReactNode }) {
	const qc = useQueryClient();
	const [store, dispatch] = useReducer(reducer, {});
	const [activeId, setActiveId] = useState<string | null>(null);
	const [newModelSpec, setNewModelSpec] = useState<string | undefined>(undefined);
	const newModelSpecRef = useRef(newModelSpec);
	const [pendingModelSpecs, setPendingModelSpecs] = useState<Record<string, string | null>>({});
	const desiredModelSpec = useRef(new Map<string, string | null>());
	const modelPatchLoops = useRef(new Map<string, Promise<void>>());
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const [buckets, setBuckets] = useState(() => new Map<string, AttachmentBucket>());
	const currentBuckets = useRef(buckets);
	const pendingCounts = useRef(new Map<string, AttachmentCounts>());
	const uploadQueues = useRef(new Map<string, Promise<void>>());
	const [dockOpen, setDockOpen] = useState(false);
	const [sending, setSending] = useState(false);
	const sendingRef = useRef(false);
	const storeRef = useRef(store);
	storeRef.current = store;
	const activeRef = useRef(activeId);
	const threadOrder = useRef<string[]>([]);
	const skipLoad = useRef(new Set<string>());
	const opener = useRef<() => void>(() => setDockOpen(true));
	/** Drafts that hold words from the microphone, and threads whose answer is read aloud: on this device only (docs/voice.md §6.2). */
	const dictated = useRef(new Set<string>());
	const spoken = useRef(new Set<string>());
	const silentLanguages = useRef(new Set<string>());

	const load = useCallback(async (id: string, reset = false) => {
		try {
			const detail = await endpoints.thread(id);
			// A lower number than we saw means the server restarted and numbers events afresh.
			dispatch({ type: "loaded", id, detail, reset: reset || detail.seq < (storeRef.current[id]?.seq ?? 0) });
		} catch (e) {
			dispatch({ type: "loadError", id, error: e instanceof Error ? e.message : String(e) });
		}
	}, []);

	useEffect(() => {
		if (!activeId) return;
		threadOrder.current = [activeId, ...threadOrder.current.filter((id) => id !== activeId)];
		const keep = new Set(threadOrder.current.slice(0, MAX_CACHED_THREADS));
		keep.add(activeId);
		for (const [k, v] of Object.entries(drafts)) if (v) keep.add(k);
		for (const [k, b] of buckets) if (b.images.length || b.files.length || b.uploading) keep.add(k);
		dispatch({ type: "prune", keep: [...keep] });
		if (skipLoad.current.has(activeId)) {
			skipLoad.current.delete(activeId);
			return;
		}
		void load(activeId);
	}, [activeId, load]);

	const thread = activeId ? store[activeId] : undefined;
	const modelSpec = activeId
		? (Object.hasOwn(pendingModelSpecs, activeId)
			? (pendingModelSpecs[activeId] ?? undefined)
			: (thread?.row?.model_spec ?? undefined))
		: newModelSpec;
	const updatingModel = Boolean(activeId && Object.hasOwn(pendingModelSpecs, activeId));
	const opens = useRef(0);

	useEventStream({
		enabled: !!activeId && !!thread?.loaded,
		key: `${activeId}:${thread?.epoch ?? 0}`,
		event: "ui",
		url: () => {
			const id = activeRef.current;
			if (!id) return null;
			return `/api/threads/${encodeURIComponent(id)}/events?after=${storeRef.current[id]?.seq ?? 0}`;
		},
		onOpen: () => {
			const id = activeRef.current;
			if (!id) return;
			if (opens.current++ === 0) return;
			// A reconnect: if the server restarted, its numbering began again; rebuild from scratch.
			void endpoints
				.thread(id)
				.then((detail) => {
					if (detail.seq < (storeRef.current[id]?.seq ?? 0)) dispatch({ type: "loaded", id, detail, reset: true });
				})
				.catch(() => undefined);
		},
		onSnapshotRequired: () => {
			const id = activeRef.current;
			if (!id) return;
			void endpoints
				.thread(id)
				.then((detail) => {
					dispatch({ type: "loaded", id, detail, reset: true });
				})
				.catch((e) => {
					dispatch({ type: "loadError", id, error: e instanceof Error ? e.message : String(e) });
				});
		},
		onMessage: (ev: UiEvent) => {
			const id = activeRef.current;
			if (!id || (ev.threadId && ev.threadId !== id)) return;
			if (spoken.current.has(id)) {
				const say = (text: string) => {
					if (!text || !readsAloud()) return;
					const missing = speak(text, i18n.language).missing;
					if (missing && !silentLanguages.current.has(missing)) {
						silentLanguages.current.add(missing);
						toast({ title: i18n.t("chat:voice.noVoice", { language: missing }) });
					}
				};
				if (ev.type === "ask" && ev.kind !== "secret") say(spokenPart(String(ev.question ?? "")));
				if (ev.type === "run_end") {
					spoken.current.delete(id);
					const last = [...(storeRef.current[id]?.items ?? [])].reverse().find((i) => i.role === "assistant");
					if (ev.state !== "interrupted" && last?.role === "assistant") say(spokenPart(last.text));
				}
			}
			dispatch({ type: "event", id, ev });
			if (ev.type === "run_end") {
				void load(id);
				qc.invalidateQueries({ queryKey: ["threads"] });
				qc.invalidateQueries({ queryKey: ["downloads"] });
			}
			if (ev.type === "run_start") qc.invalidateQueries({ queryKey: ["threads"] });
		},
	});

	useEffect(() => {
		opens.current = 0;
	}, [activeId]);

	const draftKey = activeId ?? "new";
	const draft = drafts[draftKey] ?? "";
	const attachmentState = buckets.get(draftKey) ?? EMPTY_ATTACHMENTS;
	const setDraft = useCallback(
		(v: string | ((prev: string) => string)) => setDrafts((d) => ({ ...d, [draftKey]: typeof v === "function" ? v(d[draftKey] ?? "") : v })),
		[draftKey],
	);

	const setAttachments = useCallback((key: string, update: (bucket: AttachmentBucket) => AttachmentBucket) => {
		const prev = currentBuckets.current.get(key) ?? EMPTY_ATTACHMENTS;
		const next = update(prev);
		if (prev === next) return;
		const updated = new Map(currentBuckets.current);
		if (next.images.length || next.files.length || next.uploading) updated.set(key, next);
		else updated.delete(key);
		currentBuckets.current = updated;
		setBuckets(updated);
	}, []);

	const adjustPending = useCallback((key: string, attachments: DraftAttachments, direction: 1 | -1) => {
		const prev = pendingCounts.current.get(key);
		const images = Math.max(0, (prev?.images ?? 0) + direction * attachments.images.length);
		const files = Math.max(0, (prev?.files ?? 0) + direction * attachments.files.length);
		if (images || files) pendingCounts.current.set(key, { images, files });
		else pendingCounts.current.delete(key);
	}, []);

	const takeAttachments = useCallback((originKey: string): DraftAttachments | undefined => {
		if (originKey !== (activeRef.current ?? "new") || sendingRef.current || modelPatchLoops.current.has(originKey)) return;
		const { images, files, uploading } = currentBuckets.current.get(originKey) ?? EMPTY_ATTACHMENTS;
		if (uploading) return;
		const attachments = { images, files };
		adjustPending(originKey, attachments, 1);
		if (images.length || files.length) setAttachments(originKey, () => EMPTY_ATTACHMENTS);
		return attachments;
	}, [adjustPending, setAttachments]);

	const releaseAttachments = useCallback((originKey: string, attachments: DraftAttachments, threadId?: string) => {
		adjustPending(threadId ?? originKey, attachments, -1);
	}, [adjustPending]);

	const restoreAttachments = useCallback((key: string, { images, files }: DraftAttachments) => {
		if (!images.length && !files.length) return;
		setAttachments(key, (bucket) => ({ ...bucket, images: [...images, ...bucket.images], files: [...files, ...bucket.files] }));
	}, [setAttachments]);

	const addAttachmentFiles = useCallback((originKey: string, files: File[]) => {
		if (!files.length) return;
		setAttachments(originKey, (bucket) => ({ ...bucket, uploading: bucket.uploading + 1 }));
		const queue = (uploadQueues.current.get(originKey) ?? Promise.resolve()).then(async () => {
			const warned = new Set<string>();
			const atLimit = (kind: keyof AttachmentCounts, limit: number, key: "tooManyImages" | "tooManyFiles") => {
				const bucket = currentBuckets.current.get(originKey) ?? EMPTY_ATTACHMENTS;
				const pending = pendingCounts.current.get(originKey)?.[kind] ?? 0;
				if (bucket[kind].length + pending < limit) return false;
				if (!warned.has(key)) {
					warned.add(key);
					toast({ title: i18n.t(`chat:composer.${key}`, { limit }), variant: "destructive" });
				}
				return true;
			};
			const atImageLimit = () => atLimit("images", MAX_IMAGES, "tooManyImages");
			const atFileLimit = () => atLimit("files", MAX_FILES, "tooManyFiles");
			for (const file of files) {
				const isImage = file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(file.name);
				const name = file.name || i18n.t("chat:composer.pastedImage");
				if (isImage ? atImageLimit() : atFileLimit()) continue;
				if (isImage && file.size > MAX_IMAGE) {
					toast({ title: i18n.t("chat:composer.imageTooLarge"), description: i18n.t("chat:composer.imageTooLargeDetail", { name, size: formatBytes(file.size), limit: formatBytes(MAX_IMAGE) }), variant: "destructive" });
					continue;
				}
				try {
					const up = await endpoints.upload(file);
					if (up.attachmentId) {
						const { attachmentId, sha256, type: mimeType } = up;
						const preview = await readPreview(new Blob([file], { type: mimeType }));
						if (atImageLimit()) continue;
						setAttachments(originKey, (bucket) => ({ ...bucket, images: [...bucket.images, { attachmentId, sha256, mimeType, name, preview }] }));
					} else if (isImage) {
						toast({ title: i18n.t("chat:composer.uploadFailed", { name }), variant: "destructive" });
					} else if (!atFileLimit()) {
						setAttachments(originKey, (bucket) => ({ ...bucket, files: [...bucket.files, { path: up.path, name: up.name, size: up.size, mimeType: up.type }] }));
					}
				} catch (e) {
					toast({ title: i18n.t("chat:composer.uploadFailed", { name }), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
				}
			}
		}).finally(() => {
			if (uploadQueues.current.get(originKey) === queue) uploadQueues.current.delete(originKey);
			setAttachments(originKey, (bucket) => ({ ...bucket, uploading: bucket.uploading - 1 }));
		});
		uploadQueues.current.set(originKey, queue);
	}, [setAttachments]);

	// A draft emptied by hand is no longer dictated.
	useEffect(() => {
		if (!draft.trim()) dictated.current.delete(draftKey);
	}, [draft, draftKey]);

	const dictate = useCallback(
		(text: string) => {
			dictated.current.add(draftKey);
			setDrafts((d) => {
				const prev = d[draftKey]?.trimEnd() ?? "";
				return { ...d, [draftKey]: prev ? `${prev} ${text}` : text };
			});
		},
		[draftKey],
	);

	const setActive = useCallback((id: string | null) => {
		activeRef.current = id;
		setActiveId(id);
	}, []);

	const setModelSpec = useCallback(async (spec: string | null) => {
		const id = activeRef.current;
		const normalized = spec || null;
		if (!id) {
			newModelSpecRef.current = normalized ?? undefined;
			setNewModelSpec(newModelSpecRef.current);
			return;
		}
		desiredModelSpec.current.set(id, normalized);
		setPendingModelSpecs((prev) => (Object.hasOwn(prev, id) && prev[id] === normalized ? prev : { ...prev, [id]: normalized }));
		const existing = modelPatchLoops.current.get(id);
		if (existing) return existing;
		let loop!: Promise<void>;
		loop = (async () => {
			let changed = false;
			try {
				while (desiredModelSpec.current.has(id)) {
					const nextSpec = desiredModelSpec.current.get(id)!;
					try {
						const updated = await endpoints.patchThread(id, { model_spec: nextSpec });
						dispatch({ type: "patch", id, patch: { row: updated } });
						changed = true;
						if (desiredModelSpec.current.get(id) === nextSpec) {
							desiredModelSpec.current.delete(id);
							break;
						}
					} catch (e) {
						if (desiredModelSpec.current.get(id) === nextSpec) {
							toast({ title: i18n.t("chat:notices.modelChangeFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
							desiredModelSpec.current.delete(id);
							break;
						}
					}
				}
			} finally {
				if (modelPatchLoops.current.get(id) === loop) modelPatchLoops.current.delete(id);
				setPendingModelSpecs((prev) => {
					if (!Object.hasOwn(prev, id)) return prev;
					const next = { ...prev };
					delete next[id];
					return next;
				});
				if (changed) void qc.invalidateQueries({ queryKey: ["threads"] });
			}
		})();
		modelPatchLoops.current.set(id, loop);
		return loop;
	}, [qc]);

	const ensureThread = useCallback(async (): Promise<string> => {
		const cur = activeRef.current;
		if (cur) return cur;
		const t = await endpoints.createThread(undefined, newModelSpecRef.current);
		newModelSpecRef.current = undefined;
		setNewModelSpec(undefined);
		dispatch({ type: "loaded", id: t.id, detail: { thread: t, messages: [], seq: 0, running: false } });
		if (activeRef.current === null) {
			skipLoad.current.add(t.id);
			setActive(t.id);
		}
		qc.invalidateQueries({ queryKey: ["threads"] });
		return t.id;
	}, [qc, setActive]);

	const send = useCallback(
		async (text: string, images: ImageAttachment[] = [], files: FileAttachment[] = []): Promise<SendResult> => {
			const keyBefore = activeRef.current ?? "new";
			let targetId: string | undefined;
			const body = text.trim();
			if (sendingRef.current || modelPatchLoops.current.has(keyBefore) || (!body && !images.length && !files.length)) return { ok: false };
			const pending = storeRef.current[keyBefore]?.pending;
			// Words from the microphone never answer a question, even after a look (docs/voice.md §6.3).
			if (pending && dictated.current.has(keyBefore)) {
				toast({ title: i18n.t("chat:voice.answerFirst"), variant: "destructive" });
				return { ok: false };
			}
			sendingRef.current = true;
			setSending(true);
			const fromVoice = dictated.current.delete(keyBefore);
			const localId = newRequestId();
			let queuedSpeech = false;
			setDrafts((d) => (d[keyBefore] ?? "") === text ? { ...d, [keyBefore]: "" } : d);
			try {
				if (fromVoice) wakeSpeech(); // this tap is the touch iPhone needs before the answer can be read
				targetId = await ensureThread();
				if (targetId !== keyBefore) {
					adjustPending(keyBefore, { images, files }, -1);
					adjustPending(targetId, { images, files }, 1);
				}
				if (fromVoice && !spoken.current.has(targetId)) {
					spoken.current.add(targetId);
					queuedSpeech = true;
				}
				const attachments = images.length ? images.map((img) => ({ url: "preview" in img ? img.preview : `data:${img.mimeType};base64,${img.data}` })) : undefined;
				const attachedFiles = files.length ? files.map(({ name, size }) => ({ name, size })) : undefined;
				dispatch({ type: "local", id: targetId, item: { role: "user", text: body, images: images.length || undefined, attachments, files: attachedFiles, local: true, localId } });
				const r = await endpoints.sendMessage(targetId, body, images, files);
				if (r.runId) dispatch({ type: "started", id: targetId, runId: r.runId });
				qc.invalidateQueries({ queryKey: ["threads"] });
				return { ok: true, threadId: targetId };
			} catch (e) {
				// The server refuses too: it knows which words it heard, and a question can open while this is on its way.
				if (e instanceof ApiError && e.code === "question_waiting") toast({ title: i18n.t("chat:voice.answerFirst"), variant: "destructive" });
				else toast({ title: i18n.t("chat:notices.messageNotSent"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
				const restoreKey = targetId ?? keyBefore;
				if (targetId) {
					dispatch({ type: "dropLocal", id: targetId, localId });
					if (queuedSpeech) spoken.current.delete(targetId);
				}
				if (fromVoice) dictated.current.add(restoreKey);
				if (text) setDrafts((d) => ({ ...d, [restoreKey]: d[restoreKey] ? `${text}\n\n${d[restoreKey]}` : text }));
				return { ok: false, threadId: targetId };
			} finally {
				sendingRef.current = false;
				setSending(false);
			}
		},
		[adjustPending, ensureThread, qc],
	);

	const note = useCallback(
		async (threadId: string, text: string) => {
			if (threadId === activeRef.current) dispatch({ type: "local", id: threadId, item: { role: "user", text, local: true } });
			try {
				await endpoints.sendMessage(threadId, text);
			} catch (e) {
				toast({ title: i18n.t("chat:notices.noteFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
			}
		},
		[],
	);

	const answer = useCallback(async (value: string) => {
		const id = activeRef.current;
		const q = id ? storeRef.current[id]?.pending : undefined;
		if (!id || !q) return false;
		try {
			await endpoints.answer(id, q.id, value);
			dispatch({ type: "patch", id, patch: { pending: undefined } });
			return true;
		} catch (e) {
			if (e instanceof ApiError && e.status === 409) dispatch({ type: "patch", id, patch: { pending: undefined } });
			toast({ title: i18n.t("chat:notices.answerFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
			return false;
		}
	}, []);

	const abort = useCallback(async () => {
		const id = activeRef.current;
		if (!id) return;
		try {
			await endpoints.abort(id);
		} catch (e) {
			toast({ title: i18n.t("chat:notices.stopFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		}
	}, []);

	const newChat = useCallback(() => setActive(null), [setActive]);

	const askAbout = useCallback((text: string) => {
		const key = activeRef.current ?? "new";
		setDrafts((d) => {
			const prev = d[key]?.trim();
			return { ...d, [key]: prev ? `${prev}\n\n${text}` : text };
		});
		opener.current();
	}, []);

	const registerOpener = useCallback((fn: () => void) => {
		opener.current = fn;
	}, []);

	const value = useMemo<ChatApi>(
		() => ({ activeId, setActive, thread, modelSpec, setModelSpec, updatingModel, draftKey, draft, setDraft, attachmentState, setAttachments, addAttachmentFiles, takeAttachments, releaseAttachments, restoreAttachments, dictate, send, note, answer, abort, newChat, askAbout, dockOpen, setDockOpen, registerOpener, sending, reload: load }),
		[activeId, setActive, thread, modelSpec, setModelSpec, updatingModel, draftKey, draft, setDraft, attachmentState, setAttachments, addAttachmentFiles, takeAttachments, releaseAttachments, restoreAttachments, dictate, send, note, answer, abort, newChat, askAbout, dockOpen, registerOpener, sending, load],
	);
	return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}
