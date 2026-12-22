import type { PluginContext } from "@reelix/plugin";
import type { EngineHit } from "../types.ts";
import { type ProviderCallResult, decodeJson, errorText, isNetworkError, normalizeBaseUrl, parseRetryAfterMs } from "./common.ts";

type TraceMoeAnilist = {
	id?: number;
	title?: { native?: string; romaji?: string; english?: string };
	seasonYear?: number;
	format?: string;
	isAdult?: boolean;
};

type TraceMoeResultItem = {
	anilist?: number | TraceMoeAnilist;
	filename?: string;
	episode?: number | null;
	episode_start?: number | null;
	episode_end?: number | null;
	from?: number;
	to?: number;
	similarity?: number;
	image?: string;
	video?: string;
};

type TraceMoeResponse = {
	error?: string;
	result?: TraceMoeResultItem[];
};

export async function searchTraceMoe(
	ctx: PluginContext,
	baseUrl: string,
	bytes: Uint8Array,
	options: { apiKey?: string; cutBorders?: 1 | 2; signal?: AbortSignal },
): Promise<ProviderCallResult> {
	const base = normalizeBaseUrl(baseUrl);
	const cutBorders = options.cutBorders ?? 1;
	const query = cutBorders === 2 ? "anilistInfo&cutBorders=2" : "anilistInfo&cutBorders";
	const url = `${base}/search?${query}`;
	const headers: Record<string, string> = { "content-type": "image/jpeg" };
	if (options.apiKey) headers["x-trace-key"] = options.apiKey;

	let res;
	try {
		res = await ctx.http.fetch(url, {
			method: "POST",
			headers,
			body: bytes,
			confidential: true,
			redirect: "manual",
			timeoutMs: 25_000,
			maxBytes: 4 * 1024 * 1024,
			signal: options.signal ? AbortSignal.any([options.signal, ctx.signal]) : ctx.signal,
		});
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason;
		if (ctx.signal.aborted) throw ctx.signal.reason;
		if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
		if (isNetworkError(error)) return { status: "unavailable", hits: [], message: errorText(error) };
		throw error;
	}

	if (res.status >= 300 && res.status < 400) {
		return { status: "unavailable", hits: [], message: "trace.moe redirect refused." };
	}
	if (res.status === 402) {
		return {
			status: "quota_exceeded",
			hits: [],
			message: "trace.moe rolling 24h quota reached (HTTP 402).",
			cooldownMs: parseRetryAfterMs(res.headers, 15 * 60_000),
		};
	}
	if (res.status === 429) {
		return {
			status: "rate_limited",
			hits: [],
			message: "trace.moe rate limited (HTTP 429).",
			cooldownMs: parseRetryAfterMs(res.headers, 60_000),
		};
	}
	if (res.status === 401 || res.status === 403) {
		return { status: "needs_auth", hits: [], message: `trace.moe refused credentials (HTTP ${res.status}).` };
	}
	if (!res.ok) {
		return { status: "unavailable", hits: [], message: `trace.moe answered HTTP ${res.status}.` };
	}

	const data = decodeJson<TraceMoeResponse>(res.bytes);
	if (!data || !Array.isArray(data.result)) {
		return { status: "unavailable", hits: [], message: data?.error || "trace.moe returned invalid JSON." };
	}

	const hits: EngineHit[] = [];
	const previewUrls: { hitIndex: number; imageUrl: string }[] = [];

	for (const item of data.result.slice(0, 8)) {
		const anilistObj = typeof item.anilist === "object" && item.anilist !== null ? item.anilist : undefined;
		const anilistId = typeof item.anilist === "number" ? item.anilist : anilistObj?.id;
		const title =
			anilistObj?.title?.english ||
			anilistObj?.title?.romaji ||
			anilistObj?.title?.native ||
			item.filename ||
			"Unknown anime";
		const originalTitle = anilistObj?.title?.native || anilistObj?.title?.romaji;
		const ep = typeof item.episode === "number" && Number.isInteger(item.episode) ? item.episode : undefined;
		const epStart = typeof item.episode_start === "number" && Number.isInteger(item.episode_start) ? item.episode_start : undefined;
		const epEnd = typeof item.episode_end === "number" && Number.isInteger(item.episode_end) ? item.episode_end : undefined;
		const episodeRange: [number, number] | undefined =
			epStart !== undefined && epEnd !== undefined && epEnd >= epStart ? [epStart, epEnd] : undefined;

		const hitIndex = hits.length;
		const hit: EngineHit = {
			engineId: "trace_moe",
			title,
			kind: "anime",
			...(originalTitle && originalTitle !== title ? { originalTitle } : {}),
			...(anilistObj?.seasonYear ? { year: anilistObj.seasonYear } : {}),
			...(anilistId ? { anilistId } : {}),
			...(ep !== undefined ? { episode: ep } : {}),
			...(episodeRange ? { episodeRange } : {}),
			...(typeof item.from === "number" && Number.isFinite(item.from) && item.from >= 0
				? { timestampS: Math.round(item.from * 10) / 10, timestampSource: "trace_moe" as const }
				: {}),
			...(typeof item.similarity === "number" ? { score: item.similarity } : {}),
			...(item.image ? { previewSource: "trace_moe" as const } : {}),
		};
		hits.push(hit);

		if (typeof item.image === "string" && /^https?:\/\//i.test(item.image)) {
			previewUrls.push({ hitIndex, imageUrl: item.image });
		}
	}

	return {
		status: "ok",
		hits,
		modelVersion: `cutBorders:${cutBorders}`,
		previewUrls,
	};
}

export async function checkTraceMoe(
	ctx: PluginContext,
	baseUrl: string,
	apiKey?: string,
	signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; quotaUsed?: number; quota?: number; concurrency?: number; message?: string }> {
	const base = normalizeBaseUrl(baseUrl);
	const headers: Record<string, string> = {};
	if (apiKey) headers["x-trace-key"] = apiKey;

	try {
		const res = await ctx.http.fetch(`${base}/me`, {
			method: "GET",
			headers,
			redirect: "manual",
			timeoutMs: 10_000,
			maxBytes: 256 * 1024,
			signal: signal ? AbortSignal.any([signal, ctx.signal]) : ctx.signal,
		});
		if (!res.ok) return { ok: false, status: res.status, message: `HTTP ${res.status}` };
		const body = decodeJson<{ quotaUsed?: number; quota?: number; concurrency?: number }>(res.bytes);
		return {
			ok: true,
			status: res.status,
			quotaUsed: body?.quotaUsed,
			quota: body?.quota,
			concurrency: body?.concurrency,
		};
	} catch (error) {
		if (signal?.aborted) throw signal.reason;
		if (ctx.signal.aborted) throw ctx.signal.reason;
		if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
		return { ok: false, status: 0, message: errorText(error) };
	}
}
