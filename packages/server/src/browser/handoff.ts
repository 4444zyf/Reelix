import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AppEvent,
	type Reelix,
	ReelixError,
	errorMessage,
	expireOpenHandoffInbox,
	newId,
	originAllowed,
	settleHandoffInbox,
	upsertHandoffInbox,
} from "@reelix/core";
import type { BrowserContextOptions, Page } from "playwright-core";
import { navigationUrl } from "./actions.ts";
import { type BrowserActor, browserGrantCookie } from "./auth.ts";
import { detectTmpfsRoot } from "./ephemeral-launcher.ts";
import { LOOPBACK_BYPASS, browserProxy } from "./proxy.ts";
import type { BrowserService, BrowserTab } from "./service.ts";
import type { BrowserStreamHub } from "./stream.ts";

export type HandoffMode = "builtin" | "external";

export type HandoffState =
	| "pending"
	| "starting_builtin"
	| "active_builtin"
	| "active_external"
	| "completing"
	| "completed"
	| "cancelled"
	| "expired"
	| "failed";

export type HandoffViewport = "auto" | "desktop" | "mobile";

export type BuiltinCompletionRule =
	| { kind: "url_match"; prefix?: string; regex?: string; captureUrl?: boolean }
	| { kind: "cookie_present"; origin: string; names: string[] }
	| { kind: "dom_absent"; selector: string }
	| { kind: "signal" };

export type BuiltinHandoffSpec = {
	url: string;
	ephemeral?: boolean;
	profile?: string;
	proxy?: string;
	proxyBypass?: string;
	viewport?: HandoffViewport;
	completion?: BuiltinCompletionRule[];
	completionMatch?: "any" | "all";
	allowManualConfirm?: boolean;
};

export type ExternalCallbackSpec =
	| {
		kind: "manual_input";
		label: string;
		placeholder?: string;
		secret?: boolean;
		hint?: "redirect_url" | "code" | "token" | "cookie" | "text";
	}
	| {
		kind: "device_code";
		userCode: string;
		verificationUri: string;
		expiresInSeconds?: number;
	}
	| {
		kind: "http_callback";
		callbackId: string;
		callbackUrl: string;
		loopback?: boolean;
	}
	| { kind: "confirm"; label?: string };

export type ExternalHandoffSpec = {
	url: string;
	instructions?: string;
	callbacks: ExternalCallbackSpec[];
};

export type HandoffModes =
	| { builtin: BuiltinHandoffSpec; external?: ExternalHandoffSpec }
	| { builtin?: BuiltinHandoffSpec; external: ExternalHandoffSpec };

export type HandoffRequest = HandoffModes & {
	title: string;
	description?: string;
	dedupeKey?: string;
	presentation: "foreground" | "background";
	ttlSeconds?: number;
	inbox?: { urgent?: boolean; image?: Uint8Array; threadId?: string; jobRunId?: string };
	transferPage?: string;
};

export type HandoffSummary = {
	id: string;
	owner: string;
	title: string;
	state: HandoffState;
	modes: HandoffMode[];
	recommendedMode?: HandoffMode;
	expiresAt: string;
	inboxId?: string;
	threadId?: string;
};

export type HandoffExternalCallbackView =
	| Omit<Extract<ExternalCallbackSpec, { kind: "http_callback" }>, "callbackId">
	| Exclude<ExternalCallbackSpec, { kind: "http_callback" }>;

export type HandoffDetail = HandoffSummary & {
	description?: string;
	attemptGen: number;
	builtin?: { viewport: HandoffViewport; allowManualConfirm: boolean; ephemeral?: boolean };
	external?: { url: string; instructions?: string; callbacks: HandoffExternalCallbackView[] };
	builtinDisabledReason?: string;
	error?: string;
	tabId?: string;
};

export type HandoffResult =
	| {
		status: "completed";
		mode: HandoffMode;
		input?: string;
		callbackParams?: Record<string, string>;
		finalUrl?: string;
	}
	| { status: "retryable_error"; error: string }
	| { status: "cancelled" | "expired" }
	| { status: "failed"; error: string };

export type HandoffWaitResult =
	| {
		status: "candidate";
		attemptGen: number;
		mode: HandoffMode;
		input?: string;
		callbackParams?: Record<string, string>;
		finalUrl?: string;
	}
	| Exclude<HandoffResult, { status: "retryable_error" }>;

export type PreparedCallback = {
	callbackId: string;
	callbackUrl: string;
	expiresAt: string;
};

type TerminalResult = Exclude<HandoffResult, { status: "retryable_error" }>;
type CandidateResult = Extract<HandoffWaitResult, { status: "candidate" }>;
type OwnerActor = Extract<BrowserActor, { kind: "owner" }>;

type CallbackRecord = {
	callbackId: string;
	owner: string;
	nonceHash: Buffer;
	expiresAtMs: number;
	callbackUrl: string;
	handoffId?: string;
	attemptGen?: number;
	consumed: boolean;
	invalidated: boolean;
};

type Waiter = {
	resolve(result: HandoffWaitResult): void;
	cleanup(): void;
};

type HandoffRecord = {
	id: string;
	owner: string;
	title: string;
	description?: string;
	dedupeKey?: string;
	presentation: "foreground" | "background";
	state: HandoffState;
	prevState?: "active_builtin" | "active_external" | "pending";
	attemptGen: number;
	modes: HandoffMode[];
	recommendedMode?: HandoffMode;
	builtin?: BuiltinHandoffSpec;
	external?: ExternalHandoffSpec;
	builtinDisabledReason?: string;
	expiresAtMs: number;
	inboxId?: string;
	threadId?: string;
	tab?: BrowserTab;
	tabOwnedByHandoff: boolean;
	releaseHold?: () => void;
	ephemeralProxy?: BrowserContextOptions["proxy"] | null;
	error?: string;
	irreversible: boolean;
	cancelAfterExchange: boolean;
	finalizedAtMs?: number;
	terminalResolvers: (() => void)[];
	lastCandidate?: CandidateResult;
	pendingQueue: HandoffWaitResult[];
	waiters: Waiter[];
	terminalResult?: TerminalResult;
	boundCallbacks: Set<string>;
	initialCallbackIds: Set<string>;
	ttlTimer?: NodeJS.Timeout;
	stopWatchers?: () => void;
	signalCleanup?: () => void;
	onCandidate?: (candidate: CandidateResult) => void;
	onFinalize?: (result: TerminalResult) => void;
};

