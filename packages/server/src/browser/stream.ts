import { ReelixError } from "@reelix/core";
import type { CDPSession, Page } from "playwright-core";
import { navigationUrl } from "./actions.ts";
import type { BrowserActor } from "./auth.ts";
import type { BrowserService, BrowserTab } from "./service.ts";

const MAX_VIEWERS = 4;
const MAX_MESSAGES = 120;
const BUFFER_LIMIT = 512 * 1024;
const HEARTBEAT_MS = 30_000;
const IDLE_MS = 5000;
export const BROWSER_PAYLOAD_LIMIT = 128 * 1024;
const VIEWPORTS = { desktop: { width: 1280, height: 860 }, mobile: { width: 412, height: 820 } };
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const BUTTONS = { left: 1, right: 2, middle: 4 };
const SPECIAL_KEYS = new Set(["Enter", "Tab", "Backspace", "Delete", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Insert"]);
const SHORTCUT_KEYS = new Set(["a", "c", "v", "x", "z", "y"]);

type Owner = Extract<BrowserActor, { kind: "owner" }>;
type Connection = { viewerId: string; connGen: number };
type Input = Record<string, unknown>;
type Point = { x: number; y: number };
type Button = keyof typeof BUTTONS;
type Pointer = Point & { button: Button; count: number; time: number };
type Frame = { data: Buffer; encoded?: Buffer; format: "jpeg" | "png"; width: number; height: number; frameSeq: number };
type Control = { type: "meta" } | { type: "clipboard"; text: string } | { type: "error"; message: string } | { type: "closed"; tabId: string };

export type BrowserTransport = {
	kind: "ws" | "sse" | "legacy";
	bufferedAmount(): number;
	control(message: Control): void;
	frame(frame: Frame, url: string): void;
	heartbeat(): boolean;
	close(hard: boolean): void;
};

type Viewer = {
	key: string;
	connection: Connection;
	actor: Owner;
	token?: string;
	state: TabStream;
	transport: BrowserTransport;
	valid: () => boolean;
	stop: AbortController;
	lastInputSeq: number;
	lastAckSeq: number;
	inFlightFrameSeq?: number;
	sentFrameSeq: number;
	lastMeta?: string;
	rateStart: number;
	rateCount: number;
	pendingInputs: number;
};

type TabStream = {
	tab: BrowserTab;
	viewers: Set<Viewer>;
	idle?: NodeJS.Timeout;
	cdp?: CDPSession;
	starting?: Promise<CDPSession>;
	latestFrame?: Frame;
	disposed: boolean;
	resizing: boolean;
	sessionHash?: string;
	operator?: Viewer;
	pointerOwner?: Viewer;
	pressed: Map<Button, Pointer>;
	lastClick?: Pointer;
};

export class BrowserStreamError extends Error {
	readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503;

	constructor(status: BrowserStreamError["status"], message: string) {
		super(message);
		this.status = status;
	}
}

function invalid(message = "Invalid browser input."): never {
	throw new BrowserStreamError(400, message);
}

function integer(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function browserConnection(viewerId: unknown, connGen: unknown): Connection {
	if (typeof viewerId !== "string" || !/^[\w-]{1,100}$/.test(viewerId) || !integer(connGen)) invalid("Invalid browser connection.");
	return { viewerId, connGen };
}

export function encodeBrowserFrame(frame: Frame): Buffer {
	if (frame.encoded) return frame.encoded;
	const binary = Buffer.allocUnsafe(10 + frame.data.length);
	binary[0] = 0x01;
	binary[1] = frame.format === "jpeg" ? 1 : 2;
	binary.writeUInt16LE(frame.width, 2);
	binary.writeUInt16LE(frame.height, 4);
	binary.writeUInt32LE(frame.frameSeq, 6);
	frame.data.copy(binary, 10);
	frame.encoded = binary;
	return binary;
}

function point(input: Input): Point {
	if (typeof input.x !== "number" || typeof input.y !== "number" || !Number.isFinite(input.x) || !Number.isFinite(input.y)) invalid();
	return { x: input.x, y: input.y };
}

function text(value: unknown): string {
	if (typeof value !== "string") invalid();
	return value;
}

function modifiers(value: unknown): (keyof typeof MODIFIERS)[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 4 || !value.every((mod) => typeof mod === "string" && Object.hasOwn(MODIFIERS, mod))) invalid();
	return [...new Set(value)];
}

function redactedUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin + parsed.pathname;
	} catch {}
	return url.startsWith("about:blank") ? "about:blank" : "";
}

