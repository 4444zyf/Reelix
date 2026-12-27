import { useEffect, useRef } from "react";
import type {
	AdoptScan,
	RegisterScan,
	ChatChannelInfo,
	PlayTarget,
	PluginActionResult,
	PluginInfo,
	PluginReview,
	PluginRuntime,
	PluginSettings,
	PluginUpdates,
	HookView,
	Proposal,
	PluginCardData,
	PushInfo,
	Suggestions,
	TrendItem,
	BrowserStatus,
	BrowserTab,
	HandoffDetail,
	HandoffSummary,
	FollowRow,
	FollowCalendarResponse,
	PlacedSubtitle,
	Skill,
	SubtitleSearch,
	DoctorCheck,
	FolderCheck,
	Download,
	InboxItem,
	Job,
	JobRun,
	LedgerRow,
	LibraryList,
	ReleaseSearch,
	SecretInfo,
	Session,
	Status,
	Thread,
	ThreadDetail,
	TitleFind,
	TitleShow,
	SeasonInfo,
	StandingMatches,
	StandingRule,
	CollectionFindings,
	CollectionSummary,
	CollectionDetail,
	OrganizeSummary,
	CullCheck,
	LibraryStorage,
	RemovedEntry,
	RestoreResult,
	CastEntry,
	FilmNight,
	WatchAnswer,
	WatchAskInput,
	WatchRecap,
	WatchSession,
} from "./types";
import { newRequestId } from "./utils";