export type StartHandoffOptions = {
	signal?: AbortSignal;
	transferredTab?: BrowserTab;
	ephemeralProxy?: BrowserContextOptions["proxy"] | null;
	onCandidate?: (candidate: CandidateResult) => void;
	onFinalize?: (result: TerminalResult) => void;
	jobRunId?: string;
	source?: string;
	forPlugin?: string;
	recommendedMode?: HandoffMode;
	builtinDisabledReason?: string;
};

const DEFAULT_TTL_SECONDS = 900;
const MIN_TTL_SECONDS = 10;
const MAX_TTL_SECONDS = 3600;
const MAX_PLUGIN_HANDOFFS = 3;
const RETENTION_MS = 30 * 60_000;
const MAX_TERMINAL_RECORDS = 200;
const PRUNE_INTERVAL_MS = 5 * 60_000;
const IMAGE_LIMIT = 5_000_000;
const COMPLETION_POLL_MS = 1500;
const CALLBACK_QUERY_ALLOWLIST = new Set(["code", "state", "error", "error_description", "oauth_token", "oauth_verifier"]);
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TERMINAL_STATES = new Set<HandoffState>(["completed", "cancelled", "expired", "failed"]);
const TMPFS_UNAVAILABLE_REASON = "Built-in browser sign-in is disabled because no memory-backed tmpfs is available. Use your own browser or enable browser.allow_disk_ephemeral_oauth.";

const hashNonce = (nonce: string): Buffer => createHash("sha256").update(nonce).digest();

function sanitizeShortError(text: string): string {
	return text
		.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, "[url]")
		.replace(/([?&](?:code|state|token|access_token|refresh_token|id_token|client_secret|apikey|api_key|nonce)=)[^&\s"']+/gi, "$1[redacted]")
		.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
		.trim()
		.slice(0, 300);
}

function clampTtl(ttlSeconds?: number): number {
	if (ttlSeconds === undefined) return DEFAULT_TTL_SECONDS;
	if (typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds)) return DEFAULT_TTL_SECONDS;
	return Math.max(MIN_TTL_SECONDS, Math.min(MAX_TTL_SECONDS, Math.trunc(ttlSeconds)));
}

function isTerminal(state: HandoffState): boolean {
	return TERMINAL_STATES.has(state);
}

function validateHttpUrl(value: string, label: string): string {
	try {
		return navigationUrl(value);
	} catch {
		throw new ReelixError("invalid_input", `${label} must be an HTTP or HTTPS URL.`);
	}
}

function modesOf(request: { builtin?: BuiltinHandoffSpec; external?: ExternalHandoffSpec }): HandoffMode[] {
	const modes: HandoffMode[] = [];
	if (request.builtin) modes.push("builtin");
	if (request.external) modes.push("external");
	if (!modes.length) throw new ReelixError("invalid_input", "A browser handoff must declare builtin and/or external mode.");
	return modes;
}

function sanitizeExternalForView(external: ExternalHandoffSpec): NonNullable<HandoffDetail["external"]> {
	return {
		url: external.url,
		...(external.instructions ? { instructions: external.instructions } : {}),
		callbacks: external.callbacks.map((cb) => {
			if (cb.kind === "http_callback") {
				return {
					kind: "http_callback",
					callbackUrl: cb.callbackUrl,
					...(cb.loopback ? { loopback: true } : {}),
				};
			}
			return { ...cb };
		}),
	};
}

function parseOrigin(raw: string): string | undefined {
	try {
		const url = new URL(raw);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return undefined;
		return url.origin;
	} catch {
		return undefined;
	}
}

export class BrowserHandoffManager {
	private handoffs = new Map<string, HandoffRecord>();
	private callbacks = new Map<string, CallbackRecord>();
	private startingBuiltin = new Map<string, Promise<{ tabId: string; view: HandoffDetail; grantCookie?: string }>>();
	private app: Reelix;
	private browser: BrowserService;
	private streamHub: BrowserStreamHub;
	private started = false;
	private stopped = false;
	private pruneTimer?: NodeJS.Timeout;

	constructor(app: Reelix, browser: BrowserService, streamHub: BrowserStreamHub) {
		this.app = app;
		this.browser = browser;
		this.streamHub = streamHub;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		expireOpenHandoffInbox(this.app);
		this.app.events.on("event", this.onEvent);
		this.pruneTimer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
		this.pruneTimer.unref();
	}

	async shutdown(): Promise<void> {
		this.stopped = true;
		clearInterval(this.pruneTimer);
		this.pruneTimer = undefined;
		this.app.events.off("event", this.onEvent);
		const open = [...this.handoffs.values()].filter((h) => !isTerminal(h.state));
		await Promise.allSettled(open.map(async (h) => {
			h.attemptGen++;
			await this.finalize(h, "cancelled");
		}));
	}

	private prune(now = Date.now()): void {
		const cutoff = now - RETENTION_MS;
		const terminal: HandoffRecord[] = [];
		for (const h of this.handoffs.values()) {
			if (!isTerminal(h.state)) continue;
			if ((h.finalizedAtMs ?? 0) <= cutoff) this.handoffs.delete(h.id);
			else terminal.push(h);
		}
		if (terminal.length > MAX_TERMINAL_RECORDS) {
			terminal.sort((a, b) => (a.finalizedAtMs ?? 0) - (b.finalizedAtMs ?? 0));
			for (const h of terminal.slice(0, terminal.length - MAX_TERMINAL_RECORDS)) this.handoffs.delete(h.id);
		}
		for (const [id, cb] of this.callbacks) {
			if (cb.expiresAtMs <= cutoff || (cb.consumed && cb.expiresAtMs <= now)) this.callbacks.delete(id);
		}
	}

	getState(id: string): HandoffState | undefined {
		return this.handoffs.get(id)?.state;
	}

	private onEvent = (event: AppEvent) => {
		const record = event as { type: string; id?: unknown; status?: unknown; by?: unknown };
		if (record.type === "inbox" && record.status === "dismissed" && record.by !== "system:handoff" && typeof record.id === "string") {
			for (const h of this.handoffs.values()) {
				if (h.inboxId === record.id && !isTerminal(h.state)) {
					void this.cancelInternal(h);
				}
			}
		}
	};

