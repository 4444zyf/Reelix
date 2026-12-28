/** Shapes of the Reelix HTTP API (docs/api.md). Kept loose where the server is loose. */

import type { ThinkingLevel } from "./models";

export type Session = { authenticated: boolean; needsPassword: boolean; language?: string | null };

export type Season = { season_number: number; episode_count: number; air_date?: string | null; name?: string; poster_path?: string; overview?: string };

/** `title.season` (docs/title-page.md). */
export type SeasonInfo = {
	season: number;
	name?: string;
	overview?: string;
	poster_path?: string | null;
	air_date?: string | null;
	episodes: { episode: number; name?: string; overview?: string; air_date: string | null; runtime?: number | null; still_path?: string | null }[];
};

export type Title = {
	id: string;
	kind: string;
	tmdb_id?: number | null;
	media_class?: "movie" | "show" | "anime" | string | null;
	name: string;
	original_name?: string | null;
	folder_name?: string | null;
	year?: number | null;
	names?: string[];
	imdb_id?: string | null;
	douban_id?: string | null;
	bangumi_ids?: number[];
	runtime_min?: number | null;
	seasons?: Season[];
	poster_path?: string | null;
	rating?: number | null;
	/** Ratings at the metadata sources, by provider id. */
	ratings?: Record<string, { label: string; value: number; scale: number }>;
	overview?: string | null;
	notes?: string | null;
	library_folder?: string | null;
};

export type Candidate = {
	id: string;
	kind: string;
	tmdb_id?: number;
	name: string;
	original_name?: string | null;
	year?: number | null;
	overview?: string | null;
	poster_path?: string | null;
};

/** `app`: the player's id, remembered on this device; `label`: its name; `mode`: omitted for URL links, `"action"` for direct-play players. */
export type PlayLink = { app: string; label: string; url: string; autoplay: boolean; mode?: "link" | "action" };
export type PlayTarget = { title_id: string; name: string; year?: number; kind: string; poster_path?: string | null; in_library: boolean; season?: number; episode?: number; links: PlayLink[]; episodes?: { season: number; episode: number; links: PlayLink[] }[]; note?: string };
export type MediaServerShare = { active: string; supported: boolean; name?: string; public_url?: string; users: string[]; default_user?: string };

export type PushInfo = { public_key: string; devices: { id: string; label: string; service: string; endpoint_id: string; created_at: string; last_ok_at?: string; last_error?: string }[] };

export type TrendItem = Candidate & { rating?: number; in_library: boolean };
export type Suggestion = TrendItem & { reason: string };
export type Suggestions = {
	suggestions?: { made_at: string; state: "ok" | "no_model" | "nothing_known" | "failed"; items: Suggestion[]; model?: string; error?: string; history?: { users: string[]; titles: number; error?: string } };
	working: boolean;
};

export type TitleFind = { resolved?: Title; how?: string; candidates: Candidate[] };

export type Episode = { season: number; episode: number };

export type RemovePreview = {
	files: { id: number; dest: string; kind: string; episodes: Episode[]; bytes: number | null }[];
	affected_episodes: Episode[];
	extra_episodes: Episode[];
	downloads: { hash: string; name: string | null; size: number | null; shared_files: number; is_pack: boolean }[];
	expanded_scope: boolean;
	expanded_reasons: string[];
	target_bytes: number;
	download_bytes: number;
	size_unknown: boolean;
};

export type TitleFile = { id: number; dest: string; kind: string; exists: boolean; episodes: Episode[]; download_hash?: string | null };

export type TitleDownload = { hash: string; name: string; state: string; progress: number; reason?: string | null; added_at: string };

export type Follow = { id: string; instruction?: string; [k: string]: unknown };

export type TitleShow = {
	title: Title;
	have: { folder?: string; episodes: Episode[]; files: string[] };
	files: TitleFile[];
	downloads: TitleDownload[];
	follows: Follow[];
	/** The library folders of the title's media type, and which one it goes to (docs/library-folders.md). */
	library: {
		folders: { path: string; name: string; default: boolean }[];
		choice?: string | null;
		decided: { path: string; how: "there" | "chosen" | "rule" | "only" | "default"; rule?: Record<string, string[]>; text: string } | null;
	};
};

/** A newly filed episode of a show, in the last 7 days (docs/ui-rearchitecture.md §5.1). */
export type RecentEpisode = { season: number; episode: number; filed_at: string };
/**
 * `last_filed_at`: when a newly filed playable item last entered the library (a download filed, organise or adopt);
 * never set by `library.register` or `library.restore`. The 7-day "New" badge reads it and nothing else.
 */
export type LibraryTitle = Title & { file_count: number; last_filed_at?: string | null; recent_episodes?: RecentEpisode[] };
export type LibraryList = { titles: LibraryTitle[]; untracked_folders: string[] };