export class BrowserStreamHub {
	private streams = new Map<string, TabStream>();
	private stopping = new Map<string, Promise<void>>();
	private frameSequences = new WeakMap<BrowserTab, number>();
	private viewers = new Map<string, Viewer>();
	private generations = new Map<string, { generation: number; expires: number }>();
	private heartbeat: NodeJS.Timeout;
	private metaTimer?: NodeJS.Timeout;
	private closed = false;
	private unsubscribe: (() => void)[];

	readonly browser: BrowserService;

	constructor(browser: BrowserService) {
		this.browser = browser;
		this.unsubscribe = [
			browser.onTabChange((tab, closed) => {
				if (closed) this.closeTab(tab.id);
				this.scheduleMeta();
			}),
			browser.authorization.onRevocation((event) => {
				if (event === "all") this.revokeAll();
				else if ("sessionHash" in event) this.revokeSession(event.sessionHash);
				else this.revokeHandoff(event.handoffId);
			}),
		];
		this.heartbeat = setInterval(() => this.keepAlive(), HEARTBEAT_MS);
		this.heartbeat.unref();
	}

	private key(actor: Owner, id: string): string {
		return `${actor.sessionHash}:${id}`;
	}

	checkConnection(actor: Owner, tab: BrowserTab, connection: Connection): void {
		if (this.closed) throw new BrowserStreamError(503, "The browser is shutting down.");
		const key = this.key(actor, connection.viewerId);
		const previous = this.generations.get(key);
		const active = this.viewers.get(key);
		if (previous && (active || previous.expires > Date.now()) && connection.connGen <= previous.generation) {
			throw new BrowserStreamError(409, "Stale browser connection.");
		}
		if ((this.streams.get(tab.id)?.viewers.size ?? 0) >= MAX_VIEWERS && active?.state.tab !== tab) {
			throw new BrowserStreamError(429, "This tab has too many viewers.");
		}
	}

	connect(actor: Owner, tab: BrowserTab, token: string | undefined, connection: Connection, transport: BrowserTransport, valid: () => boolean): () => void {
		this.checkConnection(actor, tab, connection);
		const key = this.key(actor, connection.viewerId);
		const previous = this.viewers.get(key);
		if (previous) this.disconnect(previous, true);
		const state: TabStream = this.streams.get(tab.id) ?? {
			tab, viewers: new Set(), disposed: false, resizing: false, pressed: new Map(),
		};
		this.streams.set(tab.id, state);
		clearTimeout(state.idle);
		const viewer: Viewer = {
			key, actor, token, state, connection, transport, valid, stop: new AbortController(),
			lastInputSeq: 0, lastAckSeq: 0, sentFrameSeq: 0, rateStart: performance.now(), rateCount: 0, pendingInputs: 0,
		};
		this.generations.delete(key);
		this.generations.set(key, { generation: connection.connGen, expires: Date.now() + 30 * 60_000 });
		this.pruneGenerations();
		this.viewers.set(key, viewer);
		state.viewers.add(viewer);
		state.sessionHash = actor.sessionHash;
		tab.viewers++;
		this.browser.renew(tab);

		this.scheduleMeta();
		this.pushFrame(viewer);
		void this.session(state).catch(() => {
			if (this.live(viewer)) transport.control({ type: "error", message: "Could not start the live browser." });
		});
		return () => this.disconnect(viewer);
	}

