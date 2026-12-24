import {
	ArrowLeft,
	ArrowRight,
	ClipboardCopy,
	ClipboardPaste,
	ExternalLink,
	Globe,
	Keyboard,
	Lock,
	Maximize2,
	Minimize2,
	Monitor,
	Plus,
	RefreshCw,
	Smartphone,
	Square,
	X,
} from "lucide-react";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type CompositionEvent,
	type FormEvent,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { cn } from "../../lib/utils";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export type SafeTabSummary = {
	id: string;
	url: string;
	title?: string;
	owner?: string;
	openerTabId?: string;
	isPopup?: boolean;
	loading?: boolean;
};

export type BrowserViewportInfo = {
	width: number;
	height: number;
	mode: "desktop" | "mobile" | "auto";
	locked: boolean;
};

export type BrowserStreamMeta = {
	type: "meta";
	tabId: string;
	tabs: SafeTabSummary[];
	url: string;
	title: string;
	loading: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
	viewport: BrowserViewportInfo;
	handoffId?: string;
	openerTabId?: string;
	isPopup?: boolean;
	redacted?: boolean;
	hasControl?: boolean;
	controllerHint?: string;
};

export type BrowserViewportProps = {
	/** Root tab ID to open; viewer focus follows popups/tab switches locally. */
	tabId: string;
	/** Optional initial transport mode (defaults to "auto": WS with SSE+POST fallback). */
	transport?: "auto" | "ws" | "sse";
	/** Hide tab strip when embedded inside a single-flow modal without multi-tab browsing. */
	showTabs?: boolean;
	/** Show optional fullscreen toggle button. */
	fullscreen?: boolean;
	onToggleFullscreen?: () => void;
	/** Optional link to open the active page in the full /browser screen. */
	openInBrowserHref?: string;
	/** Called when the active root tab (or focused tab with no opener) closes. */
	onClosed?: (tabId: string) => void;
	/** Called whenever server metadata updates. */
	onMeta?: (meta: BrowserStreamMeta) => void;
	/** Called when the user switches the focused tab inside this viewer. */
	onActiveTabChange?: (tabId: string) => void;
	/** Optional extra CSS class for the outer container. */
	className?: string;
	/** Constrain viewport height (CSS length, e.g. "calc(100dvh - 15rem)"). */
	maxViewportHeight?: string;
};

type DecodedFrame = {
	blob: Blob;
	width: number;
	height: number;
	frameSeq: number;
};

type MouseButton = "left" | "middle" | "right";

const WS_CONNECT_TIMEOUT_MS = 2500;
const RECONNECT_MAX_MS = 15_000;
const HEADER_BYTES = 10;
const MSG_TYPE_FRAME = 0x01;
const FORMAT_JPEG = 1;
const FORMAT_PNG = 2;

const SPECIAL_KEYS = new Set([
	"Enter",
	"Tab",
	"Backspace",
	"Delete",
	"Escape",
	"ArrowUp",
	"ArrowDown",
	"ArrowLeft",
	"ArrowRight",
	"Home",
	"End",
	"PageUp",
	"PageDown",
	"Insert",
]);

const SHORTCUT_KEYS = new Set(["a", "c", "v", "x", "z", "y"]);

function makeViewerId(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}
	return `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function buttonOf(button: number): MouseButton {
	if (button === 1) return "middle";
	if (button === 2) return "right";
	return "left";
}

function modifiersOf(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): string[] {
	const mods: string[] = [];
	if (e.ctrlKey || e.metaKey) mods.push("Control");
	if (e.altKey) mods.push("Alt");
	if (e.shiftKey) mods.push("Shift");
	return mods;
}

/** Strict 10-byte little-endian frame header decoder (docs/browser.md §6.1). */
export function decodeBinaryFrame(buf: ArrayBuffer, lastSeq: number): DecodedFrame | null {
	if (buf.byteLength <= HEADER_BYTES) return null;
	const view = new DataView(buf);
	const msgType = view.getUint8(0);
	const format = view.getUint8(1);
	const width = view.getUint16(2, true);
	const height = view.getUint16(4, true);
	const frameSeq = view.getUint32(6, true);
	if (msgType !== MSG_TYPE_FRAME) return null;
	if (format !== FORMAT_JPEG && format !== FORMAT_PNG) return null;
	if (width <= 0 || height <= 0) return null;
	if (frameSeq <= lastSeq) return null;
	const mime = format === FORMAT_JPEG ? "image/jpeg" : "image/png";
	return {
		blob: new Blob([buf.slice(HEADER_BYTES)], { type: mime }),
		width,
		height,
		frameSeq,
	};
}

function base64ToBlob(b64: string, format: "jpeg" | "png" = "jpeg"): Blob {
	const raw = atob(b64);
	const bytes = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
	return new Blob([bytes], { type: format === "png" ? "image/png" : "image/jpeg" });
}

/** Compute the rendered rectangle inside an object-contain canvas (excluding letterbox margins). */
function contentRect(canvasWidth: number, canvasHeight: number, viewWidth: number, viewHeight: number) {
	if (canvasWidth <= 0 || canvasHeight <= 0 || viewWidth <= 0 || viewHeight <= 0) {
		return { left: 0, top: 0, width: 0, height: 0 };
	}
	const scale = Math.min(canvasWidth / viewWidth, canvasHeight / viewHeight);
	const width = viewWidth * scale;
	const height = viewHeight * scale;
	return {
		left: (canvasWidth - width) / 2,
		top: (canvasHeight - height) / 2,
		width,
		height,
	};
}

function wsUrlForTab(tabId: string, viewerId: string, connGen: number): string {
	const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
	const qs = new URLSearchParams({ viewerId, connGen: String(connGen) });
	return `${proto}//${window.location.host}/api/browser/tabs/${encodeURIComponent(tabId)}/ws?${qs.toString()}`;
}

