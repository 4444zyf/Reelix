import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { OperationError } from "@reelix/plugin";
import type {
	EngineRunRecord,
	HistoryFile,
	HistoryImageInfo,
	HistoryRecord,
	PlaybookApplyTx,
	SceneMatchJudgment,
} from "./types.ts";

export const HISTORY_CORRUPT_LOCK = "history.corrupt.lock";
const VALID_MEDIA_TYPES = new Set(["anime", "live_action", "movie", "tv", "unknown"]);
const VALID_CAPTURE_KINDS = new Set(["screenshot", "photo_of_screen", "collage", "unknown"]);
const VALID_ASPECT_HINTS = new Set(["16:9", "2.39:1", "4:3", "21:9", "unknown"]);
const VALID_FEEDBACK = new Set(["pending", "confirmed", "corrected", "wrong"]);
const VALID_ENGINE_STATUS = new Set([
	"ok",
	"skipped",
	"rate_limited",
	"quota_exceeded",
	"needs_auth",
	"needs_verification",
	"unavailable",
]);
const VALID_JUDGMENT_KINDS = new Set(["movie", "tv", "anime"]);
const VALID_CONFIDENCE = new Set(["confirmed", "likely", "guess"]);
const VALID_TIMESTAMP_SOURCES = new Set([
	"trace_moe",
	"ui_ocr",
	"local_subtitle",
	"online_subtitle",
	"find_scene",
	"external_provider",
]);

const HEX64 = /^[a-f0-9]{16}$/i;
const SHA256_HEX = /^[a-f0-9]{64}$/i;
const CANONICAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TMP_FILE = /\.tmp\.[a-f0-9]+$/i;
const TX_FILE = "tx.json";
const PLAYBOOK_FILE = "playbook.md";
const PROPOSALS_FILE = "proposals.json";
const SNAPSHOTS_DIR = "playbook-history";
const MAX_SNAPSHOTS_KEEP = 20;
const lockQueues = new Map<string, Promise<unknown>>();

function isCanonicalId(v: unknown): v is string {
	return typeof v === "string" && CANONICAL_ID.test(v) && !v.includes("..");
}

export function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

export function computeGroupSha256(shas: string[]): string {
	const sorted = [...shas].filter(Boolean).sort();
	return sha256Hex(sorted.join("|"));
}

export function utf8Bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

export function makeId(prefix: string): string {
	return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function ensureDir(dirPath: string): void {
	mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

/**
 * In-process serialized write queue per plugin data directory so concurrent
 * operations never clobber `history.json`, `memory.json`, `proposals.json`,
 * `playbook.md`, `cache.json`, or `anime-mappings.json`.
 */
export function withStoreLock<T>(rootDir: string, fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
	if (signal?.aborted) return Promise.reject(signal.reason);
	const previous = lockQueues.get(rootDir) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const chain = previous.then(() => current, () => current);
	lockQueues.set(rootDir, chain);
	void chain.finally(() => {
		if (lockQueues.get(rootDir) === chain) {
			lockQueues.delete(rootDir);
		}
	});

	if (!signal) {
		return previous.then(() => fn(), () => fn()).finally(() => {
			release();
		});
	}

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
			Promise.resolve()
				.then(() => {
					signal.throwIfAborted();
					return fn();
				})
				.then(resolve, reject)
				.finally(release);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		previous.then(onTurn, onTurn);
	});
}

/**
 * Crash-safe atomic replacement: write unique `.tmp.<hex>`, fsync, close, rename.
 */
export function atomicWriteFile(filePath: string, data: string | Uint8Array): void {
	ensureDir(dirname(filePath));
	const tmpPath = `${filePath}.tmp.${randomBytes(6).toString("hex")}`;
	const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	let fd: number | undefined;
	try {
		fd = openSync(tmpPath, "wx", 0o600);
		let offset = 0;
		while (offset < buffer.length) {
			offset += writeSync(fd, buffer, offset, buffer.length - offset);
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(tmpPath, filePath);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close error during rollback */
			}
		}
		try {
			unlinkSync(tmpPath);
		} catch {
			/* ignore unlink error if temp file was never created */
		}
		throw error;
	}
}

