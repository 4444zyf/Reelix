import { OperationError, type PluginContext } from "@reelix/plugin";
import { buildCacheKey, getCacheEntry, sanitizeHitsForCache, setCacheEntry } from "./cache.ts";
import { SCENE_PROVIDER_SEAM, type SceneProviderQuery, type SceneProviderResult } from "./contract.ts";
import type { SceneMemoryManager } from "./memory.ts";
import { getAnimeTraceCooldownRemainingMs, resolveAnimeTraceModel, searchAnimeTrace } from "./providers/animetrace.ts";
import { type ProviderCallResult, errorText, isNetworkError, remainingTimeoutMs } from "./providers/common.ts";
import { searchFindScene } from "./providers/find-scene.ts";
import { searchGoogleVision } from "./providers/google-vision.ts";
import { searchSauceNao } from "./providers/saucenao.ts";
import { searchSerpApiLens } from "./providers/serpapi-lens.ts";
import { searchTraceMoe } from "./providers/trace-moe.ts";
import { sha256Hex } from "./store.ts";
import type {
	AspectHint,
	CaptureKind,
	EngineHit,
	EngineId,
	EngineRunRecord,
	HistoryImageInfo,
	MediaGuess,
	PreparedFrame,
	ProviderSecrets,
	SceneFinderConfig,
} from "./types.ts";

export const MAX_SEAM_IMAGE_BYTES = 1024 * 1024;
const MAX_REVIEW_FRAMES = 4;
const MAX_INPUT_FRAMES = 4;
const HIGH_CONFIDENCE_EARLY_STOP = 0.9;
const DEFAULT_PROVIDER_MAX_BYTES = 4 * 1024 * 1024;

export type SearchInput = {
	runId?: string;
	attachmentIds?: string[];
	artifactIds?: string[];
	engines?: (EngineId | "auto")[];
	mediaType?: MediaGuess;
	captureKind?: CaptureKind;
	aspectHint?: AspectHint;
	subtitles?: string[];
	cues?: string[];
	regionHint?: string;
	cutBorders?: 1 | 2;
};

export type SearchStagedSnapshot = {
	images: HistoryImageInfo[];
	thumbBytes?: Uint8Array;
	enginesRun: EngineRunRecord[];
	previewArtifactIds: string[];
	sourceAttachments: { attachmentId: string; sha256: string; dhash: string; lowEntropy: boolean }[];
};

export type SearchResult = {
	runId: string;
	externalSearchDisabled: boolean;
	enginesRun: EngineRunRecord[];
	hits: EngineHit[];
	frames: string[];
	warnings: string[];
	stagedSnapshot: SearchStagedSnapshot;
};

type ResolvedFrame = {
	frameIndex: number;
	artifactId?: string;
	attachmentId?: string;
	sha256: string;
	bytes: Uint8Array;
	jpegBytes?: Uint8Array;
	jpegArtifactId?: string;
};

function preparedToHistoryImage(prepared: PreparedFrame): HistoryImageInfo {
	return {
		...(prepared.sourceAttachmentId ? { sourceAttachmentId: prepared.sourceAttachmentId } : {}),
		...(prepared.originalArtifactId ? { originalArtifactId: prepared.originalArtifactId } : {}),
		artifactId: prepared.artifactId,
		width: prepared.width,
		height: prepared.height,
		applied: [...prepared.applied],
		...(prepared.warning ? { warning: prepared.warning } : {}),
		originalSha256: prepared.originalSha256,
		originalDhash: prepared.originalDhash,
		originalLowEntropy: prepared.originalLowEntropy,
		processedSha256: prepared.processedSha256,
		processedDhash: prepared.processedDhash,
		processedLowEntropy: prepared.processedLowEntropy,
		aspectHint: prepared.aspectHint,
		mirrored: prepared.mirrored,
		denoise: prepared.denoise,
		...(prepared.screenQuad ? { screenQuad: prepared.screenQuad } : {}),
		...(prepared.cropBox ? { cropBox: prepared.cropBox } : {}),
	};
}

function isJpegBytes(bytes: Uint8Array): boolean {
	return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function originOf(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url.trim()).origin;
	} catch {
		return undefined;
	}
}

function isAllowedPreviewUrl(previewUrl: string, settings: SceneFinderConfig): boolean {
	const candidateOrigin = originOf(previewUrl);
	if (!candidateOrigin) return false;
	const apiOrigin = originOf(settings.trace_moe_url);
	const mediaOrigin = originOf(settings.trace_moe_media_url);
	return candidateOrigin === apiOrigin || candidateOrigin === mediaOrigin;
}