/** `library.storage` (docs/ui-rearchitecture.md §5.5): an honest snapshot, measured on demand. */
export type LibraryStorage = {
	as_of: string;
	free_bytes?: number;
	free_scope: "downloads" | "downloader" | "unknown";
	trash_count: number;
	trash_bytes: number;
	trash_unknown_count: number;
	trash_retention_days: number;
	restorable_unlinked_count: number;
	expiring_soon_count: number;
	expiring_soon_bytes: number;
	recent_7d_count: number;
	cull_count: number;
	cull_data_bytes: number;
	cull_entry_bytes: number;
	cull_unknown_count: number;
};

/** A removed library entry (`library.removed`): expiring trash, or an unlinked hard link whose download still holds it. */
export type RemovedEntry = {
	id: number;
	title_id: string | null;
	title_name: string | null;
	dest: string;
	source?: string | null;
	trash_path?: string | null;
	removed_at: string;
	expires_at: string | null;
	restored_at?: string | null;
	version_label?: string | null;
	is_disc?: number;
	kind: "trash" | "unlinked";
	restorable?: boolean;
	bytes: number | null;
	days_until_expiry: number | null;
};
export type RestoreStatus = "restored" | "already_restored" | "unavailable" | "conflict" | "failed";
export type RestoreOutcome = { id: number; dest: string; status: RestoreStatus; error?: string };
export type RestoreResult = { restored: string[]; failed: { dest: string; error: string }[]; outcomes?: RestoreOutcome[] };

/** Structured parts of nightly Inbox items (docs/ui-rearchitecture.md §5.3); never baked display strings. */
export type TrashExpiringPayload = { ids: number[]; count: number; bytes: number; unknown_count: number };
export type CleanupPayload = { count: number; data_bytes: number; entry_bytes: number; unknown_count: number; free_bytes?: number };
export type FollowAiring = { title_id: string; title_name: string; poster_path?: string | null; season: number; episode: number; air_date: string; state: "wanted" | "grabbed" | string };
export type FollowCalendarResponse = { follows: FollowRow[]; from: string; to: string; timezone: string; upcoming: FollowAiring[] };

export type ParsedRelease = {
	title?: string;
	resolution?: string;
	source?: string;
	codec?: string;
	hdr?: string[];
	audio?: string[];
	chineseSubs?: string;
	group?: string;
	season?: number;
	seasons?: number[];
	episodes?: number[];
	complete?: boolean;
	confident?: boolean;
	why?: string;
};

export type Release = {
	handle: string;
	title: string;
	size?: number;
	seeders?: number;
	peers?: number;
	indexer?: string;
	publishDate?: string;
	freeleech?: boolean;
	parsed?: ParsedRelease;
	hasMagnet?: boolean;
	titleId?: string;
	/** Plugins that hid it, and why. */
	hidden?: { plugin: string; reason: string }[];
	notes?: { plugin: string; note: string }[];
};

export type ReleaseWhyRow = { kind: "hidden" | "moved" | "note" | "provider"; plugin: string; reason: string; detail: { from?: number; to?: number }; at: string };
export type ReleaseWhy = { handle: string; title: string; hidden: boolean; reasons: ReleaseWhyRow[]; providers: ReleaseWhyRow[]; searched_at?: string };

export type IndexerProblem = "timeout" | "auth" | "rate_limited" | "verification" | "unreachable" | "failed";
/** The UI shows `problem`, never the upstream text (#19). */
export type IndexerOutcome = { indexer: string; name: string; ok: boolean; count: number; ms: number; problem?: IndexerProblem };

export type ReleaseSearch = { title?: string; queries: string[]; total: number; offset: number; releases: Release[]; all: Release[]; hidden: Release[]; search: string; indexers: IndexerOutcome[] };

/** A transfer as the active downloader reports it (reelix:downloader@1, docs/plugins.md §7.5). */
export type Transfer = {
	id: string;
	name: string;
	state: "queued" | "checking" | "downloading" | "seeding" | "stopped" | "error";
	hasMetadata: boolean;
	done: boolean;
	progress: number;
	size: number;
	left: number;
	downSpeed?: number;
	upSpeed?: number;
	etaSeconds?: number;
	peersSending?: number;
	ratio?: number;
	problem?: { kind: "tracker" | "local"; message: string };
};

export type Download = {
	hash: string;
	title_id?: string | null;
	title_name?: string | null;
	name: string;
	state: string;
	progress: number;
	size?: number | null;
	reason?: string | null;
	note?: string | null;
	added_at: string;
	filed_at?: string | null;
	live?: Transfer;
};

export type PlanItem = { source: string; dest: string; kind?: string; reason?: string; episodes?: Episode[] };

/** `standing_id`, `standing_words`: the standing approval the action ran under (docs/standing-approvals.md §6.4). */
/** `client_name`: the other agent that did it, for an `mcp:` actor (docs/mcp-server.md §6). */
export type LedgerRow = { id: number; op: string; actor: string; status: string; error?: string | null; title_id?: string | null; title_name?: string | null; started_at: string; finished_at?: string | null; input_json: string; standing_id?: string | null; standing_words?: string | null; client_name?: string | null };

