import { join } from "node:path";
import { OperationError } from "@reelix/plugin";
import { atomicWriteFile, readJsonFile, sha256Hex, utf8Bytes, withStoreLock } from "./store.ts";
import type { CacheEntry, CacheFile, EngineHit } from "./types.ts";

export const TRANSFORM_VERSION = "v1";
export const MAX_CACHE_ENTRIES = 500;
export const MAX_CACHE_BYTES = 5 * 1024 * 1024;

const CACHE_FILE = "cache.json";

export type CacheKeyParts = {
	engineId: string;
	processedSha256: string;
	transformVersion?: string;
	cutBorders?: number;
	queryHash?: string;
	providerModelVersion?: string;
};

export function buildCacheKey(parts: CacheKeyParts): string {
	return sha256Hex(
		JSON.stringify({
			engineId: parts.engineId,
			processedSha256: parts.processedSha256,
			transformVersion: parts.transformVersion ?? TRANSFORM_VERSION,
			cutBorders: parts.cutBorders ?? 1,
			queryHash: parts.queryHash ?? "",
			providerModelVersion: parts.providerModelVersion ?? "",
		}),
	);
}

/**
 * Never store signed/ephemeral preview URLs or temporary artifact pointers in `cache.json`.
 */
export function sanitizeHitsForCache(hits: EngineHit[]): EngineHit[] {
	return hits.map((hit) => {
		const clean: EngineHit = {
			engineId: hit.engineId,
			title: hit.title,
			kind: hit.kind,
		};
		if (hit.providerLabel !== undefined) clean.providerLabel = hit.providerLabel;
		if (hit.originalTitle !== undefined) clean.originalTitle = hit.originalTitle;
		if (hit.year !== undefined) clean.year = hit.year;
		if (hit.anilistId !== undefined) clean.anilistId = hit.anilistId;
		if (hit.anidbId !== undefined) clean.anidbId = hit.anidbId;
		if (hit.episode !== undefined) clean.episode = hit.episode;
		if (hit.episodeRange !== undefined) clean.episodeRange = hit.episodeRange;
		if (hit.timestampS !== undefined) clean.timestampS = hit.timestampS;
		if (hit.timestampSource !== undefined) clean.timestampSource = hit.timestampSource;
		if (hit.score !== undefined) clean.score = hit.score;
		if (hit.character !== undefined) clean.character = hit.character;
		if (hit.excerpt !== undefined) clean.excerpt = hit.excerpt;
		if (hit.modelVersion !== undefined) clean.modelVersion = hit.modelVersion;
		if (hit.url !== undefined && !isSignedPreviewUrl(hit.url)) clean.url = hit.url;
		return clean;
	});
}

function isSignedPreviewUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.hostname.endsWith("trace.moe") && (parsed.pathname.startsWith("/image") || parsed.pathname.startsWith("/video"))) {
			return true;
		}
		return parsed.searchParams.has("token") || parsed.searchParams.has("signature") || parsed.searchParams.has("sig") || parsed.searchParams.has("X-Amz-Signature");
	} catch {
		return false;
	}
}

function isCacheFile(v: unknown): v is CacheFile {
	return Boolean(v && typeof v === "object" && !Array.isArray(v) && (v as CacheFile).schemaVersion === 1 && Array.isArray((v as CacheFile).entries));
}

function loadCache(rootDir: string): CacheFile {
	return readJsonFile<CacheFile>(join(rootDir, CACHE_FILE), () => ({ schemaVersion: 1, entries: [] }), isCacheFile);
}

function evictExpiredAndTrim(entries: CacheEntry[], nowMs: number): CacheEntry[] {
	const alive = entries.filter((entry) => Date.parse(entry.expiresAt) > nowMs);
	alive.sort((a, b) => Date.parse(b.lastAccessedAt) - Date.parse(a.lastAccessedAt));

	const kept = alive.slice(0, MAX_CACHE_ENTRIES);
	while (kept.length > 0 && utf8Bytes(JSON.stringify({ schemaVersion: 1, entries: kept })) > MAX_CACHE_BYTES) {
		kept.pop();
	}
	return kept;
}

