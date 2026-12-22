import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OperationError, outsideLine } from "@reelix/plugin";
import { enforceProvenance } from "./grounding.ts";
import { getPlaybook, markEvidenceDeletedUnsafe } from "./playbook.ts";
import {
	HISTORY_CORRUPT_LOCK,
	atomicWriteFile,
	computeGroupSha256,
	ensureDir,
	hammingDistanceHex,
	isHistoryFile,
	isHistoryRecord,
	makeId,
	readJsonFile,
	safeUnlink,
	sha256Hex,
	withStoreLock,
} from "./store.ts";
import type {
	CaptureKind,
	CapturePresetInput,
	CapturePresetRecord,
	CorrectionRecord,
	EngineRunRecord,
	EngineStatBucket,
	FeedbackState,
	HistoryFile,
	HistoryImageInfo,
	HistoryRecord,
	MediaGuess,
	MemoryStoreFile,
	RunState,
	SceneMatchJudgment,
} from "./types.ts";

export const MAX_CORRECTIONS = 100;
export const MAX_PRESETS = 30;
export const MAX_ENGINE_BUCKETS = 50;
export const MAX_THUMB_BYTES = 20 * 1024;
export const DHASH_RECALL_DISTANCE = 6;
export const EPHEMERAL_TTL_MS = 30 * 60_000;

const HISTORY_FILE = "history.json";
const MEMORY_FILE = "memory.json";
const THUMBS_DIR = "thumbs";
const MAX_RUNS = 100;
const MAX_EPHEMERAL = 50;
const MAX_DIRECT_HASHES = 200;
const MAX_APPLIED_FEEDBACK_HASHES = 500;

function imagesSignature(images: HistoryImageInfo[]): string {
	return images.map((i) => `${i.originalSha256}:${i.processedSha256}`).join("|");
}

function sameJudgment(a: SceneMatchJudgment | undefined, b: SceneMatchJudgment | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	const sameRange =
		a.episodeRange === undefined || b.episodeRange === undefined
			? a.episodeRange === b.episodeRange
			: a.episodeRange[0] === b.episodeRange[0] && a.episodeRange[1] === b.episodeRange[1];
	return (
		a.title === b.title &&
		a.year === b.year &&
		a.kind === b.kind &&
		a.reelixId === b.reelixId &&
		a.anilistId === b.anilistId &&
		a.anilistEpisode === b.anilistEpisode &&
		a.season === b.season &&
		a.episode === b.episode &&
		sameRange &&
		a.timestampS === b.timestampS &&
		a.timestampSource === b.timestampSource &&
		a.confidence === b.confidence &&
		a.url === b.url
	);
}

function sanitizeJudgment(raw: SceneMatchJudgment, executedEngines?: EngineRunRecord[]): SceneMatchJudgment | undefined {
	const title = outsideLine(raw.title, 200);
	if (!title) return undefined;
	const copy: SceneMatchJudgment = { ...raw, title };
	if (copy.anilistId !== undefined && (!Number.isInteger(copy.anilistId) || copy.anilistId < 0)) {
		delete copy.anilistId;
	}
	if (copy.year !== undefined && !Number.isInteger(copy.year)) {
		delete copy.year;
	}
	return enforceProvenance(copy, { executedEngines, allowOwnerCorrection: false });
}

export function sanitizeRecordForView(record: HistoryRecord): HistoryRecord {
	const best = record.best
		? enforceProvenance(record.best, { executedEngines: record.enginesRun, allowOwnerCorrection: false })
		: undefined;
	const candidates = record.candidates.map((c) =>
		enforceProvenance(c, { executedEngines: record.enginesRun, allowOwnerCorrection: false }),
	);
	return {
		...record,
		...(best !== undefined ? { best } : {}),
		candidates,
	};
}

export function maxPinnedFor(historyLimit: number): number {
	return Math.floor(Math.max(0, historyLimit) * 0.5);
}

function isMemoryFile(v: unknown): v is MemoryStoreFile {
	if (!v || typeof v !== "object" || Array.isArray(v)) return false;
	const m = v as MemoryStoreFile;
	return (
		m.schemaVersion === 1 &&
		Array.isArray(m.corrections) &&
		Array.isArray(m.capturePresets) &&
		Array.isArray(m.engineStats) &&
		Array.isArray(m.directFeedbackHashes) &&
		(m.appliedFeedbackHashes === undefined || Array.isArray(m.appliedFeedbackHashes))
	);
}

export function effectiveBestOf(record: HistoryRecord): SceneMatchJudgment | undefined {
	const sanitized = sanitizeRecordForView(record);
	if (sanitized.feedback === "wrong") return undefined;
	if (sanitized.feedback === "corrected") {
		if (!sanitized.correctedTo?.title) return undefined;
		const inferredKind: SceneMatchJudgment["kind"] =
			sanitized.mediaType === "anime"
				? "anime"
				: sanitized.mediaType === "movie"
					? "movie"
					: sanitized.mediaType === "tv"
						? "tv"
						: sanitized.best?.kind ?? "movie";
		return enforceProvenance(
			{
				title: sanitized.correctedTo.title,
				kind: inferredKind,
				confidence: "confirmed",
				evidence: ["owner_correction"],
				...(sanitized.correctedTo.reelixId ? { reelixId: sanitized.correctedTo.reelixId } : {}),
				...(sanitized.correctedTo.season !== undefined ? { season: sanitized.correctedTo.season } : {}),
				...(sanitized.correctedTo.episode !== undefined ? { episode: sanitized.correctedTo.episode } : {}),
			},
			{ allowOwnerCorrection: true },
		);
	}
	return sanitized.best;
}

function loadHistoryUnsafe(rootDir: string): HistoryFile {
	const historyPath = join(rootDir, HISTORY_FILE);
	const lockPath = join(rootDir, HISTORY_CORRUPT_LOCK);
	const lockExists = existsSync(lockPath);
	const historyExists = existsSync(historyPath);
	if (lockExists && !historyExists) {
		throw new OperationError(
			"store_corrupt",
			`Store file "${HISTORY_FILE}" is missing while "${HISTORY_CORRUPT_LOCK}" exists. Restore a valid ${HISTORY_FILE} before writing.`,
		);
	}
	const file = readJsonFile<HistoryFile>(historyPath, () => ({ schemaVersion: 1, records: [] }), isHistoryFile);
	if (lockExists && historyExists) {
		safeUnlink(lockPath);
	}
	return file;
}

function saveHistoryUnsafe(rootDir: string, file: HistoryFile): void {
	atomicWriteFile(join(rootDir, HISTORY_FILE), JSON.stringify({ schemaVersion: 1, records: file.records }));
}