	private emit(h: HandoffRecord): void {
		this.app.emit({ type: "browser_handoff", id: h.id, state: h.state });
	}

	private saveInboxImage(owner: string, bytes: Uint8Array): string {
		if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > IMAGE_LIMIT) {
			throw new ReelixError("invalid_input", `Handoff inbox image must be bytes of at most ${IMAGE_LIMIT / 1_000_000} MB.`);
		}
		const folder = owner.startsWith("plugin:") ? owner.slice(7) : "system";
		const dir = join(this.app.paths.cache, "handoff-images", folder);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = join(dir, `${newId("img_")}.png`);
		writeFileSync(path, bytes, { mode: 0o600 });
		try { chmodSync(path, 0o600); } catch {}
		return path;
	}

	private summary(h: HandoffRecord): HandoffSummary {
		return {
			id: h.id,
			owner: h.owner,
			title: h.title,
			state: h.state,
			modes: [...h.modes],
			...(h.recommendedMode ? { recommendedMode: h.recommendedMode } : {}),
			expiresAt: new Date(h.expiresAtMs).toISOString(),
			...(h.inboxId ? { inboxId: h.inboxId } : {}),
			...(h.threadId ? { threadId: h.threadId } : {}),
		};
	}

	private require(id: string): HandoffRecord {
		const h = this.handoffs.get(id);
		if (!h) throw new ReelixError("not_found", "No such browser handoff.");
		return h;
	}

	private requireOwner(owner: string, id: string): HandoffRecord {
		const h = this.require(id);
		if (h.owner !== owner) throw new ReelixError("owner_only", "This browser handoff belongs to another owner.");
		return h;
	}

	prepareCallback(owner: string, options: { ttlSeconds?: number; origin?: string; host?: string } = {}): PreparedCallback {
		this.prune();
		let base = this.app.config.web.public_url ? parseOrigin(this.app.config.web.public_url) : undefined;
		if (!base && options.origin) {
			const candidate = parseOrigin(options.origin);
			if (candidate && originAllowed(this.app, candidate, options.host)) base = candidate;
		}
		if (!base) {
			throw new ReelixError("invalid_config", "Configure web.public_url before generating a browser handoff callback URL.");
		}
		const ttl = clampTtl(options.ttlSeconds);
		const callbackId = newId("cb_");
		const nonce = randomBytes(32).toString("base64url");
		const expiresAtMs = Date.now() + ttl * 1000;
		const callbackUrl = `${base}/api/browser/handoffs/${encodeURIComponent(callbackId)}/callback?nonce=${encodeURIComponent(nonce)}`;
		this.callbacks.set(callbackId, {
			callbackId,
			owner,
			nonceHash: hashNonce(nonce),
			expiresAtMs,
			callbackUrl,
			consumed: false,
			invalidated: false,
		});
		return { callbackId, callbackUrl, expiresAt: new Date(expiresAtMs).toISOString() };
	}

	startHandoff(owner: string, request: HandoffRequest, opts: StartHandoffOptions = {}): HandoffRecord {
		if (this.stopped) throw new ReelixError("unavailable", "The browser handoff manager is shutting down.");
		this.prune();
		const modes = modesOf(request);
		if (typeof request.title !== "string" || !request.title.trim()) {
			throw new ReelixError("invalid_input", "A browser handoff requires a title.");
		}
		if (opts.signal?.aborted) throw new ReelixError("cancelled", "Browser handoff aborted before starting.");

		const builtin = request.builtin ? this.validateBuiltin(owner, request.builtin) : undefined;
		const { external, callbackIds } = request.external
			? this.validateExternal(owner, request.external)
			: { external: undefined, callbackIds: new Set<string>() };

		// Cancel an older open handoff with the same owner + dedupeKey.
		if (request.dedupeKey) {
			for (const existing of this.handoffs.values()) {
				if (existing.owner === owner && existing.dedupeKey === request.dedupeKey && !isTerminal(existing.state)) {
					existing.attemptGen++;
					void this.finalize(existing, "cancelled");
				}
			}
		}

		// Bound concurrent handoffs per plugin owner.
		if (owner.startsWith("plugin:")) {
			const activeCount = [...this.handoffs.values()].filter((h) => h.owner === owner && !isTerminal(h.state)).length;
			if (activeCount >= MAX_PLUGIN_HANDOFFS) {
				throw new ReelixError("busy", `Too many concurrent browser handoffs for ${owner} (limit ${MAX_PLUGIN_HANDOFFS}).`);
			}
		}

		const ttlSeconds = clampTtl(request.ttlSeconds);
		const now = Date.now();
		const id = newId("ho_");
		const expiresAtMs = now + ttlSeconds * 1000;
		const isPlugin = owner.startsWith("plugin:");
		const pluginId = isPlugin ? owner.slice(7) : undefined;

		let inboxId: string | undefined;
		if (request.presentation === "background" || request.inbox) {
			const image_path = request.inbox?.image ? this.saveInboxImage(owner, request.inbox.image) : undefined;
			const created = upsertHandoffInbox(this.app, {
				handoffId: id,
				handoffState: "pending",
				owner,
				title: request.title.trim(),
				body: request.description ?? "",
				image_path,
				source: opts.source ?? owner,
				job_run_id: request.inbox?.jobRunId ?? opts.jobRunId,
				dedupeKey: request.dedupeKey,
				urgent: request.inbox?.urgent ?? true,
				forPlugin: opts.forPlugin ?? pluginId,
				modes,
			});
			inboxId = created.id;
		}

		let transferredTab: BrowserTab | undefined;
		let tabOwnedByHandoff = false;
		let releaseHold: (() => void) | undefined;
		if (opts.transferredTab) {
			transferredTab = opts.transferredTab;
			tabOwnedByHandoff = true;
			this.browser.attachHandoff(transferredTab, id);
			releaseHold = this.browser.holdTab(transferredTab, ttlSeconds * 1000, opts.signal);
		}

		const record: HandoffRecord = {
			id,
			owner,
			title: request.title.trim().slice(0, 160),
			...(request.description ? { description: request.description.slice(0, 1000) } : {}),
			...(request.dedupeKey ? { dedupeKey: request.dedupeKey } : {}),
			presentation: request.presentation,
			state: "pending",
			attemptGen: 0,
			modes,
			recommendedMode: opts.recommendedMode,
			builtin,
			external,
			builtinDisabledReason: opts.builtinDisabledReason,
			expiresAtMs,
			inboxId,
			threadId: request.inbox?.threadId,
			tab: transferredTab,
			tabOwnedByHandoff,
			releaseHold,
			ephemeralProxy: opts.ephemeralProxy,
			irreversible: false,
			cancelAfterExchange: false,
			terminalResolvers: [],
			pendingQueue: [],
			waiters: [],
			boundCallbacks: new Set(),
			initialCallbackIds: callbackIds,
			onCandidate: opts.onCandidate,
			onFinalize: opts.onFinalize,
		};

		// Bind callbacks referenced at creation time to this handoff so they cannot be hijacked.
		for (const cbId of callbackIds) {
			const cb = this.callbacks.get(cbId);
			if (cb) {
				cb.handoffId = id;
				record.boundCallbacks.add(cbId);
			}
		}

		const ttlTimer = setTimeout(() => {
			if (isTerminal(record.state)) return;
			if (record.state === "completing" && record.irreversible) {
				record.cancelAfterExchange = false;
				return;
			}
			record.attemptGen++;
			void this.finalize(record, "expired");
		}, ttlSeconds * 1000);
		ttlTimer.unref();
		record.ttlTimer = ttlTimer;

		if (opts.signal) {
			const onAbort = () => {
				if (!isTerminal(record.state)) void this.cancelInternal(record);
			};
			opts.signal.addEventListener("abort", onAbort, { once: true });
			record.signalCleanup = () => opts.signal!.removeEventListener("abort", onAbort);
		}

		this.handoffs.set(id, record);
		this.emit(record);
		return record;
	}

	private validateBuiltin(owner: string, spec: BuiltinHandoffSpec): BuiltinHandoffSpec {
		const url = validateHttpUrl(spec.url, "builtin.url");
		if (owner.startsWith("plugin:") && spec.ephemeral) {
			throw new ReelixError("owner_only", "Plugins cannot open ephemeral browser handoffs.");
		}
		if (spec.profile !== undefined && !PROFILE_RE.test(spec.profile)) {
			throw new ReelixError("invalid_input", "Invalid browser profile name.");
		}
		if (spec.completion) {
			for (const rule of spec.completion) {
				if (rule.kind === "url_match" && rule.regex) {
					try { new RegExp(rule.regex); } catch { throw new ReelixError("invalid_input", "Invalid completion regex."); }
				}
				if (rule.kind === "cookie_present" && !parseOrigin(rule.origin)) {
					throw new ReelixError("invalid_input", "cookie_present origin must be an HTTP or HTTPS origin.");
				}
			}
		}
		return {
			...spec,
			url,
			viewport: spec.viewport ?? "auto",
			completionMatch: spec.completionMatch ?? "any",
			allowManualConfirm: spec.allowManualConfirm === true,
		};
	}

	private validateExternal(owner: string, spec: ExternalHandoffSpec, allowHandoffId?: string): { external: ExternalHandoffSpec; callbackIds: Set<string> } {
		let url = validateHttpUrl(spec.url, "external.url");
		const callbackIds = new Set<string>();
		let substitutedUrl: string | undefined;
		const now = Date.now();
		for (const cb of spec.callbacks) {
			if (cb.kind === "device_code") validateHttpUrl(cb.verificationUri, "device_code.verificationUri");
			if (cb.kind === "http_callback") {
				if (owner === "system:model-login" && cb.callbackId === "loopback" && cb.loopback) continue;
				if (!cb.callbackId) throw new ReelixError("invalid_input", "http_callback requires a callbackId from prepareCallback().");
				const record = this.callbacks.get(cb.callbackId);
				if (!record || record.owner !== owner) throw new ReelixError("not_found", "Unknown callbackId.");
				if (record.invalidated || record.consumed) throw new ReelixError("conflict", "That callbackId has already been used or invalidated.");
				if (record.expiresAtMs <= now) throw new ReelixError("expired", "That callbackId has expired.");
				if (record.handoffId && record.handoffId !== allowHandoffId) {
					throw new ReelixError("conflict", "That callbackId is already bound to another handoff.");
				}
				callbackIds.add(record.callbackId);
				substitutedUrl = record.callbackUrl;
			}
		}
		if (substitutedUrl && url.includes("{{callbackUrl}}")) {
			url = validateHttpUrl(url.replaceAll("{{callbackUrl}}", encodeURIComponent(substitutedUrl)), "external.url");
		}
		return { external: { ...spec, url, callbacks: spec.callbacks.map((c) => ({ ...c })) }, callbackIds };
	}

	updateExternal(id: string, external: ExternalHandoffSpec): void {
		const h = this.handoffs.get(id);
		if (!h || isTerminal(h.state)) return;
		const validated = this.validateExternal(h.owner, external, h.id);
		h.external = validated.external;
		for (const cbId of validated.callbackIds) {
			const cb = this.callbacks.get(cbId);
			if (cb) {
				cb.handoffId = h.id;
				h.boundCallbacks.add(cbId);
			}
		}
		if (!h.modes.includes("external")) h.modes.push("external");
		this.emit(h);
	}

	updateDescription(id: string, description: string | undefined): void {
		const h = this.handoffs.get(id);
		if (!h || isTerminal(h.state)) return;
		h.description = description?.slice(0, 1000);
		this.emit(h);
	}

	setRecommendedMode(id: string, mode: HandoffMode | undefined): void {
		const h = this.handoffs.get(id);
		if (!h || isTerminal(h.state)) return;
		h.recommendedMode = mode && h.modes.includes(mode) ? mode : undefined;
		this.emit(h);
	}

	markIrreversible(id: string): void {
		const h = this.handoffs.get(id);
		if (h && !isTerminal(h.state)) h.irreversible = true;
	}

	list(_actor: OwnerActor): HandoffSummary[] {
		return [...this.handoffs.values()].map((h) => this.summary(h));
	}

	async detail(actor: OwnerActor, id: string, grantToken?: string): Promise<HandoffDetail> {
		const h = this.require(id);
		let builtinDisabledReason = h.builtinDisabledReason;
		if (!builtinDisabledReason && h.builtin?.ephemeral && !this.app.config.browser.allow_disk_ephemeral_oauth) {
			if (!(await detectTmpfsRoot())) builtinDisabledReason = TMPFS_UNAVAILABLE_REASON;
		}
		let tabId: string | undefined;
		if (h.tab && !h.tab.page.isClosed() && !h.tab.slot.closing) {
			if (h.tab.owner.kind === "ephemeral") {
				try {
					this.browser.authorization.authorizeTabAccess(actor, h.tab.id, grantToken);
					tabId = h.tab.id;
				} catch {
					// Never leak ephemeral tabId without a valid viewGrant.
				}
			} else {
				tabId = h.tab.id;
			}
		}
		return {
			...this.summary(h),
			...(h.description ? { description: h.description } : {}),
			attemptGen: h.attemptGen,
			...(h.builtin ? {
				builtin: {
					viewport: h.builtin.viewport ?? "auto",
					allowManualConfirm: h.builtin.allowManualConfirm === true,
					...(h.builtin.ephemeral ? { ephemeral: true } : {}),
				},
			} : {}),
			...(h.external ? { external: sanitizeExternalForView(h.external) } : {}),
			...(builtinDisabledReason ? { builtinDisabledReason } : {}),
			...(h.error && h.state !== "completed" ? { error: h.error } : {}),
			...(tabId ? { tabId } : {}),
		};
	}

	async startBuiltin(actor: OwnerActor, id: string, secure: boolean): Promise<{ tabId: string; view: HandoffDetail; grantCookie?: string }> {
		while (this.startingBuiltin.has(id)) {
			await this.startingBuiltin.get(id)!.catch(() => undefined);
		}
		const work = this.startBuiltinAttempt(actor, id, secure);
		this.startingBuiltin.set(id, work);
		try {
			return await work;
		} finally {
			if (this.startingBuiltin.get(id) === work) this.startingBuiltin.delete(id);
		}
	}

	private async startBuiltinAttempt(actor: OwnerActor, id: string, secure: boolean): Promise<{ tabId: string; view: HandoffDetail; grantCookie?: string }> {
		const h = this.require(id);
		if (!h.builtin) throw new ReelixError("invalid_input", "This handoff does not support the built-in browser.");
		if (isTerminal(h.state) || h.state === "completing") {
			throw new ReelixError("conflict", "This handoff cannot switch to the built-in browser right now.");
		}

		// Check tmpfs gate before altering state so external mode stays intact.
		if (h.builtin.ephemeral && !this.app.config.browser.allow_disk_ephemeral_oauth) {
			if (!(await detectTmpfsRoot())) {
				h.builtinDisabledReason = TMPFS_UNAVAILABLE_REASON;
				throw new ReelixError("no_tmpfs", TMPFS_UNAVAILABLE_REASON);
			}
		}

		const remainingMs = h.expiresAtMs - Date.now();
		if (remainingMs <= 0) {
			await this.finalize(h, "expired");
			throw new ReelixError("expired", "This browser handoff has expired.");
		}

		// Re-check after await (state may have changed concurrently during tmpfs probe).
		const currentState = h.state as HandoffState;
		if (isTerminal(currentState) || currentState === "completing") {
			throw new ReelixError("conflict", "This handoff cannot switch to the built-in browser right now.");
		}

		// If the built-in session is already open and live, rotate its viewGrant without discarding page state.
		const liveTab = h.tab && !h.tab.page.isClosed() && !h.tab.slot.closing ? h.tab : undefined;
		if (h.state === "active_builtin" && liveTab) {
			let grantCookie: string | undefined;
			let grantToken: string | undefined;
			if (liveTab.owner.kind === "ephemeral") {
				const ttlLeft = Math.max(1, Math.ceil(remainingMs / 1000));
				grantCookie = this.browser.authorization.issueViewGrant(
					actor,
					{ handoffId: h.id, attemptGen: liveTab.owner.attemptGen, rootTabId: liveTab.rootTabId },
					ttlLeft,
					secure,
				);
				grantToken = /reelix_browser_grant=([^;]+)/.exec(grantCookie)?.[1];
			}
			return { tabId: liveTab.id, view: await this.detail(actor, h.id, grantToken), grantCookie };
		}

		const myGen = ++h.attemptGen;
		h.error = undefined;
		h.stopWatchers?.();
		h.stopWatchers = undefined;
		this.invalidateAttemptCallbacks(h);
		this.browser.authorization.revokeHandoff(h.id);
		h.state = "starting_builtin";
		if (h.inboxId) settleHandoffInbox(this.app, h.inboxId, "starting_builtin");
		this.emit(h);

		const isCurrent = () => h.attemptGen === myGen && !isTerminal(h.state) && h.state === "starting_builtin";

		let openedTab: BrowserTab | undefined;
		let openedToken: symbol | number | undefined;
		let ownsOpenedTab = false;
		let openedEphemeral = false;
		const existingTab = h.tab && !h.tab.page.isClosed() && !h.tab.slot.closing && h.tab.owner.kind !== "ephemeral" ? h.tab : undefined;

		try {
			if (existingTab) {
				openedTab = existingTab;
			} else if (h.builtin.ephemeral) {
				const proxy = h.ephemeralProxy !== undefined
					? h.ephemeralProxy
					: h.builtin.proxy
						? { server: h.builtin.proxy.replace(/^socks:/i, "socks5:"), bypass: h.builtin.proxyBypass ?? LOOPBACK_BYPASS }
						: browserProxy(this.app.config, { bypass: h.builtin.proxyBypass ?? LOOPBACK_BYPASS });
				openedEphemeral = true;
				openedTab = await this.browser.openEphemeral(
					{ kind: "ephemeral", handoffId: h.id, attemptGen: myGen },
					{ proxy: proxy ?? null },
				);
				openedToken = openedTab.slot.ephemeralToken;
				ownsOpenedTab = true;
				if (!isCurrent()) {
					await this.browser.closeEphemeral(h.id, openedToken).catch(() => undefined);
					throw new ReelixError("conflict", "This browser handoff moved to another attempt.");
				}
				await this.browser.withTab(openedTab, async (page, signal) => {
					await page.goto(h.builtin!.url, { waitUntil: "domcontentloaded", timeout: 45_000, signal });
				}).catch(() => undefined);
			} else if (h.owner.startsWith("plugin:") && h.builtin.profile) {
				const pluginId = h.owner.slice(7);
				openedTab = await this.browser.openPluginHandoffTab(pluginId, h.builtin.profile, h.id, h.builtin.url);
				ownsOpenedTab = true;
			} else {
				openedTab = await this.browser.openOwnerHandoffTab(h.id, h.builtin.url);
				ownsOpenedTab = true;
			}

			if (!isCurrent()) {
				if (ownsOpenedTab) {
					if (openedEphemeral) await this.browser.closeEphemeral(h.id, openedToken).catch(() => undefined);
					else if (openedTab) await this.browser.closeTab(openedTab).catch(() => undefined);
				}
				throw new ReelixError("conflict", "This browser handoff moved to another attempt.");
			}

			h.tab = openedTab;
			if (ownsOpenedTab) h.tabOwnedByHandoff = true;
			if (!h.releaseHold) h.releaseHold = this.browser.holdTab(openedTab, Math.max(1000, h.expiresAtMs - Date.now()));
			h.state = "active_builtin";
			if (h.inboxId) settleHandoffInbox(this.app, h.inboxId, "active_builtin");
			this.attachCompletionWatchers(h, openedTab, myGen);

			let grantCookie: string | undefined;
			let grantToken: string | undefined;
			if (openedTab.owner.kind === "ephemeral") {
				const ttlLeft = Math.max(1, Math.ceil((h.expiresAtMs - Date.now()) / 1000));
				grantCookie = this.browser.authorization.issueViewGrant(
					actor,
					{ handoffId: h.id, attemptGen: myGen, rootTabId: openedTab.rootTabId },
					ttlLeft,
					secure,
				);
				grantToken = /reelix_browser_grant=([^;]+)/.exec(grantCookie)?.[1];
			}

			this.emit(h);
			return { tabId: openedTab.id, view: await this.detail(actor, h.id, grantToken), grantCookie };
		} catch (error) {
			if (error instanceof ReelixError && error.code === "conflict") throw error;
			if (openedEphemeral && ownsOpenedTab) {
				await this.browser.closeEphemeral(h.id, openedToken).catch(() => undefined);
			}
			const clean = sanitizeShortError(errorMessage(error)) || "Could not start the built-in browser.";
			if (!isCurrent()) throw error;
			if (h.modes.includes("external")) {
				h.state = "pending";
				h.error = clean;
				if (h.inboxId) settleHandoffInbox(this.app, h.inboxId, "pending");
				this.emit(h);
				throw new ReelixError("unavailable", clean);
			}
			await this.finalize(h, "failed", clean);
			throw new ReelixError("unavailable", clean);
		}
	}

	async startExternal(actor: OwnerActor, id: string, secure: boolean): Promise<{ view: HandoffDetail; clearGrantCookie: string }> {
		const h = this.require(id);
		if (!h.external) throw new ReelixError("invalid_input", "This handoff does not support an external browser.");
		if (isTerminal(h.state) || h.state === "completing") {
			throw new ReelixError("conflict", "This handoff cannot switch to an external browser right now.");
		}
		const myGen = ++h.attemptGen;
		h.error = undefined;
		h.stopWatchers?.();
		h.stopWatchers = undefined;
		this.browser.authorization.revokeHandoff(h.id);
		this.streamHub.revokeHandoff(h.id);
		if (h.tab?.owner.kind === "ephemeral") {
			const token = h.tab.slot.ephemeralToken;
			await this.browser.closeEphemeral(h.id, token).catch(() => undefined);
			h.tab = undefined;
			h.releaseHold?.();
			h.releaseHold = undefined;
		}
		// Invalidate any previously bound external attempt callbacks, then bind fresh unused ones if any remain.
		this.invalidateAttemptCallbacks(h);
		for (const cbId of h.boundCallbacks) {
			const cb = this.callbacks.get(cbId);
			if (cb && !cb.invalidated && !cb.consumed && cb.attemptGen === undefined && cb.expiresAtMs > Date.now()) {
				cb.attemptGen = myGen;
			}
		}
		h.state = "active_external";
		if (h.inboxId) settleHandoffInbox(this.app, h.inboxId, "active_external");
		this.emit(h);
		return { view: await this.detail(actor, h.id), clearGrantCookie: browserGrantCookie("", 0, secure) };
	}

	submit(actor: OwnerActor, id: string, payload: { value?: unknown; confirm?: unknown }): Promise<HandoffDetail> {
		const h = this.require(id);
		if (isTerminal(h.state) || h.state === "completing") {
			throw new ReelixError("conflict", "This handoff is not accepting input right now.");
		}
		if (!h.external) throw new ReelixError("invalid_input", "This handoff does not accept external submissions.");
		const isConfirm = payload.confirm === true;
		const hasManual = h.external.callbacks.some((cb) => cb.kind === "manual_input");
		const hasConfirm = h.external.callbacks.some((cb) => cb.kind === "confirm");

		const allowedInState = h.state === "active_external"
			|| (h.state === "pending" && !h.modes.includes("builtin"))
			|| (h.state === "active_builtin" && !isConfirm && hasManual);
		if (!allowedInState) {
			throw new ReelixError("conflict", "Switch to the external browser option before submitting.");
		}

		if (isConfirm) {
			if (!hasConfirm) throw new ReelixError("invalid_input", "This handoff does not accept manual confirmation.");
			this.enterCompleting(h, {
				status: "candidate",
				attemptGen: h.attemptGen,
				mode: "external",
			});
			return this.detail(actor, h.id);
		}
		if (!hasManual) throw new ReelixError("invalid_input", "This handoff is not asking for manual input.");
		if (typeof payload.value !== "string" || !payload.value.length || payload.value.length > 16_384) {
			throw new ReelixError("invalid_input", "Enter a non-empty value.");
		}
		this.enterCompleting(h, {
			status: "candidate",
			attemptGen: h.attemptGen,
			mode: h.state === "active_builtin" ? "builtin" : "external",
			input: payload.value,
		});
		return this.detail(actor, h.id);
	}

	complete(actor: OwnerActor, id: string): Promise<HandoffDetail> {
		const h = this.require(id);
		if (h.state !== "active_builtin") throw new ReelixError("conflict", "The built-in browser session is not active.");
		if (!h.builtin?.allowManualConfirm) throw new ReelixError("invalid_input", "This handoff completes automatically when verified.");
		const finalUrl = h.tab && !h.tab.page.isClosed() ? this.browser.tabUrl(h.tab) : undefined;
		this.enterCompleting(h, {
			status: "candidate",
			attemptGen: h.attemptGen,
			mode: "builtin",
			...(finalUrl ? { finalUrl } : {}),
		});
		return this.detail(actor, h.id);
	}

	handleCallback(idOrCallbackId: string, query: Record<string, string>): { status: 200 | 403 | 404 | 409 | 410; body: string } {
		const cb = this.callbacks.get(idOrCallbackId)
			?? [...this.callbacks.values()].find((c) => c.handoffId === idOrCallbackId && !c.invalidated && !c.consumed);
		if (!cb) return { status: 404, body: "Unknown callback." };
		const nonce = query.nonce;
		if (typeof nonce !== "string" || !nonce.length) return { status: 403, body: "Missing callback nonce." };
		const suppliedHash = hashNonce(nonce);
		if (suppliedHash.length !== cb.nonceHash.length || !timingSafeEqual(suppliedHash, cb.nonceHash)) {
			return { status: 403, body: "Invalid callback nonce." };
		}
		if (cb.expiresAtMs <= Date.now()) return { status: 410, body: "Callback expired." };
		if (cb.consumed || cb.invalidated) return { status: 409, body: "Callback is no longer valid." };
		const h = cb.handoffId ? this.handoffs.get(cb.handoffId) : undefined;
		if (!h || isTerminal(h.state)) return { status: 409, body: "Handoff is no longer active." };
		const externalActive = h.state === "active_external" || (h.state === "pending" && !h.modes.includes("builtin"));
		if (!externalActive) return { status: 409, body: "External mode is not active." };
		if (cb.attemptGen !== undefined && cb.attemptGen !== h.attemptGen) {
			return { status: 409, body: "Callback belongs to a superseded attempt." };
		}
		cb.consumed = true;
		const params: Record<string, string> = {};
		for (const key of CALLBACK_QUERY_ALLOWLIST) {
			if (typeof query[key] === "string") params[key] = query[key].slice(0, 4096);
		}
		this.enterCompleting(h, {
			status: "candidate",
			attemptGen: h.attemptGen,
			mode: "external",
			callbackParams: params,
		});
		return { status: 200, body: "Callback received. You may close this tab." };
	}

	private enterCompleting(h: HandoffRecord, candidate: CandidateResult): void {
		if (isTerminal(h.state) || h.state === "completing") return;
		h.prevState = h.state === "starting_builtin" ? "pending" : h.state as "active_builtin" | "active_external" | "pending";
		h.state = "completing";
		h.error = undefined;
		h.lastCandidate = candidate;
		if (h.inboxId) settleHandoffInbox(this.app, h.inboxId, "completing");
		this.emit(h);
		this.dispatchWaitResult(h, candidate);
		h.onCandidate?.(candidate);
	}

	completeCandidate(owner: string, id: string, attemptGen: number): Promise<void> {
		const h = this.requireOwner(owner, id);
		if (h.state !== "completing" || h.attemptGen !== attemptGen) {
			throw new ReelixError("conflict", "Stale or invalid handoff completion attempt.");
		}
		return this.finalize(h, "completed");
	}

	rejectCandidate(owner: string, id: string, attemptGen: number, error: string): void {
		const h = this.requireOwner(owner, id);
		if (h.state !== "completing" || h.attemptGen !== attemptGen) {
			throw new ReelixError("conflict", "Stale or invalid handoff rejection attempt.");
		}
		if (h.irreversible) {
			void this.finalize(h, "failed", sanitizeShortError(error) || "Verification failed.");
			return;
		}
		h.state = h.prevState ?? (h.modes.includes("builtin") ? "active_builtin" : "active_external");
		h.prevState = undefined;
		h.lastCandidate = undefined;
		h.error = sanitizeShortError(error) || "Please try again.";
		if (h.inboxId) settleHandoffInbox(this.app, h.inboxId, h.state);
		this.emit(h);
	}

	failCandidate(owner: string, id: string, attemptGen: number, error: string): Promise<void> {
		const h = this.requireOwner(owner, id);
		if (h.state !== "completing" || h.attemptGen !== attemptGen) {
			throw new ReelixError("conflict", "Stale or invalid handoff failure attempt.");
		}
		return this.finalize(h, "failed", sanitizeShortError(error) || "Verification failed.");
	}

	async resolveSignal(id: string, outcome: { ok: true } | { ok: false; error: string }): Promise<void> {
		const h = this.handoffs.get(id);
		if (!h || isTerminal(h.state)) return;
		if (outcome.ok) await this.finalize(h, "completed");
		else await this.finalize(h, "failed", sanitizeShortError(outcome.error) || "Sign-in failed.");
	}

	async cancel(_actor: OwnerActor, id: string): Promise<HandoffDetail> {
		const h = this.require(id);
		await this.cancelInternal(h);
		return this.detail(_actor, id);
	}

	async cancelByOwner(owner: string, id: string): Promise<void> {
		const h = this.requireOwner(owner, id);
		await this.cancelInternal(h);
	}

	private async cancelInternal(h: HandoffRecord): Promise<void> {
		if (isTerminal(h.state)) return;
		if (h.state === "completing" && h.irreversible) {
			h.cancelAfterExchange = true;
			await new Promise<void>((resolve) => {
				if (isTerminal(h.state)) resolve();
				else h.terminalResolvers.push(resolve);
			});
			return;
		}
		h.attemptGen++;
		await this.finalize(h, "cancelled");
	}

	wait(owner: string, id: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<HandoffWaitResult> {
		const h = this.requireOwner(owner, id);
		if (h.pendingQueue.length) return Promise.resolve(h.pendingQueue.shift()!);
		if (h.terminalResult) return Promise.resolve(h.terminalResult);
		if (options.signal?.aborted) {
			void this.cancelInternal(h);
			return Promise.resolve({ status: "cancelled" });
		}
		return new Promise<HandoffWaitResult>((resolve) => {
			let settled = false;
			let timer: NodeJS.Timeout | undefined;
			const onAbort = () => {
				if (settled) return;
				settled = true;
				cleanup();
				void this.cancelInternal(h);
				resolve({ status: "cancelled" });
			};
			const cleanup = () => {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				h.waiters = h.waiters.filter((w) => w !== waiter);
			};
			const waiter: Waiter = {
				resolve: (result) => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve(result);
				},
				cleanup,
			};
			h.waiters.push(waiter);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			if (typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
				timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					cleanup();
					void this.finalize(h, "expired");
					resolve({ status: "expired" });
				}, Math.min(MAX_TTL_SECONDS * 1000, Math.trunc(options.timeoutMs)));
				timer.unref();
			}
		});
	}

	async handoff(owner: string, request: HandoffRequest, options: StartHandoffOptions & { timeoutMs?: number } = {}): Promise<HandoffResult> {
		const h = this.startHandoff(owner, request, options);
		for (;;) {
			const next = await this.wait(owner, h.id, { signal: options.signal, timeoutMs: options.timeoutMs });
			if (next.status !== "candidate") return next;
			await this.completeCandidate(owner, h.id, next.attemptGen);
			return {
				status: "completed",
				mode: next.mode,
				...(next.input !== undefined ? { input: next.input } : {}),
				...(next.callbackParams !== undefined ? { callbackParams: next.callbackParams } : {}),
				...(next.finalUrl !== undefined ? { finalUrl: next.finalUrl } : {}),
			};
		}
	}

	private dispatchWaitResult(h: HandoffRecord, result: HandoffWaitResult): void {
		const waiter = h.waiters.shift();
		if (waiter) waiter.resolve(result);
		else h.pendingQueue.push(result);
	}

	private invalidateAttemptCallbacks(h: HandoffRecord): void {
		for (const cbId of h.boundCallbacks) {
			const cb = this.callbacks.get(cbId);
			if (cb && cb.attemptGen !== undefined) cb.invalidated = true;
		}
	}

	private attachCompletionWatchers(h: HandoffRecord, tab: BrowserTab, myGen: number): void {
		const rules = h.builtin?.completion;
		if (!rules?.length || rules.every((r) => r.kind === "signal")) return;
		const activeRules = rules.filter((r) => r.kind !== "signal");
		let checking = false;
		const check = async () => {
			if (checking || h.attemptGen !== myGen || h.state !== "active_builtin" || tab.page.isClosed()) return;
			checking = true;
			try {
				const results = await Promise.all(activeRules.map((rule) => this.evaluateRule(tab.page, rule)));
				if (h.attemptGen !== myGen || h.state !== "active_builtin") return;
				const matched = h.builtin?.completionMatch === "all" ? results.every(Boolean) : results.some(Boolean);
				if (matched) {
					const capture = activeRules.some((r) => r.kind === "url_match" && r.captureUrl);
					const finalUrl = capture ? this.browser.tabUrl(tab) : undefined;
					this.enterCompleting(h, {
						status: "candidate",
						attemptGen: myGen,
						mode: "builtin",
						...(finalUrl ? { finalUrl } : {}),
					});
				}
			} finally {
				checking = false;
			}
		};
		const onNav = () => void check();
		tab.page.on("framenavigated", onNav);
		tab.page.on("load", onNav);
		const interval = setInterval(() => void check(), COMPLETION_POLL_MS);
		interval.unref();
		h.stopWatchers = () => {
			clearInterval(interval);
			tab.page.off("framenavigated", onNav);
			tab.page.off("load", onNav);
		};
	}

	private async evaluateRule(page: Page, rule: Exclude<BuiltinCompletionRule, { kind: "signal" }>): Promise<boolean> {
		try {
			if (rule.kind === "url_match") {
				const url = page.url();
				if (rule.prefix && !url.startsWith(rule.prefix)) return false;
				if (rule.regex && !new RegExp(rule.regex).test(url)) return false;
				return !!(rule.prefix || rule.regex);
			}
			if (rule.kind === "cookie_present") {
				const cookies = await page.context().cookies([rule.origin]);
				const present = new Set(cookies.map((c) => c.name));
				return rule.names.every((name) => present.has(name));
			}
			if (rule.kind === "dom_absent") {
				return (await page.locator(rule.selector).count()) === 0;
			}
		} catch {
			return false;
		}
		return false;
	}

	private async finalize(h: HandoffRecord, state: "completed" | "cancelled" | "expired" | "failed", error?: string): Promise<void> {
		if (isTerminal(h.state)) return;
		h.state = state;
		h.finalizedAtMs = Date.now();
		h.prevState = undefined;
		h.error = state === "failed" ? sanitizeShortError(error ?? "Verification failed.") : undefined;
		clearTimeout(h.ttlTimer);
		h.ttlTimer = undefined;
		h.stopWatchers?.();
		h.stopWatchers = undefined;
		h.signalCleanup?.();
		h.signalCleanup = undefined;

		for (const cbId of h.boundCallbacks) {
			const cb = this.callbacks.get(cbId);
			if (cb) cb.invalidated = true;
		}
		h.boundCallbacks.clear();

		this.browser.authorization.revokeHandoff(h.id);
		this.streamHub.revokeHandoff(h.id);

		const tab = h.tab;
		const owns = h.tabOwnedByHandoff;
		const release = h.releaseHold;
		h.tab = undefined;
		h.releaseHold = undefined;
		release?.();

		if (tab) {
			this.browser.detachHandoff(tab, h.id);
			if (tab.owner.kind === "ephemeral") {
				await this.browser.closeEphemeral(h.id, tab.slot.ephemeralToken).catch(() => undefined);
			} else if (owns) {
				await this.browser.closeTab(tab).catch(() => undefined);
			}
		}

		if (h.inboxId) settleHandoffInbox(this.app, h.inboxId, state);

		const candidate = h.lastCandidate;
		const result: TerminalResult = state === "completed"
			? {
				status: "completed",
				mode: candidate?.mode ?? h.modes[0]!,
				...(candidate?.input !== undefined ? { input: candidate.input } : {}),
				...(candidate?.callbackParams !== undefined ? { callbackParams: candidate.callbackParams } : {}),
				...(candidate?.finalUrl !== undefined ? { finalUrl: candidate.finalUrl } : {}),
			}
			: state === "failed"
				? { status: "failed", error: h.error ?? "Verification failed." }
				: { status: state };
		h.terminalResult = result;
		h.lastCandidate = undefined;
		// Clear sensitive external URLs/codes after terminal state.
		h.external = undefined;

		this.emit(h);
		const waiters = h.waiters.splice(0);
		if (waiters.length) {
			for (const waiter of waiters) waiter.resolve(result);
		} else {
			h.pendingQueue.push(result);
		}
		for (const resolve of h.terminalResolvers.splice(0)) resolve();
		h.onFinalize?.(result);
	}
}