	private pruneGenerations(): void {
		const now = Date.now();
		for (const [key, generation] of this.generations) {
			if (!this.viewers.has(key) && (generation.expires <= now || this.generations.size > 4096)) this.generations.delete(key);
		}
	}

	resume(actor: Owner, viewerId: string): void {
		const viewer = this.viewers.get(this.key(actor, viewerId));
		if (viewer) this.pushFrame(viewer);
	}

	private permitted(viewer: Viewer): boolean {
		if (!viewer.valid()) return false;
		try {
			return this.browser.authorization.authorizeTabAccess(viewer.actor, viewer.state.tab.id, viewer.token) === viewer.state.tab;
		} catch {
			return false;
		}
	}

	private live(viewer: Viewer): boolean {
		if (viewer.stop.signal.aborted) return false;
		if (this.permitted(viewer)) return true;
		const { state } = viewer;
		if (state.tab.owner.kind === "ephemeral") this.dispose(state, true);
		else this.disconnect(viewer, true);
		return false;
	}

	private settings(state: TabStream) {
		return { format: "jpeg" as const, quality: state.tab.viewportMode === "mobile" ? 65 : 70 };
	}

	private dimensions(tab: BrowserTab) {
		return tab.page.viewportSize() ?? VIEWPORTS[tab.viewportMode === "mobile" ? "mobile" : "desktop"];
	}

	private session(state: TabStream): Promise<CDPSession> {
		return state.starting ??= (async () => {
			await this.stopping.get(state.tab.id);
			const { tab } = state;
			if (state.disposed) throw new Error("Browser stream closed");
			const cdp = await tab.page.context().newCDPSession(tab.page);
			state.cdp = cdp;
			try {
				if (state.disposed) throw new Error("Browser stream closed");
				if (!tab.page.viewportSize()) {
					const { cssLayoutViewport } = await cdp.send("Page.getLayoutMetrics");
					this.externalDimensions.set(tab, { width: cssLayoutViewport.clientWidth, height: cssLayoutViewport.clientHeight });
				}
				if (tab.viewportMode === "mobile") {
					await tab.page.setViewportSize(VIEWPORTS.mobile);
					await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
				}
				cdp.on("Page.screencastFrame", (frame) => {
					try {
						if (!state.disposed && !state.resizing) this.cacheFrame(state, frame.data);
					} finally {
						void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
					}
					this.deliverFrame(state);
				});
				const capture = this.captureFirst(state, cdp);
				await cdp.send("Page.startScreencast", { ...this.settings(state), everyNthFrame: 1 });
				void capture;
				return cdp;
			} catch (error) {
				await cdp.detach().catch(() => undefined);
				state.cdp = undefined;
				throw error;
			}
		})();
	}

	private externalDimensions = new WeakMap<BrowserTab, { width: number; height: number }>();

	private async captureFirst(state: TabStream, cdp: CDPSession): Promise<void> {
		try {
			const { data } = await cdp.send("Page.captureScreenshot", this.settings(state));
			if (state.disposed || state.latestFrame || state.resizing) return;
			this.cacheFrame(state, data);
			this.deliverFrame(state);
		} catch {
			// The screencast can still supply the first frame.
		}
	}

	private cacheFrame(state: TabStream, data: string): void {
		const { tab } = state;
		const { width, height } = tab.page.viewportSize() ?? this.externalDimensions.get(tab) ?? this.dimensions(tab);
		const frameSeq = (this.frameSequences.get(tab) ?? 0) + 1;
		this.frameSequences.set(tab, frameSeq);
		this.wipeFrame(state);
		state.latestFrame = { data: Buffer.from(data, "base64"), format: "jpeg", width, height, frameSeq };
	}

	private wipeFrame(state: TabStream): void {
		if (state.tab.owner.kind === "ephemeral") {
			state.latestFrame?.data.fill(0);
			state.latestFrame?.encoded?.fill(0);
		}
		state.latestFrame = undefined;
	}