export type InboxItem = {
	id: string;
	kind: "notice" | "question" | "plan" | "verification" | "summary" | string;
	title: string;
	body: string;
	options: string[];
	image_path?: string | null;
	payload?: unknown;
	/** Who sent it: `agent:<thread>`, `job:<run>`, `plugin:<id>`, `mcp:<client>:<run>` (another agent's ask, never continued in chat). */
	source?: string | null;
	/** The sender as the owner reads it: a conversation's or job's name, a plugin's id, another agent's name (docs/api.md). */
	source_name?: string | null;
	job_run_id?: string | null;
	status: "open" | "answered" | "dismissed" | string;
	answer?: string | null;
	/** A short summary to lead with when the body is long; the body is then folded (#7). */
	summary?: string | null;
	created_at: string;
};

/** Why a model call failed, and what the owner can do about it (docs/models.md). */
export type ModelFailure = {
	model?: string;
	class: "signed_out" | "timeout" | "rate_limited" | "budget" | "capability" | "other";
	action: "reconnect" | "retry" | "wait" | "choose_model";
	capability?: "images" | "context";
	until?: string;
	message: string;
};

/** `model.test`. */
export type ModelTestResult =
	| { ok: true; role: string; model: string; served?: string; answer: string; ms: number; skipped: ModelFailure[] }
	| { ok: false; role: string; ms: number; failures: ModelFailure[]; message: string };

export type Status = {
	spend: { usd: number; tokens: number; capUsd: number; capTokens: number; reached: boolean };
	inbox: number;
	models: string[];
	model: { roles: Record<string, { own: string[]; uses: string[]; resting: string[] }>; rests: (ModelFailure & { model: string; until: string })[]; magpie: { url?: string; ok: boolean; models: string[]; error?: string; admin?: boolean; limits?: { period: string; cost?: number; costLimit?: number; reset?: string; spent?: boolean }[] }; thinkingLevels?: Record<string, ThinkingLevel[]> };
	configWarning?: string;
	jobs: { queued: number; running: number; parked: number };
	version?: string;
	/** The folder `reelix plugin dev` loaded; a banner says so on every screen. */
	devPlugin?: string;
	/** A speech service is chosen and running: the composer offers the microphone (docs/voice.md). */
	voice?: boolean;
	/** Transfers in flight and those that need the owner, for the phone's More dot (docs/ui-rearchitecture.md §3.2). */
	downloads?: { active: number; attention: number };
};

export type ChatChannelInfo = { id: string; label: string; active: boolean; linked: boolean; may_approve: boolean; last_error?: string; last_error_at?: string };

/** Doctor (docs/settings.md, "Status and Doctor"): data the UI words from the `doctor` strings; `text`: a plugin's message, already worded. */
export type CheckState = "passed" | "failed" | "skipped" | "not_tested" | "not_used" | "degraded";
export type CheckMessage = { key: string; values?: Record<string, string | number>; text?: string };
/** `anchor`: a section id, `field-<config path>`, `secret-<secret key>` or `plugin-<id>`. */
export type CheckAction = { label: CheckMessage; anchor: string } | { label: CheckMessage; operation: string; input?: Record<string, unknown> };
export type DoctorCheck = { name: string; plugin?: string; state: CheckState; cause: CheckMessage; impact?: CheckMessage; action?: CheckAction; cli?: string; raw?: string; cause_id?: string; also?: string[] };
export type FolderResult = { state: CheckState; cause: CheckMessage; raw?: string };
export type FolderCheck = { path: string; kind: "downloads" | "library" | "other"; label: string; exists: FolderResult; writable: FolderResult; hardlink: FolderResult; media_server: FolderResult };

export type SecretInfo = { key: string; what: string; set: boolean };

