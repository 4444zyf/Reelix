import { join } from "node:path";
import type { PluginContext } from "@reelix/plugin";
import { atomicWriteFile, readJsonFile, withStoreLock } from "./store.ts";
import type { SceneFinderConfig } from "./types.ts";

const MAPPING_FILE = "anime-mappings.json";
const MAX_ENTRIES = 100_000;

export type AnimeMappingEntry = {
	anilistId: number;
	tmdbId: number;
	kind: "tv" | "movie";
	tmdbSeason?: number;
	episodeOffset?: number;
};

type AnimeMappingFile = {
	schemaVersion: 1;
	syncedAt: string;
	sourceUrl: string;
	entries: Record<string, AnimeMappingEntry>;
};

function isPositiveInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * Parses Fribb `anime-list-mini.json` or PlexAniBridge-style JSON payloads safely.
 */
export function parseAnimeMappingPayload(raw: unknown): Record<string, AnimeMappingEntry> {
	const entries: Record<string, AnimeMappingEntry> = {};
	let count = 0;

	const addEntry = (row: unknown) => {
		if (count >= MAX_ENTRIES || !row || typeof row !== "object") return;
		const r = row as Record<string, unknown>;
		const anilistId = r.anilist_id ?? r.anilistId;
		if (!isPositiveInt(anilistId)) return;

		const tmdbMovie = r.tmdb_movie_id;
		const tmdbShow = r.tmdb_show_id;
		const tmdbGeneric = r.themoviedb_id ?? r.tmdb_id ?? r.tmdbId;
		const typeRaw = String(r.type ?? "").toUpperCase();

		let tmdbId: number | undefined;
		let kind: "tv" | "movie" = typeRaw === "MOVIE" ? "movie" : "tv";
		if (isPositiveInt(tmdbMovie)) {
			tmdbId = tmdbMovie;
			kind = "movie";
		} else if (isPositiveInt(tmdbShow)) {
			tmdbId = tmdbShow;
			kind = "tv";
		} else if (isPositiveInt(tmdbGeneric)) {
			tmdbId = tmdbGeneric;
		}
		if (!tmdbId) return;

		const seasonObj = r.season && typeof r.season === "object" ? (r.season as Record<string, unknown>) : undefined;
		const rawSeason = r.tmdb_season ?? r.tmdbSeason ?? seasonObj?.tmdb;
		const tmdbSeason = typeof rawSeason === "number" && Number.isInteger(rawSeason) && rawSeason >= 0 ? rawSeason : undefined;
		const rawOffset = r.episode_offset ?? r.episodeOffset;
		const episodeOffset = typeof rawOffset === "number" && Number.isInteger(rawOffset) ? rawOffset : undefined;

		entries[String(anilistId)] = {
			anilistId,
			tmdbId,
			kind,
			...(tmdbSeason !== undefined ? { tmdbSeason } : {}),
			...(episodeOffset !== undefined ? { episodeOffset } : {}),
		};
		count++;
	};

	if (Array.isArray(raw)) {
		for (const item of raw) addEntry(item);
	} else if (raw && typeof raw === "object") {
		for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
			if (value && typeof value === "object") {
				const asObj = value as Record<string, unknown>;
				addEntry(asObj.anilist_id || asObj.anilistId ? asObj : { ...asObj, anilist_id: Number(key) });
			}
		}
	}

	return entries;
}

export async function syncAnimeMappings(
	ctx: PluginContext,
	rootDir: string,
	settings: SceneFinderConfig,
	signal?: AbortSignal,
): Promise<{ synced: boolean; skipped?: boolean; count: number; message?: string }> {
	const effective = signal ? AbortSignal.any([signal, ctx.signal]) : ctx.signal;
	effective.throwIfAborted();
	if (!settings.external_search) {
		return { synced: false, skipped: true, count: animeMappingStatus(rootDir).count, message: "external_search is disabled" };
	}
	try {
		const res = await ctx.http.fetch(settings.anime_mapping_url, {
			method: "GET",
			redirect: "manual",
			timeoutMs: 30_000,
			maxBytes: 20 * 1024 * 1024,
			signal: effective,
		});
		effective.throwIfAborted();
		if (!res.ok) {
			return { synced: false, count: animeMappingStatus(rootDir).count, message: `HTTP ${res.status}` };
		}
		const parsed = JSON.parse(Buffer.from(res.bytes).toString("utf8")) as unknown;
		const entries = parseAnimeMappingPayload(parsed);
		const file: AnimeMappingFile = {
			schemaVersion: 1,
			syncedAt: new Date().toISOString(),
			sourceUrl: settings.anime_mapping_url,
			entries,
		};
		effective.throwIfAborted();
		await withStoreLock(
			rootDir,
			() => {
				effective.throwIfAborted();
				atomicWriteFile(join(rootDir, MAPPING_FILE), JSON.stringify(file));
			},
			effective,
		);
		return { synced: true, count: Object.keys(entries).length };
	} catch (error) {
		if (
			signal?.aborted ||
			ctx.signal.aborted ||
			(error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError"))
		) {
			throw error;
		}
		return {
			synced: false,
			count: animeMappingStatus(rootDir).count,
			message: error instanceof Error ? error.message : String(error),
		};
	}
}

function isAnimeMappingFile(v: unknown): v is AnimeMappingFile | null {
	return Boolean(
		v &&
			typeof v === "object" &&
			!Array.isArray(v) &&
			(v as AnimeMappingFile).schemaVersion === 1 &&
			(v as AnimeMappingFile).entries &&
			typeof (v as AnimeMappingFile).entries === "object" &&
			!Array.isArray((v as AnimeMappingFile).entries),
	);
}

export function lookupAniListMapping(rootDir: string, anilistId: number): AnimeMappingEntry | undefined {
	const file = readJsonFile<AnimeMappingFile | null>(join(rootDir, MAPPING_FILE), () => null, isAnimeMappingFile);
	if (!file?.entries) return undefined;
	return file.entries[String(anilistId)];
}

export function mapAniListEpisode(
	entry: AnimeMappingEntry,
	anilistEpisode: number | undefined,
): { reelixId: string; season?: number; episode?: number } {
	if (entry.kind === "movie") {
		return { reelixId: `movie:${entry.tmdbId}` };
	}
	const season = entry.tmdbSeason;
	const episode = anilistEpisode !== undefined && entry.episodeOffset !== undefined ? anilistEpisode + entry.episodeOffset : anilistEpisode;
	return {
		reelixId: `tv:${entry.tmdbId}`,
		...(season !== undefined ? { season } : {}),
		...(episode !== undefined && episode > 0 ? { episode } : {}),
	};
}

export function animeMappingStatus(rootDir: string): { count: number; syncedAt?: string; sourceUrl?: string } {
	const file = readJsonFile<AnimeMappingFile | null>(join(rootDir, MAPPING_FILE), () => null, isAnimeMappingFile);
	if (!file?.entries) return { count: 0 };
	return {
		count: Object.keys(file.entries).length,
		syncedAt: file.syncedAt,
		sourceUrl: file.sourceUrl,
	};
}