	private deliverFrame(state: TabStream): void {
		for (const viewer of state.viewers) this.pushFrame(viewer);
	}

	private pushFrame(viewer: Viewer): void {
		const frame = viewer.state.latestFrame;
		if (!frame || frame.frameSeq <= viewer.sentFrameSeq || viewer.inFlightFrameSeq !== undefined ||
			viewer.transport.bufferedAmount() > BUFFER_LIMIT || !this.live(viewer)) return;
		viewer.sentFrameSeq = frame.frameSeq;
		if (viewer.transport.kind !== "legacy") viewer.inFlightFrameSeq = frame.frameSeq;
		viewer.transport.frame(frame, this.browser.tabUrl(viewer.state.tab));
	}

	private scopedTabs(actor: BrowserActor, tab: BrowserTab, token?: string): BrowserTab[] {
		const tree = [...tab.slot.tabs].filter((candidate) => candidate.rootTabId === tab.rootTabId);
		const candidates = tab.owner.kind === "ephemeral" ? tree : new Set([...this.browser.visibleTabs(actor), ...tree]);
		return [...candidates].filter((candidate) => {
			try {
				return this.browser.authorization.authorizeTabAccess(actor, candidate.id, token) === candidate;
			} catch {
				return false;
			}
		});
	}

	private tabSummary(tab: BrowserTab) {
		const { url, ...summary } = this.browser.tabSummary(tab);
		return { ...summary, url: tab.owner.kind === "ephemeral" ? redactedUrl(url) : url };
	}

	async metaFor(actor: BrowserActor, tabId: string, token?: string, viewer?: Viewer) {
		const tab = this.browser.authorization.authorizeTabAccess(actor, tabId, token);
		const state = this.streams.get(tabId);
		const history = await this.history(tab, state?.cdp);
		this.browser.authorization.authorizeTabAccess(actor, tabId, token);
		const tabs = this.scopedTabs(actor, tab, token).map((candidate) => this.tabSummary(candidate));
		const current = this.tabSummary(tab);
		const operator = state?.operator;
		return {
			type: "meta" as const, tabId, tabs,
			url: current.url, title: current.title, loading: current.loading, ...history,
			viewport: {
				...(tab.page.viewportSize() ?? this.externalDimensions.get(tab) ?? this.dimensions(tab)),
				mode: tab.viewportMode, locked: this.browser.viewportLocked(tab),
			},
			handoffId: tab.owner.kind === "ephemeral" ? tab.owner.handoffId : tab.handoff?.id,
			openerTabId: tab.openerTabId && tabs.some(({ id }) => id === tab.openerTabId) ? tab.openerTabId : undefined,
			isPopup: tab.isPopup,
			redacted: tab.owner.kind === "ephemeral" ? true : undefined,
			hasControl: viewer && (!operator || operator === viewer),
			controllerHint: viewer && operator && operator !== viewer ? "another viewer" : undefined,
		};
	}

	private async history(tab: BrowserTab, cdp?: CDPSession) {
		if (cdp) {
			const entries = await cdp.send("Page.getNavigationHistory").catch(() => undefined);
			if (entries) return { canGoBack: entries.currentIndex > 0, canGoForward: entries.currentIndex < entries.entries.length - 1 };
		}
		return tab.page.evaluate(() => {
			const navigation = (window as Window & { navigation?: { canGoBack: boolean; canGoForward: boolean } }).navigation;
			return { canGoBack: !!navigation?.canGoBack, canGoForward: !!navigation?.canGoForward };
		}).catch(() => ({ canGoBack: false, canGoForward: false }));
	}

	private scheduleMeta(): void {
		if (!this.viewers.size || this.metaTimer) return;
		this.metaTimer = setTimeout(() => {
			this.metaTimer = undefined;
			for (const viewer of this.viewers.values()) this.refreshMeta(viewer);
		}, 15);
		this.metaTimer.unref();
	}

	private refreshing = new Set<Viewer>();
	private dirtyMeta = new Set<Viewer>();