export function backupCorruptFile(filePath: string, reason = "corrupt"): string | undefined {
	if (!existsSync(filePath)) return undefined;
	let backupPath = `${filePath}.corrupt.${Date.now()}`;
	if (existsSync(backupPath)) backupPath = `${backupPath}-${randomBytes(2).toString("hex")}`;
	if (basename(filePath) === "history.json") {
		const lockPath = join(dirname(filePath), HISTORY_CORRUPT_LOCK);
		atomicWriteFile(
			lockPath,
			JSON.stringify({ backedUpTo: backupPath, originalPath: filePath, at: new Date().toISOString(), reason }),
		);
	}
	try {
		renameSync(filePath, backupPath);
		return backupPath;
	} catch {
		return undefined;
	}
}

const isNonBlankString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isStringArray(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function isFiniteNonNeg(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function isNonNegInt(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isNormPoint(v: unknown): boolean {
	return (
		isPlainObject(v) &&
		typeof v.x === "number" &&
		Number.isFinite(v.x) &&
		typeof v.y === "number" &&
		Number.isFinite(v.y)
	);
}

function isCropBox(v: unknown): boolean {
	return (
		isPlainObject(v) &&
		typeof v.x === "number" &&
		Number.isFinite(v.x) &&
		typeof v.y === "number" &&
		Number.isFinite(v.y) &&
		typeof v.w === "number" &&
		Number.isFinite(v.w) &&
		typeof v.h === "number" &&
		Number.isFinite(v.h)
	);
}

function isHistoryImageInfo(v: unknown): v is HistoryImageInfo {
	if (!isPlainObject(v)) return false;
	return (
		(v.sourceAttachmentId === undefined || isCanonicalId(v.sourceAttachmentId)) &&
		(v.originalArtifactId === undefined || isCanonicalId(v.originalArtifactId)) &&
		(v.artifactId === undefined || isCanonicalId(v.artifactId)) &&
		isFiniteNonNeg(v.width) &&
		isFiniteNonNeg(v.height) &&
		isStringArray(v.applied) &&
		(v.warning === undefined || typeof v.warning === "string") &&
		typeof v.originalSha256 === "string" &&
		SHA256_HEX.test(v.originalSha256) &&
		typeof v.originalDhash === "string" &&
		HEX64.test(v.originalDhash) &&
		typeof v.originalLowEntropy === "boolean" &&
		typeof v.processedSha256 === "string" &&
		SHA256_HEX.test(v.processedSha256) &&
		typeof v.processedDhash === "string" &&
		HEX64.test(v.processedDhash) &&
		typeof v.processedLowEntropy === "boolean" &&
		typeof v.aspectHint === "string" &&
		VALID_ASPECT_HINTS.has(v.aspectHint) &&
		typeof v.mirrored === "boolean" &&
		typeof v.denoise === "boolean" &&
		(v.screenQuad === undefined || (Array.isArray(v.screenQuad) && v.screenQuad.length === 4 && v.screenQuad.every(isNormPoint))) &&
		(v.cropBox === undefined || isCropBox(v.cropBox))
	);
}

function isEngineRunRecord(v: unknown): v is EngineRunRecord {
	if (!isPlainObject(v)) return false;
	return (
		isNonBlankString(v.engineId) &&
		typeof v.status === "string" &&
		VALID_ENGINE_STATUS.has(v.status) &&
		isFiniteNonNeg(v.durationMs) &&
		typeof v.cached === "boolean" &&
		isNonNegInt(v.hitCount) &&
		(v.message === undefined || typeof v.message === "string") &&
		(v.modelVersion === undefined || typeof v.modelVersion === "string")
	);
}

function isSceneMatchJudgment(v: unknown): v is SceneMatchJudgment {
	if (!isPlainObject(v)) return false;
	return (
		isNonBlankString(v.title) &&
		(v.year === undefined || (typeof v.year === "number" && Number.isInteger(v.year))) &&
		typeof v.kind === "string" &&
		VALID_JUDGMENT_KINDS.has(v.kind) &&
		(v.reelixId === undefined || typeof v.reelixId === "string") &&
		(v.anilistId === undefined || isNonNegInt(v.anilistId)) &&
		(v.anilistEpisode === undefined || isNonNegInt(v.anilistEpisode)) &&
		(v.episodeRange === undefined ||
			(Array.isArray(v.episodeRange) &&
				v.episodeRange.length === 2 &&
				isNonNegInt(v.episodeRange[0]) &&
				isNonNegInt(v.episodeRange[1]) &&
				v.episodeRange[1] >= v.episodeRange[0])) &&
		(v.season === undefined || isNonNegInt(v.season)) &&
		(v.episode === undefined || isNonNegInt(v.episode)) &&
		(v.timestampS === undefined || isFiniteNonNeg(v.timestampS)) &&
		(v.timestampSource === undefined ||
			(typeof v.timestampSource === "string" && VALID_TIMESTAMP_SOURCES.has(v.timestampSource))) &&
		(v.timestampS === undefined) === (v.timestampSource === undefined) &&
		typeof v.confidence === "string" &&
		VALID_CONFIDENCE.has(v.confidence) &&
		(v.inLibrary === undefined || typeof v.inLibrary === "boolean") &&
		(v.evidence === undefined || isStringArray(v.evidence)) &&
		(v.subtitleNote === undefined || typeof v.subtitleNote === "string") &&
		(v.url === undefined || typeof v.url === "string")
	);
}

function isCorrectedTo(v: unknown): boolean {
	if (!isPlainObject(v)) return false;
	return (
		isNonBlankString(v.title) &&
		(v.reelixId === undefined || typeof v.reelixId === "string") &&
		(v.season === undefined || isNonNegInt(v.season)) &&
		(v.episode === undefined || isNonNegInt(v.episode))
	);
}

function isEngineStatContribution(v: unknown): boolean {
	if (!isPlainObject(v)) return false;
	return (v.outcome === "confirmed" || v.outcome === "wrong") && isStringArray(v.engineIds);
}

export function isHistoryRecord(v: unknown): v is HistoryRecord {
	if (!isPlainObject(v)) return false;
	return (
		isCanonicalId(v.id) &&
		isCanonicalId(v.runId) &&
		isNonBlankString(v.createdAt) &&
		isNonBlankString(v.updatedAt) &&
		typeof v.mediaType === "string" &&
		VALID_MEDIA_TYPES.has(v.mediaType) &&
		typeof v.captureKind === "string" &&
		VALID_CAPTURE_KINDS.has(v.captureKind) &&
		typeof v.groupSha256 === "string" &&
		SHA256_HEX.test(v.groupSha256) &&
		Array.isArray(v.images) &&
		v.images.every(isHistoryImageInfo) &&
		v.groupSha256 === computeGroupSha256(v.images.map((i) => i.originalSha256)) &&
		Array.isArray(v.previewArtifactIds) &&
		v.previewArtifactIds.every(isCanonicalId) &&
		Array.isArray(v.enginesRun) &&
		v.enginesRun.every(isEngineRunRecord) &&
		(v.best === undefined || isSceneMatchJudgment(v.best)) &&
		Array.isArray(v.candidates) &&
		v.candidates.every(isSceneMatchJudgment) &&
		(v.presetKey === undefined || typeof v.presetKey === "string") &&
		(v.subtitles === undefined || isStringArray(v.subtitles)) &&
		(v.notes === undefined || typeof v.notes === "string") &&
		(v.warnings === undefined || isStringArray(v.warnings)) &&
		typeof v.feedback === "string" &&
		VALID_FEEDBACK.has(v.feedback) &&
		(v.feedback === "corrected" ? isCorrectedTo(v.correctedTo) : v.correctedTo === undefined) &&
		typeof v.pinned === "boolean" &&
		typeof v.hasThumb === "boolean" &&
		isStringArray(v.appliedFeedbackHashes) &&
		(v.engineStatContribution === undefined || isEngineStatContribution(v.engineStatContribution))
	);
}

export function isHistoryFile(v: unknown): v is HistoryFile {
	if (!isPlainObject(v) || v.schemaVersion !== 1 || !Array.isArray(v.records)) return false;
	const seenIds = new Set<string>();
	for (const record of v.records) {
		if (!isHistoryRecord(record) || seenIds.has(record.id)) return false;
		seenIds.add(record.id);
	}
	return true;
}

function isPlaybookApplyTx(v: unknown): v is PlaybookApplyTx {
	if (!v || typeof v !== "object" || Array.isArray(v)) return false;
	const tx = v as PlaybookApplyTx;
	return (
		tx.schemaVersion === 1 &&
		tx.kind === "playbook_apply" &&
		Boolean(tx.snapshot && typeof tx.snapshot === "object" && Number.isInteger(tx.snapshot.version) && typeof tx.snapshot.content === "string") &&
		Number.isInteger(tx.nextVersion) &&
		typeof tx.nextUpdatedAt === "string" &&
		typeof tx.nextPlaybookContent === "string" &&
		Boolean(tx.proposalsFile && typeof tx.proposalsFile === "object" && tx.proposalsFile.schemaVersion === 1 && Array.isArray(tx.proposalsFile.proposals))
	);
}

export function formatPlaybookFile(version: number, updatedAt: string, content: string): string {
	return `<!-- scene-finder-playbook version=${version} updated=${updatedAt} -->\n${content}`;
}

function applyPlaybookTxFilesUnsafe(rootDir: string, tx: PlaybookApplyTx): void {
	const snapshotsDir = join(rootDir, SNAPSHOTS_DIR);
	ensureDir(snapshotsDir);
	const snapPath = join(snapshotsDir, `v${String(tx.snapshot.version).padStart(5, "0")}.json`);
	atomicWriteFile(snapPath, JSON.stringify(tx.snapshot));

	let names: string[] = [];
	try {
		names = readdirSync(snapshotsDir);
	} catch {
		names = [];
	}
	const validSnaps: { name: string; version: number }[] = [];
	for (const name of names) {
		if (!name.endsWith(".json") || name.includes(".tmp.")) continue;
		const m = /^v(\d+)\.json$/.exec(name);
		if (m) validSnaps.push({ name, version: Number(m[1]) });
	}
	validSnaps.sort((a, b) => b.version - a.version);
	for (const old of validSnaps.slice(MAX_SNAPSHOTS_KEEP)) {
		safeUnlink(join(snapshotsDir, old.name));
	}

	atomicWriteFile(join(rootDir, PLAYBOOK_FILE), formatPlaybookFile(tx.nextVersion, tx.nextUpdatedAt, tx.nextPlaybookContent));
	atomicWriteFile(join(rootDir, PROPOSALS_FILE), JSON.stringify({ schemaVersion: 1, proposals: tx.proposalsFile.proposals }));
	safeUnlink(join(rootDir, TX_FILE));
}

export function commitPlaybookTxUnsafe(rootDir: string, tx: PlaybookApplyTx): void {
	atomicWriteFile(join(rootDir, TX_FILE), JSON.stringify(tx));
	applyPlaybookTxFilesUnsafe(rootDir, tx);
}

export function readJsonFile<T>(filePath: string, fallback: () => T, validate?: (data: unknown) => data is T): T {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
			return fallback();
		}
		backupCorruptFile(filePath, "unreadable");
		throw new OperationError("store_corrupt", `Store file "${basename(filePath)}" could not be read and was backed up.`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		backupCorruptFile(filePath, "invalid_json");
		throw new OperationError("store_corrupt", `Store file "${basename(filePath)}" contains invalid JSON and was backed up.`);
	}
	const ok = validate ? validate(parsed) : Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
	if (!ok) {
		backupCorruptFile(filePath, "schema_invalid");
		throw new OperationError("store_corrupt", `Store file "${basename(filePath)}" failed schema validation and was backed up.`);
	}
	return parsed as T;
}

export function readTextFile(filePath: string): string | undefined {
	try {
		return readFileSync(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
			return undefined;
		}
		backupCorruptFile(filePath);
		throw new OperationError("store_corrupt", `Store file "${basename(filePath)}" could not be read and was backed up.`);
	}
}

export function safeUnlink(filePath: string): boolean {
	try {
		unlinkSync(filePath);
		return true;
	} catch {
		return false;
	}
}

function cleanTempFiles(dirPath: string): number {
	if (!existsSync(dirPath)) return 0;
	let removed = 0;
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		if (entry.isFile() && TMP_FILE.test(entry.name)) {
			if (safeUnlink(join(dirPath, entry.name))) removed++;
		}
	}
	return removed;
}

/**
 * Startup crash recovery: create subdirectories, replay any incomplete `tx.json`,
 * delete stale `.tmp.*` files, and remove orphan thumbnail files only when
 * `history.json` is intact (backing up corrupt files without wiping thumbnails).
 */
export async function recoverStore(
	rootDir: string,
): Promise<{ tempRemoved: number; orphanThumbsRemoved: number; txReplayed: boolean; historyCorrupt: boolean }> {
	return withStoreLock(rootDir, () => {
		const thumbsDir = join(rootDir, "thumbs");
		const snapshotsDir = join(rootDir, SNAPSHOTS_DIR);
		ensureDir(rootDir);
		ensureDir(thumbsDir);
		ensureDir(snapshotsDir);

		let txReplayed = false;
		const txPath = join(rootDir, TX_FILE);
		if (existsSync(txPath)) {
			try {
				const tx = readJsonFile<PlaybookApplyTx | null>(
					txPath,
					() => null,
					(v): v is PlaybookApplyTx | null => isPlaybookApplyTx(v),
				);
				if (tx) {
					applyPlaybookTxFilesUnsafe(rootDir, tx);
					txReplayed = true;
				}
			} catch (err) {
				if (!(err instanceof OperationError && err.code === "store_corrupt")) throw err;
			}
		}

		const tempRemoved = cleanTempFiles(rootDir) + cleanTempFiles(thumbsDir) + cleanTempFiles(snapshotsDir);

		let historyCorrupt = false;
		let history: HistoryFile = { schemaVersion: 1, records: [] };
		const historyPath = join(rootDir, "history.json");
		const lockPath = join(rootDir, HISTORY_CORRUPT_LOCK);
		const lockExists = existsSync(lockPath);
		const historyExists = existsSync(historyPath);
		if (historyExists) {
			try {
				history = readJsonFile<HistoryFile>(
					historyPath,
					() => ({ schemaVersion: 1, records: [] }),
					isHistoryFile,
				);
				if (lockExists) safeUnlink(lockPath);
			} catch (err) {
				if (err instanceof OperationError && err.code === "store_corrupt") {
					historyCorrupt = true;
				} else {
					throw err;
				}
			}
		} else if (lockExists) {
			historyCorrupt = true;
		}

		let orphanThumbsRemoved = 0;
		if (!historyCorrupt && !existsSync(lockPath)) {
			const activeIds = new Set(history.records.filter((r) => r.hasThumb).map((r) => `${r.id}.jpg`));
			for (const entry of readdirSync(thumbsDir, { withFileTypes: true })) {
				if (!entry.isFile()) continue;
				if (entry.name.endsWith(".jpg") && !activeIds.has(entry.name)) {
					if (safeUnlink(join(thumbsDir, entry.name))) orphanThumbsRemoved++;
				}
			}
		}

		return { tempRemoved, orphanThumbsRemoved, txReplayed, historyCorrupt };
	});
}

/**
 * Exact 64-bit Hamming distance using BigInt (never 32-bit JS bitwise operators).
 */
export function hammingDistanceHex(a: string, b: string): number {
	if (!HEX64.test(a) || !HEX64.test(b)) {
		throw new Error("Expected 64-bit hexadecimal dHash strings (16 hex characters).");
	}
	let diff = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
	let distance = 0;
	while (diff > 0n) {
		diff &= diff - 1n;
		distance++;
	}
	return distance;
}