async function postJson(url: string, body: Record<string, unknown>, signal?: AbortSignal) {
	const res = await fetch(url, {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal,
	});
	if (!res.ok) {
		const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } | string };
		const msg = typeof data.error === "string" ? data.error : data.error?.message || `HTTP ${res.status}`;
		throw new Error(msg);
	}
	return res.json().catch(() => ({}));
}

/**
 * Reusable live browser viewport (docs/browser.md §6):
 * - Multiplexed binary WebSocket frames with strict 10-byte LE header validation
 * - Single-concurrency createImageBitmap + Canvas rendering (zero per-frame React re-renders)
 * - Automatic fallback to SSE + ordered HTTP POST when WS is blocked
 * - Exact letterbox-free coordinates, mouse hover/drag/right-click/dblclick, coalesced wheel
 * - Popup tree auto-follow/return, Ctrl/Cmd shortcut mapping, paste popover fallback, CJK IME dedup
 */
export function BrowserViewport({
	tabId,
	transport = "auto",
	showTabs = true,
	fullscreen = false,
	onToggleFullscreen,
	openInBrowserHref,
	onClosed,
	onMeta,
	onActiveTabChange,
	className,
	maxViewportHeight = "calc(100dvh - 15rem)",
}: BrowserViewportProps) {
	const { t } = useTranslation(["activity", "common"]);
	const [activeTabId, setActiveTabId] = useState(tabId);
	const [meta, setMeta] = useState<BrowserStreamMeta>();
	const [status, setStatus] = useState<"connecting" | "live" | "closed">("connecting");
	const [modeLabel, setModeLabel] = useState<"ws" | "sse" | null>(null);
	const [hasFrame, setHasFrame] = useState(false);
	const [streamError, setStreamError] = useState<string>();
	const [urlDraft, setUrlDraft] = useState("");
	const [pasteOpen, setPasteOpen] = useState(false);
	const [pasteText, setPasteText] = useState("");
	const [textBarOpen, setTextBarOpen] = useState(false);
	const [textDraft, setTextDraft] = useState("");
	const [zoomed, setZoomed] = useState(false);

	const canvasRef = useRef<HTMLCanvasElement>(null);
	const imeRef = useRef<HTMLTextAreaElement>(null);
	const editingUrlRef = useRef(false);
	const viewerIdRef = useRef<string>(makeViewerId());
	const connGenRef = useRef(0);
	const inputSeqRef = useRef(0);
	const transportRef = useRef<{
		kind: "ws" | "sse" | null;
		ws?: WebSocket;
		es?: EventSource;
		abort?: AbortController;
		tabId?: string;
		gen?: number;
		postQueue: Promise<void>;
	}>({ kind: null, postQueue: Promise.resolve() });

	// Frame decoding state kept outside React state for zero per-frame re-renders.
	const viewDimsRef = useRef({ width: 1280, height: 860 });
	const lastFrameSeqRef = useRef(0);
	const decodingRef = useRef(false);
	const pendingFrameRef = useRef<DecodedFrame | null>(null);
	const mountedRef = useRef(true);
	const hasFrameRef = useRef(false);
	const composingRef = useRef(false);
	const pointerDownRef = useRef(false);
	const lastPointRef = useRef<{ x: number; y: number } | null>(null);
	const moveRafRef = useRef<number | null>(null);
	const pendingMoveRef = useRef<{ x: number; y: number; modifiers: string[] } | null>(null);
	const wheelRafRef = useRef<number | null>(null);
	const pendingWheelRef = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null);
	const activeTabRef = useRef(tabId);
	const openerTabIdRef = useRef<string | undefined>(undefined);
	const onClosedRef = useRef(onClosed);
	const onMetaRef = useRef(onMeta);
	const onActiveTabChangeRef = useRef(onActiveTabChange);
	const tRef = useRef(t);
	tRef.current = t;
	const prevTabIdsRef = useRef<Set<string>>(new Set([tabId]));

	onClosedRef.current = onClosed;
	onMetaRef.current = onMeta;
	onActiveTabChangeRef.current = onActiveTabChange;

	// Sync external root tab changes.
	useEffect(() => {
		setActiveTabId(tabId);
		activeTabRef.current = tabId;
		openerTabIdRef.current = undefined;
		prevTabIdsRef.current = new Set([tabId]);
		setHasFrame(false);
		hasFrameRef.current = false;
		setMeta(undefined);
		setStreamError(undefined);
		setStatus("connecting");
		setZoomed(false);
	}, [tabId]);

	const sendAck = useCallback((frameSeq: number) => {
		const active = transportRef.current;
		if (!active.kind || !active.tabId || active.gen === undefined) return;
		const payload = {
			viewerId: viewerIdRef.current,
			connGen: active.gen,
			inputSeq: ++inputSeqRef.current,
			type: "ack",
			frameSeq,
		};
		if (active.kind === "ws" && active.ws?.readyState === WebSocket.OPEN) {
			active.ws.send(JSON.stringify(payload));
			return;
		}
		if (active.kind === "sse") {
			void postJson(`/api/browser/tabs/${encodeURIComponent(active.tabId)}/ack`, payload, active.abort?.signal).catch(() => undefined);
		}
	}, []);

	const sendInput = useCallback(
		(msg: Record<string, unknown>) => {
			const active = transportRef.current;
			if (!active.kind || !active.tabId || active.gen === undefined) return;
			const payload = {
				viewerId: viewerIdRef.current,
				connGen: active.gen,
				inputSeq: ++inputSeqRef.current,
				...msg,
			};
			if (active.kind === "ws" && active.ws?.readyState === WebSocket.OPEN) {
				active.ws.send(JSON.stringify(payload));
				return;
			}
			if (active.kind === "sse") {
				const targetTab = active.tabId;
				const signal = active.abort?.signal;
				// Ordered serial replay for HTTP POST fallback so clicks/keys never overtake each other.
				active.postQueue = active.postQueue
					.then(() => postJson(`/api/browser/tabs/${encodeURIComponent(targetTab)}/input`, payload, signal))
					.then(() => undefined)
					.catch((e) => {
						if (signal?.aborted) return;
						toast({
							title: t("browser.inputNotDelivered"),
							description: e instanceof Error ? e.message : String(e),
							variant: "destructive",
						});
					});
			}
		},
		[t],
	);

	const pumpDecode = useCallback(() => {
		if (decodingRef.current || !pendingFrameRef.current || !mountedRef.current) return;
		const frame = pendingFrameRef.current;
		pendingFrameRef.current = null;
		decodingRef.current = true;
		const genAtStart = connGenRef.current;

		void createImageBitmap(frame.blob)
			.then((bitmap) => {
				try {
					if (!mountedRef.current || genAtStart !== connGenRef.current) return;
					const canvas = canvasRef.current;
					if (!canvas) return;
					if (canvas.width !== frame.width || canvas.height !== frame.height) {
						canvas.width = frame.width;
						canvas.height = frame.height;
					}
					const ctx = canvas.getContext("2d");
					if (ctx) {
						ctx.drawImage(bitmap, 0, 0, frame.width, frame.height);
						viewDimsRef.current = { width: frame.width, height: frame.height };
						if (!hasFrameRef.current) {
							hasFrameRef.current = true;
							setHasFrame(true);
						}
					}
				} finally {
					bitmap.close();
				}
			})
			.catch(() => {
				// Ignore corrupt frames without stalling subsequent decoding.
			})
			.finally(() => {
				decodingRef.current = false;
				if (genAtStart === connGenRef.current) sendAck(frame.frameSeq);
				if (pendingFrameRef.current) pumpDecode();
			});
	}, [sendAck]);

	const enqueueFrame = useCallback(
		(frame: DecodedFrame) => {
			if (frame.frameSeq <= lastFrameSeqRef.current) return;
			lastFrameSeqRef.current = frame.frameSeq;
			pendingFrameRef.current = frame;
			pumpDecode();
		},
		[pumpDecode],
	);

	const handleControlMessage = useCallback(
		(msg: Record<string, unknown>, currentTab: string) => {
			if (msg.type === "meta") {
				const next = msg as unknown as BrowserStreamMeta;
				setMeta(next);
				openerTabIdRef.current = next.openerTabId;
				if (next.viewport?.width > 0 && next.viewport?.height > 0) {
					viewDimsRef.current = { width: next.viewport.width, height: next.viewport.height };
				}
				if (!editingUrlRef.current) setUrlDraft(next.url ?? "");
				setStreamError(undefined);
				onMetaRef.current?.(next);

				// Auto-follow newly opened popup children belonging to the active tab.
				const prevIds = prevTabIdsRef.current;
				const nextIds = new Set((next.tabs ?? []).map((tb) => tb.id));
				const newPopup = (next.tabs ?? []).find((tb) => !prevIds.has(tb.id) && tb.openerTabId === currentTab && tb.isPopup);
				prevTabIdsRef.current = nextIds;
				if (newPopup && newPopup.id !== currentTab) {
					activeTabRef.current = newPopup.id;
					setActiveTabId(newPopup.id);
					onActiveTabChangeRef.current?.(newPopup.id);
				}
				return;
			}
			if (msg.type === "clipboard" && typeof msg.text === "string") {
				const text = msg.text;
				if (navigator.clipboard?.writeText) {
					void navigator.clipboard
						.writeText(text)
						.then(() => toast({ title: t("browser.copied") }))
						.catch(() => toast({ title: t("browser.copyBlocked"), description: text.slice(0, 120) }));
				} else {
					toast({ title: t("browser.copyBlocked"), description: text.slice(0, 120) });
				}
				return;
			}
			if (msg.type === "error") {
				setStreamError(typeof msg.message === "string" ? msg.message : t("browser.streamError"));
				return;
			}
			if (msg.type === "closed") {
				const opener = openerTabIdRef.current;
				if (opener && opener !== currentTab) {
					activeTabRef.current = opener;
					setActiveTabId(opener);
					onActiveTabChangeRef.current?.(opener);
				} else {
					setStatus("closed");
					onClosedRef.current?.(currentTab);
				}
			}
		},
		[t],
	);

	const handleControlRef = useRef(handleControlMessage);
	handleControlRef.current = handleControlMessage;

	const teardownTransport = useCallback(() => {
		const active = transportRef.current;
		active.kind = null;
		if (active.ws) {
			active.ws.onopen = null;
			active.ws.onmessage = null;
			active.ws.onerror = null;
			active.ws.onclose = null;
			try {
				active.ws.close();
			} catch {
				// Ignore close errors.
			}
			active.ws = undefined;
		}
		if (active.es) {
			active.es.close();
			active.es = undefined;
		}
		if (active.abort) {
			active.abort.abort();
			active.abort = undefined;
		}
		active.postQueue = Promise.resolve();
		pendingFrameRef.current = null;
		setModeLabel(null);
	}, []);

	// Establish WS primary stream with automatic SSE + ordered POST fallback.
	useEffect(() => {
		mountedRef.current = true;
		let cancelled = false;
		let wsTimer: ReturnType<typeof setTimeout> | undefined;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		let retryAttempt = 0;

		const clearTimers = () => {
			if (wsTimer) clearTimeout(wsTimer);
			if (retryTimer) clearTimeout(retryTimer);
			wsTimer = undefined;
			retryTimer = undefined;
		};

		const resetFrames = () => {
			lastFrameSeqRef.current = 0;
			pendingFrameRef.current = null;
			hasFrameRef.current = false;
			setHasFrame(false);
		};

		const scheduleReconnect = (connectFn: () => void) => {
			if (cancelled) return;
			retryAttempt++;
			const wait = Math.min(RECONNECT_MAX_MS, 1000 * 2 ** Math.min(retryAttempt, 4));
			retryTimer = setTimeout(connectFn, wait);
		};

		const probeTerminalError = async (genAtError: number): Promise<boolean> => {
			try {
				const res = await fetch(`/api/browser/tabs/${encodeURIComponent(activeTabId)}/meta`, {
					credentials: "same-origin",
				});
				if (cancelled || genAtError !== connGenRef.current) return true;
				if (res.status === 401 || res.status === 403) {
					teardownTransport();
					setStreamError(tRef.current("browser.streamError"));
					setStatus("closed");
					return true;
				}
				if (res.status === 404) {
					teardownTransport();
					setStatus("closed");
					return true;
				}
			} catch {
				// Transient network error — permit backoff reconnect.
			}
			return false;
		};

		const connectSse = () => {
			if (cancelled) return;
			clearTimers();
			teardownTransport();
			const gen = ++connGenRef.current;
			resetFrames();
			const abort = new AbortController();
			const qs = new URLSearchParams({ viewerId: viewerIdRef.current, connGen: String(gen) });
			const es = new EventSource(`/api/browser/tabs/${encodeURIComponent(activeTabId)}/stream?${qs.toString()}`, {
				withCredentials: true,
			});
			transportRef.current = { kind: "sse", es, abort, tabId: activeTabId, gen, postQueue: Promise.resolve() };
			setStatus("connecting");
			setModeLabel("sse");

			es.addEventListener("open", () => {
				if (cancelled || gen !== connGenRef.current) return;
				retryAttempt = 0;
				setStatus("live");
			});
			es.addEventListener("meta", (e) => {
				if (cancelled || gen !== connGenRef.current) return;
				try {
					handleControlRef.current(JSON.parse((e as MessageEvent<string>).data) as Record<string, unknown>, activeTabId);
				} catch {
					// Ignore malformed JSON.
				}
			});
			es.addEventListener("frame", (e) => {
				if (cancelled || gen !== connGenRef.current) return;
				try {
					const payload = JSON.parse((e as MessageEvent<string>).data) as {
						data?: string;
						format?: "jpeg" | "png";
						width?: number;
						height?: number;
						frameSeq?: number;
					};
					if (typeof payload.data !== "string" || !payload.width || !payload.height || typeof payload.frameSeq !== "number") return;
					enqueueFrame({
						blob: base64ToBlob(payload.data, payload.format ?? "jpeg"),
						width: payload.width,
						height: payload.height,
						frameSeq: payload.frameSeq,
					});
				} catch {
					// Ignore malformed frame.
				}
			});
			es.addEventListener("clipboard", (e) => {
				if (cancelled || gen !== connGenRef.current) return;
				try {
					const payload = JSON.parse((e as MessageEvent<string>).data) as Record<string, unknown>;
					handleControlRef.current({ ...payload, type: "clipboard" }, activeTabId);
				} catch {
					// Ignore malformed JSON.
				}
			});
			es.addEventListener("error", () => {
				if (cancelled || gen !== connGenRef.current) return;
				teardownTransport();
				setStatus("connecting");
				void probeTerminalError(gen).then((terminal) => {
					if (!terminal && !cancelled && gen === connGenRef.current) scheduleReconnect(connectSse);
				});
			});
			es.addEventListener("closed", (e) => {
				if (cancelled || gen !== connGenRef.current) return;
				teardownTransport();
				try {
					const payload = (e as MessageEvent<string>).data ? (JSON.parse((e as MessageEvent<string>).data) as Record<string, unknown>) : {};
					handleControlRef.current({ ...payload, type: "closed" }, activeTabId);
				} catch {
					handleControlRef.current({ type: "closed" }, activeTabId);
				}
			});
		};

		const connectWs = () => {
			if (cancelled) return;
			clearTimers();
			teardownTransport();
			const gen = ++connGenRef.current;
			resetFrames();
			let opened = false;
			let ws: WebSocket;
			try {
				ws = new WebSocket(wsUrlForTab(activeTabId, viewerIdRef.current, gen));
			} catch {
				if (transport === "auto") connectSse();
				else {
					void probeTerminalError(gen).then((terminal) => {
						if (!terminal && !cancelled && gen === connGenRef.current) scheduleReconnect(connectWs);
					});
				}
				return;
			}
			ws.binaryType = "arraybuffer";
			transportRef.current = { kind: "ws", ws, tabId: activeTabId, gen, postQueue: Promise.resolve() };
			setStatus("connecting");
			setModeLabel("ws");

			if (transport === "auto") {
				wsTimer = setTimeout(() => {
					if (cancelled || gen !== connGenRef.current || opened) return;
					// WS blocked by reverse proxy — switch immediately to SSE + ordered POST.
					connectSse();
				}, WS_CONNECT_TIMEOUT_MS);
			}

			ws.onopen = () => {
				if (cancelled || gen !== connGenRef.current) {
					ws.close();
					return;
				}
				opened = true;
				clearTimers();
				retryAttempt = 0;
				setStatus("live");
			};
			ws.onmessage = (event) => {
				if (cancelled || gen !== connGenRef.current) return;
				if (event.data instanceof ArrayBuffer) {
					const decoded = decodeBinaryFrame(event.data, lastFrameSeqRef.current);
					if (decoded) enqueueFrame(decoded);
					return;
				}
				if (typeof event.data === "string") {
					try {
						handleControlRef.current(JSON.parse(event.data) as Record<string, unknown>, activeTabId);
					} catch {
						// Ignore malformed JSON.
					}
				}
			};
			ws.onerror = () => {
				if (cancelled || gen !== connGenRef.current) return;
				if (!opened && transport === "auto") {
					clearTimers();
					connectSse();
				}
			};
			ws.onclose = () => {
				if (cancelled || gen !== connGenRef.current) return;
				clearTimers();
				if (!opened && transport === "auto") {
					connectSse();
					return;
				}
				teardownTransport();
				setStatus("connecting");
				void probeTerminalError(gen).then((terminal) => {
					if (!terminal && !cancelled && gen === connGenRef.current) {
						scheduleReconnect(connectWs);
					}
				});
			};
		};

		if (transport === "sse") connectSse();
		else connectWs();

		return () => {
			cancelled = true;
			mountedRef.current = false;
			clearTimers();
			if (moveRafRef.current !== null) cancelAnimationFrame(moveRafRef.current);
			if (wheelRafRef.current !== null) cancelAnimationFrame(wheelRafRef.current);
			moveRafRef.current = null;
			wheelRafRef.current = null;
			pendingMoveRef.current = null;
			pendingWheelRef.current = null;
			teardownTransport();
		};
	}, [activeTabId, transport, enqueueFrame, teardownTransport]);

	const mapPoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
		const canvas = canvasRef.current;
		if (!canvas) return null;
		const r = canvas.getBoundingClientRect();
		const { width: vw, height: vh } = viewDimsRef.current;
		const inner = contentRect(r.width, r.height, vw, vh);
		if (inner.width <= 0 || inner.height <= 0) return null;
		const rx = clientX - r.left - inner.left;
		const ry = clientY - r.top - inner.top;
		if (rx < 0 || ry < 0 || rx > inner.width || ry > inner.height) return null;
		return {
			x: Math.max(0, Math.min(vw - 1, Math.round((rx / inner.width) * vw))),
			y: Math.max(0, Math.min(vh - 1, Math.round((ry / inner.height) * vh))),
		};
	};

	const mapPointRef = useRef(mapPoint);
	mapPointRef.current = mapPoint;

	// Attach non-passive wheel listener so preventDefault() reliably stops parent scrolling.
	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const onNativeWheel = (e: globalThis.WheelEvent) => {
			const pt = mapPointRef.current(e.clientX, e.clientY);
			if (!pt) return;
			e.preventDefault();
			const prev = pendingWheelRef.current;
			pendingWheelRef.current = {
				x: pt.x,
				y: pt.y,
				dx: (prev?.dx ?? 0) + Math.round(e.deltaX),
				dy: (prev?.dy ?? 0) + Math.round(e.deltaY),
			};
			if (wheelRafRef.current !== null) return;
			wheelRafRef.current = requestAnimationFrame(() => {
				wheelRafRef.current = null;
				const next = pendingWheelRef.current;
				pendingWheelRef.current = null;
				if (!next || (next.dx === 0 && next.dy === 0)) return;
				sendInput({ type: "wheel", ...next });
			});
		};
		canvas.addEventListener("wheel", onNativeWheel, { passive: false });
		return () => {
			canvas.removeEventListener("wheel", onNativeWheel);
		};
	}, [sendInput]);

	const focusIme = () => {
		imeRef.current?.focus({ preventScroll: true });
	};

	const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
		const pt = mapPoint(e.clientX, e.clientY);
		if (!pt) return;
		focusIme();
		pointerDownRef.current = true;
		lastPointRef.current = pt;
		e.currentTarget.setPointerCapture?.(e.pointerId);
		sendInput({ type: "mouse", action: "down", x: pt.x, y: pt.y, button: buttonOf(e.button), modifiers: modifiersOf(e) });
	};

	const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
		if (e.pointerType !== "mouse" && !pointerDownRef.current) return;
		const pt = mapPoint(e.clientX, e.clientY);
		if (!pt) return;
		lastPointRef.current = pt;
		pendingMoveRef.current = { x: pt.x, y: pt.y, modifiers: modifiersOf(e) };
		if (moveRafRef.current !== null) return;
		moveRafRef.current = requestAnimationFrame(() => {
			moveRafRef.current = null;
			const next = pendingMoveRef.current;
			pendingMoveRef.current = null;
			if (!next) return;
			sendInput({ type: "mouse", action: "move", ...next });
		});
	};

	const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
		const pt = mapPoint(e.clientX, e.clientY) ?? lastPointRef.current;
		const wasDown = pointerDownRef.current;
		pointerDownRef.current = false;
		if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
		if (!pt || !wasDown) return;
		sendInput({ type: "mouse", action: "up", x: pt.x, y: pt.y, button: buttonOf(e.button), modifiers: modifiersOf(e) });
	};

	const onPointerCancel = (e: PointerEvent<HTMLCanvasElement>) => {
		if (!pointerDownRef.current) return;
		pointerDownRef.current = false;
		if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
		const pt = mapPoint(e.clientX, e.clientY) ?? lastPointRef.current;
		if (pt) sendInput({ type: "mouse", action: "up", x: pt.x, y: pt.y, button: buttonOf(e.button), modifiers: modifiersOf(e) });
	};

	const onDoubleClick = (e: MouseEvent<HTMLCanvasElement>) => {
		const pt = mapPoint(e.clientX, e.clientY);
		if (!pt) return;
		focusIme();
		sendInput({ type: "mouse", action: "dblclick", x: pt.x, y: pt.y, button: buttonOf(e.button), modifiers: modifiersOf(e) });
	};

	const onContextMenu = (e: MouseEvent<HTMLCanvasElement>) => {
		e.preventDefault();
	};

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		// Suppress duplicate keydown events during active CJK/IME composition.
		if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
		const lower = e.key.toLowerCase();
		if ((e.ctrlKey || e.metaKey) && !e.altKey && SHORTCUT_KEYS.has(lower)) {
			e.preventDefault();
			const mods = ["Control"];
			if (e.shiftKey) mods.push("Shift");
			sendInput({ type: "key", key: lower, modifiers: mods });
			return;
		}
		if (SPECIAL_KEYS.has(e.key)) {
			e.preventDefault();
			const mods = modifiersOf(e);
			sendInput({ type: "key", key: e.key, ...(mods.length ? { modifiers: mods } : {}) });
			return;
		}
		if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
			e.preventDefault();
			sendInput({ type: "text", text: e.key });
		}
	};

	const onCompositionStart = () => {
		composingRef.current = true;
	};

	const onCompositionEnd = (e: CompositionEvent<HTMLTextAreaElement>) => {
		composingRef.current = false;
		const committed = e.data;
		e.currentTarget.value = "";
		if (committed) sendInput({ type: "text", text: committed });
	};

	const onImeInput = (e: FormEvent<HTMLTextAreaElement>) => {
		// Mobile soft keyboards often skip desktop keydown characters and deliver text via input events.
		if (composingRef.current) return;
		const val = e.currentTarget.value;
		if (!val) return;
		e.currentTarget.value = "";
		sendInput({ type: "text", text: val });
	};

	const handlePasteClick = async () => {
		try {
			if (navigator.clipboard?.readText) {
				const text = await navigator.clipboard.readText();
				if (text) {
					sendInput({ type: "text", text });
					toast({ title: t("browser.pasted") });
					focusIme();
					return;
				}
			}
		} catch {
			// Non-HTTPS or iOS Safari clipboard denial: fall back to inline popover input.
		}
		setPasteOpen((v) => !v);
	};

	const switchLocalTab = (nextId: string) => {
		if (nextId === activeTabId) return;
		activeTabRef.current = nextId;
		setActiveTabId(nextId);
		onActiveTabChangeRef.current?.(nextId);
	};

	const vw = meta?.viewport?.width || viewDimsRef.current.width || 1280;
	const vh = meta?.viewport?.height || viewDimsRef.current.height || 860;
	const viewportLocked = meta?.viewport?.locked ?? false;
	const isMobileMode = meta?.viewport?.mode === "mobile" || vw < 640;
	const secureUrl = (meta?.url ?? urlDraft).startsWith("https://");
	const tabs = meta?.tabs ?? [];
	const openerTab = meta?.openerTabId ? tabs.find((tb) => tb.id === meta.openerTabId) : undefined;

	return (
		<div className={cn("flex min-w-0 flex-col gap-2", className)}>
			{/* Tab strip (multi-tab or popup indicator) */}
			{showTabs && (tabs.length > 1 || meta?.isPopup) && (
				<div className="flex min-w-0 items-center gap-1 overflow-x-auto pb-0.5" role="tablist" aria-label={t("browser.pagesLabel")}>
					{tabs.map((tb) => (
						<div
							key={tb.id}
							className={cn(
								"inline-flex shrink-0 items-center gap-1 rounded-control border px-2 py-1 text-xs",
								tb.id === activeTabId ? "border-primary bg-primary/10 font-medium text-foreground" : "border-line text-muted-foreground hover:bg-surface-hover",
							)}
						>
							<button
								type="button"
								role="tab"
								aria-selected={tb.id === activeTabId}
								onClick={() => switchLocalTab(tb.id)}
								className="flex max-w-44 items-center gap-1.5 truncate"
							>
								<Globe className="size-3 shrink-0" aria-hidden />
								<span className="truncate">{tb.title || tb.url || "about:blank"}</span>
							</button>
							{tabs.length > 1 && (
								<button
									type="button"
									aria-label={t("browser.closeTab")}
									onClick={() => sendInput({ type: "tab", action: "close", tabId: tb.id })}
									className="rounded p-0.5 text-muted-foreground hover:bg-surface hover:text-foreground"
								>
									<X className="size-3" />
								</button>
							)}
						</div>
					))}
					{!viewportLocked && (
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-7 shrink-0"
							aria-label={t("browser.newTab")}
							onClick={() => sendInput({ type: "tab", action: "new" })}
						>
							<Plus className="size-3.5" />
						</Button>
					)}
				</div>
			)}

			{openerTab && (
				<div className="flex items-center justify-between gap-2 rounded-md border border-line bg-well px-2.5 py-1.5 text-xs text-muted-foreground">
					<span className="truncate">{t("browser.popupNotice")}</span>
					<Button type="button" variant="outline" size="sm" className="h-7 shrink-0 text-xs" onClick={() => switchLocalTab(openerTab.id)}>
						<ArrowLeft className="size-3.5" /> {t("browser.returnOpener")}
					</Button>
				</div>
			)}

			{/* Main navigation & action toolbar */}
			<div className="flex flex-wrap items-center gap-1.5">
				<div className="flex shrink-0 items-center gap-1">
					<Button
						type="button"
						variant="outline"
						size="icon"
						className="size-9"
						aria-label={t("common:actions.back")}
						disabled={meta ? !meta.canGoBack : false}
						onClick={() => sendInput({ type: "nav", action: "back" })}
					>
						<ArrowLeft className="size-4" />
					</Button>
					<Button
						type="button"
						variant="outline"
						size="icon"
						className="size-9"
						aria-label={t("browser.forward")}
						disabled={meta ? !meta.canGoForward : false}
						onClick={() => sendInput({ type: "nav", action: "forward" })}
					>
						<ArrowRight className="size-4" />
					</Button>
					<Button
						type="button"
						variant="outline"
						size="icon"
						className="size-9"
						aria-label={meta?.loading ? t("browser.stop") : t("common:actions.refresh")}
						onClick={() => sendInput({ type: "nav", action: meta?.loading ? "stop" : "reload" })}
					>
						{meta?.loading ? <Square className="size-3.5" /> : <RefreshCw className="size-4" />}
					</Button>
				</div>

				<form
					className="relative flex min-w-0 flex-1 items-center gap-1.5"
					onSubmit={(e) => {
						e.preventDefault();
						editingUrlRef.current = false;
						const raw = urlDraft.trim();
						if (!raw) return;
						const url = /^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`;
						sendInput({ type: "nav", action: "goto", url });
					}}
				>
					<div className="relative min-w-0 flex-1">
						{secureUrl && <Lock aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-success" />}
						<Input
							value={urlDraft}
							aria-label={t("browser.address")}
							onFocus={() => {
								editingUrlRef.current = true;
							}}
							onBlur={() => {
								editingUrlRef.current = false;
							}}
							onChange={(e) => setUrlDraft(e.target.value)}
							className={cn("h-9 font-mono text-xs", secureUrl && "pl-8")}
						/>
						{meta?.loading && (
							<div aria-hidden className="pointer-events-none absolute inset-x-1 bottom-0 h-0.5 overflow-hidden rounded-full bg-primary/20">
								<div className="h-full w-1/2 animate-pulse bg-primary" />
							</div>
						)}
					</div>
					<Button type="submit" variant="outline" size="sm" className="h-9 shrink-0">
						{t("browser.go")}
					</Button>
				</form>

				<div className="flex shrink-0 items-center gap-1">
					<Button type="button" variant="outline" size="icon" className="size-9" title={t("browser.paste")} aria-label={t("browser.paste")} onClick={() => void handlePasteClick()}>
						<ClipboardPaste className="size-4" />
					</Button>
					<Button
						type="button"
						variant="outline"
						size="icon"
						className="size-9"
						title={t("browser.copySelection")}
						aria-label={t("browser.copySelection")}
						onClick={() => sendInput({ type: "copy" })}
					>
						<ClipboardCopy className="size-4" />
					</Button>
					<Button
						type="button"
						variant={textBarOpen ? "secondary" : "outline"}
						size="icon"
						className="size-9"
						title={t("browser.type")}
						aria-label={t("browser.type")}
						onClick={() => setTextBarOpen((v) => !v)}
					>
						<Keyboard className="size-4" />
					</Button>
					{!viewportLocked && (
						<Button
							type="button"
							variant="outline"
							size="icon"
							className="size-9"
							title={isMobileMode ? t("browser.desktopView") : t("browser.mobileView")}
							aria-label={isMobileMode ? t("browser.desktopView") : t("browser.mobileView")}
							onClick={() => sendInput({ type: "viewport", mode: isMobileMode ? "desktop" : "mobile" })}
						>
							{isMobileMode ? <Monitor className="size-4" /> : <Smartphone className="size-4" />}
						</Button>
					)}
					{viewportLocked && (
						<Button
							type="button"
							variant={zoomed ? "secondary" : "outline"}
							size="sm"
							className="h-9 text-xs sm:hidden"
							onClick={() => setZoomed((z) => !z)}
						>
							{zoomed ? t("browser.fit") : t("browser.zoom")}
						</Button>
					)}
					{openInBrowserHref && (
						<Button asChild variant="outline" size="icon" className="size-9" title={t("browser.openInBrowser")}>
							<Link to={openInBrowserHref} aria-label={t("browser.openInBrowser")}>
								<ExternalLink className="size-4" />
							</Link>
						</Button>
					)}
					{onToggleFullscreen && (
						<Button
							type="button"
							variant="outline"
							size="icon"
							className="size-9"
							title={fullscreen ? t("browser.exitFullscreen") : t("browser.fullscreen")}
							aria-label={fullscreen ? t("browser.exitFullscreen") : t("browser.fullscreen")}
							onClick={onToggleFullscreen}
						>
							{fullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
						</Button>
					)}
				</div>
			</div>

			{/* Inline paste fallback popover for non-HTTPS / iOS Safari */}
			{pasteOpen && (
				<form
					className="flex gap-2 rounded-md border border-line bg-well p-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (!pasteText) return;
						sendInput({ type: "text", text: pasteText });
						setPasteText("");
						setPasteOpen(false);
						focusIme();
					}}
				>
					<Input
						autoFocus
						value={pasteText}
						onChange={(e) => setPasteText(e.target.value)}
						placeholder={t("browser.pasteFallbackPlaceholder")}
						aria-label={t("browser.pasteFallbackPlaceholder")}
						className="h-9 min-w-0 flex-1"
					/>
					<Button type="submit" size="sm" className="h-9 shrink-0" disabled={!pasteText}>
						{t("browser.sendText")}
					</Button>
					<Button type="button" variant="ghost" size="icon" className="size-9 shrink-0" aria-label={t("common:actions.close")} onClick={() => setPasteOpen(false)}>
						<X className="size-4" />
					</Button>
				</form>
			)}

			{streamError && <p className="rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive-foreground">{streamError}</p>}

			{meta?.controllerHint && meta.hasControl === false && (
				<p className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning">{t("browser.controlledByOther", { who: meta.controllerHint })}</p>
			)}

			{/* Viewport frame (canvas + transparent IME focus proxy textarea) */}
			<div
				className={cn(
					"relative mx-auto w-full rounded-lg border border-line bg-black",
					zoomed ? "overflow-auto" : "overflow-hidden",
				)}
				style={
					zoomed
						? { maxHeight: maxViewportHeight }
						: {
								aspectRatio: `${vw} / ${vh}`,
								maxWidth: `calc((${maxViewportHeight}) * ${vw} / ${vh})`,
							}
				}
			>
				<canvas
					ref={canvasRef}
					aria-label={t("browser.liveViewAlt")}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUp}
					onPointerCancel={onPointerCancel}
					onDoubleClick={onDoubleClick}
					onContextMenu={onContextMenu}
					className={cn(
						"block cursor-pointer select-none outline-none",
						zoomed ? "h-auto w-auto max-w-none" : "h-full w-full object-contain",
						!hasFrame && "opacity-0",
					)}
					style={zoomed ? { width: `${vw}px`, height: `${vh}px` } : undefined}
				/>
				<textarea
					ref={imeRef}
					aria-label={t("browser.liveViewAlt")}
					autoComplete="off"
					autoCorrect="off"
					autoCapitalize="off"
					spellCheck={false}
					rows={1}
					onKeyDown={onKeyDown}
					onInput={onImeInput}
					onCompositionStart={onCompositionStart}
					onCompositionEnd={onCompositionEnd}
					className="pointer-events-none absolute left-0 top-0 size-px resize-none opacity-0"
				/>
				{!hasFrame && (
					<div className="absolute inset-0 flex items-center justify-center gap-2 px-4 text-center text-sm text-muted-foreground">
						{status === "closed" ? (
							t("browser.pageClosed")
						) : (
							<>
								<Spinner /> {status === "live" ? t("browser.waitingFrame") : t("browser.connecting")}
							</>
						)}
					</div>
				)}
			</div>

			{/* Touch / fallback text input bar */}
			{textBarOpen && (
				<form
					className="flex flex-wrap gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (!textDraft) return;
						sendInput({ type: "text", text: textDraft });
						setTextDraft("");
					}}
				>
					<Input
						value={textDraft}
						onChange={(e) => setTextDraft(e.target.value)}
						placeholder={t("browser.typePlaceholder")}
						aria-label={t("browser.typePlaceholder")}
						className="h-9 min-w-0 flex-1"
					/>
					<Button type="submit" variant="outline" size="sm" className="h-9 shrink-0" disabled={!textDraft}>
						{t("browser.type")}
					</Button>
					<Button type="button" variant="outline" size="sm" className="h-9 shrink-0" onClick={() => sendInput({ type: "key", key: "Enter" })}>
						{t("browser.enter")}
					</Button>
				</form>
			)}

			<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
				<span>{viewportLocked ? t("browser.agentLockedHint") : t("browser.hint")}</span>
				{modeLabel && (
					<span className="font-mono text-[11px] uppercase opacity-75">
						{modeLabel === "ws" ? "WS" : "SSE"}
					</span>
				)}
			</div>
		</div>
	);
}