	private refreshMeta(viewer: Viewer): void {
		if (viewer.transport.kind === "legacy" || !this.live(viewer)) return;
		if (this.refreshing.has(viewer)) {
			this.dirtyMeta.add(viewer);
			return;
		}
		this.refreshing.add(viewer);
		void this.metaFor(viewer.actor, viewer.state.tab.id, viewer.token, viewer).then((meta) => {
			if (!this.live(viewer)) return;
			const serialized = JSON.stringify(meta);
			if (serialized !== viewer.lastMeta) {
				viewer.lastMeta = serialized;
				viewer.transport.control(meta);
			}
		}).catch(() => this.live(viewer)).finally(() => {
			this.refreshing.delete(viewer);
			if (this.dirtyMeta.delete(viewer)) this.refreshMeta(viewer);
		});
	}

	private keepAlive(): void {
		this.pruneGenerations();
		for (const viewer of this.viewers.values()) {
			if (!this.live(viewer)) continue;
			if (!viewer.transport.heartbeat()) {
				this.disconnect(viewer, true);
				continue;
			}
			this.browser.renew(viewer.state.tab);
			this.pushFrame(viewer);
			this.refreshMeta(viewer);
		}
	}

	private disconnect(viewer: Viewer, hard?: boolean): void {
		if (viewer.stop.signal.aborted) return;
		const { state } = viewer;
		viewer.stop.abort();
		this.viewers.delete(viewer.key);
		state.viewers.delete(viewer);
		state.tab.viewers--;
		if (hard !== undefined) viewer.transport.close(hard);
		if (state.operator === viewer) state.operator = undefined;
		if (state.pointerOwner === viewer && !state.disposed && state.cdp) {
			const cdp = state.cdp;
			void this.browser.withTab(state.tab, async () => {
				if (state.pointerOwner === viewer) await this.releasePointer(state, cdp);
			}).catch(() => undefined);
		}
		if (!state.viewers.size && !state.disposed) {
			state.idle = setTimeout(() => this.dispose(state, false), IDLE_MS);
			state.idle.unref();
		}
		this.scheduleMeta();
	}

	private dispose(state: TabStream, hard: boolean): void {
		if (state.disposed) return;
		state.disposed = true;
		clearTimeout(state.idle);
		this.streams.delete(state.tab.id);
		this.wipeFrame(state);
		for (const viewer of state.viewers) {
			if (!hard) viewer.transport.control({ type: "closed", tabId: state.tab.id });
			this.disconnect(viewer, hard);
		}
		const stopping = (async () => {
			await state.starting?.catch(() => undefined);
			if (state.cdp) {
				await state.cdp.send("Page.stopScreencast").catch(() => undefined);
				await state.cdp.detach().catch(() => undefined);
			}
		})();
		this.stopping.set(state.tab.id, stopping);
		void stopping.finally(() => {
			if (this.stopping.get(state.tab.id) === stopping) this.stopping.delete(state.tab.id);
		});
	}

	revokeSession(sessionHash: string): void {
		for (const state of this.streams.values()) {
			if (state.tab.owner.kind === "ephemeral" && state.sessionHash === sessionHash) this.dispose(state, true);
		}
		for (const viewer of this.viewers.values()) {
			if (viewer.actor.sessionHash === sessionHash) this.disconnect(viewer, true);
		}
	}

	revokeHandoff(handoffId: string): void {
		for (const state of this.streams.values()) {
			const owner = state.tab.owner;
			if ((owner.kind === "ephemeral" ? owner.handoffId : state.tab.handoff?.id) === handoffId) this.dispose(state, true);
		}
	}

	revokeAll(): void {
		for (const state of this.streams.values()) this.dispose(state, true);
	}

	closeTab(tabId: string): void {
		const state = this.streams.get(tabId);
		if (state) this.dispose(state, false);
	}

