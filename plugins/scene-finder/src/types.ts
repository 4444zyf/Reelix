import { SETTINGS, Type } from "@reelix/plugin";
import type { Static } from "typebox";

export const CONFIG_SCHEMA = Type.Object(
	{
		external_search: Type.Boolean({ default: true }),
		enable_trace_moe: Type.Boolean({ default: true }),
		enable_animetrace: Type.Boolean({ default: true }),
		enable_saucenao: Type.Boolean({ default: false }),
		enable_google_vision: Type.Boolean({ default: false }),
		enable_serpapi_lens: Type.Boolean({ default: false }),
		enable_find_scene: Type.Boolean({ default: false }),
		model_preference: Type.Union([Type.Literal("chat"), Type.Literal("background")], { default: "chat", [SETTINGS.advanced]: true }),
		online_subtitle_lookup: Type.Boolean({ default: true }),
		online_subtitle_max_packs: Type.Integer({ default: 2, minimum: 1, maximum: 3 }),
		memory_auto_propose: Type.Boolean({ default: true }),
		evolution_min_repeats: Type.Integer({ default: 2, minimum: 2, maximum: 10 }),
		history_limit: Type.Integer({ default: 50, minimum: 0, maximum: 200 }),
		cache_hours: Type.Integer({ default: 24, minimum: 0, maximum: 168 }),
		trace_moe_url: Type.String({ default: "https://api.trace.moe", [SETTINGS.advanced]: true }),
		trace_moe_media_url: Type.String({ default: "https://media.trace.moe", [SETTINGS.advanced]: true }),
		animetrace_url: Type.String({ default: "https://api.animetrace.com", [SETTINGS.advanced]: true }),
		saucenao_url: Type.String({ default: "https://saucenao.com", [SETTINGS.advanced]: true }),
		google_vision_url: Type.String({ default: "https://vision.googleapis.com", [SETTINGS.advanced]: true }),
		serpapi_url: Type.String({ default: "https://serpapi.com", [SETTINGS.advanced]: true }),
		find_scene_url: Type.String({ default: "https://api.find-scene.com", [SETTINGS.advanced]: true }),
		anime_mapping_url: Type.String({
			default: "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json",
			[SETTINGS.advanced]: true,
		}),
	},
	{ [SETTINGS.buttons]: ["test", "status", "cache_clear"] },
);

export type SceneFinderConfig = Static<typeof CONFIG_SCHEMA>;

export type MediaGuess = "anime" | "live_action" | "movie" | "tv" | "unknown";
export type CaptureKind = "screenshot" | "photo_of_screen" | "collage" | "unknown";
export type AspectHint = "16:9" | "2.39:1" | "4:3" | "21:9" | "unknown";
export type Confidence = "confirmed" | "likely" | "guess";
export type TimestampSource =
	| "trace_moe"
	| "ui_ocr"
	| "local_subtitle"
	| "online_subtitle"
	| "find_scene"
	| "external_provider";
export type FeedbackState = "pending" | "confirmed" | "corrected" | "wrong";

export type EngineId =
	| "trace_moe"
	| "animetrace"
	| "saucenao"
	| "google_vision"
	| "serpapi_lens"
	| "find_scene"
	| "seam_provider";

export type ProviderSecrets = {
	traceMoeKey?: string;
	saucenaoKey?: string;
	googleVisionKey?: string;
	serpapiKey?: string;
	findSceneKey?: string;
};

export type NormPoint = { x: number; y: number };
export type CropBox = { x: number; y: number; w: number; h: number };

export type CapturePresetInput = {
	key: string;
	label?: string;
	captureKind?: CaptureKind;
	aspectHint?: AspectHint;
	mirrored?: boolean;
	denoise?: boolean;
	screenQuad?: [NormPoint, NormPoint, NormPoint, NormPoint];
	cropBox?: CropBox;
};