export type TrialSummary = { calls: number; hidden: number; firstChanged: number; changed: number; since?: string };
export type PluginSource = { kind: "folder" | "git" | "npm"; location: string; pin?: string };
export type PluginInfo = {
	id: string;
	/** Its readable name in the owner's language; else the id. */
	name: string;
	category?: "connections" | "library" | "subtitles" | "notifications" | "assistant" | "example";
	hasSettings: boolean;
	version: string;
	description: string;
	state: "active" | "waiting" | "failed" | "disabled" | "installed" | "incompatible" | "changed";
	error?: string;
	failures: number;
	waitingFor: string[];
	/** Plugins it requires that are not running at a version in its range: what there is instead, if anything. */
	waitingForPlugins: PluginRequirement[];
	requires: { id: string; range: string }[];
	owns: string[];
	provides: string[];
	hooks: string[];
	operations: string[];
	jobs: string[];
	events: string[];
	runs: string[];
	/** Secrets the owner gives it (full keys); one per entry for a secret declared per list entry. */
	secrets: string[];
	/** Secrets it makes itself: shown as a state, never as a field. */
	managedSecrets: string[];
	network: boolean;
	/** Hosts it may reach, `config:<setting>` or `*`. */
	reach: string[];
	/** Optional and nothing of it set up yet: shown as "optional, not connected". */
	unused: boolean;
	/** Required settings and secrets that are empty, by name (`servers.0.api_key`); empty while it is off. */
	needsSetup: string[];
	tools: string[];
	toolsOn: boolean;
	trial: boolean;
	trialResult?: TrialSummary;
	kind: "plugin" | "skills";
	source?: PluginSource;
	restartNeeded: boolean;
	update?: { version: string };
	skills: string[];
	setup?: string;
	jobPrompt?: boolean;
	/** Its use of the owner's models today (docs/plugins.md §10.2). */
	model?: { budgetUsd: number; unmetered: boolean; roles: string[]; spentUsd: number; tokens: number; reached: boolean };
	/** Where its code runs: inside Reelix or in a process of its own (docs/plugins.md §11.7). */
	runtime: PluginRuntime;
	runtimeDefault: PluginRuntime;
	processAllowed: boolean;
	/**
	 * The screen it ships, shown under Plugins while it runs, with its icon and its count of things that need the owner
	 * (only when above 0). `place: "main"` (built-ins only): listed in the main list after Downloads, with no "Plugins"
	 * crumb (docs/plugin-pages.md §1.5).
	 */
	screen?: { title: string; icon?: string; badge?: number; place?: "main" };
	/** Its own checks' last results, until it restarts; absent: not tested since. */
	lastCheck?: { at: string; results: DoctorCheck[] };
};
export type PluginRuntime = "in-process" | "process";
export type PluginRequirement = { id: string; range: string; version?: string; state?: PluginInfo["state"] };
export type PluginActionResult = {
	id: string;
	result: "applied" | "failed" | "needs_confirmation" | "saved-restart-needed";
	state: PluginInfo["state"];
	next: string;
	dependents?: string[];
	errors?: { path: string; message: string }[];
};
type Effect = "read" | "write" | "destructive" | "admin";
/** What a plugin declares, from its manifest only (docs/plugins.md §11.1). */
export type PluginDeclarations = {
	id: string;
	version: string;
	description: string;
	license?: string;
	kind: "plugin" | "skills";
	provides: string[];
	requires: string[];
	requiresPlugins: { id: string; range: string }[];
	owns: string[];
	hooks: string[];
	events: string[];
	operations: { name: string; effect: Effect; tool?: string }[];
	jobs: string[];
	runs: string[];
	network: string[];
	anyHost: boolean;
	secrets: string[];
	skills: string[];
	scripts: string[];
	agent: boolean;
	inbox: boolean;
	browser: boolean;
	media: boolean;
	model: boolean;
	modelRoles: string[];
	unmetered: boolean;
	pi: boolean;
	native: boolean;
	runtime: PluginRuntime;
	processAllowed: boolean;
	screen?: string;
	/** The screen's icon in the navigation (SCREEN_ICONS) and the page kit it asks for (docs/plugin-pages.md §1.1). */
	screenIcon?: string;
	screenKit?: number;
};
export type DeclarationDiff = { added: Record<string, string[]>; removed: Record<string, string[]>; effects: { operation: string; from?: Effect; to: Effect }[]; flags: string[] };
/** A plugin the agent wrote and proposed: its files and what changed since its previous proposal. */
export type PluginProposal = {
	id: string;
	plugin: string;
	version: string;
	by: string;
	at: string;
	note?: string;
	status: "open" | "approved" | "declined" | "replaced";
	folder: string;
	files: { path: string; size: number; change: "added" | "changed" | "removed" | "same" }[];
	diffFrom?: string;
	diff: string;
};
export type PluginReview = {
	id: string;
	what: "install" | "update" | "changed" | "proposal";
	hash: string;
	source: PluginSource;
	declarations: PluginDeclarations;
	nativeFound: string[];
	scriptsNotRun: string[];
	from?: { version: string; source: PluginSource };
	diff?: DeclarationDiff;
	changelog?: string;
	requirements: (PluginRequirement & { satisfied: boolean })[];
	proposal?: PluginProposal;
};
export type PluginUpdates = { id: string; version: string; source: PluginSource; available: { to: string; label: string }[]; error?: string };

/** A JSON Schema as the settings form reads it (docs/plugins.md §12.2). */
export type SettingSchema = {
	type?: string;
	default?: unknown;
	minimum?: number;
	maximum?: number;
	maxItems?: number;
	properties?: Record<string, SettingSchema>;
	items?: SettingSchema;
	anyOf?: { const?: unknown }[];
	enum?: unknown[];
	"x-reelix-options-from"?: string;
	"x-reelix-show-when"?: { field: string; equals: unknown };
	"x-reelix-buttons"?: string[];
	"x-reelix-required"?: boolean;
	"x-reelix-advanced"?: boolean;
	"x-reelix-on-page"?: boolean;
};
export type PluginSecretRow = { name: string; key: string; set: boolean; managed: boolean; required: boolean; per?: string; entry?: number };
export type PluginSettings = {
	id: string;
	state: PluginInfo["state"];
	schema?: SettingSchema;
	values: Record<string, unknown>;
	revision: string;
	strings: Record<string, string>;
	secrets: PluginSecretRow[];
	perEntry: { per: string; name: string; required: boolean }[];
	buttons: string[];
	note?: string;
};
export type HookView = { hook: string; mode: "guard" | "pipeline" | "collect"; plugins: { plugin: string; trial: boolean }[] };