	async shutdown(): Promise<void> {
		this.closed = true;
		clearInterval(this.heartbeat);
		clearTimeout(this.metaTimer);
		for (const unsubscribe of this.unsubscribe) unsubscribe();
		this.revokeAll();
		this.generations.clear();
		await Promise.all(this.stopping.values());
	}

	async receiveWs(actor: Owner, tab: BrowserTab, connection: Connection, bytes: string | undefined): Promise<void> {
		const viewer = this.viewers.get(this.key(actor, connection.viewerId));
		if (viewer?.state.tab !== tab || viewer.connection.connGen !== connection.connGen || !this.live(viewer)) return;
		try {
			this.countMessage(viewer);
			const input = bytes === undefined ? undefined : JSON.parse(bytes) as unknown;
			await this.receive(viewer, input);
		} catch (error) {
			if (viewer.stop.signal.aborted) return;
			if (error instanceof BrowserStreamError && error.status === 429) {
				viewer.transport.control({ type: "error", message: error.message });
				this.disconnect(viewer, false);
			} else {
				viewer.transport.control({ type: "error", message: browserInputProblem(error).message });
			}
		}
	}

	async receivePost(actor: Owner, tab: BrowserTab, token: string | undefined, body: unknown, ack: boolean) {
		if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
		const input = body as Input;
		const connection = browserConnection(input.viewerId, input.connGen);
		const viewer = this.viewers.get(this.key(actor, connection.viewerId));
		if (viewer?.state.tab !== tab || viewer.connection.connGen !== connection.connGen || viewer.token !== token ||
			viewer.transport.kind !== "sse" || !this.live(viewer)) {
			throw new BrowserStreamError(409, "Stale browser connection.");
		}
		this.countMessage(viewer);
		if (ack !== (input.type === "ack")) invalid();
		return this.receive(viewer, input);
	}

	private countMessage(viewer: Viewer): void {
		const now = performance.now();
		if (now - viewer.rateStart >= 1000) {
			viewer.rateStart = now;
			viewer.rateCount = 0;
		}
		if (++viewer.rateCount > MAX_MESSAGES || viewer.pendingInputs >= MAX_MESSAGES) {
			throw new BrowserStreamError(429, "Too many browser messages.");
		}
	}