export type CapturePresetRecord = {
	id: string;
	key: string;
	label: string;
	captureKind: CaptureKind;
	aspectHint: AspectHint;
	mirrored: boolean;
	denoise: boolean;
	screenQuad?: [NormPoint, NormPoint, NormPoint, NormPoint];
	cropBox?: CropBox;
	uses: number;
	createdAt: string;
	updatedAt: string;
	lastUsedAt: string;
};

export type SceneMatchJudgment = {
	title: string;
	year?: number;
	kind: "movie" | "tv" | "anime";
	reelixId?: string;
	anilistId?: number;
	anilistEpisode?: number;
	episodeRange?: [number, number];
	season?: number;
	episode?: number;
	timestampS?: number;
	timestampSource?: TimestampSource;
	confidence: Confidence;
	inLibrary?: boolean;
	evidence?: string[];
	subtitleNote?: string;
	url?: string;
};

export type PreparedFrame = {
	sourceId: string;
	sourceKind: "attachment" | "artifact";
	sourceAttachmentId?: string;
	originalArtifactId?: string;
	artifactId: string;
	path: string;
	reviewPath: string;
	width: number;
	height: number;
	applied: string[];
	warning?: string;
	originalSha256: string;
	originalDhash: string;
	originalLowEntropy: boolean;
	processedSha256: string;
	processedDhash: string;
	processedLowEntropy: boolean;
	aspectHint: AspectHint;
	mirrored: boolean;
	denoise: boolean;
	screenQuad?: [NormPoint, NormPoint, NormPoint, NormPoint];
	cropBox?: CropBox;
};

export type EngineHit = {
	engineId: string;
	providerLabel?: string;
	title: string;
	originalTitle?: string;
	year?: number;
	kind: "movie" | "tv" | "anime" | "unknown";
	anilistId?: number;
	anidbId?: number;
	episode?: number;
	episodeRange?: [number, number];
	timestampS?: number;
	timestampSource?: TimestampSource;
	score?: number;
	character?: string;
	excerpt?: string;
	url?: string;
	modelVersion?: string;
	previewArtifactId?: string;
	previewReviewPath?: string;
	previewExpired?: boolean;
	previewSource?: "trace_moe";
	frameIndex?: number;
};

export type EngineRunRecord = {
	engineId: string;
	status: "ok" | "skipped" | "rate_limited" | "quota_exceeded" | "needs_auth" | "needs_verification" | "unavailable";
	durationMs: number;
	cached: boolean;
	hitCount: number;
	message?: string;
	modelVersion?: string;
};

export type RunState = {
	runId: string;
	createdAt: string;
	updatedAt: string;
	stateRevision: number;
	prepareCount: number;
	preparedFrames: PreparedFrame[];
	lastSearchedFrames?: HistoryImageInfo[];
	sourceAttachments: { attachmentId: string; sha256: string; dhash: string; lowEntropy: boolean }[];
	thumbBytes?: Uint8Array;
	lastSearchedThumbBytes?: Uint8Array;
	enginesRun: EngineRunRecord[];
	previewArtifactIds: string[];
	evidenceFrameKey?: string;
	onlineSubtitlePacksUsed: number;
	recordedHistoryId?: string;
	visionCalls: number;
	identifyCompleted?: { inputKey: string; output: Record<string, unknown> };
};

export type HistoryImageInfo = {
	sourceAttachmentId?: string;
	originalArtifactId?: string;
	artifactId?: string;
	width: number;
	height: number;
	applied: string[];
	warning?: string;
	originalSha256: string;
	originalDhash: string;
	originalLowEntropy: boolean;
	processedSha256: string;
	processedDhash: string;
	processedLowEntropy: boolean;
	aspectHint: AspectHint;
	mirrored: boolean;
	denoise: boolean;
	screenQuad?: [NormPoint, NormPoint, NormPoint, NormPoint];
	cropBox?: CropBox;
};