export type ProposalStepResult = { operation: string; status: "succeeded" | "failed" | "skipped" | "not_approved" | "declined" | "expired"; text?: string };
export type Proposal = {
	id: string;
	plugin: string;
	title: string;
	why: string;
	status: "open" | "approved" | "declined" | "expired" | "replaced";
	summary: string;
	destructive: number;
	steps: { operation: string; effect: string; preview: { text: string; counts?: Record<string, number> }; result?: ProposalStepResult; standing?: { id: string; words: string } }[];
	created_at: string;
	expires_at: string;
	decided_at?: string;
};

/** A standing approval (docs/standing-approvals.md): `restatement` is Reelix's words, in Markdown; `words` the owner's. */
export type StandingRule = {
	id: string;
	plugin: string;
	operation: string;
	per_day: number;
	bytes_per_day: number;
	expires_at: string | null;
	state: "draft" | "active" | "paused" | "revoked" | "expired";
	words: string;
	why: "owner" | "assistant" | "failures" | "plugin_changed" | "uninstalled" | "declined" | null;
	approved_at: string | null;
	created_at: string;
	restatement: string;
	today: { count: number; bytes: number };
	total: { count: number; bytes: number };
	last_used_at: string | null;
};
export type RemovalFacts = { delete_data: boolean; bytes: number; seeding_days: number; ratio: number; filed: boolean };
export type StandingMatches = { torrents: { hash: string; name: string; facts?: RemovalFacts; refused?: string; allowed: boolean }[]; allowed: number; bytes: number; unavailable?: string };

/** A plugin's card, built by Reelix from its declaration (docs/plugins.md §12.3). */
export type PluginCardData = { kind: "plugin"; card: string; plugin: string; layout: "list" | "text"; title: string; rows?: { primary: string; secondary?: string }[]; more?: number; text?: string; empty?: string; buttons: { label: string; index: number }[] };

export type Job = { id: string; kind: string; schedule?: string | null; payload_json?: string; next_run_at?: string | null; enabled: number; created_at: string };

export type JobRun = { payload_json?: string; id: string; job_id?: string | null; kind: string; state: string; summary?: string | null; models_json?: string | null; created_at: string; started_at?: string | null; finished_at?: string | null; thread_id?: string | null };

// ------------------------------------------------------------------ chat

export type Thread = {
	id: string;
	name: string;
	kind: "chat" | "channel" | "job" | "setup" | string;
	title_id?: string | null;
	job_run_id?: string | null;
	model_spec?: string | null;
	updated_at: string;
	running?: boolean;
	pending_question?: boolean;
	archived?: number;
};

export type Ask = { id: string; question: string; kind: "choice" | "confirm" | "text" | "secret"; options?: string[]; secret_key?: string };

export type Card =
	| { kind: "title"; title: Title }
	| { kind: "play"; play: PlayTarget }
	| { kind: "collection"; collection: CollectionCardSnapshot }
	| { kind: "candidates"; candidates: Candidate[] }
	/** `search`: a release_search's own card; `folded`: the reply has the agent's own release card, so it shows its header only. */
	| { kind: "releases"; releases: Release[]; pick?: string; reason?: string; total?: number; indexers?: IndexerOutcome[]; search?: boolean; folded?: boolean }
	| { kind: "plan"; items: PlanItem[]; results?: unknown; problems?: string[]; mode?: string; reason?: string }
	| { kind: "progress"; hash: string; name?: string }
	| { kind: "downloads"; downloads: Download[]; title?: { id: string; name: string }; one?: boolean }
	| { kind: "standing"; id: string }
	| { kind: "image"; image: string; text?: string; path?: string }
	| { kind: "verification"; image?: string; text?: string; path?: string; handoffId?: string }
	| { kind: "text"; text: string }
	| PluginCardData
	| { kind: string; [k: string]: unknown };

/** `label`: the step's line, the assistant's own when it wrote one; `ran`: Reelix's line for what ran, when the label is the assistant's. */
export type ToolCall = { id: string; name: string; label: string; ran?: string; isError?: boolean; summary?: string; card?: Card; done?: boolean };

export type UiAttachmentImage = { id?: string; url: string };
export type UiAttachmentFile = { name: string; size?: number };

export type UiMessage =
	| { role: "user"; text: string; images?: number; attachments?: UiAttachmentImage[]; files?: UiAttachmentFile[] }
	| { role: "assistant"; text: string; tools: ToolCall[]; workedMs?: number; error?: string; model?: string; failure?: ModelFailure; fallback?: ModelFailure };

export type ThreadDetail = { thread: Thread; messages: UiMessage[]; seq: number; running: boolean; pending?: Ask };