export class ApiError extends Error {
	status: number;
	code?: string;
	constructor(status: number, message: string, code?: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

/** Fired when the server says the session is gone; the app shows the sign-in screen. */
export const UNAUTHORIZED_EVENT = "reelix:unauthorized";

/**
 * Typed fetch for `/api/*`. The session lives in an HttpOnly cookie that the browser sends by
 * itself; nothing about it is ever kept in browser storage.
 */
export async function api<T>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<T> {
	const headers: Record<string, string> = { accept: "application/json", ...init.headers };
	let body: BodyInit | undefined;
	if (init.body instanceof FormData || init.body instanceof Blob) body = init.body;
	else if (init.body !== undefined) {
		headers["content-type"] = "application/json";
		body = JSON.stringify(init.body);
	}
	const res = await fetch(path, { method: init.method ?? (body ? "POST" : "GET"), headers, body, credentials: "same-origin", signal: init.signal });
	const text = await res.text();
	let data: any = undefined;
	if (text) {
		try {
			data = JSON.parse(text);
		} catch {
			data = text;
		}
	}
	if (!res.ok) {
		if (res.status === 401 && !path.startsWith("/api/login") && !path.startsWith("/api/password")) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
		const message = (data && typeof data === "object" && data.error) || (typeof data === "string" && data) || `${res.status} ${res.statusText}`;
		throw new ApiError(res.status, String(message), data?.code);
	}
	return data as T;
}

export type OpResult<T> = { output: T; text: string; actionId?: number | string; repeated?: boolean };

/** Run an operation from the registry. One request id per click: a resend returns the first result. */
export async function runOp<T = unknown>(name: string, input: object = {}, requestId = newRequestId()): Promise<OpResult<T>> {
	return api<OpResult<T>>(`/api/op/${encodeURIComponent(name)}`, { method: "POST", body: input, headers: { "x-request-id": requestId } });
}

export async function op<T = unknown>(name: string, input: object = {}): Promise<T> {
	return (await runOp<T>(name, input)).output;
}

// ------------------------------------------------------------------ endpoints

type MessageImage = { data: string; mimeType: string } | { attachmentId: string; sha256?: string };

export const endpoints = {
	session: () => api<Session>("/api/session"),
	setupPassword: (password: string) => api<{ ok: true }>("/api/setup-password", { body: { password } }),
	login: (password: string) => api<{ ok: true }>("/api/login", { body: { password } }),
	logout: () => api<{ ok: true }>("/api/logout", { method: "POST" }),
	changePassword: (current: string, password: string) => api<{ ok: true }>("/api/password", { body: { current, password } }),
	status: () => api<Status>("/api/status"),

	threads: () => api<Thread[]>("/api/threads"),
	createThread: (name?: string, model_spec?: string) => api<Thread>("/api/threads", { body: { name, ...(model_spec ? { model_spec } : {}) } }),
	patchThread: (id: string, patch: { name?: string; archived?: boolean; model_spec?: string | null }) => api<Thread>(`/api/threads/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
	thread: (id: string) => api<ThreadDetail>(`/api/threads/${encodeURIComponent(id)}`),
	sendMessage: (id: string, text: string, images: MessageImage[] = [], files: { path: string; name: string; size: number }[] = []) => {
		const inline: { data: string; mimeType: string }[] = [];
		const attachments: { attachmentId: string; sha256?: string }[] = [];
		for (const image of images) {
			if ("attachmentId" in image) attachments.push({ attachmentId: image.attachmentId, sha256: image.sha256 });
			else inline.push({ data: image.data, mimeType: image.mimeType });
		}
		return api<{ runId?: string; queued?: boolean; answered?: boolean }>(`/api/threads/${encodeURIComponent(id)}/messages`, {
			body: {
				text,
				images: inline.length ? inline : undefined,
				attachments: attachments.length ? attachments : undefined,
				files: files.length ? files.map(({ path, name, size }) => ({ path, name, size })) : undefined,
			},
		});
	},
	answer: (id: string, questionId: string, value: string) => api<{ ok: true }>(`/api/threads/${encodeURIComponent(id)}/answer`, { body: { questionId, value } }),
	abort: (id: string) => api<{ ok: true }>(`/api/threads/${encodeURIComponent(id)}/abort`, { method: "POST" }),

	inbox: (status = "open", opts?: { before?: string; limit?: number }) => {
		const q = new URLSearchParams({ status });
		if (opts?.before) q.set("before", opts.before);
		if (opts?.limit !== undefined) q.set("limit", String(opts.limit));
		return api<InboxItem[]>(`/api/inbox?${q.toString()}`);
	},
	inboxOpenIds: () => api<{ ids: string[] }>("/api/inbox/open-ids"),
	answerInbox: (id: string, answer: string) => api<InboxItem>(`/api/inbox/${encodeURIComponent(id)}/answer`, { body: { answer } }),
	dismissInbox: (id: string) => api<{ ok: true }>(`/api/inbox/${encodeURIComponent(id)}/dismiss`, { method: "POST" }),
	continueThread: (id: string) => api<Thread>(`/api/threads/${encodeURIComponent(id)}/continue`, { method: "POST" }),
	continueInbox: (id: string) => api<Thread>(`/api/inbox/${encodeURIComponent(id)}/continue`, { method: "POST" }),

	jobs: () => api<{ jobs: Job[]; runs: JobRun[] }>("/api/jobs"),
	runJob: (id: string) => api<{ id: string }>(`/api/jobs/${encodeURIComponent(id)}/run`, { method: "POST" }),
	// The server checks `origin` against the request itself; links and the push signature are built from it.
	push: () => op<PushInfo>("push.devices"),
	pushSubscribe: (subscription: PushSubscriptionJSON, label: string) => op<PushInfo>("push.subscribe", { subscription, label, origin: location.origin }),
	pushUnsubscribe: (by: { id?: string; endpoint?: string }) => op<PushInfo>("push.unsubscribe", by),
	pushTest: (endpoint: string) => op<{ results: { id: string; ok: boolean; error?: string }[] }>("push.test", { endpoint }),
	channels: () => op<ChatChannelInfo[]>("channel.list"),
	allowChannelApproval: (id: string, allowed: boolean) => op<ChatChannelInfo>("channel.allow_approval", { id, allowed }),
	unlinkChannel: (id: string) => op<ChatChannelInfo>("channel.unlink", { id }),

	/** A recording (16 kHz mono WAV) in, its words out (docs/voice.md §6.1). Nothing is sent to the agent. */
	voiceListen: (wav: Uint8Array, threadId?: string) =>
		api<{ text: string }>(`/api/voice/listen${threadId ? `?thread=${encodeURIComponent(threadId)}` : ""}`, { method: "POST", body: new Blob([wav as BlobPart], { type: "audio/wav" }), headers: { "content-type": "audio/wav" } }),

	upload: (file: File) => {
		const form = new FormData();
		form.append("file", file);
		return api<{ path: string; name: string; size: number; type: string; attachmentId?: string; sha256?: string }>("/api/upload", { method: "POST", body: form });
	},

	// operations used by the screens
	libraryList: (opts?: { sort?: "recent" | "name" | "year"; untracked?: boolean }) => {
		if (opts && (opts.untracked !== undefined || opts.sort !== undefined)) {
			const q = new URLSearchParams();
			if (opts.sort) q.set("sort", opts.sort);
			if (opts.untracked === false) q.set("untracked", "0");
			return api<LibraryList>(`/api/library?${q.toString()}`);
		}
		return op<LibraryList>("library.list");
	},
	trending: (kind: "all" | "movie" | "tv", window: "day" | "week") => op<{ items: TrendItem[] }>("title.trending", { kind, window }),
	suggestions: () => api<Suggestions>("/api/suggestions"),
	refreshSuggestions: () => api<Suggestions>("/api/suggestions/refresh", { method: "POST" }),
	playLinks: () => op<{ targets: Record<string, PlayTarget>; media_server_error?: string }>("library.play_links"),
	titlePlay: (id: string) => op<PlayTarget>("title.play", { id }),
	titleShow: (id: string) => op<TitleShow>("title.show", { id }),
	titleSeason: (id: string, season: number) => op<SeasonInfo>("title.season", { id, season }),
	titleFind: (input: { query?: string; id?: string; kind?: string; year?: number }) => op<TitleFind>("title.find", input),
	releaseSearch: (input: { title_id?: string; query?: string; season?: number; episode?: number; sort?: string; limit?: number }) => op<ReleaseSearch>("release.search", input),
	downloads: (all = false, title_id?: string, opts?: { active_only?: boolean; limit?: number; offset?: number }) =>
		op<Download[]>("download.status", {
			...(all ? { all: true } : {}),
			...(title_id ? { title_id } : {}),
			...(opts?.active_only ? { active_only: true } : {}),
			...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
			...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
		}),
	download: (hash: string) => op<Download[]>("download.status", { hash }),
	activity: (input: { limit?: number; title_id?: string; status?: string; standing?: string; action_id?: number } = {}) => op<LedgerRow[]>("activity", input),
	standing: () => op<StandingRule[]>("standing.list"),
	standingRule: (id: string) => op<{ rule: StandingRule; matches: StandingMatches }>("standing.show", { id }),
	/** approve, pause, resume, revoke (a draft's decline) */
	changeStanding: (action: "approve" | "pause" | "resume" | "revoke", id: string) => op<StandingRule>(`standing.${action}`, { id }),
	watchNow: () => op<{ sessions: WatchSession[]; note?: string }>("watch.now"),
	watchAsk: (input: WatchAskInput) => op<WatchAnswer>("watch.ask", input),
	watchRecap: (input: { title_id: string; season?: number; episode?: number; user?: string }) => op<WatchRecap>("watch.recap", input),
	watchSummarise: (input: { title_id: string; season: number; episode: number }) => op<{ job: string }>("watch.summarise", input),
	watchCast: (input: { title_id: string; season?: number; episode?: number }) => op<CastEntry[]>("watch.cast", input),
	filmNight: (id: string) => op<FilmNight>("film_night.show", { id }),
	openFilmNight: (id: string, revision: number) => op<{ id: string; invitations: number }>("film_night.open", { id, revision }),
	closeFilmNight: (id: string) => op<FilmNight>("film_night.close", { id }),
	cancelFilmNight: (id: string) => op<{ id: string; kept_downloads: string[] }>("film_night.cancel", { id }),
	voteFilmNight: (id: string, ticks: number[], favourite?: number) => op<unknown>("film_night.vote", { id, ticks, favourite }),
	clearFilmNightBallot: (id: string, number: number) => op<unknown>("film_night.remove_ballot", { id, number }),
	/** New invitations, replacing the old ones: a signed-in route, never an operation (docs/film-night.md §5.1). */
	filmNightInvitations: (id: string) => api<{ invitations: { number: number; url: string }[] }>(`/api/film-night/${encodeURIComponent(id)}/invitations`, { method: "POST" }),
	collection: () => op<CollectionFindings>("collection.findings", { all: true }),
	lookAtCollection: () => op<{ counted: boolean; shown: string[]; text: string }>("collection.check"),
	/** `collection_id`: the collection a `user_collection_gap` scope dismissal mutes (docs/ui-rearchitecture.md §4.2). */
	dismissFinding: (key: string, scope?: boolean, collection_id?: string) => op<{ dismissed: string }>("collection.dismiss", { key, ...(scope !== undefined ? { scope } : {}), ...(collection_id ? { collection_id } : {}) }),
	restoreFinding: (key: string) => op<{ restored: string; shown: boolean }>("collection.restore", { key }),
	cullCheck: (key: string) => op<CullCheck>("collection.cull_check", { key }),
	collections: (input: { query?: string; title_id?: string } = {}) => op<{ collections: CollectionSummary[] }>("collections.list", input),
	collectionDetail: (id: string, input: { limit?: number; offset?: number } = {}) => op<CollectionDetail>("collections.get", { id, ...input }),
	createCollection: (input: { name: string; notes?: string; locked?: boolean; cover_title_id?: string | null; items?: { title_id: string; note?: string }[] }) => op<CollectionDetail>("collections.create", input),
	updateCollection: (input: { id: string; name?: string; notes?: string; locked?: boolean; cover_title_id?: string | null; force?: boolean }) => op<CollectionDetail>("collections.update", input),
	deleteCollection: (id: string) => op<{ deleted: string; name: string }>("collections.delete", { id }),
	addCollectionItems: (id: string, items: { title_id: string; note?: string; position?: number }[]) => op<CollectionDetail>("collections.add", { id, items }),
	removeCollectionItems: (id: string, title_ids: string[]) => op<CollectionDetail>("collections.remove", { id, title_ids }),
	reorderCollectionItems: (id: string, title_ids: string[]) => op<CollectionDetail>("collections.reorder", { id, title_ids }),
	organizeCollections: () => op<OrganizeSummary>("collections.organize"),
	/** At most 50 ids per call; `outcomes` says per id what happened (docs/ui-rearchitecture.md §5.2). */
	restoreRemoved: (ids: number[]) => op<RestoreResult>("library.restore", { ids }),
	removed: (input: { title_id?: string; only_expiring?: boolean; only_restorable?: boolean; ids?: number[]; limit?: number; offset?: number; before_removed_at?: string; before_id?: number } = {}) => op<RemovedEntry[]>("library.removed", input),
	/** `freeOnly`: only the free space (no trash walk), for Downloads' subtitle. */
	libraryStorage: (freeOnly?: boolean) => op<LibraryStorage>("library.storage", freeOnly ? { free_only: true } : {}),
	doctor: (quick = false) => op<DoctorCheck[]>("doctor", { quick }),
	folderChecks: (path: string) => op<FolderCheck[]>("media.folder_checks", { path }),
	secrets: () => op<SecretInfo[]>("secret.list"),
	plugins: () => op<PluginInfo[]>("plugin.list"),
	setPluginEnabled: (id: string, on: boolean, withDependents?: boolean) => op<PluginActionResult>(on ? "plugin.enable" : "plugin.disable", on ? { id } : { id, with_dependents: withDependents }),
	pluginSettings: (id: string, lang: string) => op<PluginSettings>("plugin.settings", { id, lang }),
	/** Settings and secrets in one save (one restart); `origins`: for a list with a secret per entry, each entry's index before. */
	configurePlugin: (id: string, change: { settings?: Record<string, unknown>; secrets?: Record<string, string | null>; origins?: Record<string, (number | null)[]>; revision: string }) => op<PluginActionResult & { errors?: { path: string; message: string }[] }>("plugin.configure", { id, ...change }),
	pluginHooks: () => op<HookView[]>("plugin.hooks"),
	setHookOrder: (hook: string, plugins: string[]) => op<{ next: string }>("plugin.hook_order", { hook, plugins }),
	setPluginTrial: (id: string, on: boolean) => op<{ next: string }>("plugin.trial", { id, on }),
	setPluginTools: (id: string, on: boolean) => op<{ next: string }>("plugin.tools", { id, on }),
	setPluginJobPrompt: (id: string, on: boolean) => op<{ next: string }>("plugin.job_prompt", { id, on }),
	setPluginRuntime: (id: string, runtime: PluginRuntime) => op<PluginActionResult>("plugin.runtime", { id, runtime }),
	pluginScreen: (id: string, lang: string) => api<{ title: string; html: string }>(`/api/plugin-screens/${encodeURIComponent(id)}?lang=${encodeURIComponent(lang)}`),
	runScreenOperation: (id: string, operation: string, input: unknown) => api<{ output: unknown; text: string }>(`/api/plugin-screens/${encodeURIComponent(id)}/run`, { body: { operation, input } }),
	installPlugin: (source: string) => op<PluginReview>("plugin.install", { source }),
	reviewPlugin: (id: string) => op<PluginReview>("plugin.review", { id }),
	approvePlugin: (id: string, hash: string) => op<PluginActionResult>("plugin.approve", { id, hash }),
	uninstallPlugin: (id: string, deleteData: boolean) => op<PluginActionResult & { deleted: boolean }>("plugin.uninstall", { id, delete_data: deleteData }),
	pluginUpdates: (id: string) => op<PluginUpdates[]>("plugin.check_updates", { id }),
	updatePlugin: (id: string, to: string) => op<PluginReview>("plugin.update", { id, to }),
	pluginProposal: (id: string) => op<PluginReview>("plugin.proposal", { id }),
	decidePluginProposal: (id: string, approve: boolean, hash?: string) => op<PluginActionResult>("plugin.proposal_decide", { id, approve, hash }),
	restart: () => op<{ next: string }>("server.restart"),
	proposal: (id: string) => op<Proposal>("proposal.show", { id }),
	decideProposal: (id: string, approve: boolean, steps?: number[]) => op<Proposal>("proposal.decide", { id, approve, steps }),
	pressCard: (card: string, button: number) => runOp<{ operation: string; text: string; card?: PluginCardData }>("plugin.press", { card, button }),
	config: () => op<{ summary: string; config: Record<string, any>; warning?: string }>("config.show"),

	subtitleSearch: (title_id: string, season?: number) => op<SubtitleSearch>("subtitle.search", { title_id, season }),
	subtitleList: (title_id: string) => op<PlacedSubtitle[]>("subtitle.list", { title_id }),
	follows: (all = true) => op<FollowRow[]>("follow.list", { all }),
	followsUpcoming: (days = 7) => op<FollowCalendarResponse>("follow.list", { all: true, upcoming_days: days }),
	adoptShow: () => op<AdoptScan>("adopt.show"),
	registerShow: () => op<RegisterScan>("library.register.show"),
	skills: () => op<Skill[]>("skills.list"),

	browserTabs: () => api<BrowserTab[]>("/api/browser/tabs"),
	browserOpen: (url: string) => api<{ id: string; url: string }>("/api/browser/tabs/open", { body: { url } }),
	browserClose: (tab: string) => api<{ ok: true }>(`/api/browser/tabs/${encodeURIComponent(tab)}`, { method: "DELETE" }),
	browserStatus: () => api<BrowserStatus>("/api/browser/status"),
	browserHandoffs: () => api<HandoffSummary[]>("/api/browser/handoffs"),
	browserHandoff: (id: string) => api<HandoffDetail>(`/api/browser/handoffs/${encodeURIComponent(id)}`),
	browserHandoffStartBuiltin: (id: string) => api<{ tabId: string; view: HandoffDetail }>(`/api/browser/handoffs/${encodeURIComponent(id)}/start-builtin`, { method: "POST" }),
	browserHandoffStartExternal: (id: string) => api<{ view: HandoffDetail }>(`/api/browser/handoffs/${encodeURIComponent(id)}/start-external`, { method: "POST" }),
	browserHandoffSubmit: (id: string, body: { value?: string; confirm?: boolean }) => api<HandoffDetail>(`/api/browser/handoffs/${encodeURIComponent(id)}/submit`, { body }),
	browserHandoffComplete: (id: string) => api<HandoffDetail>(`/api/browser/handoffs/${encodeURIComponent(id)}/complete`, { method: "POST" }),
	browserHandoffCancel: (id: string) => api<HandoffDetail>(`/api/browser/handoffs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
};

// ------------------------------------------------------------------ server-sent events

/**
 * Follow an SSE stream. Reconnects with backoff; `url` is re-read on every (re)connect so a
 * caller can resume after the last event it saw (`?after=<seq>`).
 */
export function useEventStream(opts: { url: () => string | null; event: string; onMessage: (data: any, id: string) => void; onSnapshotRequired?: (data: any, id: string) => void; onOpen?: () => void; enabled?: boolean; key?: unknown }) {
	const ref = useRef(opts);
	ref.current = opts;
	const enabled = opts.enabled ?? true;
	useEffect(() => {
		if (!enabled) return;
		let es: EventSource | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let closed = false;
		let attempt = 0;
		const connect = () => {
			if (closed) return;
			const url = ref.current.url();
			if (!url) return;
			es = new EventSource(url, { withCredentials: true });
			es.addEventListener("open", () => {
				attempt = 0;
				ref.current.onOpen?.();
			});
			es.addEventListener(ref.current.event, (e) => {
				const me = e as MessageEvent<string>;
				let data: unknown;
				try {
					data = JSON.parse(me.data);
				} catch {
					return;
				}
				ref.current.onMessage(data, me.lastEventId);
			});
			es.addEventListener("snapshot_required", (e) => {
				const me = e as MessageEvent<string>;
				let data: unknown;
				if (me.data) {
					try {
						data = JSON.parse(me.data);
					} catch {
						data = me.data;
					}
				}
				ref.current.onSnapshotRequired?.(data, me.lastEventId);
			});
			es.addEventListener("error", () => {
				// The browser would retry on its own with a stale `after`; reconnect ourselves instead.
				es?.close();
				if (closed) return;
				attempt++;
				timer = setTimeout(connect, Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4)));
			});
		};
		connect();
		return () => {
			closed = true;
			if (timer) clearTimeout(timer);
			es?.close();
		};
	}, [enabled, opts.key]);
}
