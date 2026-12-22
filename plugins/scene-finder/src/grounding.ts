import type { PluginContext } from "@reelix/plugin";
import { lookupAniListMapping, mapAniListEpisode } from "./anime-map.ts";
import { errorText, remainingTimeoutMs } from "./providers/common.ts";
import type {
	Confidence,
	EngineHit,
	EngineRunRecord,
	RunState,
	SceneFinderConfig,
	SceneMatchJudgment,
	SubtitleMatchItem,
	SubtitleMatchResponse,
	TimestampSource,
} from "./types.ts";

const VALID_TIMESTAMP_SOURCES = new Set<TimestampSource>([
	"trace_moe",
	"ui_ocr",
	"local_subtitle",
	"online_subtitle",
	"find_scene",
	"external_provider",
]);

const TIMESTAMP_EVIDENCE_PREFIX: Record<TimestampSource, RegExp> = {
	trace_moe: /^trace_moe\b/i,
	local_subtitle: /^local_subtitle\b/i,
	online_subtitle: /^online_subtitle\b/i,
	find_scene: /^find_scene\b/i,
	external_provider: /^(?:external_provider\b|seam:[^\s(]+)/i,
	ui_ocr: /^(?:ui_ocr|vision_model)\b/i,
};

const SEAM_EVIDENCE_PREFIX = /^seam:[^\s(]+/i;
const OWNER_CORRECTION_EVIDENCE_PREFIX = /^owner_correction\b/i;
const EPISODE_EVIDENCE_PREFIX =
	/^(?:trace_moe|local_subtitle|online_subtitle|find_scene|ui_ocr|external_provider|anime_mapping|anime_resolve|owner_correction|saucenao:episode)\b/i;
const TRACE_MOE_EVIDENCE_PREFIX = /^(?:trace_moe|owner_correction)\b/i;

function isEvidenceSupportedByEngines(entry: string, executedEngines?: EngineRunRecord[]): boolean {
	if (executedEngines === undefined) return true;
	const trimmed = entry.trim();
	if (/^trace_moe\b/i.test(trimmed)) {
		return executedEngines.some((e) => e.engineId === "trace_moe" && e.status === "ok" && e.hitCount > 0);
	}
	if (/^find_scene\b/i.test(trimmed)) {
		return executedEngines.some((e) => e.engineId === "find_scene" && e.status === "ok" && e.hitCount > 0);
	}
	if (/^saucenao(?::episode)?\b/i.test(trimmed)) {
		return executedEngines.some((e) => e.engineId === "saucenao" && e.status === "ok" && e.hitCount > 0);
	}
	const seamMatch = /^seam:([^\s(]+)/i.exec(trimmed);
	if (seamMatch) {
		const seamId = seamMatch[0].toLowerCase();
		return executedEngines.some((e) => e.engineId.toLowerCase() === seamId && e.status === "ok" && e.hitCount > 0);
	}
	if (/^external_provider\b/i.test(trimmed)) {
		return executedEngines.some(
			(e) => e.engineId.toLowerCase().startsWith("seam:") && e.engineId.length > 5 && e.status === "ok" && e.hitCount > 0,
		);
	}
	return true;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal, deadlineAt?: number): Promise<T> {
	const rem = remainingTimeoutMs(deadlineAt, signal);
	if (!signal && rem === undefined) return promise;
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(signal?.reason);
		};
		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}
		if (rem !== undefined) {
			timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
			}, rem);
		}
		promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			},
		);
	});
}