/** Events on `GET /api/threads/:id/events` (event name `ui`). */
export type UiEvent = { seq: number; threadId: string; type: string; [k: string]: unknown };

/** Events on `GET /api/events` (event name `app`). */
export type AppEvent =
	| { type: "download"; hash: string; state: string; progress?: number }
	| { type: "inbox"; id: string; status: string }
	| { type: "action"; action: { id?: number; op?: string; actor?: string; status?: string } }
	| { type: "job"; id: string; state: string; kind: string }
	| { type: "config" }
	| { type: "notice"; level: string; text: string }
	| { type: "thread"; threadId: string; event: "run_start" | "run_end" | "ask" }
	| { type: "plugin-screen"; plugin: string; change: "badge" | "changed" }
	| { type: "library" }
	| { type: "follows" }
	| { type: "collection" }
	| { type: "collections"; id?: string }
	| { type: "film_night"; id: string; state?: string }
	| { type: "browser_handoff"; id: string; state: HandoffState };

// ------------------------------------------------------------------ added subsystems

export type BrowserTab = {
	id: string;
	owner: string;
	url: string;
	title: string;
	viewers: number;
	loading: boolean;
	openerTabId?: string;
	isPopup?: boolean;
};

export type BrowserStatus = {
	ownerUsesCdp: boolean;
	ephemeralTmpfsReady: boolean;
	allowDiskEphemeralOauth: boolean;
};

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

export type HandoffExternalCallbackView =
	| { kind: "manual_input"; label: string; placeholder?: string; secret?: boolean; hint?: "redirect_url" | "code" | "token" | "cookie" | "text" }
	| { kind: "device_code"; userCode: string; verificationUri: string; expiresInSeconds?: number }
	| { kind: "http_callback"; callbackUrl: string; loopback?: boolean }
	| { kind: "confirm"; label?: string };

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

export type HandoffDetail = HandoffSummary & {
	description?: string;
	attemptGen: number;
	builtin?: { viewport: "auto" | "desktop" | "mobile"; allowManualConfirm: boolean; ephemeral?: boolean };
	external?: { url: string; instructions?: string; callbacks: HandoffExternalCallbackView[] };
	builtinDisabledReason?: string;
	error?: string;
	tabId?: string;
};

export type SubtitleCandidate = { ref: string; source: string; title?: string; release?: string; languages?: string[]; formats?: string[]; tags?: string[]; downloads?: number; date?: string; uploader?: string; language?: string; season?: number; episode?: number; hearingImpaired?: boolean; machine?: boolean; hashMatch?: boolean };

export type SubtitleSearch = {
	title?: string;
	languages?: string[];
	have: { video: string; external: string[]; embeddedWanted: string[] }[];
	candidates: SubtitleCandidate[];
	errors: string[];
	/** Sources not asked because they need a key. */
	skipped?: { source: string; label: string; needs: string[] }[];
	note?: string;
};

export type PlacedSubtitle = { id: number; title_id: string; video_path: string; path: string; source?: string; source_ref?: string; language?: string; format?: string; created_at: string };

export type FollowEpisode = { season: number; episode: number; air_date: string | null; state: "wanted" | "grabbed" | "filed"; next_check_at: string | null; misses: number };
export type FollowRow = { id: string; title_id: string; instruction: string; quick_accept?: string | null; season?: number | null; active: number | boolean; title: { id: string; name: string; year?: number | null; poster_path?: string | null }; episodes: FollowEpisode[] };

/** A row of a review table: adopting downloads, or registering library folders (docs/library-register.md). */
export type ReviewRow = {
	n: number;
	name: string;
	title_id?: string;
	title?: string;
	confident: boolean;
	why?: string;
	problems: string[];
	status: "pending" | "applied" | "skipped" | "failed" | string;
	error?: string;
};

export type ReviewScan<R extends ReviewRow> = { id: string; created_at: string; rows: R[]; note?: string };

export type AdoptRow = ReviewRow & { hash: string; content_path?: string; complete?: boolean; plan?: { items: PlanItem[] } };

export type AdoptScan = ReviewScan<AdoptRow>;

export type RegisterRow = ReviewRow & {
	folder: string;
	how?: "media_server" | "nfo" | "tag" | "name_year" | "settled";
	files: { path: string; kind: "video" | "disc"; episodes?: Episode[]; version?: string }[];
	conflict?: string;
};

export type RegisterScan = ReviewScan<RegisterRow>;

export type Skill = { name: string; description: string; body: string };

/** Watch-along (docs/watch-along.md): a session of the media server, as `watch.now` gives it. */
export type WatchSession = {
	ref: string;
	kind: "movie" | "episode";
	title_id?: string;
	name?: string;
	year?: number;
	poster_path?: string | null;
	season?: number;
	episode?: number;
	position_s: number;
	report_age_s?: number;
	paused: boolean;
	confirm: boolean;
	file: boolean;
};

export type CastEntry = { actor: string; character: string; profile_path?: string | null };