export async function getCacheEntry(
	rootDir: string,
	key: string,
	cacheHours: number,
	signal?: AbortSignal,
): Promise<CacheEntry | undefined> {
	signal?.throwIfAborted();
	if (cacheHours <= 0) return undefined;
	return withStoreLock(
		rootDir,
		() => {
			signal?.throwIfAborted();
			const file = loadCache(rootDir);
			const nowMs = Date.now();
			const entry = file.entries.find((e) => e.key === key && Date.parse(e.expiresAt) > nowMs);
			if (!entry) return undefined;
			entry.lastAccessedAt = new Date(nowMs).toISOString();
			const trimmed = evictExpiredAndTrim(file.entries, nowMs);
			atomicWriteFile(join(rootDir, CACHE_FILE), JSON.stringify({ schemaVersion: 1, entries: trimmed }));
			return {
				...entry,
				hits: sanitizeHitsForCache(entry.hits),
			};
		},
		signal,
	);
}

export async function setCacheEntry(
	rootDir: string,
	parts: CacheKeyParts,
	hits: EngineHit[],
	cacheHours: number,
	signal?: AbortSignal,
): Promise<CacheEntry | undefined> {
	signal?.throwIfAborted();
	if (cacheHours <= 0) return undefined;
	const key = buildCacheKey(parts);
	const sanitized = sanitizeHitsForCache(hits);
	const nowMs = Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const expiresAt = new Date(nowMs + cacheHours * 3_600_000).toISOString();
	const draft: CacheEntry = {
		key,
		engineId: parts.engineId,
		processedSha256: parts.processedSha256,
		transformVersion: parts.transformVersion ?? TRANSFORM_VERSION,
		cutBorders: parts.cutBorders ?? 1,
		queryHash: parts.queryHash ?? "",
		providerModelVersion: parts.providerModelVersion ?? "",
		hits: sanitized,
		createdAt: nowIso,
		expiresAt,
		lastAccessedAt: nowIso,
		sizeBytes: 0,
	};
	draft.sizeBytes = utf8Bytes(JSON.stringify(draft));
	if (draft.sizeBytes > MAX_CACHE_BYTES) return undefined;

	return withStoreLock(
		rootDir,
		() => {
			signal?.throwIfAborted();
			const file = loadCache(rootDir);
			const rest = file.entries.filter((e) => e.key !== key);
			const trimmed = evictExpiredAndTrim([draft, ...rest], nowMs);
			atomicWriteFile(join(rootDir, CACHE_FILE), JSON.stringify({ schemaVersion: 1, entries: trimmed }));
			return trimmed.find((e) => e.key === key);
		},
		signal,
	);
}

export async function clearCache(rootDir: string, signal?: AbortSignal): Promise<{ clearedEntries: number }> {
	signal?.throwIfAborted();
	return withStoreLock(
		rootDir,
		() => {
			signal?.throwIfAborted();
			let clearedEntries = 0;
			try {
				const file = loadCache(rootDir);
				clearedEntries = file.entries.length;
			} catch (err) {
				if (!(err instanceof OperationError && err.code === "store_corrupt")) throw err;
			}
			atomicWriteFile(join(rootDir, CACHE_FILE), JSON.stringify({ schemaVersion: 1, entries: [] }));
			return { clearedEntries };
		},
		signal,
	);
}

export function cacheStats(rootDir: string): { entries: number; bytes: number; maxEntries: number; maxBytes: number } {
	const file = loadCache(rootDir);
	const nowMs = Date.now();
	const alive = file.entries.filter((e) => Date.parse(e.expiresAt) > nowMs);
	const bytes = utf8Bytes(JSON.stringify({ schemaVersion: 1, entries: alive }));
	return { entries: alive.length, bytes, maxEntries: MAX_CACHE_ENTRIES, maxBytes: MAX_CACHE_BYTES };
}