function isAbortOrTimeout(error: unknown, signal?: AbortSignal): boolean {
	return Boolean(
		signal?.aborted ||
			(error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")),
	);
}

/**
 * Anti-hallucination provenance iron rule (docs/scene-finder.md §4.3):
 * Exact `timestampS`, `season`, `episode`, `episodeRange`, and `anilistEpisode`
 * are ONLY permitted when backed by an explicit episode-capable non-VLM source.
 */
export function enforceProvenance(
	judgment: SceneMatchJudgment,
	options?: { executedEngines?: EngineRunRecord[]; allowOwnerCorrection?: boolean },
): SceneMatchJudgment {
	const copy: SceneMatchJudgment = { ...judgment };
	const allowOwnerCorrection = options?.allowOwnerCorrection === true;
	const rawEvidence = copy.evidence ?? [];
	const hasNamedSeamClaim = rawEvidence.some((e) => SEAM_EVIDENCE_PREFIX.test(e.trim()));
	let supportedEvidence = rawEvidence.filter((e) => {
		const trimmed = e.trim();
		if (!allowOwnerCorrection && OWNER_CORRECTION_EVIDENCE_PREFIX.test(trimmed)) {
			return false;
		}
		return isEvidenceSupportedByEngines(trimmed, options?.executedEngines);
	});
	if (hasNamedSeamClaim && !supportedEvidence.some((e) => SEAM_EVIDENCE_PREFIX.test(e.trim()))) {
		supportedEvidence = supportedEvidence.filter((e) => !/^external_provider\b/i.test(e.trim()));
	}
	let stripped = false;
	if (copy.evidence !== undefined && supportedEvidence.length !== rawEvidence.length) {
		copy.evidence = supportedEvidence;
		stripped = true;
	}
	const source = copy.timestampSource;
	const hasValidSource = Boolean(source && VALID_TIMESTAMP_SOURCES.has(source));
	const hasTimestampEvidence = Boolean(
		hasValidSource && source && supportedEvidence.some((e) => TIMESTAMP_EVIDENCE_PREFIX[source].test(e.trim())),
	);

	// Validate and strip invalid timestampS FIRST before checking episode provenance.
	if (copy.timestampS !== undefined) {
		if (!Number.isFinite(copy.timestampS) || copy.timestampS < 0 || !hasValidSource || !hasTimestampEvidence) {
			delete copy.timestampS;
			delete copy.timestampSource;
			stripped = true;
		}
	} else if (copy.timestampSource !== undefined) {
		delete copy.timestampSource;
	}

	if (copy.season !== undefined && (!Number.isInteger(copy.season) || copy.season < 0)) {
		delete copy.season;
		stripped = true;
	}
	if (copy.episode !== undefined && (!Number.isInteger(copy.episode) || copy.episode < 0)) {
		delete copy.episode;
		stripped = true;
	}
	if (copy.episodeRange !== undefined) {
		const [start, end] = copy.episodeRange;
		if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
			delete copy.episodeRange;
			stripped = true;
		}
	}

	const hasEpisodeEvidence = supportedEvidence.some((e) => EPISODE_EVIDENCE_PREFIX.test(e.trim()));
	if (!hasEpisodeEvidence) {
		if (copy.season !== undefined || copy.episode !== undefined || copy.episodeRange !== undefined) {
			delete copy.season;
			delete copy.episode;
			delete copy.episodeRange;
			stripped = true;
		}
	}

	const hasTraceMoeEvidence = supportedEvidence.some((e) => TRACE_MOE_EVIDENCE_PREFIX.test(e.trim()));
	if (
		copy.anilistEpisode !== undefined &&
		(!Number.isInteger(copy.anilistEpisode) || copy.anilistEpisode < 0 || !hasTraceMoeEvidence)
	) {
		delete copy.anilistEpisode;
		stripped = true;
	}

	if (stripped && copy.confidence === "confirmed") {
		copy.confidence = "likely";
	}

	return copy;
}

export function gradeHitConfidence(hit: EngineHit, corroborationCount: number): Confidence {
	if (hit.engineId === "trace_moe") {
		if ((hit.score ?? 0) >= 0.9) return "confirmed";
		if ((hit.score ?? 0) >= 0.85) return corroborationCount >= 2 ? "confirmed" : "likely";
		return "guess";
	}
	if (hit.engineId === "find_scene" && (hit.score ?? 0) >= 0.85) {
		return "confirmed";
	}
	if (hit.engineId === "saucenao" && (hit.score ?? 0) >= 0.88) {
		return "likely";
	}
	if (corroborationCount >= 2) return "likely";
	return "guess";
}