export type WatchEarlier = { uncovered: { season: number; episode: number; why: "not_in_library" | "several_episodes" | "no_subtitle" | "not_summarised" }[]; made: number; missing: number; tokens: number; summarised: number };

export type WatchAnswer = { title_id: string; name: string; season?: number; episode?: number; cut_s: number; text?: string; model?: string; people: CastEntry[]; lines: number; dropped: number; no_lines?: string; earlier?: WatchEarlier };

export type WatchRecap = { title_id: string; name: string; before?: { season: number; episode: number }; whose?: string[]; text?: string; model?: string; earlier?: WatchEarlier };

export type WatchAskInput = { question: string; ref?: string; title_id?: string; season?: number; episode?: number; position_s?: number };

/** The collection curator (docs/collection-curator.md): what the shelf lacks and what nobody watches, facts drawn by code. */
export type CuratorShown = { title_id: string; name: string; year?: number; poster_path?: string | null };
export type GapFacts = { film: CuratorShown; group: { id: number; name: string }; have: CuratorShown[]; total: number };
export type SeasonGapFacts = { show: CuratorShown; season: number; whole: boolean; missing: number[]; episodes: number; have_seasons: number[]; seasons: number; airing: boolean; followable: boolean };
export type UserCollectionGapFacts = { title: CuratorShown; primary: { id: string; name: string }; also_in: { id: string; name: string }[] };
export type CullRefusal = "unproven" | "not_listed" | "played" | "favourite" | "young" | "followed" | "downloaded" | "gone" | "in_collection";
export type CullFacts = { film: CuratorShown; last_played?: string; months: number; entry: { bytes: number; unknown: boolean; after_days: number }; data: { bytes: number; unknown: boolean }; closed?: CullRefusal };
export type ScopeFacts = { scope: "collection" | "maker" | "show" | "user_collection"; name: string; key: string };

type FindingBase = { key: string; title_id: string; state: "candidate" | "shown" | "dismissed" | "done"; why: string | null; why_language: string | null; first_seen: string; shown_at: string | null; closed_at: string | null };
export type Finding =
	| (FindingBase & { kind: "collection_gap"; facts: GapFacts })
	| (FindingBase & { kind: "maker_gap"; facts: GapFacts })
	| (FindingBase & { kind: "season_gap"; facts: SeasonGapFacts })
	| (FindingBase & { kind: "user_collection_gap"; facts: UserCollectionGapFacts })
	| (FindingBase & { kind: "cull"; facts: CullFacts });
/** A dismissal row: a finding the owner said no to, or a wider one (`dismiss:…` keys, `ScopeFacts`). */
export type CollectionFindings = { looked_at?: string; next_look?: string; due: boolean; media_server: boolean; cleanup?: CleanupPayload; findings: (Finding | (FindingBase & { kind: Finding["kind"]; facts: ScopeFacts }))[] };

export type CullCheck = { ok: true; facts: CullFacts } | { ok: false; reason: CullRefusal | "not_shown" };

/** Collections (docs/collections.md): living media memory shared by UI, Chat, Curator, Trends, Film Night and MCP. */
export type CollectionAttribution = "owner" | "chat" | "auto";
export type CollectionSummary = {
	id: string;
	name: string;
	notes: string;
	notes_by: CollectionAttribution;
	cover_title_id: string | null;
	cover_poster_path: string | null;
	cover_posters: string[];
	locked: boolean;
	created_by: CollectionAttribution;
	item_count: number;
	owned_count: number;
	missing_count: number;
	created_at: string;
	updated_at: string;
};
export type CollectionItemView = {
	position: number;
	title_id: string;
	kind: "movie" | "tv";
	media_class: string;
	name: string;
	original_name: string | null;
	year: number | null;
	poster_path: string | null;
	in_library: boolean;
	file_count: number;
	note: string;
	note_by: CollectionAttribution;
	added_by: CollectionAttribution;
	added_at: string;
};
export type CollectionDetail = {
	id: string;
	name: string;
	notes: string;
	notes_by: CollectionAttribution;
	cover_title_id: string | null;
	cover_poster_path: string | null;
	cover_posters: string[];
	locked: boolean;
	created_by: CollectionAttribution;
	total_items: number;
	owned_count: number;
	missing_count: number;
	limit: number;
	offset: number;
	created_at: string;
	updated_at: string;
	items: CollectionItemView[];
	exclusions?: { title_id: string; excluded_at: string }[];
};
export type CollectionCardSnapshot = {
	id: string;
	name: string;
	notes: string;
	locked: boolean;
	cover_title_id: string | null;
	cover_poster_path: string | null;
	cover_posters: string[];
	total_items: number;
	owned_count: number;
	missing_count: number;
	preview_items: { position: number; title_id: string; name: string; year: number | null; poster_path: string | null; in_library: boolean }[];
};
export type OrganizeSummary = {
	created: number;
	added: number;
	notes_updated: number;
	skipped: number;
	deferred: boolean;
	reason?: "cap" | "busy" | "empty" | "error";
	remaining: number;
	text: string;
};