export type HistoryRecord = {
	id: string;
	runId: string;
	createdAt: string;
	updatedAt: string;
	mediaType: MediaGuess;
	captureKind: CaptureKind;
	groupSha256: string;
	images: HistoryImageInfo[];
	previewArtifactIds: string[];
	enginesRun: EngineRunRecord[];
	best?: SceneMatchJudgment;
	candidates: SceneMatchJudgment[];
	presetKey?: string;
	subtitles?: string[];
	notes?: string;
	warnings?: string[];
	feedback: FeedbackState;
	correctedTo?: { reelixId?: string; title: string; season?: number; episode?: number };
	pinned: boolean;
	hasThumb: boolean;
	appliedFeedbackHashes: string[];
	engineStatContribution?: { outcome: "confirmed" | "wrong"; engineIds: string[] };
};

export type HistoryFile = {
	schemaVersion: 1;
	records: HistoryRecord[];
};

export type CorrectionRecord = {
	id: string;
	key: string;
	mediaType: MediaGuess;
	confusedFrom: string;
	actualTitle: string;
	actualReelixId?: string;
	season?: number;
	episode?: number;
	visualCues: string[];
	reason?: string;
	repeatCount: number;
	createdAt: string;
	updatedAt: string;
	lastUsedAt: string;
};

export type EngineStatBucket = {
	key: string;
	engineId: string;
	mediaType: MediaGuess;
	captureKind: CaptureKind;
	runs: number;
	hits: number;
	confirmed: number;
	wrong: number;
	rateLimited: number;
	quotaExceeded: number;
	totalDurationMs: number;
	lastUsedAt: string;
};

export type MemoryStoreFile = {
	schemaVersion: 1;
	corrections: CorrectionRecord[];
	capturePresets: CapturePresetRecord[];
	engineStats: EngineStatBucket[];
	directFeedbackHashes: string[];
	appliedFeedbackHashes?: string[];
};

export type EvidenceRef = {
	id: string;
	deleted?: boolean;
};

export type PlaybookProposal = {
	id: string;
	title: string;
	op: "add" | "update" | "remove";
	targetRuleId?: string;
	ruleText: string;
	rationale: string;
	evidenceIds: EvidenceRef[];
	status: "open" | "approved" | "rejected";
	baseVersion: number;
	proposedContent: string;
	proposedContentHash: string;
	diff: string;
	ruleFingerprint: string;
	createdAt: string;
	decidedAt?: string;
	appliedVersion?: number;
	rejectReason?: string;
};

export type ProposalsFile = {
	schemaVersion: 1;
	proposals: PlaybookProposal[];
};

export type PlaybookSnapshot = {
	version: number;
	content: string;
	contentHash: string;
	bytes: number;
	createdAt: string;
};

export type PlaybookApplyTx = {
	schemaVersion: 1;
	kind: "playbook_apply";
	createdAt: string;
	snapshot: PlaybookSnapshot;
	nextVersion: number;
	nextUpdatedAt: string;
	nextPlaybookContent: string;
	proposalsFile: ProposalsFile;
};

export type CacheEntry = {
	key: string;
	engineId: string;
	processedSha256: string;
	transformVersion: string;
	cutBorders: number;
	queryHash: string;
	providerModelVersion: string;
	hits: EngineHit[];
	createdAt: string;
	expiresAt: string;
	lastAccessedAt: string;
	sizeBytes: number;
};

export type CacheFile = {
	schemaVersion: 1;
	entries: CacheEntry[];
};

export type SubtitleMatchItem = {
	titleId?: string;
	title?: string;
	kind?: "movie" | "tv" | "anime";
	year?: number;
	anilistId?: number;
	season?: number;
	episode?: number;
	episodeRange?: [number, number];
	timestampS: number;
	source: "local_subtitle" | "online_subtitle";
	score: number;
	ambiguous?: boolean;
	matchedText?: string;
	fileName?: string;
	note?: string;
};

export type SubtitleMatchResponse = {
	matches: SubtitleMatchItem[];
	ambiguous: boolean;
	partial: boolean;
	truncated: boolean;
	skippedFiles: { file: string; reason: string }[];
	searchedLocalFiles: number;
	downloadedPacks: number;
	warnings: string[];
	note?: string;
};
