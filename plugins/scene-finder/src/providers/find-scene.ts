import type { PluginContext } from "@reelix/plugin";
import type { EngineHit } from "../types.ts";
import { type ProviderCallResult, decodeJson, errorText, isNetworkError, normalizeBaseUrl, parseYearFromText } from "./common.ts";

type FindSceneItem = {
	title?: string;
	name?: string;
	year?: number;
	season?: number;
	episode?: number;
	timestamp?: number;
	timestamp_s?: number;
	start?: number;
	score?: number;
	line?: string;
	text?: string;
	url?: string;
};

type FindSceneResponse = {
	error?: string;
	results?: FindSceneItem[];
};

/**
 * Queries find-scene.com using JSON `_token`.
 * Strictly ONE request — non-idempotent paid calls are NEVER retried automatically.
 */
export async function searchFindScene(
	ctx: PluginContext,
	baseUrl: string,
	queryText: string,
	options: { apiKey?: string; signal?: AbortSignal },
): Promise<ProviderCallResult> {
	if (!options.apiKey) {
		return { status: "needs_auth", hits: [], message: "find-scene API key is not configured." };
	}
	const trimmed = queryText.trim();
	if (!trimmed) {
		return { status: "skipped", hits: [], message: "No quote or scene text provided for find-scene." };
	}

	const base = normalizeBaseUrl(baseUrl);
	let res;
	try {
		res = await ctx.http.fetch(`${base}/search`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				_token: options.apiKey,
				query: trimmed.slice(0, 500),
			}),
			confidential: true,
			redirect: "manual",
			timeoutMs: 25_000,
			maxBytes: 2 * 1024 * 1024,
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
		return { status: "unavailable", hits: [], message: "find-scene redirect refused." };
	}
	if (res.status === 402) {
		return { status: "quota_exceeded", hits: [], message: "find-scene credits exhausted (HTTP 402)." };
	}
	if (res.status === 429) {
		return { status: "rate_limited", hits: [], message: "find-scene rate limited (HTTP 429)." };
	}
	if (res.status === 401 || res.status === 403) {
		return { status: "needs_auth", hits: [], message: `find-scene refused credentials (HTTP ${res.status}).` };
	}
	if (!res.ok) {
		return { status: "unavailable", hits: [], message: `find-scene answered HTTP ${res.status} (not retried).` };
	}

	const data = decodeJson<FindSceneResponse>(res.bytes);
	if (!data || !Array.isArray(data.results)) {
		return { status: "unavailable", hits: [], message: data?.error || "find-scene returned invalid JSON." };
	}

	const hits: EngineHit[] = [];
	for (const item of data.results.slice(0, 8)) {
		const title = (item.title || item.name)?.trim();
		if (!title) continue;
		const ts = item.timestamp_s ?? item.timestamp ?? item.start;
		hits.push({
			engineId: "find_scene",
			title,
			kind: item.episode !== undefined ? "tv" : "movie",
			year: item.year ?? parseYearFromText(title),
			...(typeof item.episode === "number" && Number.isInteger(item.episode) ? { episode: item.episode } : {}),
			...(typeof ts === "number" && Number.isFinite(ts) && ts >= 0
				? { timestampS: Math.round(ts * 10) / 10, timestampSource: "find_scene" as const }
				: {}),
			...(typeof item.score === "number" ? { score: item.score } : {}),
			...(item.line || item.text ? { excerpt: (item.line || item.text)!.slice(0, 300) } : {}),
			...(item.url && /^https?:\/\//i.test(item.url) ? { url: item.url } : {}),
			modelVersion: "v1",
		});
	}

	return {
		status: "ok",
		hits,
		modelVersion: "v1",
	};
}