/** A film night (docs/film-night.md), as `film_night.show` returns it. Never an invitation. */
export type FilmNightState = "draft" | "voting" | "decided" | "ready" | "done" | "cancelled";
export type FilmNightCandidate = { position: number; title_id: string; name: string; year?: number; runtime?: number; genres: string[]; poster_path: string | null; overview?: string; reason: string; by_owner: boolean; breaks: string[]; owned: boolean; available: "yes" | "no" | "unknown" | "owned"; available_note: string | null };
export type FilmNightBallot = { number: number; owner: boolean; invited: boolean; name: string | null; ticks: number[]; favourite: number | null; cast_at: string | null };
export type FilmNightAttempt = { id: number; position: number; title_id: string; state: "choosing" | "downloading" | "filed" | "gave_up"; job_run_id: string | null; hash: string | null; why: string | null; created_at: string; ended_at: string | null };
export type FilmNight = {
	plan: { id: string; sentence: string; starts_at: string; closes_at: string; guests: number; state: FilmNightState; revision: number; limits: { max_minutes?: number; exclude_genres?: string[]; collection_id?: string; collection_name?: string; include_watched?: boolean }; order: number[] | null; nobody_voted: boolean; current: number | null; why: string | null; thread_id: string | null };
	candidates: FilmNightCandidate[];
	ballots: FilmNightBallot[];
	count: { order: number[]; ticks: Record<string, number>; favourites: Record<string, number>; ballots: number; nobody: boolean };
	attempts: FilmNightAttempt[];
	record: LedgerRow[];
	time_zone: string;
};

/** A client of Reelix's MCP server (docs/mcp-server.md §4.4): another agent the owner connected. Never its token. */
export type McpClientInfo = {
	id: string;
	name: string;
	kind: "claude_code" | "other";
	may_ask: boolean;
	may_download: boolean;
	limits: { asks_per_day: number; downloads_per_day: number; tokens_per_day: number; usd_per_day: number };
	created_at: string;
	last_used_at: string | null;
	revoked_at: string | null;
	today: { calls: number; asks: number; downloads: number; tokens: number; usd: number };
	last_calls: { tool: string; at: string; duration_ms: number; outcome: "ok" | "error" | "refused"; words: string }[];
};

/** The tracker strategy as `strategy.status` gives it (docs/tracker-strategy.md §4). */
export type StrategyStep = { id: string; n: number; site: string | null; torrent_id: string | null; hash: string | null; name: string; size: number; free_until: string | null; hnr: boolean; required_hours: number | null; min_seed_hours: number | null; within_days: number | null; why: string | null; expires_at: string | null; state: string; outcome: string | null };
export type StrategyPlan = {
	id: string;
	kind: "seed" | "release";
	site: string | null;
	state: "open" | "approved" | "declined" | "withdrawn" | "expired";
	facts: { goal?: { kind: "ratio" | "upload"; target: number; from?: number }; figures?: { ratio?: number; uploaded?: number; downloaded?: number }; expected_gain?: { low: number; high: number }; reason?: "goal" | "idle" };
	created_at: string;
	steps: StrategyStep[];
};
export type StrategyTorrent = { hash: string; site: string; name: string; size: number; state: string; stop_wanted: boolean; stop_confirmed: boolean; seeded_hours: number; required_hours: number; min_seed_hours: number; within_days: number; uploaded: number; releasable: boolean; done_at: string | null };
/** One result of `strategy.remove`; `needs_early`: the site's rule it would break, on what the downloader shows now. */
export type StrategyRemoval = { hash: string; name: string; removed: boolean; why?: string; needs_early?: { hours: number; required: number; min: number; days: number } };
type StrategyCardFields = { min_seed_hours: number; within_days: number; applies: "all" | "marked"; fits: boolean; automation: "allowed" | "not_stated" | "forbidden"; quotes: Partial<Record<"min_seed_hours" | "within_days" | "applies" | "fits" | "automation", string>> };
/** A tracker account as `sites.status` gives it, as far as Settings → Improving accounts reads it. */
export type StrategySite = {
	id: string;
	site: string;
	strategy: {
		verified: boolean;
		on: boolean;
		tripped: { kind: string } | null;
		goal: { kind: "ratio" | "upload"; target: number } | null;
		card: (StrategyCardFields & { version: number; confirmed_at: string }) | null;
		draft: (StrategyCardFields & { drafted_at: string }) | null;
		cardProblem: "no_card" | "not_fits" | "forbidden" | "old" | "stale" | null;
	} | null;
};
export type StrategyStatus = {
	on: boolean;
	missing: string[];
	limits: { folder: string | null; budget: number | null; keep_free: number | null; max_torrents: number; upload_kib: number };
	used: number;
	reserved: number;
	free: number | null;
	stopped: { why: string; by: string; at: string } | null;
	sites: { site: string; enabled: boolean; tripped: { kind: string; at: string } | null }[];
	plans: StrategyPlan[];
	torrents: StrategyTorrent[];
};