function loadMemoryUnsafe(rootDir: string): MemoryStoreFile {
	const file = readJsonFile<MemoryStoreFile>(
		join(rootDir, MEMORY_FILE),
		() => ({
			schemaVersion: 1,
			corrections: [],
			capturePresets: [],
			engineStats: [],
			directFeedbackHashes: [],
			appliedFeedbackHashes: [],
		}),
		isMemoryFile,
	);
	return {
		...file,
		appliedFeedbackHashes: file.appliedFeedbackHashes ?? [],
	};
}

function saveMemoryUnsafe(rootDir: string, file: MemoryStoreFile): void {
	atomicWriteFile(join(rootDir, MEMORY_FILE), JSON.stringify(file));
}

function sanitizeTags(tags: string[] | undefined): string[] {
	if (!tags?.length) return [];
	return [...new Set(tags.map((t) => outsideLine(t, 40)).filter(Boolean))].slice(0, 8);
}

function trimLru<T extends { lastUsedAt: string }>(items: T[], limit: number): T[] {
	if (items.length <= limit) return items;
	return [...items].sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt)).slice(0, limit);
}

function readThumbDataUrl(rootDir: string, historyId: string): string | undefined {
	const thumbPath = join(rootDir, THUMBS_DIR, `${historyId}.jpg`);
	if (!existsSync(thumbPath)) return undefined;
	try {
		const bytes = readFileSync(thumbPath);
		if (!bytes.length || bytes.length > MAX_THUMB_BYTES) return undefined;
		return `data:image/jpeg;base64,${bytes.toString("base64")}`;
	} catch {
		return undefined;
	}
}

export type RecordHistorySnapshot = {
	images: HistoryImageInfo[];
	thumbBytes?: Uint8Array;
	enginesRun: EngineRunRecord[];
	previewArtifactIds: string[];
};

export type RecordHistoryInput = {
	runId: string;
	best?: SceneMatchJudgment;
	candidates: SceneMatchJudgment[];
	mediaType: MediaGuess;
	captureKind: CaptureKind;
	presetKey?: string;
	subtitles?: string[];
	notes?: string;
	warnings?: string[];
};

export type FeedbackInput = {
	historyId?: string;
	feedback: Exclude<FeedbackState, "pending">;
	mediaType?: MediaGuess;
	correctedTo?: { reelixId?: string; title: string; season?: number; episode?: number };
	confusedFrom?: string;
	preset?: CapturePresetInput;
	visualCues?: string[];
	reason?: string;
	pinned?: boolean;
};

export type RecallQuery = {
	hashes?: { sha256: string; dhash: string; lowEntropy: boolean }[];
	runId?: string;
	mediaType?: MediaGuess;
	captureKind?: CaptureKind;
	cues?: string[];
	suspectTitles?: string[];
};

export class SceneMemoryManager {
	readonly rootDir: string;
	private readonly runs = new Map<string, { state: RunState; expiresAt: number }>();
	private readonly ephemeral = new Map<string, { record: HistoryRecord; thumbDataUrl?: string; expiresAt: number }>();

	constructor(rootDir: string) {
		this.rootDir = rootDir;
	}

	private pruneMemoryMaps(): void {
		const now = Date.now();
		for (const [key, entry] of this.runs) {
			if (entry.expiresAt <= now) this.runs.delete(key);
		}
		if (this.runs.size > MAX_RUNS) {
			const keys = [...this.runs.keys()].slice(0, this.runs.size - MAX_RUNS);
			for (const key of keys) this.runs.delete(key);
		}
		for (const [key, entry] of this.ephemeral) {
			if (entry.expiresAt <= now) {
				this.ephemeral.delete(key);
				this.clearRunReferences(key);
			}
		}
		if (this.ephemeral.size > MAX_EPHEMERAL) {
			const keys = [...this.ephemeral.keys()].slice(0, this.ephemeral.size - MAX_EPHEMERAL);
			for (const key of keys) {
				this.ephemeral.delete(key);
				this.clearRunReferences(key);
			}
		}
	}