function mimeFromHeader(
	header: string | undefined,
	bytes: Uint8Array,
): "image/jpeg" | "image/png" | "image/webp" | "image/gif" | undefined {
	if (isJpegBytes(bytes)) return "image/jpeg";
	if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "image/png";
	if (
		bytes.length >= 12 &&
		Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
		Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	if (bytes.length >= 6) {
		const head = Buffer.from(bytes.subarray(0, 6)).toString("ascii");
		if (head === "GIF87a" || head === "GIF89a") return "image/gif";
	}
	const clean = header?.split(";")[0]?.trim().toLowerCase();
	if (clean === "image/jpeg" || clean === "image/jpg") return "image/jpeg";
	if (clean === "image/png") return "image/png";
	if (clean === "image/webp") return "image/webp";
	if (clean === "image/gif") return "image/gif";
	return undefined;
}

export class SearchCoordinator {
	private traceMoeQueue: Promise<unknown> = Promise.resolve();
	private traceMoeCooldownUntil = 0;

	private runTraceMoeExclusive<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
		if (signal.aborted) return Promise.reject(signal.reason);
		const previous = this.traceMoeQueue;
		let release!: () => void;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.traceMoeQueue = previous.then(() => mine, () => mine);

		return new Promise<T>((resolve, reject) => {
			let settled = false;
			const onAbort = () => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				release();
				reject(signal.reason);
			};
			const onTurn = () => {
				if (settled) return;
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted) {
					settled = true;
					release();
					reject(signal.reason);
					return;
				}
				settled = true;
				Promise.resolve().then(fn).then(resolve, reject).finally(release);
			};
			signal.addEventListener("abort", onAbort, { once: true });
			previous.then(onTurn, onTurn);
		});
	}

	/**
	 * Normalizes a frame to valid JPEG bytes ONCE and caches the result on the frame.
	 * Returns `undefined` if valid JPEG <= `maxBytes` cannot be produced (never forwards
	 * oversized or wrong-MIME bytes to a JPEG-only provider).
	 */
	private async ensureValidJpeg(
		ctx: PluginContext,
		runId: string,
		frame: ResolvedFrame,
		maxBytes: number,
		deadlineAt?: number,
		signal?: AbortSignal,
	): Promise<Uint8Array | undefined> {
		if (isJpegBytes(frame.bytes) && frame.bytes.byteLength <= maxBytes) {
			return frame.bytes;
		}
		const timeoutOpt = () => {
			const timeoutMs = remainingTimeoutMs(deadlineAt, signal);
			return timeoutMs !== undefined ? { timeoutMs } : {};
		};
		const sourceRef = frame.artifactId
			? { artifactId: frame.artifactId }
			: frame.attachmentId
				? { attachmentId: frame.attachmentId }
				: undefined;
		if (!frame.jpegBytes && sourceRef) {
			try {
				const resized = await ctx.media.transformImage({
					runId,
					...sourceRef,
					aspectHint: "unknown",
					...timeoutOpt(),
				});
				const readResized = await ctx.media.readArtifact({ runId, artifactId: resized.artifactId });
				if (isJpegBytes(readResized.bytes)) {
					frame.jpegBytes = readResized.bytes;
					frame.jpegArtifactId = resized.artifactId;
				}
			} catch (err) {
				if (signal?.aborted) throw signal.reason;
				if (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) {
					throw err;
				}
				/* fall through to thumbnail attempt */
			}
		}
		signal?.throwIfAborted();
		if (frame.jpegBytes && isJpegBytes(frame.jpegBytes) && frame.jpegBytes.byteLength <= maxBytes) {
			return frame.jpegBytes;
		}
		const thumbRef = frame.jpegArtifactId ? { artifactId: frame.jpegArtifactId } : sourceRef;
		if (thumbRef) {
			try {
				const thumb = await ctx.media.makeThumb({ ...thumbRef, ...timeoutOpt() });
				signal?.throwIfAborted();
				if (isJpegBytes(thumb.bytes) && thumb.bytes.byteLength <= maxBytes) {
					return thumb.bytes;
				}
			} catch (err) {
				if (signal?.aborted) throw signal.reason;
				if (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) {
					throw err;
				}
				/* fall through */
			}
		}
		signal?.throwIfAborted();
		return undefined;
	}

	private selectEngines(
		requested: (EngineId | "auto")[] | undefined,
		settings: SceneFinderConfig,
		secrets: ProviderSecrets,
		mediaType: MediaGuess,
		captureKind: CaptureKind,
		hasSubtitles: boolean,
		memory: SceneMemoryManager,
	): EngineId[] {
		const enabled = new Map<EngineId, boolean>([
			["trace_moe", settings.enable_trace_moe],
			["animetrace", settings.enable_animetrace],
			["saucenao", settings.enable_saucenao && Boolean(secrets.saucenaoKey)],
			["google_vision", settings.enable_google_vision && Boolean(secrets.googleVisionKey)],
			["serpapi_lens", settings.enable_serpapi_lens && Boolean(secrets.serpapiKey)],
			["find_scene", settings.enable_find_scene && Boolean(secrets.findSceneKey) && hasSubtitles],
			["seam_provider", true],
		]);

		let chosen: EngineId[];
		if (requested && requested.length > 0 && !requested.includes("auto")) {
			chosen = [...new Set(requested.filter((e): e is EngineId => e !== "auto"))];
		} else {
			chosen = [];
			if (mediaType === "anime") {
				if (enabled.get("trace_moe")) chosen.push("trace_moe");
				if (enabled.get("animetrace")) chosen.push("animetrace");
				if (enabled.get("saucenao")) chosen.push("saucenao");
			} else if (mediaType === "live_action" || mediaType === "movie" || mediaType === "tv") {
				if (enabled.get("google_vision")) chosen.push("google_vision");
				if (enabled.get("serpapi_lens")) chosen.push("serpapi_lens");
				if (enabled.get("find_scene")) chosen.push("find_scene");
				if (enabled.get("saucenao")) chosen.push("saucenao");
			} else {
				if (enabled.get("trace_moe")) chosen.push("trace_moe");
				if (enabled.get("animetrace")) chosen.push("animetrace");
				if (enabled.get("google_vision")) chosen.push("google_vision");
				if (enabled.get("serpapi_lens")) chosen.push("serpapi_lens");
				if (enabled.get("saucenao")) chosen.push("saucenao");
				if (enabled.get("find_scene")) chosen.push("find_scene");
			}
			chosen.push("seam_provider");
		}

		// Stable sort descending by L2 winRate while keeping explicit order on ties.
		return chosen
			.map((id, index) => ({ id, index, winRate: memory.engineWinRate(id, mediaType, captureKind) }))
			.sort((a, b) => b.winRate - a.winRate || a.index - b.index)
			.map((item) => item.id);
	}

	async search(
		ctx: PluginContext,
		memory: SceneMemoryManager,
		settings: SceneFinderConfig,
		secrets: ProviderSecrets,
		input: SearchInput,
		signal?: AbortSignal,
		deadlineAt?: number,
		options?: {
			publish?: boolean;
			preparedFrames?: PreparedFrame[];
			thumbBytes?: Uint8Array;
		},
	): Promise<SearchResult> {
		const run = memory.getOrCreateRun(input.runId);
		const initialRem = remainingTimeoutMs(deadlineAt, signal);
		const signalParts: AbortSignal[] = [ctx.signal];
		if (signal) signalParts.push(signal);
		if (initialRem !== undefined) signalParts.push(AbortSignal.timeout(initialRem));
		const effectiveSignal = signalParts.length === 1 ? signalParts[0]! : AbortSignal.any(signalParts);
		effectiveSignal.throwIfAborted();

		const warnings: string[] = [];
		const timeoutOpt = () => {
			const timeoutMs = remainingTimeoutMs(deadlineAt, effectiveSignal);
			return timeoutMs !== undefined ? { timeoutMs } : {};
		};

		// Resolve ALL input frames in order; explicit input takes precedence over stale run.preparedFrames.
		const frames: ResolvedFrame[] = [];
		const stagedSearchedFrames: HistoryImageInfo[] = [];
		const stagedSourceAttachments: { attachmentId: string; sha256: string; dhash: string; lowEntropy: boolean }[] = [];
		let stagedSearchedThumbBytes: Uint8Array | undefined;
		const explicitArtifacts = input.artifactIds ?? [];
		const explicitAttachments = input.attachmentIds ?? [];
		const hasExplicitInputs = explicitArtifacts.length > 0 || explicitAttachments.length > 0;

		const preparedPool = options?.preparedFrames ?? run.preparedFrames;

		if (hasExplicitInputs) {
			for (const artifactId of explicitArtifacts) {
				if (frames.length >= MAX_INPUT_FRAMES) break;
				const art = await ctx.media.readArtifact({ runId: run.runId, artifactId });
				const knownPrepared = preparedPool.find((f) => f.artifactId === artifactId);
				if (knownPrepared) {
					stagedSearchedFrames.push(preparedToHistoryImage(knownPrepared));
					if (
						knownPrepared.sourceAttachmentId &&
						!stagedSourceAttachments.some((a) => a.attachmentId === knownPrepared.sourceAttachmentId)
					) {
						stagedSourceAttachments.push({
							attachmentId: knownPrepared.sourceAttachmentId,
							sha256: knownPrepared.originalSha256,
							dhash: knownPrepared.originalDhash,
							lowEntropy: knownPrepared.originalLowEntropy,
						});
					}
					frames.push({
						frameIndex: frames.length,
						artifactId,
						sha256: knownPrepared.processedSha256,
						bytes: art.bytes,
					});
				} else {
					const hash = await ctx.media.dhash({ artifactId, ...timeoutOpt() });
					const sha = hash.sha256 || sha256Hex(art.bytes);
					stagedSearchedFrames.push({
						artifactId,
						width: 0,
						height: 0,
						applied: [],
						originalSha256: sha,
						originalDhash: hash.dhash,
						originalLowEntropy: hash.lowEntropy,
						processedSha256: sha,
						processedDhash: hash.dhash,
						processedLowEntropy: hash.lowEntropy,
						aspectHint: "unknown",
						mirrored: false,
						denoise: false,
					});
					frames.push({
						frameIndex: frames.length,
						artifactId,
						sha256: sha,
						bytes: art.bytes,
					});
				}
			}
			for (const attachmentId of explicitAttachments) {
				if (frames.length >= MAX_INPUT_FRAMES) break;
				const att = await ctx.media.readAttachment(attachmentId);
				const saved = await ctx.media.saveArtifact({ runId: run.runId, bytes: att.bytes, mimeType: att.mimeType, ...timeoutOpt() });
				const hash = await ctx.media.dhash({ attachmentId, ...timeoutOpt() });
				if (!stagedSourceAttachments.some((a) => a.attachmentId === attachmentId)) {
					stagedSourceAttachments.push({
						attachmentId,
						sha256: att.sha256,
						dhash: hash.dhash,
						lowEntropy: hash.lowEntropy,
					});
				}
				// Omit artifactId/originalArtifactId so runs searched directly from attachments keep originalExpired: true.
				stagedSearchedFrames.push({
					sourceAttachmentId: attachmentId,
					width: 0,
					height: 0,
					applied: [],
					originalSha256: att.sha256,
					originalDhash: hash.dhash,
					originalLowEntropy: hash.lowEntropy,
					processedSha256: att.sha256,
					processedDhash: hash.dhash,
					processedLowEntropy: hash.lowEntropy,
					aspectHint: "unknown",
					mirrored: false,
					denoise: false,
				});
				frames.push({
					frameIndex: frames.length,
					artifactId: saved.artifactId,
					sha256: att.sha256,
					bytes: att.bytes,
				});
			}
			if (frames[0]) {
				if (options?.preparedFrames !== undefined && options.preparedFrames[0]?.artifactId === frames[0].artifactId) {
					stagedSearchedThumbBytes = options.thumbBytes;
				} else {
					try {
						const thumb = await ctx.media.makeThumb({ artifactId: frames[0].artifactId, ...timeoutOpt() });
						effectiveSignal.throwIfAborted();
						stagedSearchedThumbBytes = thumb.bytes;
					} catch (err) {
						if (effectiveSignal.aborted) throw effectiveSignal.reason;
						if (signal?.aborted) throw signal.reason;
						if (ctx.signal.aborted) throw ctx.signal.reason;
						if (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) {
							throw err;
						}
						stagedSearchedThumbBytes = undefined;
					}
				}
			}
		} else {
			const loadPreparedFrames = async (preparedSnapshot: PreparedFrame[], thumbBytes: Uint8Array | undefined) => {
				stagedSearchedThumbBytes = thumbBytes;
				for (const prepared of preparedSnapshot) {
					stagedSearchedFrames.push(preparedToHistoryImage(prepared));
					if (
						prepared.sourceAttachmentId &&
						!stagedSourceAttachments.some((a) => a.attachmentId === prepared.sourceAttachmentId)
					) {
						stagedSourceAttachments.push({
							attachmentId: prepared.sourceAttachmentId,
							sha256: prepared.originalSha256,
							dhash: prepared.originalDhash,
							lowEntropy: prepared.originalLowEntropy,
						});
					}
				}
				for (const prepared of preparedSnapshot) {
					const art = await ctx.media.readArtifact({ runId: run.runId, artifactId: prepared.artifactId });
					frames.push({
						frameIndex: frames.length,
						artifactId: prepared.artifactId,
						sha256: prepared.processedSha256 || sha256Hex(art.bytes),
						bytes: art.bytes,
					});
				}
			};

			// Snapshot active state synchronously before the first await so concurrent updates cannot mix frames/thumbs.
			if (options?.preparedFrames !== undefined) {
				await loadPreparedFrames(options.preparedFrames.slice(0, MAX_INPUT_FRAMES), options.thumbBytes);
			} else if (run.lastSearchedFrames?.length) {
				const searchedSnapshot = run.lastSearchedFrames.slice(0, MAX_INPUT_FRAMES);
				stagedSearchedThumbBytes = run.lastSearchedThumbBytes;
				for (const item of searchedSnapshot) {
					stagedSearchedFrames.push({ ...item, applied: [...item.applied] });
					if (
						item.sourceAttachmentId &&
						!stagedSourceAttachments.some((a) => a.attachmentId === item.sourceAttachmentId)
					) {
						stagedSourceAttachments.push({
							attachmentId: item.sourceAttachmentId,
							sha256: item.originalSha256,
							dhash: item.originalDhash,
							lowEntropy: item.originalLowEntropy,
						});
					}
				}
				for (const item of searchedSnapshot) {
					if (frames.length >= MAX_INPUT_FRAMES) break;
					if (item.artifactId) {
						const art = await ctx.media.readArtifact({ runId: run.runId, artifactId: item.artifactId });
						frames.push({
							frameIndex: frames.length,
							artifactId: item.artifactId,
							...(item.sourceAttachmentId ? { attachmentId: item.sourceAttachmentId } : {}),
							sha256: item.processedSha256 || sha256Hex(art.bytes),
							bytes: art.bytes,
						});
					} else if (item.sourceAttachmentId) {
						const att = await ctx.media.readAttachment(item.sourceAttachmentId);
						frames.push({
							frameIndex: frames.length,
							attachmentId: item.sourceAttachmentId,
							sha256: item.processedSha256 || att.sha256 || sha256Hex(att.bytes),
							bytes: att.bytes,
						});
					}
				}
			} else if (run.preparedFrames.length > 0) {
				await loadPreparedFrames(run.preparedFrames.slice(0, MAX_INPUT_FRAMES), run.thumbBytes);
			} else {
				const sourceSnapshot = run.sourceAttachments.slice(0, MAX_INPUT_FRAMES);
				stagedSearchedThumbBytes = run.thumbBytes;
				for (const att of sourceSnapshot) {
					stagedSearchedFrames.push({
						sourceAttachmentId: att.attachmentId,
						width: 0,
						height: 0,
						applied: [],
						originalSha256: att.sha256,
						originalDhash: att.dhash,
						originalLowEntropy: att.lowEntropy,
						processedSha256: att.sha256,
						processedDhash: att.dhash,
						processedLowEntropy: att.lowEntropy,
						aspectHint: "unknown",
						mirrored: false,
						denoise: false,
					});
					if (!stagedSourceAttachments.some((a) => a.attachmentId === att.attachmentId)) {
						stagedSourceAttachments.push({
							attachmentId: att.attachmentId,
							sha256: att.sha256,
							dhash: att.dhash,
							lowEntropy: att.lowEntropy,
						});
					}
				}
				for (const att of sourceSnapshot) {
					if (frames.length >= MAX_INPUT_FRAMES) break;
					effectiveSignal.throwIfAborted();
					const attData = await ctx.media.readAttachment(att.attachmentId);
					effectiveSignal.throwIfAborted();
					frames.push({
						frameIndex: frames.length,
						attachmentId: att.attachmentId,
						sha256: att.sha256 || attData.sha256 || sha256Hex(attData.bytes),
						bytes: attData.bytes,
					});
				}
				if (!stagedSearchedThumbBytes && sourceSnapshot[0]) {
					try {
						const thumb = await ctx.media.makeThumb({
							attachmentId: sourceSnapshot[0].attachmentId,
							...timeoutOpt(),
						});
						effectiveSignal.throwIfAborted();
						stagedSearchedThumbBytes = thumb.bytes;
					} catch (err) {
						if (effectiveSignal.aborted) throw effectiveSignal.reason;
						if (signal?.aborted) throw signal.reason;
						if (ctx.signal.aborted) throw ctx.signal.reason;
						if (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) {
							throw err;
						}
						stagedSearchedThumbBytes = undefined;
					}
				}
			}
		}

		const frameKey = frames.map((f) => f.sha256).join("|");
		const finalizeResult = (
			externalSearchDisabled: boolean,
			newEnginesRun: EngineRunRecord[],
			newPreviewArtifactIds: string[],
			hits: EngineHit[],
			resultFrames: string[],
			resultWarnings: string[],
		): SearchResult => {
			signal?.throwIfAborted();
			ctx.signal.throwIfAborted();
			effectiveSignal.throwIfAborted();
			const boundedPreviewIds = [...new Set(newPreviewArtifactIds)].slice(0, MAX_REVIEW_FRAMES);
			const stagedSnapshot: SearchStagedSnapshot = {
				images: stagedSearchedFrames.map((f) => ({ ...f, applied: [...f.applied] })),
				...(stagedSearchedThumbBytes ? { thumbBytes: stagedSearchedThumbBytes } : {}),
				enginesRun: [...newEnginesRun],
				previewArtifactIds: boundedPreviewIds,
				sourceAttachments: stagedSourceAttachments.map((a) => ({ ...a })),
			};
			if (options?.publish !== false) {
				for (const att of stagedSourceAttachments) {
					if (!run.sourceAttachments.some((a) => a.attachmentId === att.attachmentId)) {
						run.sourceAttachments.push(att);
					}
				}
				run.lastSearchedFrames = stagedSearchedFrames;
				run.lastSearchedThumbBytes = stagedSearchedThumbBytes;
				const replaceEvidence = run.evidenceFrameKey !== undefined && run.evidenceFrameKey !== frameKey;
				run.enginesRun = replaceEvidence ? [...newEnginesRun] : [...run.enginesRun, ...newEnginesRun];
				run.previewArtifactIds = replaceEvidence
					? boundedPreviewIds
					: [...new Set([...run.previewArtifactIds, ...boundedPreviewIds])].slice(0, MAX_REVIEW_FRAMES);
				run.evidenceFrameKey = frameKey;
				run.identifyCompleted = undefined;
				run.stateRevision++;
				memory.touchRun(run);
			}
			return {
				runId: run.runId,
				externalSearchDisabled,
				enginesRun: newEnginesRun,
				hits,
				frames: resultFrames,
				warnings: resultWarnings,
				stagedSnapshot,
			};
		};

		// HARD PRIVACY GATE: zero outbound HTTP, zero Seam broadcast, zero preview downloads.
		if (!settings.external_search) {
			const msg = ctx.t("warnings.external_search_off");
			const skipped: EngineRunRecord = {
				engineId: "external_search",
				status: "skipped",
				durationMs: 0,
				cached: false,
				hitCount: 0,
				message: msg,
			};
			return finalizeResult(true, [skipped], [], [], [], [msg]);
		}

		const queryText = (input.subtitles ?? []).join(" ").trim();
		const mediaType: MediaGuess = input.mediaType ?? "unknown";
		const captureKind: CaptureKind = input.captureKind ?? "unknown";
		const engines = this.selectEngines(
			input.engines,
			settings,
			secrets,
			mediaType,
			captureKind,
			queryText.length > 0,
			memory,
		);

		const queryHash = queryText ? sha256Hex(queryText) : "";
		const cutBorders: 1 | 2 = input.cutBorders === 2 ? 2 : 1;

		const runRecords: EngineRunRecord[] = [];
		const allHits: EngineHit[] = [];
		const previewArtifactIds: string[] = [];
		const previewReviewPaths: string[] = [];

		for (const engineId of engines) {
			remainingTimeoutMs(deadlineAt, effectiveSignal);
			const start = Date.now();
			try {
				if (engineId === "seam_provider") {
					const primary = frames[0];
					if (!primary) {
						runRecords.push({
							engineId,
							status: "skipped",
							durationMs: 0,
							cached: false,
							hitCount: 0,
						});
						continue;
					}
					const boundedJpeg = await this.ensureValidJpeg(ctx, run.runId, primary, MAX_SEAM_IMAGE_BYTES, deadlineAt, effectiveSignal);
					if (!boundedJpeg) {
						warnings.push(ctx.t("warnings.seam_image_too_large"));
						runRecords.push({
							engineId,
							status: "skipped",
							durationMs: Date.now() - start,
							cached: false,
							hitCount: 0,
							message: ctx.t("warnings.seam_image_too_large"),
						});
						continue;
					}
					const query: SceneProviderQuery = {
						imageBytes: boundedJpeg,
						mimeType: "image/jpeg",
						...(mediaType === "anime" || mediaType === "live_action" || mediaType === "unknown"
							? { mediaType }
							: {}),
						...(input.subtitles?.length ? { subtitles: input.subtitles.slice(0, 8) } : {}),
						...(input.cues?.length ? { cues: input.cues.slice(0, 8) } : {}),
						...(input.regionHint ? { regionHint: input.regionHint.slice(0, 40) } : {}),
						...(input.aspectHint ? { aspectHint: input.aspectHint } : {}),
					};
					const seamTimeoutMs = remainingTimeoutMs(deadlineAt, effectiveSignal);
					const answers = await ctx.seams.call<SceneProviderResult>(
						SCENE_PROVIDER_SEAM,
						"search",
						[query],
						seamTimeoutMs !== undefined ? { timeoutMs: seamTimeoutMs } : undefined,
					);
					effectiveSignal.throwIfAborted();
					for (const answer of answers) {
						if (answer.error) {
							warnings.push(ctx.t("warnings.seam_error", { provider: answer.label, error: answer.error }));
							runRecords.push({
								engineId: `seam:${answer.provider}`,
								status: "unavailable",
								durationMs: Date.now() - start,
								cached: false,
								hitCount: 0,
								message: answer.error,
							});
							continue;
						}
						const result = answer.result;
						if (!result) continue;
						if (result.status !== "ok") {
							warnings.push(
								ctx.t("warnings.seam_status", {
									provider: answer.label,
									status: result.status,
									detail: result.message ? ` (${result.message})` : "",
								}),
							);
							runRecords.push({
								engineId: `seam:${answer.provider}`,
								status: result.status,
								durationMs: Date.now() - start,
								cached: false,
								hitCount: 0,
								message: result.message,
							});
							continue;
						}
						for (const cand of result.candidates) {
							allHits.push({
								engineId: `seam:${answer.provider}`,
								providerLabel: answer.label,
								title: cand.title,
								kind: "unknown",
								frameIndex: 0,
								...(cand.year !== undefined ? { year: cand.year } : {}),
								...(cand.episode !== undefined ? { episode: cand.episode } : {}),
								...(cand.timestampS !== undefined
									? { timestampS: cand.timestampS, timestampSource: "external_provider" as const }
									: {}),
								...(cand.score !== undefined ? { score: cand.score } : {}),
								...(cand.excerpt ? { excerpt: cand.excerpt } : {}),
								...(cand.url ? { url: cand.url } : {}),
							});
						}
						runRecords.push({
							engineId: `seam:${answer.provider}`,
							status: "ok",
							durationMs: Date.now() - start,
							cached: false,
							hitCount: result.candidates.length,
							...(result.note ? { message: result.note } : {}),
						});
					}
					if (answers.length === 0) {
						runRecords.push({ engineId, status: "skipped", durationMs: Date.now() - start, cached: false, hitCount: 0 });
					}
					continue;
				}

				if (engineId !== "find_scene" && frames.length === 0) {
					runRecords.push({
						engineId,
						status: "skipped",
						durationMs: 0,
						cached: false,
						hitCount: 0,
					});
					continue;
				}

				if (engineId === "trace_moe" && !settings.enable_trace_moe) continue;
				if (engineId === "animetrace" && !settings.enable_animetrace) continue;
				if (engineId === "saucenao" && !settings.enable_saucenao) continue;
				if (engineId === "google_vision" && !settings.enable_google_vision) continue;
				if (engineId === "serpapi_lens" && !settings.enable_serpapi_lens) continue;
				if (engineId === "find_scene" && !settings.enable_find_scene) continue;

				if (engineId === "find_scene") {
					const cacheKey = buildCacheKey({
						engineId,
						processedSha256: sha256Hex(queryText || "empty"),
						cutBorders: 1,
						queryHash,
						providerModelVersion: "v1",
					});
					const cached = await getCacheEntry(memory.rootDir, cacheKey, settings.cache_hours, effectiveSignal);
					if (cached) {
						allHits.push(...cached.hits);
						runRecords.push({
							engineId,
							status: "ok",
							durationMs: Date.now() - start,
							cached: true,
							hitCount: cached.hits.length,
							modelVersion: cached.providerModelVersion || undefined,
						});
						continue;
					}
					const res = await searchFindScene(ctx, settings.find_scene_url, queryText, {
						apiKey: secrets.findSceneKey,
						signal: effectiveSignal,
					});
					effectiveSignal.throwIfAborted();
					if (res.status === "ok" && res.hits.length > 0 && settings.cache_hours > 0) {
						await setCacheEntry(
							memory.rootDir,
							{
								engineId,
								processedSha256: sha256Hex(queryText || "empty"),
								cutBorders: 1,
								queryHash,
								providerModelVersion: res.modelVersion ?? "v1",
							},
							sanitizeHitsForCache(res.hits),
							settings.cache_hours,
							effectiveSignal,
						);
					}
					if (res.message) warnings.push(res.message);
					allHits.push(...res.hits);
					runRecords.push({
						engineId,
						status: res.status,
						durationMs: Date.now() - start,
						cached: false,
						hitCount: res.hits.length,
						...(res.message ? { message: res.message } : {}),
						...(res.modelVersion ? { modelVersion: res.modelVersion } : {}),
					});
					continue;
				}

				// Resolve AnimeTrace cooldown & active model version BEFORE cache lookup.
				let activeModelVersion =
					engineId === "trace_moe"
						? `cutBorders:${cutBorders}`
						: engineId === "google_vision"
							? "WEB_DETECTION"
							: engineId === "serpapi_lens"
								? "google_lens"
								: "db:999";

				if (engineId === "animetrace") {
					const cooldownMs = getAnimeTraceCooldownRemainingMs(settings.animetrace_url);
					if (cooldownMs > 0) {
						const seconds = Math.ceil(cooldownMs / 1000);
						const msg = ctx.t("warnings.engine_cooldown", { engine: "AnimeTrace", seconds });
						warnings.push(msg);
						runRecords.push({ engineId, status: "rate_limited", durationMs: 0, cached: false, hitCount: 0, message: msg });
						continue;
					}
					const resolved = await resolveAnimeTraceModel(ctx, settings.animetrace_url, effectiveSignal);
					effectiveSignal.throwIfAborted();
					if (resolved.status !== "ok" || !resolved.model) {
						if (resolved.message) warnings.push(resolved.message);
						runRecords.push({
							engineId,
							status: resolved.status,
							durationMs: Date.now() - start,
							cached: false,
							hitCount: 0,
							...(resolved.message ? { message: resolved.message } : {}),
						});
						continue;
					}
					activeModelVersion = resolved.model;
				}

				if (engineId === "trace_moe" && Date.now() < this.traceMoeCooldownUntil) {
					const seconds = Math.ceil((this.traceMoeCooldownUntil - Date.now()) / 1000);
					const msg = ctx.t("warnings.engine_cooldown", { engine: "trace.moe", seconds });
					warnings.push(msg);
					runRecords.push({ engineId, status: "rate_limited", durationMs: 0, cached: false, hitCount: 0, message: msg });
					continue;
				}

				// Free engines query multiple frames (stopping early at >= 0.90); paid/metered engines cap at frame 0.
				const isFreeEngine = engineId === "trace_moe" || engineId === "animetrace";
				const targetFrames = isFreeEngine ? frames : frames.slice(0, 1);

				let engineHitCount = 0;
				let engineStatus: EngineRunRecord["status"] = "skipped";
				let engineMessage: string | undefined;
				let engineModelVersion: string | undefined = activeModelVersion;
				let engineAllCached = true;
				let engineRanAny = false;

				for (const frame of targetFrames) {
					if (
						isFreeEngine &&
						frame.frameIndex > 0 &&
						allHits.some((h) => (h.score ?? 0) >= HIGH_CONFIDENCE_EARLY_STOP)
					) {
						break;
					}

					const cacheKey = buildCacheKey({
						engineId,
						processedSha256: frame.sha256,
						cutBorders: engineId === "trace_moe" ? cutBorders : 1,
						queryHash: "",
						providerModelVersion: activeModelVersion,
					});
					const cached = await getCacheEntry(memory.rootDir, cacheKey, settings.cache_hours, effectiveSignal);
					if (cached) {
						engineRanAny = true;
						const tagged = cached.hits.map((h) => ({ ...h, frameIndex: frame.frameIndex }));
						allHits.push(...tagged);
						engineHitCount += tagged.length;
						engineStatus = "ok";
						engineModelVersion = cached.providerModelVersion || activeModelVersion;
						continue;
					}

					const jpegBytes = await this.ensureValidJpeg(ctx, run.runId, frame, DEFAULT_PROVIDER_MAX_BYTES, deadlineAt, effectiveSignal);
					if (!jpegBytes) {
						const msg = ctx.t("warnings.jpeg_normalization_failed", { engine: engineId });
						warnings.push(msg);
						if (!engineRanAny) {
							engineStatus = "unavailable";
							engineMessage = msg;
						}
						engineAllCached = false;
						continue;
					}

					engineAllCached = false;
					engineRanAny = true;
					let res: ProviderCallResult;
					if (engineId === "trace_moe") {
						res = await this.runTraceMoeExclusive(effectiveSignal, async () => {
							if (Date.now() < this.traceMoeCooldownUntil) {
								const seconds = Math.ceil((this.traceMoeCooldownUntil - Date.now()) / 1000);
								return {
									status: "rate_limited" as const,
									hits: [],
									message: ctx.t("warnings.engine_cooldown", { engine: "trace.moe", seconds }),
								};
							}
							const out = await searchTraceMoe(ctx, settings.trace_moe_url, jpegBytes, {
								apiKey: secrets.traceMoeKey,
								cutBorders,
								signal: effectiveSignal,
							});
							if ((out.status === "rate_limited" || out.status === "quota_exceeded") && out.cooldownMs) {
								this.traceMoeCooldownUntil = Date.now() + out.cooldownMs;
							}
							return out;
						});
					} else if (engineId === "animetrace") {
						res = await searchAnimeTrace(ctx, settings.animetrace_url, jpegBytes, {
							model: activeModelVersion,
							signal: effectiveSignal,
						});
					} else if (engineId === "saucenao") {
						res = await searchSauceNao(ctx, settings.saucenao_url, jpegBytes, {
							apiKey: secrets.saucenaoKey,
							db: 999,
							signal: effectiveSignal,
						});
					} else if (engineId === "google_vision") {
						res = await searchGoogleVision(ctx, settings.google_vision_url, jpegBytes, {
							apiKey: secrets.googleVisionKey,
							signal: effectiveSignal,
						});
					} else {
						res = await searchSerpApiLens(ctx, settings.serpapi_url, jpegBytes, {
							apiKey: secrets.serpapiKey,
							signal: effectiveSignal,
							ensureMaxBytes: (_current, maxBytes) => this.ensureValidJpeg(ctx, run.runId, frame, maxBytes, deadlineAt, effectiveSignal),
						});
					}
					effectiveSignal.throwIfAborted();

					const taggedHits = res.hits.map((h) => ({ ...h, frameIndex: frame.frameIndex }));
					if (res.status === "ok" && taggedHits.length > 0 && settings.cache_hours > 0) {
						await setCacheEntry(
							memory.rootDir,
							{
								engineId,
								processedSha256: frame.sha256,
								cutBorders: engineId === "trace_moe" ? cutBorders : 1,
								queryHash: "",
								providerModelVersion: res.modelVersion ?? activeModelVersion,
							},
							sanitizeHitsForCache(taggedHits),
							settings.cache_hours,
							effectiveSignal,
						);
					}

					// Immediately download ephemeral trace.moe preview image(s) from allowed origins only.
					if (engineId === "trace_moe" && res.previewUrls?.length) {
						for (const preview of res.previewUrls.slice(0, 2)) {
							if (previewReviewPaths.length >= MAX_REVIEW_FRAMES) break;
							const targetHit = taggedHits[preview.hitIndex];
							if (!isAllowedPreviewUrl(preview.imageUrl, settings)) {
								if (targetHit) targetHit.previewExpired = true;
								warnings.push(ctx.t("warnings.trace_moe_preview_origin_refused"));
								continue;
							}
							try {
								const remPreviewMs = remainingTimeoutMs(deadlineAt, effectiveSignal);
								const pRes = await ctx.http.fetch(preview.imageUrl, {
									method: "GET",
									redirect: "manual",
									timeoutMs: remPreviewMs !== undefined ? Math.min(10_000, remPreviewMs) : 10_000,
									maxBytes: 4 * 1024 * 1024,
									signal: effectiveSignal,
								});
								effectiveSignal.throwIfAborted();
								if (!pRes.ok) {
									if (targetHit) targetHit.previewExpired = true;
									warnings.push(ctx.t("warnings.trace_moe_preview_unavailable", { status: pRes.status }));
									continue;
								}
								const mime = mimeFromHeader(pRes.headers["content-type"], pRes.bytes);
								if (!mime) {
									if (targetHit) targetHit.previewExpired = true;
									continue;
								}
								const savedPreview = await ctx.media.saveArtifact({
									runId: run.runId,
									bytes: pRes.bytes,
									mimeType: mime,
									...timeoutOpt(),
								});
								effectiveSignal.throwIfAborted();
								if (targetHit) {
									targetHit.previewArtifactId = savedPreview.artifactId;
									targetHit.previewReviewPath = savedPreview.reviewPath;
								}
								previewArtifactIds.push(savedPreview.artifactId);
								previewReviewPaths.push(savedPreview.reviewPath);
							} catch (error) {
								if (effectiveSignal.aborted) throw effectiveSignal.reason;
								if (signal?.aborted) throw signal.reason;
								if (ctx.signal.aborted) throw ctx.signal.reason;
								if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) {
									throw error;
								}
								if (targetHit) targetHit.previewExpired = true;
								warnings.push(ctx.t("warnings.trace_moe_preview_failed", { error: errorText(error) }));
							}
						}
					}

					if (res.message) {
						warnings.push(res.message);
						engineMessage = res.message;
					}
					allHits.push(...taggedHits);
					engineHitCount += taggedHits.length;
					if (res.modelVersion) engineModelVersion = res.modelVersion;
					if (res.status === "ok" || engineStatus !== "ok") {
						engineStatus = res.status;
					}

					if (
						res.status === "rate_limited" ||
						res.status === "quota_exceeded" ||
						res.status === "needs_auth" ||
						taggedHits.some((h) => (h.score ?? 0) >= HIGH_CONFIDENCE_EARLY_STOP)
					) {
						break;
					}
				}

				runRecords.push({
					engineId,
					status: engineStatus,
					durationMs: Date.now() - start,
					cached: engineRanAny && engineAllCached,
					hitCount: engineHitCount,
					...(engineMessage ? { message: engineMessage } : {}),
					...(engineModelVersion ? { modelVersion: engineModelVersion } : {}),
				});
			} catch (error) {
				if (effectiveSignal.aborted) throw effectiveSignal.reason;
				if (signal?.aborted) throw signal.reason;
				if (ctx.signal.aborted) throw ctx.signal.reason;
				if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) {
					throw error;
				}
				if (error instanceof OperationError || isNetworkError(error)) {
					warnings.push(`${engineId}: ${errorText(error)}`);
					runRecords.push({
						engineId,
						status: "unavailable",
						durationMs: Date.now() - start,
						cached: false,
						hitCount: 0,
						message: errorText(error),
					});
				} else {
					throw error;
				}
			}
		}

		return finalizeResult(false, runRecords, previewArtifactIds, allHits, previewReviewPaths.slice(0, MAX_REVIEW_FRAMES), warnings);
	}
}