	private async receive(viewer: Viewer, raw: unknown) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
		const input = raw as Input;
		const { viewerId, connGen } = browserConnection(input.viewerId, input.connGen);
		const seq = input.inputSeq;
		if (viewerId !== viewer.connection.viewerId || connGen !== viewer.connection.connGen) throw new BrowserStreamError(409, "Stale browser connection.");
		if (!integer(seq)) invalid();
		if (input.type === "ack") {
			if (!integer(input.frameSeq) || seq <= viewer.lastAckSeq || input.frameSeq !== viewer.inFlightFrameSeq || seq === viewer.lastInputSeq) {
				throw new BrowserStreamError(409, "Stale frame acknowledgement.");
			}
			viewer.lastAckSeq = seq;
			viewer.inFlightFrameSeq = undefined;
			this.pushFrame(viewer);
			return { ok: true };
		}
		// SSE acknowledgements can overtake queued POST input. Order each lane and
		// serialize page mutations through the same lock used by agent/plugin actions.
		if (seq <= viewer.lastInputSeq || seq === viewer.lastAckSeq) throw new BrowserStreamError(409, "Stale browser input.");
		viewer.lastInputSeq = seq;
		const { tab } = viewer.state;
		viewer.pendingInputs++;
		try {
			if (input.type === "tab" && (input.action === "close" || input.action === "switch")) {
				const targetId = input.tabId === undefined ? tab.id : text(input.tabId);
				const target = this.scopedTabs(viewer.actor, tab, viewer.token).find(({ id }) => id === targetId);
				if (!target) throw new BrowserStreamError(404, "No such tab.");
				if (input.action === "close") {
					await this.browser.closeTab(target, viewer.stop.signal);
					return { ok: true };
				}
				// Viewers pick their own focus by opening the authorized target's stream.
				return { ok: true, tabId: target.id };
			}
			const result = await this.browser.withTab(tab, async (page, signal) => {
				if (!this.live(viewer)) throw new BrowserStreamError(409, "Stale browser connection.");
				return this.act(viewer, page, signal, input);
			}, viewer.stop.signal);
			this.scheduleMeta();
			return result;
		} finally {
			viewer.pendingInputs--;
		}
	}

	private async act(viewer: Viewer, page: Page, signal: AbortSignal, input: Input) {
		const { state } = viewer;
		const cdp = await this.session(state);
		signal.throwIfAborted();

		switch (input.type) {
			case "mouse":
				await this.mouse(viewer, cdp, input);
				if (input.action !== "move" && input.action !== "up") state.operator = viewer;
				break;
			case "wheel": {
				const { dx, dy } = input;
				if (typeof dx !== "number" || !Number.isFinite(dx) || typeof dy !== "number" || !Number.isFinite(dy)) invalid();
				await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point(input), deltaX: dx, deltaY: dy,
					modifiers: modifiers(input.modifiers).reduce((mask, mod) => mask | MODIFIERS[mod], 0) });
				break;
			}
			case "key": {
				const key = text(input.key);
				const mods = modifiers(input.modifiers).map((mod) => mod === "Meta" ? "Control" : mod);
				const shortcut = SHORTCUT_KEYS.has(key.toLowerCase()) && mods.includes("Control") && !mods.includes("Alt");
				if (!shortcut && !SPECIAL_KEYS.has(key)) invalid("Unsupported browser key.");
				const pressed: string[] = [];
				try {
					for (const mod of new Set(mods)) {
						pressed.push(mod);
						await page.keyboard.down(mod);
					}
					await page.keyboard.press(shortcut ? `Key${key.toUpperCase()}` : key);
				} finally {
					for (const mod of pressed.reverse()) await page.keyboard.up(mod).catch(() => undefined);
				}
				state.operator = viewer;
				break;
			}
			case "text":
				await page.keyboard.insertText(text(input.text));
				state.operator = viewer;
				break;
			case "nav":
				await this.navigate(cdp, input);
				break;
			case "tab": {
				if (input.action !== "new") invalid();
				const tab = await this.browser.openInteractiveTab(state.tab, input.url === undefined ? undefined : text(input.url), signal);
				return { ok: true, tabId: tab.id };
			}
			case "viewport":
				if (input.mode !== "desktop" && input.mode !== "mobile") invalid();
				await this.resize(state, cdp, input.mode);
				break;
			case "copy": {
				const selection = await page.evaluate(() => window.getSelection()?.toString() ?? "");
				if (this.live(viewer)) viewer.transport.control({ type: "clipboard", text: selection.slice(0, BROWSER_PAYLOAD_LIMIT) });
				break;
			}
			default:
				invalid();
		}
		return { ok: true };
	}

	private async navigate(cdp: CDPSession, input: Input): Promise<void> {
		switch (input.action) {
			case "goto": {
				const result = await cdp.send("Page.navigate", { url: navigationUrl(text(input.url)) });
				if (result.errorText && result.errorText !== "net::ERR_ABORTED") invalid("Could not load the browser address.");
				break;
			}
			case "back":
			case "forward": {
				const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
				const target = entries[currentIndex + (input.action === "back" ? -1 : 1)];
				if (target) await cdp.send("Page.navigateToHistoryEntry", { entryId: target.id });
				break;
			}
			case "reload":
				await cdp.send("Page.reload");
				break;
			case "stop":
				await cdp.send("Page.stopLoading");
				break;
			default:
				invalid();
		}
	}

	private async resize(state: TabStream, cdp: CDPSession, mode: "desktop" | "mobile"): Promise<void> {
		const { tab } = state;
		if (this.browser.viewportLocked(tab)) throw new BrowserStreamError(403, "This tab's viewport is locked.");
		if (tab.viewportMode === mode) return;
		state.resizing = true;
		this.wipeFrame(state);
		try {
			await cdp.send("Page.stopScreencast");
			await tab.page.setViewportSize(VIEWPORTS[mode]);
			await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: mode === "mobile" });
			this.browser.setTabViewportMode(tab, mode);
		} finally {
			state.resizing = false;
			if (!state.disposed) {
				await cdp.send("Page.startScreencast", { ...this.settings(state), everyNthFrame: 1 });
				void this.captureFirst(state, cdp);
			}
		}
	}

	private async mouse(viewer: Viewer, cdp: CDPSession, input: Input): Promise<void> {
		const { state } = viewer;
		const position = point(input);
		const mask = modifiers(input.modifiers).reduce((bits, mod) => bits | MODIFIERS[mod], 0);
		const action = input.action;
		if (action === "move") {
			if (!state.pointerOwner || state.pointerOwner === viewer) {
				for (const pointer of state.pressed.values()) Object.assign(pointer, position);
				await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...position, modifiers: mask, buttons: this.buttonMask(state) });
			}
			return;
		}
		if (action !== "down" && action !== "up" && action !== "click" && action !== "dblclick") invalid();
		const button = input.button === undefined ? "left" : text(input.button);
		if (!Object.hasOwn(BUTTONS, button)) invalid();
		const which = button as Button;
		const held = state.pressed.get(which);
		if (action === "up") {
			if (state.pointerOwner !== viewer) return;
			if (held) {
				await this.releaseButton(state, cdp, { ...held, ...position }, mask);
				state.lastClick = { ...held, ...position, time: performance.now() };
			} else {
				// A cancelled browser pointer can omit the original button.
				await this.releasePointer(state, cdp);
			}
			return;
		}
		if (state.pointerOwner && state.pointerOwner !== viewer) await this.releasePointer(state, cdp);
		const now = performance.now();
		const last = state.lastClick;
		const repeated = last?.button === which && now - last.time < 500 && Math.hypot(last.x - position.x, last.y - position.y) <= 4;
		// The canvas sends a dblclick after its two pointer sequences.
		if (action === "dblclick" && repeated && last.count === 2) return;
		const count = action === "dblclick" || (action === "down" && repeated && last.count === 1) ? 2 : 1;
		const pointer = { ...position, button: which, count, time: now };
		state.pointerOwner = viewer;
		state.pressed.set(which, pointer);
		try {
			await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...position, button: which, modifiers: mask,
				buttons: this.buttonMask(state), clickCount: count });
		} catch (error) {
			await this.releasePointer(state, cdp);
			throw error;
		}
		if (action !== "down") {
			await this.releaseButton(state, cdp, pointer, mask);
			state.lastClick = pointer;
		}
	}

	private buttonMask(state: TabStream): number {
		let mask = 0;
		for (const button of state.pressed.keys()) mask |= BUTTONS[button];
		return mask;
	}

	private async releaseButton(state: TabStream, cdp: CDPSession, pointer: Pointer, mask: number): Promise<void> {
		const { x, y, button, count } = pointer;
		state.pressed.delete(button);
		await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, modifiers: mask,
			buttons: this.buttonMask(state), clickCount: count });
	}

	private async releasePointer(state: TabStream, cdp: CDPSession): Promise<void> {
		for (const pointer of state.pressed.values()) await this.releaseButton(state, cdp, pointer, 0).catch(() => undefined);
		state.pointerOwner = undefined;
		state.lastClick = undefined;
	}
}

export function browserInputProblem(error: unknown): BrowserStreamError {
	if (error instanceof BrowserStreamError) return error;
	if (error instanceof ReelixError) {
		if (error.code === "not_found") return new BrowserStreamError(404, "No such tab.");
		if (error.code === "owner_only") return new BrowserStreamError(403, error.message);
		if (error.code === "invalid_input") return new BrowserStreamError(400, error.message);
	}
	if (error instanceof SyntaxError) return new BrowserStreamError(400, "Invalid browser input.");
	return new BrowserStreamError(503, "The browser could not complete the request.");
}