	getOrCreateRun(runId?: string): RunState {
		this.pruneMemoryMaps();
		const id = runId?.trim() || makeId("run");
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id) || id.includes("..")) {
			throw new OperationError("invalid_input", "Invalid runId.");
		}
		const existing = this.runs.get(id);
		if (existing) {
			existing.expiresAt = Date.now() + EPHEMERAL_TTL_MS;
			return existing.state;
		}
		const now = new Date().toISOString();
		const state: RunState = {
			runId: id,
			createdAt: now,
			updatedAt: now,
			stateRevision: 0,
			prepareCount: 0,
			preparedFrames: [],
			sourceAttachments: [],
			enginesRun: [],
			previewArtifactIds: [],
			onlineSubtitlePacksUsed: 0,
			visionCalls: 0,
		};
		this.runs.set(id, { state, expiresAt: Date.now() + EPHEMERAL_TTL_MS });
		return state;
	}

	getRun(runId: string): RunState | undefined {
		this.pruneMemoryMaps();
		return this.runs.get(runId)?.state;
	}

	touchRun(state: RunState): void {
		state.updatedAt = new Date().toISOString();
		this.runs.set(state.runId, { state, expiresAt: Date.now() + EPHEMERAL_TTL_MS });
	}

	private upsertEngineStatsUnsafe(
		mem: MemoryStoreFile,
		enginesRun: EngineRunRecord[],
		mediaType: MediaGuess,
		captureKind: CaptureKind,
	): void {
		const now = new Date().toISOString();
		for (const run of enginesRun) {
			if (run.status === "skipped") continue;
			const key = `${run.engineId}:${mediaType}:${captureKind}`;
			let bucket = mem.engineStats.find((b) => b.key === key);
			if (!bucket) {
				bucket = {
					key,
					engineId: run.engineId,
					mediaType,
					captureKind,
					runs: 0,
					hits: 0,
					confirmed: 0,
					wrong: 0,
					rateLimited: 0,
					quotaExceeded: 0,
					totalDurationMs: 0,
					lastUsedAt: now,
				};
				mem.engineStats.push(bucket);
			}
			bucket.runs++;
			if (run.hitCount > 0) bucket.hits++;
			if (run.status === "rate_limited") bucket.rateLimited++;
			if (run.status === "quota_exceeded") bucket.quotaExceeded++;
			bucket.totalDurationMs += run.durationMs;
			bucket.lastUsedAt = now;
		}
		mem.engineStats = trimLru(mem.engineStats, MAX_ENGINE_BUCKETS);
	}

	private applyFeedbackEngineStatsUnsafe(
		mem: MemoryStoreFile,
		record: HistoryRecord,
		newOutcome: "confirmed" | "wrong",
		now: string,
	): { outcome: "confirmed" | "wrong"; engineIds: string[] } {
		const prev = record.engineStatContribution;
		if (prev) {
			for (const engineId of prev.engineIds) {
				const key = `${engineId}:${record.mediaType}:${record.captureKind}`;
				const bucket = mem.engineStats.find((b) => b.key === key);
				if (!bucket) continue;
				if (prev.outcome === "confirmed") bucket.confirmed = Math.max(0, bucket.confirmed - 1);
				else bucket.wrong = Math.max(0, bucket.wrong - 1);
			}
		}

		const eligible = [
			...new Set(
				record.enginesRun
					.filter((r) => (newOutcome === "confirmed" ? r.status === "ok" && r.hitCount > 0 : r.status !== "skipped"))
					.map((r) => r.engineId),
			),
		];
		for (const engineId of eligible) {
			const key = `${engineId}:${record.mediaType}:${record.captureKind}`;
			let bucket = mem.engineStats.find((b) => b.key === key);
			if (!bucket) {
				bucket = {
					key,
					engineId,
					mediaType: record.mediaType,
					captureKind: record.captureKind,
					runs: 0,
					hits: 0,
					confirmed: 0,
					wrong: 0,
					rateLimited: 0,
					quotaExceeded: 0,
					totalDurationMs: 0,
					lastUsedAt: now,
				};
				mem.engineStats.push(bucket);
			}
			if (newOutcome === "confirmed") bucket.confirmed++;
			else bucket.wrong++;
			bucket.lastUsedAt = now;
		}
		mem.engineStats = trimLru(mem.engineStats, MAX_ENGINE_BUCKETS);
		return { outcome: newOutcome, engineIds: eligible };
	}

	private clearRunReferences(historyId: string): void {
		for (const entry of this.runs.values()) {
			const completed = entry.state.identifyCompleted?.output as { historyId?: string } | undefined;
			if (entry.state.recordedHistoryId === historyId) {
				entry.state.recordedHistoryId = undefined;
			}
			if (completed?.historyId === historyId) {
				entry.state.identifyCompleted = undefined;
			}
		}
	}

	private invalidateIdentifyCompleted(historyId: string): void {
		for (const entry of this.runs.values()) {
			const completed = entry.state.identifyCompleted?.output as { historyId?: string } | undefined;
			if (entry.state.recordedHistoryId === historyId || completed?.historyId === historyId) {
				entry.state.identifyCompleted = undefined;
			}
		}
	}

	clearArtifactReferences(): void {
		for (const entry of this.runs.values()) {
			entry.state.preparedFrames = [];
			entry.state.lastSearchedFrames = undefined;
			entry.state.lastSearchedThumbBytes = undefined;
			entry.state.thumbBytes = undefined;
			entry.state.previewArtifactIds = [];
			entry.state.identifyCompleted = undefined;
			entry.state.stateRevision++;
		}
	}

	async recordHistory(
		input: RecordHistoryInput,
		options: { historyLimit: number; forceNew?: boolean; snapshot?: RecordHistorySnapshot; signal?: AbortSignal },
	): Promise<{ historyId: string; repeated: boolean; ephemeral: boolean; record: HistoryRecord; evictedOrphanRunIds: string[] }> {
		options.signal?.throwIfAborted();
		const run = this.getRun(input.runId);
		if (!run) {
			throw new OperationError("not_found", `Run "${input.runId}" was not found or has expired. Call prepare or search first.`);
		}

		const snap = options.snapshot;
		const now = new Date().toISOString();
		const images: HistoryImageInfo[] = snap
			? snap.images.map((f) => ({ ...f, applied: [...f.applied] }))
			: run.lastSearchedFrames?.length
				? run.lastSearchedFrames.map((f) => ({ ...f }))
				: run.preparedFrames.length
					? run.preparedFrames.map((f) => ({
							...(f.sourceAttachmentId ? { sourceAttachmentId: f.sourceAttachmentId } : {}),
							...(f.originalArtifactId ? { originalArtifactId: f.originalArtifactId } : {}),
							artifactId: f.artifactId,
							width: f.width,
							height: f.height,
							applied: f.applied,
							...(f.warning ? { warning: f.warning } : {}),
							originalSha256: f.originalSha256,
							originalDhash: f.originalDhash,
							originalLowEntropy: f.originalLowEntropy,
							processedSha256: f.processedSha256,
							processedDhash: f.processedDhash,
							processedLowEntropy: f.processedLowEntropy,
							aspectHint: f.aspectHint,
							mirrored: f.mirrored,
							denoise: f.denoise,
							...(f.screenQuad ? { screenQuad: f.screenQuad } : {}),
							...(f.cropBox ? { cropBox: f.cropBox } : {}),
						}))
					: run.sourceAttachments.map((a) => ({
							sourceAttachmentId: a.attachmentId,
							width: 0,
							height: 0,
							applied: [],
							originalSha256: a.sha256,
							originalDhash: a.dhash,
							originalLowEntropy: a.lowEntropy,
							processedSha256: a.sha256,
							processedDhash: a.dhash,
							processedLowEntropy: a.lowEntropy,
							aspectHint: "unknown" as const,
							mirrored: false,
							denoise: false,
						}));

		const groupSha256 = computeGroupSha256(images.map((i) => i.originalSha256));
		const rawThumbBytes = snap ? snap.thumbBytes : run.lastSearchedFrames?.length ? run.lastSearchedThumbBytes : run.thumbBytes;
		const thumbBytes = rawThumbBytes && rawThumbBytes.byteLength <= MAX_THUMB_BYTES ? rawThumbBytes : undefined;
		const enginesRun = snap ? snap.enginesRun.map((e) => ({ ...e })) : [...run.enginesRun];
		const previewArtifactIds = snap ? [...snap.previewArtifactIds].slice(0, 4) : [...run.previewArtifactIds].slice(0, 4);
		const recordId = makeId("hist");
		let best: SceneMatchJudgment | undefined;
		if (input.best !== undefined) {
			best = sanitizeJudgment(input.best, enginesRun);
			if (!best) {
				throw new OperationError("invalid_input", "Judgment title must not be empty.");
			}
		}
		const candidates = input.candidates
			.map((c) => sanitizeJudgment(c, enginesRun))
			.filter((c): c is SceneMatchJudgment => c !== undefined)
			.slice(0, 10);
		const warnings = input.warnings?.length
			? [...new Set(input.warnings.map((w) => outsideLine(w, 300)).filter(Boolean))].slice(0, 8)
			: [];

		const record: HistoryRecord = {
			id: recordId,
			runId: run.runId,
			createdAt: now,
			updatedAt: now,
			mediaType: input.mediaType,
			captureKind: input.captureKind,
			groupSha256,
			images,
			previewArtifactIds,
			enginesRun,
			...(best ? { best } : {}),
			candidates,
			...(input.presetKey ? { presetKey: outsideLine(input.presetKey, 60) } : {}),
			...(input.subtitles?.length ? { subtitles: input.subtitles.map((s) => outsideLine(s, 180)).slice(0, 8) } : {}),
			...(input.notes ? { notes: outsideLine(input.notes, 300) } : {}),
			...(warnings.length ? { warnings } : {}),
			feedback: "pending",
			pinned: false,
			hasThumb: Boolean(thumbBytes),
			appliedFeedbackHashes: [],
		};

		if (!isHistoryRecord(record)) {
			throw new OperationError("invalid_input", "History record failed schema validation.");
		}

		const targetSig = imagesSignature(record.images);
		const isMatchingRepeat = (existing: HistoryRecord): boolean => {
			if (
				existing.runId !== run.runId ||
				existing.groupSha256 !== record.groupSha256 ||
				imagesSignature(existing.images) !== targetSig ||
				existing.feedback !== "pending"
			) {
				return false;
			}
			const comparableBest =
				enginesRun.length === 0 && existing.enginesRun.length > 0 && input.best !== undefined
					? sanitizeJudgment(input.best, existing.enginesRun)
					: record.best;
			return sameJudgment(sanitizeRecordForView(existing).best, comparableBest);
		};

		return withStoreLock(
			this.rootDir,
			() => {
				options.signal?.throwIfAborted();
				if (options.historyLimit <= 0) {
					this.pruneMemoryMaps();
					if (!options.forceNew) {
						const byRef = run.recordedHistoryId ? this.ephemeral.get(run.recordedHistoryId) : undefined;
						const existingEph =
							byRef && isMatchingRepeat(byRef.record)
								? byRef
								: [...this.ephemeral.values()].find((e) => isMatchingRepeat(e.record));
						if (existingEph) {
							if (!snap) {
								run.recordedHistoryId = existingEph.record.id;
								run.stateRevision++;
								this.touchRun(run);
							}
							return {
								historyId: existingEph.record.id,
								repeated: true,
								ephemeral: true,
								record: sanitizeRecordForView(existingEph.record),
								evictedOrphanRunIds: [],
							};
						}
					}
					const mem = loadMemoryUnsafe(this.rootDir);
					this.upsertEngineStatsUnsafe(mem, enginesRun, input.mediaType, input.captureKind);
					saveMemoryUnsafe(this.rootDir, mem);

					const thumbDataUrl = thumbBytes ? `data:image/jpeg;base64,${Buffer.from(thumbBytes).toString("base64")}` : undefined;
					this.ephemeral.set(record.id, { record, thumbDataUrl, expiresAt: Date.now() + EPHEMERAL_TTL_MS });
					this.pruneMemoryMaps();
					if (!snap) {
						run.enginesRun = [];
						run.previewArtifactIds = [];
						run.evidenceFrameKey = undefined;
						run.recordedHistoryId = record.id;
						run.stateRevision++;
						this.touchRun(run);
					}
					return { historyId: record.id, repeated: false, ephemeral: true, record, evictedOrphanRunIds: [] };
				}

				const history = loadHistoryUnsafe(this.rootDir);
				if (!options.forceNew) {
					const byRef = run.recordedHistoryId ? history.records.find((r) => r.id === run.recordedHistoryId) : undefined;
					const existing =
						byRef && isMatchingRepeat(byRef) ? byRef : history.records.find((r) => isMatchingRepeat(r));
					if (existing) {
						if (!snap) {
							run.recordedHistoryId = existing.id;
							run.stateRevision++;
							this.touchRun(run);
						}
						return {
							historyId: existing.id,
							repeated: true,
							ephemeral: false,
							record: sanitizeRecordForView(existing),
							evictedOrphanRunIds: [],
						};
					}
				}

				const mem = loadMemoryUnsafe(this.rootDir);
				this.upsertEngineStatsUnsafe(mem, enginesRun, input.mediaType, input.captureKind);
				saveMemoryUnsafe(this.rootDir, mem);

				if (thumbBytes) {
					ensureDir(join(this.rootDir, THUMBS_DIR));
					atomicWriteFile(join(this.rootDir, THUMBS_DIR, `${record.id}.jpg`), thumbBytes);
				}

				history.records.unshift(record);

				const evicted: HistoryRecord[] = [];
				while (history.records.length > options.historyLimit) {
					let evictIdx = -1;
					for (let i = history.records.length - 1; i >= 1; i--) {
						if (!history.records[i]!.pinned) {
							evictIdx = i;
							break;
						}
					}
					if (evictIdx === -1) {
						evictIdx = history.records.length - 1;
					}
					const [removed] = history.records.splice(evictIdx, 1);
					if (removed) evicted.push(removed);
				}

				saveHistoryUnsafe(this.rootDir, history);

				const evictedOrphanRunIds = new Set<string>();
				for (const removed of evicted) {
					safeUnlink(join(this.rootDir, THUMBS_DIR, `${removed.id}.jpg`));
					markEvidenceDeletedUnsafe(this.rootDir, removed.id);
					this.clearRunReferences(removed.id);
					const stillShared =
						history.records.some((r) => r.runId === removed.runId) ||
						[...this.ephemeral.values()].some((e) => e.record.runId === removed.runId);
					if (!stillShared) evictedOrphanRunIds.add(removed.runId);
				}

				if (!snap) {
					run.enginesRun = [];
					run.previewArtifactIds = [];
					run.evidenceFrameKey = undefined;
					run.recordedHistoryId = record.id;
					run.stateRevision++;
					this.touchRun(run);
				}
				return { historyId: record.id, repeated: false, ephemeral: false, record, evictedOrphanRunIds: [...evictedOrphanRunIds] };
			},
			options.signal,
		);
	}

	async recordFeedback(
		input: FeedbackInput,
		options: { historyLimit: number; autoPropose: boolean; minRepeats: number; signal?: AbortSignal },
	): Promise<{
		repeated: boolean;
		updatedHistoryId?: string;
		correction?: CorrectionRecord;
		preset?: CapturePresetRecord;
		suggestProposal: boolean;
		repeatCount: number;
	}> {
		options.signal?.throwIfAborted();
		if (input.correctedTo?.season !== undefined && (!Number.isInteger(input.correctedTo.season) || input.correctedTo.season < 0)) {
			throw new OperationError("invalid_input", "correctedTo.season must be a non-negative integer.");
		}
		if (input.correctedTo?.episode !== undefined && (!Number.isInteger(input.correctedTo.episode) || input.correctedTo.episode < 0)) {
			throw new OperationError("invalid_input", "correctedTo.episode must be a non-negative integer.");
		}

		const normalizedPayload = {
			historyId: input.historyId ?? "",
			feedback: input.feedback,
			mediaType: input.mediaType ?? "unknown",
			correctedTo: input.correctedTo
				? {
						reelixId: input.correctedTo.reelixId ? outsideLine(input.correctedTo.reelixId, 50) : undefined,
						title: outsideLine(input.correctedTo.title, 120),
						season: input.correctedTo.season,
						episode: input.correctedTo.episode,
					}
				: undefined,
			confusedFrom: input.confusedFrom ? outsideLine(input.confusedFrom, 120) : undefined,
			preset: input.preset
				? {
						...input.preset,
						key: outsideLine(input.preset.key, 60),
						label: input.preset.label ? outsideLine(input.preset.label, 80) : undefined,
					}
				: undefined,
			visualCues: sanitizeTags(input.visualCues),
			reason: input.reason ? outsideLine(input.reason, 200) : undefined,
			pinned: input.pinned,
		};
		if (normalizedPayload.feedback === "corrected" && !normalizedPayload.correctedTo?.title) {
			throw new OperationError("invalid_input", "feedback='corrected' requires a non-empty correctedTo.title.");
		}
		const payloadHash = sha256Hex(JSON.stringify(normalizedPayload));

		return withStoreLock(
			this.rootDir,
			() => {
				options.signal?.throwIfAborted();
				const now = new Date().toISOString();
				const history = loadHistoryUnsafe(this.rootDir);
			const mem = loadMemoryUnsafe(this.rootDir);

			let targetRecord: HistoryRecord | undefined;
			let isEphemeral = false;
			if (input.historyId) {
				targetRecord = history.records.find((r) => r.id === input.historyId);
				if (!targetRecord) {
					this.pruneMemoryMaps();
					const eph = this.ephemeral.get(input.historyId);
					if (eph) {
						targetRecord = eph.record;
						isEphemeral = true;
					}
				}
				if (!targetRecord) {
					throw new OperationError("not_found", `History record "${input.historyId}" was not found.`);
				}
				if (targetRecord.appliedFeedbackHashes.at(-1) === payloadHash) {
					return { repeated: true, updatedHistoryId: targetRecord.id, suggestProposal: false, repeatCount: 0 };
				}
			} else if (mem.directFeedbackHashes.includes(payloadHash)) {
				return { repeated: true, suggestProposal: false, repeatCount: 0 };
			}

			if (targetRecord && normalizedPayload.pinned !== undefined && !isEphemeral) {
				const maxPin = maxPinnedFor(options.historyLimit);
				const pinnedNow = history.records.filter((r) => r.pinned && r.id !== targetRecord!.id).length;
				if (normalizedPayload.pinned && pinnedNow >= maxPin) {
					throw new OperationError("pin_limit", `At most ${maxPin} pinned history items are allowed when history_limit is ${options.historyLimit}.`);
				}
			}

			const historyHashPrefix = targetRecord ? `${targetRecord.id}:` : undefined;
			const lastMemHashForRecord = historyHashPrefix
				? [...(mem.appliedFeedbackHashes ?? [])].reverse().find((entry) => entry.startsWith(historyHashPrefix))
				: undefined;
			const alreadyInMemory = Boolean(targetRecord && lastMemHashForRecord === `${targetRecord.id}:${payloadHash}`);
			const mediaType: MediaGuess = targetRecord?.mediaType ?? normalizedPayload.mediaType;
			const confusedFrom = normalizedPayload.confusedFrom ?? targetRecord?.best?.title ?? "";
			const corrKey =
				(normalizedPayload.feedback === "corrected" || normalizedPayload.feedback === "wrong") && normalizedPayload.correctedTo?.title
					? `${mediaType}:${confusedFrom.toLowerCase()}->${normalizedPayload.correctedTo.title.toLowerCase()}`
					: undefined;

			const preservingCorrection = Boolean(
				targetRecord &&
					targetRecord.feedback === "corrected" &&
					targetRecord.correctedTo?.title &&
					normalizedPayload.feedback === "confirmed",
			);

			let correction: CorrectionRecord | undefined;
			let repeatCount = 0;
			let preset: CapturePresetRecord | undefined;
			let nextContribution: { outcome: "confirmed" | "wrong"; engineIds: string[] } | undefined;

			if (!alreadyInMemory) {
				if (targetRecord) {
					if (!preservingCorrection) {
						const runOutcome = normalizedPayload.feedback === "confirmed" ? "confirmed" : "wrong";
						nextContribution = this.applyFeedbackEngineStatsUnsafe(mem, targetRecord, runOutcome, now);
					}
					const applied = mem.appliedFeedbackHashes ?? [];
					applied.push(`${targetRecord.id}:${payloadHash}`);
					mem.appliedFeedbackHashes = applied.slice(-MAX_APPLIED_FEEDBACK_HASHES);
				} else {
					mem.directFeedbackHashes.push(payloadHash);
					if (mem.directFeedbackHashes.length > MAX_DIRECT_HASHES) {
						mem.directFeedbackHashes = mem.directFeedbackHashes.slice(-MAX_DIRECT_HASHES);
					}
				}

				if (corrKey && normalizedPayload.correctedTo?.title) {
					correction = mem.corrections.find((c) => c.key === corrKey);
					if (correction) {
						correction.repeatCount++;
						correction.updatedAt = now;
						correction.lastUsedAt = now;
						if (normalizedPayload.reason) correction.reason = normalizedPayload.reason;
						if (normalizedPayload.correctedTo.reelixId) correction.actualReelixId = normalizedPayload.correctedTo.reelixId;
						if (normalizedPayload.correctedTo.season !== undefined) correction.season = normalizedPayload.correctedTo.season;
						if (normalizedPayload.correctedTo.episode !== undefined) correction.episode = normalizedPayload.correctedTo.episode;
						correction.visualCues = [...new Set([...correction.visualCues, ...normalizedPayload.visualCues])].slice(0, 8);
					} else {
						correction = {
							id: makeId("corr"),
							key: corrKey,
							mediaType,
							confusedFrom,
							actualTitle: normalizedPayload.correctedTo.title,
							...(normalizedPayload.correctedTo.reelixId ? { actualReelixId: normalizedPayload.correctedTo.reelixId } : {}),
							...(normalizedPayload.correctedTo.season !== undefined ? { season: normalizedPayload.correctedTo.season } : {}),
							...(normalizedPayload.correctedTo.episode !== undefined ? { episode: normalizedPayload.correctedTo.episode } : {}),
							visualCues: normalizedPayload.visualCues,
							...(normalizedPayload.reason ? { reason: normalizedPayload.reason } : {}),
							repeatCount: 1,
							createdAt: now,
							updatedAt: now,
							lastUsedAt: now,
						};
						mem.corrections.unshift(correction);
						mem.corrections = trimLru(mem.corrections, MAX_CORRECTIONS);
					}
					repeatCount = correction.repeatCount;
				}

				if (normalizedPayload.preset?.key) {
					preset = this.upsertPresetUnsafe(mem, normalizedPayload.preset, now);
				}

				// Persist memory.json BEFORE history.json so a crash allows safe retry without double counting.
				saveMemoryUnsafe(this.rootDir, mem);
			} else {
				if (targetRecord && !preservingCorrection) {
					const runOutcome = normalizedPayload.feedback === "confirmed" ? "confirmed" : "wrong";
					nextContribution = {
						outcome: runOutcome,
						engineIds: [
							...new Set(
								targetRecord.enginesRun
									.filter((r) => (runOutcome === "confirmed" ? r.status === "ok" && r.hitCount > 0 : r.status !== "skipped"))
									.map((r) => r.engineId),
							),
						],
					};
				}
				if (corrKey) {
					correction = mem.corrections.find((c) => c.key === corrKey);
					repeatCount = correction?.repeatCount ?? 0;
				}
				if (normalizedPayload.preset?.key) {
					preset = mem.capturePresets.find((p) => p.key === normalizedPayload.preset!.key);
				}
			}

			if (targetRecord) {
				if (normalizedPayload.pinned !== undefined && !isEphemeral) {
					targetRecord.pinned = normalizedPayload.pinned;
				}
				if (preservingCorrection) {
					targetRecord.feedback = "corrected";
				} else {
					targetRecord.feedback = normalizedPayload.feedback;
					if (normalizedPayload.feedback === "corrected") {
						if (normalizedPayload.correctedTo) targetRecord.correctedTo = normalizedPayload.correctedTo;
					} else {
						delete targetRecord.correctedTo;
					}
					if (nextContribution) targetRecord.engineStatContribution = nextContribution;
				}
				targetRecord.updatedAt = now;
				targetRecord.appliedFeedbackHashes.push(payloadHash);
				if (!isHistoryRecord(targetRecord)) {
					throw new OperationError("invalid_input", "History record failed schema validation.");
				}
				if (!isEphemeral) saveHistoryUnsafe(this.rootDir, history);
				this.invalidateIdentifyCompleted(targetRecord.id);
			}

			return {
				repeated: false,
				updatedHistoryId: targetRecord?.id,
				correction,
				preset,
				suggestProposal: Boolean(options.autoPropose && repeatCount >= options.minRepeats),
				repeatCount,
			};
		},
		options.signal,
		);
	}

	private upsertPresetUnsafe(mem: MemoryStoreFile, input: CapturePresetInput, now: string): CapturePresetRecord {
		const key = outsideLine(input.key, 60);
		if (!key) throw new OperationError("invalid_input", "Preset key is required.");
		if (input.screenQuad !== undefined && input.cropBox !== undefined) {
			throw new OperationError("invalid_input", "Preset cannot specify both screenQuad and cropBox.");
		}
		let preset = mem.capturePresets.find((p) => p.key === key);
		if (preset) {
			if (input.label !== undefined) preset.label = outsideLine(input.label, 80) || key;
			if (input.captureKind !== undefined) preset.captureKind = input.captureKind;
			if (input.aspectHint !== undefined) preset.aspectHint = input.aspectHint;
			if (input.mirrored !== undefined) preset.mirrored = input.mirrored;
			if (input.denoise !== undefined) preset.denoise = input.denoise;
			if (input.screenQuad !== undefined) {
				preset.screenQuad = input.screenQuad;
				delete preset.cropBox;
			}
			if (input.cropBox !== undefined) {
				preset.cropBox = input.cropBox;
				delete preset.screenQuad;
			}
			preset.uses++;
			preset.updatedAt = now;
			preset.lastUsedAt = now;
		} else {
			preset = {
				id: makeId("preset"),
				key,
				label: input.label ? outsideLine(input.label, 80) : key,
				captureKind: input.captureKind ?? "photo_of_screen",
				aspectHint: input.aspectHint ?? "unknown",
				mirrored: input.mirrored === true,
				denoise: input.denoise === true,
				...(input.screenQuad ? { screenQuad: input.screenQuad } : {}),
				...(input.cropBox ? { cropBox: input.cropBox } : {}),
				uses: 1,
				createdAt: now,
				updatedAt: now,
				lastUsedAt: now,
			};
			mem.capturePresets.unshift(preset);
			mem.capturePresets = trimLru(mem.capturePresets, MAX_PRESETS);
		}
		return preset;
	}

	async setPinned(historyId: string, pinned: boolean, historyLimit: number, signal?: AbortSignal): Promise<HistoryRecord> {
		signal?.throwIfAborted();
		return withStoreLock(
			this.rootDir,
			() => {
				signal?.throwIfAborted();
				const history = loadHistoryUnsafe(this.rootDir);
				const record = history.records.find((r) => r.id === historyId);
				if (!record) throw new OperationError("not_found", `History record "${historyId}" was not found.`);
				if (pinned && !record.pinned) {
					const maxPin = maxPinnedFor(historyLimit);
					const pinnedCount = history.records.filter((r) => r.pinned).length;
					if (pinnedCount >= maxPin) {
						throw new OperationError("pin_limit", `At most ${maxPin} pinned history items are allowed when history_limit is ${historyLimit}.`);
					}
				}
				record.pinned = pinned;
				record.updatedAt = new Date().toISOString();
				saveHistoryUnsafe(this.rootDir, history);
				return sanitizeRecordForView(record);
			},
			signal,
		);
	}

	async deleteHistory(
		historyId: string,
		signal?: AbortSignal,
	): Promise<{ deleted: boolean; evidenceMarked: number; orphanRunId?: string }> {
		signal?.throwIfAborted();
		return withStoreLock(
			this.rootDir,
			() => {
				signal?.throwIfAborted();
				this.pruneMemoryMaps();
				const eph = this.ephemeral.get(historyId);
				if (eph) this.ephemeral.delete(historyId);

				const history = loadHistoryUnsafe(this.rootDir);
				const index = history.records.findIndex((r) => r.id === historyId);
				if (!eph && index === -1) {
					return { deleted: false, evidenceMarked: 0 };
				}

				const removed = index !== -1 ? history.records[index]! : eph!.record;
				if (index !== -1) {
					history.records.splice(index, 1);
					saveHistoryUnsafe(this.rootDir, history);
					safeUnlink(join(this.rootDir, THUMBS_DIR, `${historyId}.jpg`));
				}

				const evidenceMarked = markEvidenceDeletedUnsafe(this.rootDir, historyId);
				this.clearRunReferences(historyId);

				const stillShared =
					history.records.some((r) => r.runId === removed.runId) ||
					[...this.ephemeral.values()].some((e) => e.record.runId === removed.runId);
				return {
					deleted: true,
					evidenceMarked,
					...(!stillShared ? { orphanRunId: removed.runId } : {}),
				};
			},
			signal,
		);
	}

	listHistory(options: { limit?: number; offset?: number; pinnedOnly?: boolean; historyLimit: number }): {
		items: (HistoryRecord & { effectiveBest?: SceneMatchJudgment; thumbDataUrl?: string })[];
		total: number;
		pinnedCount: number;
		maxPinned: number;
	} {
		const history = loadHistoryUnsafe(this.rootDir);
		const pinnedCount = history.records.filter((r) => r.pinned).length;
		const filtered = options.pinnedOnly ? history.records.filter((r) => r.pinned) : history.records;
		const offset = Math.max(0, options.offset ?? 0);
		const limit = Math.min(100, Math.max(1, options.limit ?? 20));
		const page = filtered.slice(offset, offset + limit).map((rawRecord) => {
			const record = sanitizeRecordForView(rawRecord);
			const thumbDataUrl = record.hasThumb ? readThumbDataUrl(this.rootDir, record.id) : undefined;
			const eff = effectiveBestOf(record);
			return {
				...record,
				...(eff ? { effectiveBest: eff } : {}),
				...(thumbDataUrl ? { thumbDataUrl } : {}),
			};
		});
		return {
			items: page,
			total: filtered.length,
			pinnedCount,
			maxPinned: maxPinnedFor(options.historyLimit),
		};
	}

	getHistory(historyId: string): { record: HistoryRecord; thumbDataUrl?: string; ephemeral: boolean } | undefined {
		const history = loadHistoryUnsafe(this.rootDir);
		const persisted = history.records.find((r) => r.id === historyId);
		if (persisted) {
			return {
				record: sanitizeRecordForView(persisted),
				thumbDataUrl: persisted.hasThumb ? readThumbDataUrl(this.rootDir, persisted.id) : undefined,
				ephemeral: false,
			};
		}
		this.pruneMemoryMaps();
		const eph = this.ephemeral.get(historyId);
		if (!eph) return undefined;
		return {
			record: sanitizeRecordForView(eph.record),
			thumbDataUrl: eph.thumbDataUrl,
			ephemeral: true,
		};
	}

	recall(query: RecallQuery) {
		const history = loadHistoryUnsafe(this.rootDir);
		const mem = loadMemoryUnsafe(this.rootDir);
		const playbook = getPlaybook(this.rootDir);

		const run = query.runId ? this.getRun(query.runId) : undefined;
		const probeHashes =
			query.hashes && query.hashes.length > 0
				? query.hashes
				: run?.lastSearchedFrames?.length
					? run.lastSearchedFrames.map((f) => ({
							sha256: f.originalSha256,
							dhash: f.originalDhash,
							lowEntropy: f.originalLowEntropy,
						}))
					: run?.preparedFrames.length
						? run.preparedFrames.map((f) => ({
								sha256: f.originalSha256,
								dhash: f.originalDhash,
								lowEntropy: f.originalLowEntropy,
							}))
						: (run?.sourceAttachments ?? []).map((a) => ({
								sha256: a.sha256,
								dhash: a.dhash,
								lowEntropy: a.lowEntropy,
							}));

		const exactMatches: HistoryRecord[] = [];
		const nearMatches: { record: HistoryRecord; distance: number }[] = [];

		if (probeHashes.length > 0) {
			const groupSha = computeGroupSha256(probeHashes.map((h) => h.sha256));
			const shaSet = new Set(probeHashes.map((h) => h.sha256));
			const activeDhashes = probeHashes.filter((h) => !h.lowEntropy).map((h) => h.dhash);

			for (const record of history.records) {
				if (
					record.groupSha256 === groupSha &&
					record.images.length === probeHashes.length &&
					computeGroupSha256(record.images.map((i) => i.originalSha256)) === groupSha
				) {
					exactMatches.push(record);
					continue;
				}
				if (record.images.some((img) => shaSet.has(img.originalSha256))) {
					nearMatches.push({ record, distance: 0 });
					continue;
				}
				if (activeDhashes.length === 0) continue;
				let bestDist = Infinity;
				for (const probe of activeDhashes) {
					for (const img of record.images) {
						if (!img.originalLowEntropy) {
							bestDist = Math.min(bestDist, hammingDistanceHex(probe, img.originalDhash));
						}
						if (!img.processedLowEntropy && img.processedDhash !== img.originalDhash) {
							bestDist = Math.min(bestDist, hammingDistanceHex(probe, img.processedDhash));
						}
					}
				}
				if (bestDist <= DHASH_RECALL_DISTANCE) {
					nearMatches.push({ record, distance: bestDist });
				}
			}
			nearMatches.sort((a, b) => a.distance - b.distance);
		}

		const suspects = new Set((query.suspectTitles ?? []).map((s) => s.toLowerCase()));
		const cues = new Set((query.cues ?? []).map((c) => c.toLowerCase()));
		const corrections = mem.corrections
			.filter((c) => {
				if (query.mediaType && query.mediaType !== "unknown" && c.mediaType !== "unknown" && c.mediaType !== query.mediaType) {
					return false;
				}
				if (suspects.size === 0 && cues.size === 0) return true;
				const matchTitle = suspects.has(c.confusedFrom.toLowerCase()) || suspects.has(c.actualTitle.toLowerCase());
				const matchCue = c.visualCues.some((tag) => cues.has(tag.toLowerCase()));
				return matchTitle || matchCue;
			})
			.sort((a, b) => b.repeatCount - a.repeatCount || Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt))
			.slice(0, 10);

		const capturePresets = mem.capturePresets
			.filter((p) => !query.captureKind || query.captureKind === "unknown" || p.captureKind === query.captureKind)
			.sort((a, b) => b.uses - a.uses || Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt))
			.slice(0, 5);

		const withEffective = (rawRecord: HistoryRecord): HistoryRecord & { effectiveBest?: SceneMatchJudgment } => {
			const record = sanitizeRecordForView(rawRecord);
			const eff = effectiveBestOf(record);
			return {
				...record,
				...(eff ? { effectiveBest: eff } : {}),
			};
		};

		return {
			playbook: {
				version: playbook.version,
				content: playbook.content,
				contentHash: playbook.contentHash,
				rulesCount: playbook.rulesCount,
			},
			exactMatches: exactMatches.slice(0, 5).map(withEffective),
			nearMatches: nearMatches.slice(0, 5).map((item) => ({
				record: withEffective(item.record),
				distance: item.distance,
			})),
			corrections,
			capturePresets,
			engineStats: this.summarizeEngineStats(mem.engineStats, query.mediaType, query.captureKind),
		};
	}

	private summarizeEngineStats(buckets: EngineStatBucket[], mediaType?: MediaGuess, captureKind?: CaptureKind) {
		const filtered = buckets.filter(
			(b) =>
				(!mediaType || mediaType === "unknown" || b.mediaType === mediaType) &&
				(!captureKind || captureKind === "unknown" || b.captureKind === captureKind),
		);
		const byEngine = new Map<
			string,
			{ engineId: string; runs: number; hits: number; confirmed: number; wrong: number; rateLimited: number; quotaExceeded: number; avgDurationMs: number; totalDurationMs: number; winRate: number }
		>();
		for (const b of filtered) {
			let agg = byEngine.get(b.engineId);
			if (!agg) {
				agg = { engineId: b.engineId, runs: 0, hits: 0, confirmed: 0, wrong: 0, rateLimited: 0, quotaExceeded: 0, avgDurationMs: 0, totalDurationMs: 0, winRate: 0.5 };
				byEngine.set(b.engineId, agg);
			}
			agg.runs += b.runs;
			agg.hits += b.hits;
			agg.confirmed += b.confirmed;
			agg.wrong += b.wrong;
			agg.rateLimited += b.rateLimited;
			agg.quotaExceeded += b.quotaExceeded;
			agg.totalDurationMs += b.totalDurationMs;
		}
		return [...byEngine.values()]
			.map((a) => ({
				engineId: a.engineId,
				runs: a.runs,
				hits: a.hits,
				confirmed: a.confirmed,
				wrong: a.wrong,
				rateLimited: a.rateLimited,
				quotaExceeded: a.quotaExceeded,
				avgDurationMs: a.runs > 0 ? Math.round(a.totalDurationMs / a.runs) : 0,
				winRate: (a.confirmed + 1) / (a.confirmed + a.wrong + 2),
			}))
			.sort((a, b) => b.winRate - a.winRate);
	}

	engineWinRate(engineId: string, mediaType: MediaGuess, captureKind: CaptureKind): number {
		const mem = loadMemoryUnsafe(this.rootDir);
		const summary = this.summarizeEngineStats(mem.engineStats, mediaType, captureKind);
		return summary.find((s) => s.engineId === engineId)?.winRate ?? 0.5;
	}

	listMemory(): { corrections: CorrectionRecord[]; capturePresets: CapturePresetRecord[]; engineStats: EngineStatBucket[] } {
		const mem = loadMemoryUnsafe(this.rootDir);
		return {
			corrections: mem.corrections,
			capturePresets: mem.capturePresets,
			engineStats: mem.engineStats,
		};
	}

	getStats() {
		const mem = loadMemoryUnsafe(this.rootDir);
		const history = loadHistoryUnsafe(this.rootDir);
		const playbook = getPlaybook(this.rootDir);
		return {
			historyCount: history.records.length,
			pinnedCount: history.records.filter((r) => r.pinned).length,
			correctionCount: mem.corrections.length,
			presetCount: mem.capturePresets.length,
			engineBucketCount: mem.engineStats.length,
			playbookVersion: playbook.version,
			playbookRules: playbook.rulesCount,
			engines: this.summarizeEngineStats(mem.engineStats),
		};
	}

	async upsertMemory(
		input:
			| {
					kind: "correction";
					id?: string;
					mediaType: MediaGuess;
					confusedFrom: string;
					actualTitle: string;
					actualReelixId?: string;
					season?: number;
					episode?: number;
					visualCues?: string[];
					reason?: string;
			  }
			| {
					kind: "preset";
					preset: CapturePresetInput;
			  },
		signal?: AbortSignal,
	): Promise<CorrectionRecord | CapturePresetRecord> {
		signal?.throwIfAborted();
		return withStoreLock(
			this.rootDir,
			() => {
				signal?.throwIfAborted();
				const now = new Date().toISOString();
				const mem = loadMemoryUnsafe(this.rootDir);
				if (input.kind === "preset") {
					const preset = this.upsertPresetUnsafe(mem, input.preset, now);
					saveMemoryUnsafe(this.rootDir, mem);
					return preset;
				}
				const confusedFrom = outsideLine(input.confusedFrom, 120);
				const actualTitle = outsideLine(input.actualTitle, 120);
				if (!actualTitle) throw new OperationError("invalid_input", "actualTitle is required.");
				if (input.season !== undefined && (!Number.isInteger(input.season) || input.season < 0)) {
					throw new OperationError("invalid_input", "season must be a non-negative integer.");
				}
				if (input.episode !== undefined && (!Number.isInteger(input.episode) || input.episode < 0)) {
					throw new OperationError("invalid_input", "episode must be a non-negative integer.");
				}
				const key = `${input.mediaType}:${confusedFrom.toLowerCase()}->${actualTitle.toLowerCase()}`;
				let corr = input.id ? mem.corrections.find((c) => c.id === input.id) : mem.corrections.find((c) => c.key === key);
				if (corr) {
					corr.mediaType = input.mediaType;
					corr.confusedFrom = confusedFrom;
					corr.actualTitle = actualTitle;
					corr.key = key;
					corr.actualReelixId = input.actualReelixId ? outsideLine(input.actualReelixId, 50) : undefined;
					corr.season = input.season;
					corr.episode = input.episode;
					corr.visualCues = sanitizeTags(input.visualCues);
					corr.reason = input.reason ? outsideLine(input.reason, 200) : undefined;
					corr.updatedAt = now;
					corr.lastUsedAt = now;
				} else {
					corr = {
						id: makeId("corr"),
						key,
						mediaType: input.mediaType,
						confusedFrom,
						actualTitle,
						...(input.actualReelixId ? { actualReelixId: outsideLine(input.actualReelixId, 50) } : {}),
						...(input.season !== undefined ? { season: input.season } : {}),
						...(input.episode !== undefined ? { episode: input.episode } : {}),
						visualCues: sanitizeTags(input.visualCues),
						...(input.reason ? { reason: outsideLine(input.reason, 200) } : {}),
						repeatCount: 1,
						createdAt: now,
						updatedAt: now,
						lastUsedAt: now,
					};
					mem.corrections.unshift(corr);
					mem.corrections = trimLru(mem.corrections, MAX_CORRECTIONS);
				}
				saveMemoryUnsafe(this.rootDir, mem);
				return corr;
			},
			signal,
		);
	}

	async deleteMemory(kind: "correction" | "preset", id: string, signal?: AbortSignal): Promise<{ deleted: boolean }> {
		signal?.throwIfAborted();
		return withStoreLock(
			this.rootDir,
			() => {
				signal?.throwIfAborted();
				const mem = loadMemoryUnsafe(this.rootDir);
				const list = kind === "correction" ? mem.corrections : mem.capturePresets;
				const idx = list.findIndex((item) => item.id === id);
				if (idx === -1) return { deleted: false };
				list.splice(idx, 1);
				saveMemoryUnsafe(this.rootDir, mem);
				return { deleted: true };
			},
			signal,
		);
	}

	async resetStats(signal?: AbortSignal): Promise<{ clearedBuckets: number }> {
		signal?.throwIfAborted();
		return withStoreLock(
			this.rootDir,
			() => {
				signal?.throwIfAborted();
				const mem = loadMemoryUnsafe(this.rootDir);
				const clearedBuckets = mem.engineStats.length;
				mem.engineStats = [];
				saveMemoryUnsafe(this.rootDir, mem);
				return { clearedBuckets };
			},
			signal,
		);
	}
}