function normalizeTitleKey(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

export function fuseCandidates(
	hits: EngineHit[],
	subtitleMatches: SubtitleMatchItem[] = [],
	vlmGuess?: { title: string; year?: number; kind?: "movie" | "tv" | "anime" },
	options: { onlineSubtitleNote?: string } = {},
): SceneMatchJudgment[] {
	type Group = {
		engines: Set<string>;
		bestHit?: EngineHit;
		bestSub?: SubtitleMatchItem;
		anilistId?: number;
		titleId?: string;
		evidence: string[];
	};

	const groups = new Map<string, Group>();

	const ensureGroup = (key: string): Group => {
		let g = groups.get(key);
		if (!g) {
			g = { engines: new Set(), evidence: [] };
			groups.set(key, g);
		}
		return g;
	};

	for (const hit of hits) {
		const norm = normalizeTitleKey(hit.title);
		const key = hit.anilistId ? `anilist:${hit.anilistId}` : norm ? `${hit.kind}:${norm}:${hit.year ?? ""}` : "";
		if (!key) continue;
		const g = ensureGroup(key);
		g.engines.add(hit.engineId);
		if (!g.bestHit || (hit.score ?? 0) > (g.bestHit.score ?? 0)) {
			g.bestHit = hit;
		}
		if (hit.anilistId !== undefined && g.anilistId === undefined) {
			g.anilistId = hit.anilistId;
		}
		const note = `${hit.engineId}${hit.score !== undefined ? ` (${Math.round(hit.score * 100)}%)` : ""}`;
		if (!g.evidence.includes(note)) g.evidence.push(note);
		if (hit.engineId === "saucenao" && hit.episode !== undefined && !g.evidence.includes("saucenao:episode")) {
			g.evidence.push("saucenao:episode");
		}
		if (hit.engineId.startsWith("seam:") && hit.episode !== undefined && !g.evidence.includes("external_provider")) {
			g.evidence.push("external_provider");
		}
	}

	for (const sub of subtitleMatches) {
		const subNorm = normalizeTitleKey(sub.title ?? "");
		const subKind =
			sub.kind ??
			(sub.season !== undefined || sub.episode !== undefined || sub.episodeRange !== undefined ? "tv" : undefined);
		let bestGroup: Group | undefined;
		let bestScore = 0;
		let bestHitScore = -1;
		for (const g of groups.values()) {
			const refAnilistId = g.anilistId ?? g.bestHit?.anilistId ?? g.bestSub?.anilistId;
			const refTitleId = g.titleId ?? g.bestSub?.titleId;
			const refKind = g.bestHit?.kind && g.bestHit.kind !== "unknown" ? g.bestHit.kind : g.bestSub?.kind;
			const refYear = g.bestHit?.year ?? g.bestSub?.year;
			const refTitle = g.bestHit?.title ?? g.bestSub?.title ?? "";

			if (sub.anilistId !== undefined && refAnilistId !== undefined && sub.anilistId !== refAnilistId) continue;
			if (sub.titleId !== undefined && refTitleId !== undefined && sub.titleId !== refTitleId) continue;

			let score = 0;
			if (sub.anilistId !== undefined && refAnilistId !== undefined && sub.anilistId === refAnilistId) {
				score = 1000;
			} else if (sub.titleId !== undefined && refTitleId !== undefined && sub.titleId === refTitleId) {
				score = 800;
			} else {
				if (subKind !== undefined && refKind !== undefined && subKind !== refKind) continue;
				if (sub.year !== undefined && refYear !== undefined && sub.year !== refYear) continue;
				if (subNorm && normalizeTitleKey(refTitle) === subNorm) {
					score =
						100 +
						(subKind && refKind && subKind === refKind ? 40 : 0) +
						(sub.year !== undefined && refYear !== undefined && sub.year === refYear ? 40 : 0) +
						(refKind ? 10 : 0) +
						(refYear !== undefined ? 10 : 0);
				}
			}

			if (score <= 0) continue;
			const hitScore = g.bestHit?.score ?? 0;
			if (score > bestScore || (score === bestScore && hitScore > bestHitScore)) {
				bestGroup = g;
				bestScore = score;
				bestHitScore = hitScore;
			}
		}
		const fallbackKey = sub.anilistId
			? `anilist:${sub.anilistId}`
			: sub.titleId
				? `title:${sub.titleId}`
				: subNorm
					? `${subKind ?? "unknown"}:${subNorm}:${sub.year ?? ""}`
					: "";
		if (!bestGroup && !fallbackKey) continue;
		let g = bestGroup;
		if (!g) {
			let uniqueKey = fallbackKey;
			let n = 2;
			while (groups.has(uniqueKey)) {
				uniqueKey = `${fallbackKey}#${n++}`;
			}
			g = ensureGroup(uniqueKey);
		}
		g.engines.add(sub.source);
		if (sub.anilistId !== undefined && g.anilistId === undefined) {
			g.anilistId = sub.anilistId;
		}
		if (sub.titleId !== undefined && g.titleId === undefined) {
			g.titleId = sub.titleId;
		}
		if (!g.bestSub || sub.score > g.bestSub.score) {
			g.bestSub = sub;
		}
		if (!g.evidence.includes(sub.source)) g.evidence.push(sub.source);
	}

	const rankConfidence = (c: Confidence) => (c === "confirmed" ? 3 : c === "likely" ? 2 : 1);
	const out: SceneMatchJudgment[] = [];

	for (const g of groups.values()) {
		const hit = g.bestHit;
		const sub = g.bestSub;
		const title = hit?.title ?? sub?.title ?? "Unknown";
		const kind: SceneMatchJudgment["kind"] =
			hit?.kind === "anime"
				? "anime"
				: hit?.kind === "movie"
					? "movie"
					: hit?.kind === "tv"
						? "tv"
						: sub?.kind
							? sub.kind
							: sub?.season !== undefined || sub?.episode !== undefined || sub?.episodeRange !== undefined
								? "tv"
								: "movie";

		let confidence: Confidence = hit
			? gradeHitConfidence(hit, g.engines.size)
			: sub && sub.score >= 0.85
				? "confirmed"
				: "likely";
		if (sub && sub.score >= 0.8 && g.engines.size >= 2) {
			confidence = "confirmed";
		}

		const year = hit?.year ?? sub?.year;
		const anilistId = g.anilistId ?? hit?.anilistId ?? sub?.anilistId;
		const reelixId = g.titleId ?? sub?.titleId;
		const judgment: SceneMatchJudgment = {
			title,
			kind,
			confidence,
			evidence: g.evidence,
			...(year ? { year } : {}),
			...(reelixId ? { reelixId } : {}),
			...(anilistId !== undefined ? { anilistId } : {}),
			...(hit?.anilistId && hit.episode !== undefined ? { anilistEpisode: hit.episode } : {}),
			...(hit?.episodeRange ? { episodeRange: hit.episodeRange } : {}),
			...(hit?.url ? { url: hit.url } : {}),
		};

		if (sub) {
			if (sub.season !== undefined) judgment.season = sub.season;
			if (sub.episodeRange) {
				judgment.episodeRange = sub.episodeRange;
				delete judgment.episode;
			} else if (sub.episode !== undefined) {
				judgment.episode = sub.episode;
			}
			judgment.timestampS = sub.timestampS;
			judgment.timestampSource = sub.source;
			if (sub.source === "online_subtitle") {
				judgment.subtitleNote =
					sub.note ??
					options.onlineSubtitleNote ??
					"Timing comes from an external subtitle file and may differ by a few seconds.";
			}
			if (sub.ambiguous && judgment.confidence === "confirmed") {
				judgment.confidence = "likely";
			}
		} else if (hit) {
			if (hit.episode !== undefined && !hit.anilistId) judgment.episode = hit.episode;
			if (hit.timestampS !== undefined && hit.timestampSource) {
				judgment.timestampS = hit.timestampS;
				judgment.timestampSource = hit.timestampSource;
			}
		}

		out.push(enforceProvenance(judgment));
	}

	if (vlmGuess?.title?.trim()) {
		const guessNorm = normalizeTitleKey(vlmGuess.title);
		const guessKind = vlmGuess.kind ?? "movie";
		const guessYear = vlmGuess.year && vlmGuess.year >= 1888 && vlmGuess.year <= 2100 ? vlmGuess.year : undefined;
		const matched = out.some((c) => {
			if (normalizeTitleKey(c.title) !== guessNorm) return false;
			if (c.kind !== guessKind && !(c.kind === "anime" && guessKind === "tv")) return false;
			if (guessYear !== undefined && c.year !== undefined && c.year !== guessYear) return false;
			return true;
		});
		if (!matched) {
			out.push(
				enforceProvenance({
					title: vlmGuess.title.trim(),
					...(guessYear !== undefined ? { year: guessYear } : {}),
					kind: guessKind,
					confidence: "guess",
					evidence: ["vision_model"],
				}),
			);
		}
	}

	return out
		.sort(
			(a, b) =>
				rankConfidence(b.confidence) - rankConfidence(a.confidence) ||
				(b.evidence?.length ?? 0) - (a.evidence?.length ?? 0),
		)
		.slice(0, 10);
}

type TitleFindResult = {
	resolved?: { id: string; name: string; year?: number; kind?: string };
	candidates?: { id: string; name: string; year?: number; kind?: string }[];
};

/**
 * Aligns a candidate against Reelix's library/TMDB using ONLY read-only operations.
 * When `options.externalSearch` is false, NEVER calls `title.find`, `title.season`,
 * or `anime.resolve` — only consults offline `anime-mappings.json` and local DB.
 * NEVER calls `anime.map` (write operation).
 */
export async function alignCandidateWithReelix(
	ctx: PluginContext,
	rootDir: string,
	candidate: SceneMatchJudgment,
	options: { externalSearch: boolean; deadlineAt?: number; signal?: AbortSignal },
): Promise<SceneMatchJudgment> {
	const out: SceneMatchJudgment = { ...candidate };

	// Offline AniList -> TMDB cache (always safe when external_search is false).
	if (out.anilistId && !out.reelixId) {
		const mapped = lookupAniListMapping(rootDir, out.anilistId);
		if (mapped) {
			const placed = mapAniListEpisode(mapped, out.anilistEpisode ?? out.episode);
			out.reelixId = placed.reelixId;
			if (placed.season !== undefined) out.season = placed.season;
			if (placed.episode !== undefined) out.episode = placed.episode;
			out.evidence = out.evidence?.includes("anime_mapping")
				? out.evidence
				: [...(out.evidence ?? []), "anime_mapping"];
		}
	}

	const timeoutOpt = () => {
		const timeoutMs = remainingTimeoutMs(options.deadlineAt, options.signal);
		return timeoutMs !== undefined ? { timeoutMs } : undefined;
	};

	try {
		if (options.externalSearch && !out.reelixId) {
			const kind = out.kind === "movie" ? "movie" : "tv";
			const found = await ctx.reelix.run<TitleFindResult>(
				"title.find",
				{
					query: out.title,
					kind,
					...(out.year ? { year: out.year } : {}),
				},
				timeoutOpt(),
			);
			// ONLY assign reelixId from `resolved.id`; never guess from `candidates[0]`.
			if (found?.resolved?.id) {
				out.reelixId = found.resolved.id;
			}
		}

		if (out.reelixId) {
			const local = await raceWithAbort(ctx.reelix.read.title(out.reelixId), options.signal, options.deadlineAt);
			out.inLibrary = local?.inLibrary === true;
		}

		// Do NOT call `anime.resolve` on unmapped AniList episodes; only on established absolute numbering.
		if (
			options.externalSearch &&
			out.kind === "anime" &&
			out.reelixId?.startsWith("tv:") &&
			out.season === undefined &&
			out.anilistId === undefined &&
			out.anilistEpisode === undefined &&
			out.episode !== undefined &&
			out.episode > 0
		) {
			try {
				const resolved = await ctx.reelix.run<{ season: number; episode: number }>(
					"anime.resolve",
					{
						title_id: out.reelixId,
						episode: out.episode,
					},
					timeoutOpt(),
				);
				if (resolved && Number.isInteger(resolved.season) && Number.isInteger(resolved.episode)) {
					out.season = resolved.season;
					out.episode = resolved.episode;
					out.evidence = out.evidence?.includes("anime_resolve")
						? out.evidence
						: [...(out.evidence ?? []), "anime_resolve"];
				}
			} catch (err) {
				if (isAbortOrTimeout(err, options.signal)) throw err;
				/* keep unresolved episode honestly without fabricating a TMDB season */
			}
		}

		if (options.externalSearch && out.reelixId?.startsWith("tv:") && out.season !== undefined && out.season >= 0) {
			try {
				await ctx.reelix.run("title.season", { id: out.reelixId, season: out.season }, timeoutOpt());
			} catch (err) {
				if (isAbortOrTimeout(err, options.signal)) throw err;
				/* ignore missing season details */
			}
		}
	} catch (err) {
		if (isAbortOrTimeout(err, options.signal)) throw err;
		/* title lookup failures must not break identification */
	}

	return enforceProvenance(out);
}

type CoreSubtitleMatch = {
	source: "local" | "online";
	file: string;
	episodes: { season: number; episode: number }[];
	season?: number;
	episode?: number;
	timestampS: number;
	score: number;
	snippet?: string;
};

type CoreSubtitleMatchOutput = {
	title: string;
	season?: number;
	matches: CoreSubtitleMatch[];
	ambiguous: boolean;
	partial: boolean;
	truncated: boolean;
	skippedFiles: { file: string; reason: string }[];
	searchedLocalFiles: number;
	downloadedPacks: number;
	note?: string;
};

export async function matchSubtitlesForCandidate(
	ctx: PluginContext,
	candidate: SceneMatchJudgment | undefined,
	lines: string[],
	settings: SceneFinderConfig,
	runState: RunState,
	options: { deadlineAt?: number; signal?: AbortSignal } = {},
): Promise<SubtitleMatchResponse | undefined> {
	if (!candidate?.reelixId) return undefined;
	const cleaned = lines
		.map((l) => l.trim().slice(0, 200))
		.filter((l) => l.length >= 2)
		.slice(0, 6);
	if (cleaned.length === 0) return undefined;

	const remainingPacks = Math.max(0, settings.online_subtitle_max_packs - runState.onlineSubtitlePacksUsed);
	const allowOnline = settings.external_search && settings.online_subtitle_lookup && remainingPacks > 0;
	const requestedPacks = allowOnline ? Math.min(3, Math.max(1, remainingPacks)) : 0;
	// Reserve synchronously BEFORE await so concurrent calls cannot overspend online_subtitle_max_packs.
	if (requestedPacks > 0) {
		runState.onlineSubtitlePacksUsed += requestedPacks;
	}

	let actualDownloaded = 0;
	try {
		const timeoutMs = remainingTimeoutMs(options.deadlineAt, options.signal);
		const res = await ctx.reelix.run<CoreSubtitleMatchOutput>(
			"subtitle.match_lines",
			{
				title_id: candidate.reelixId,
				lines: cleaned,
				...(candidate.season !== undefined ? { season: candidate.season } : {}),
				allow_online: allowOnline,
				...(allowOnline ? { max_online_packs: requestedPacks } : {}),
			},
			timeoutMs !== undefined ? { timeoutMs } : undefined,
		);

		actualDownloaded = Math.max(0, res?.downloadedPacks ?? 0);

		const warnings: string[] = [];
		if (res?.truncated) warnings.push(ctx.t("warnings.subtitle_truncated"));
		else if (res?.partial) warnings.push(ctx.t("warnings.subtitle_partial"));
		if (res?.ambiguous) warnings.push(ctx.t("warnings.subtitle_ambiguous"));

		const onlineNote = ctx.t("grounding.online_subtitle_note");
		const matches: SubtitleMatchItem[] = (res?.matches ?? []).map((m) => {
			const eps = Array.isArray(m.episodes) ? m.episodes : [];
			const epNums = [...new Set(eps.map((e) => e.episode).filter((n) => Number.isInteger(n)))];
			const hasMergedRange = epNums.length > 1;
			const minEp = epNums.length > 0 ? Math.min(...epNums) : undefined;
			const maxEp = epNums.length > 0 ? Math.max(...epNums) : undefined;
			const source = m.source === "online" ? ("online_subtitle" as const) : ("local_subtitle" as const);
			const season = m.season ?? eps[0]?.season;
			const episode = hasMergedRange ? undefined : (m.episode ?? minEp);

			return {
				titleId: candidate.reelixId,
				title: candidate.title || res.title,
				kind: candidate.kind,
				...(candidate.year !== undefined ? { year: candidate.year } : {}),
				...(candidate.anilistId !== undefined ? { anilistId: candidate.anilistId } : {}),
				...(season !== undefined ? { season } : {}),
				...(episode !== undefined ? { episode } : {}),
				...(hasMergedRange && minEp !== undefined && maxEp !== undefined
					? { episodeRange: [minEp, maxEp] as [number, number] }
					: {}),
				timestampS: m.timestampS,
				source,
				score: m.score,
				...(res.ambiguous ? { ambiguous: true } : {}),
				...(m.snippet ? { matchedText: m.snippet } : {}),
				...(m.file ? { fileName: m.file } : {}),
				...(source === "online_subtitle" ? { note: onlineNote } : {}),
			};
		});

		return {
			matches,
			ambiguous: Boolean(res?.ambiguous),
			partial: Boolean(res?.partial),
			truncated: Boolean(res?.truncated),
			skippedFiles: Array.isArray(res?.skippedFiles) ? res.skippedFiles : [],
			searchedLocalFiles: res?.searchedLocalFiles ?? 0,
			downloadedPacks: actualDownloaded,
			warnings,
			...(res?.note ? { note: res.note } : {}),
		};
	} catch (error) {
		if (isAbortOrTimeout(error, options.signal)) throw error;
		return {
			matches: [],
			ambiguous: false,
			partial: false,
			truncated: false,
			skippedFiles: [],
			searchedLocalFiles: 0,
			downloadedPacks: 0,
			warnings: [ctx.t("warnings.subtitle_failed", { error: errorText(error) })],
		};
	} finally {
		if (requestedPacks > 0) {
			runState.onlineSubtitlePacksUsed = Math.max(0, runState.onlineSubtitlePacksUsed + actualDownloaded - requestedPacks);
		}
	}
}
