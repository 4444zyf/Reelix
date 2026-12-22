import type { PluginContext } from "@reelix/plugin";
import type { EngineHit } from "../types.ts";
import { type ProviderCallResult, buildMultipart, decodeJson, errorText, isNetworkError, normalizeBaseUrl, parseYearFromText } from "./common.ts";

export const SERPAPI_MAX_BYTES = 480 * 1024;

type SerpApiUploadResponse = {
	image_id?: string;
	error?: string;
};

type SerpApiLensResponse = {
	error?: string;
	knowledge_graph?: { title?: string; subtitle?: string; link?: string }[];
	visual_matches?: { title?: string; source?: string; link?: string }[];
};

function isJpegBytes(bytes: Uint8Array): boolean {
	return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export async function searchSerpApiLens(
	ctx: PluginContext,
	baseUrl: string,
	bytes: Uint8Array,
	options: {
		apiKey?: string;
		signal?: AbortSignal;
		ensureMaxBytes?: (current: Uint8Array, maxBytes: number) => Promise<Uint8Array | undefined>;
	},
): Promise<ProviderCallResult> {
	if (!options.apiKey) {
		return { status: "needs_auth", hits: [], message: "SerpApi API key is not configured." };
	}

	let uploadBytes: Uint8Array | undefined = bytes;
	if ((!isJpegBytes(uploadBytes) || uploadBytes.byteLength > SERPAPI_MAX_BYTES) && options.ensureMaxBytes) {
		uploadBytes = await options.ensureMaxBytes(uploadBytes, SERPAPI_MAX_BYTES);
	}
	if (!uploadBytes || !isJpegBytes(uploadBytes) || uploadBytes.byteLength > SERPAPI_MAX_BYTES) {
		return {
			status: "unavailable",
			hits: [],
			message: `Image could not be normalized to a JPEG <= ${SERPAPI_MAX_BYTES} bytes for SerpApi.`,
		};
	}

	const base = normalizeBaseUrl(baseUrl);
	const signal = options.signal ? AbortSignal.any([options.signal, ctx.signal]) : ctx.signal;

	// Step 1: upload bounded JPEG to obtain short-lived `image_id` (no public URL host needed).
	const form = buildMultipart(
		{ api_key: options.apiKey },
		{ name: "file", filename: "scene.jpg", type: "image/jpeg", bytes: uploadBytes },
	);

	let uploadRes;
	try {
		uploadRes = await ctx.http.fetch(`${base}/image`, {
			method: "POST",
			headers: { "content-type": form.type },
			body: form.body,
			confidential: true,
			redirect: "manual",
			timeoutMs: 25_000,
			maxBytes: 512 * 1024,
			signal,
		});
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason;
		if (ctx.signal.aborted) throw ctx.signal.reason;
		if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
		if (isNetworkError(error)) return { status: "unavailable", hits: [], message: errorText(error) };
		throw error;
	}

	if (uploadRes.status >= 300 && uploadRes.status < 400) {
		return { status: "unavailable", hits: [], message: "SerpApi upload redirect refused." };
	}
	if (uploadRes.status === 429) {
		return { status: "rate_limited", hits: [], message: "SerpApi rate limited on upload (HTTP 429)." };
	}
	if (uploadRes.status === 401 || uploadRes.status === 403) {
		return { status: "needs_auth", hits: [], message: `SerpApi refused credentials (HTTP ${uploadRes.status}).` };
	}
	if (!uploadRes.ok) {
		return { status: "unavailable", hits: [], message: `SerpApi upload answered HTTP ${uploadRes.status}.` };
	}

	const uploaded = decodeJson<SerpApiUploadResponse>(uploadRes.bytes);
	if (!uploaded?.image_id) {
		return { status: "unavailable", hits: [], message: uploaded?.error || "SerpApi upload returned no image_id." };
	}

	// Step 2: query `google_lens` using the returned `image_id`.
	const params = new URLSearchParams({
		engine: "google_lens",
		image_id: uploaded.image_id,
		api_key: options.apiKey,
	});

	let searchRes;
	try {
		searchRes = await ctx.http.fetch(`${base}/search.json?${params.toString()}`, {
			method: "GET",
			confidential: true,
			redirect: "manual",
			timeoutMs: 25_000,
			maxBytes: 4 * 1024 * 1024,
			signal,
		});
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason;
		if (ctx.signal.aborted) throw ctx.signal.reason;
		if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
		if (isNetworkError(error)) return { status: "unavailable", hits: [], message: errorText(error) };
		throw error;
	}

	if (searchRes.status >= 300 && searchRes.status < 400) {
		return { status: "unavailable", hits: [], message: "SerpApi search redirect refused." };
	}
	if (searchRes.status === 429) {
		return { status: "rate_limited", hits: [], message: "SerpApi rate limited on search (HTTP 429)." };
	}
	if (searchRes.status === 401 || searchRes.status === 403) {
		return { status: "needs_auth", hits: [], message: `SerpApi refused credentials (HTTP ${searchRes.status}).` };
	}
	if (!searchRes.ok) {
		return { status: "unavailable", hits: [], message: `SerpApi search answered HTTP ${searchRes.status}.` };
	}

	const data = decodeJson<SerpApiLensResponse>(searchRes.bytes);
	if (!data || data.error) {
		return { status: "unavailable", hits: [], message: data?.error || "SerpApi returned invalid JSON." };
	}

	const hits: EngineHit[] = [];
	for (const kg of data.knowledge_graph ?? []) {
		if (!kg.title?.trim()) continue;
		hits.push({
			engineId: "serpapi_lens",
			title: kg.title.trim(),
			kind: "unknown",
			year: parseYearFromText(`${kg.title} ${kg.subtitle ?? ""}`),
			score: 0.85,
			...(kg.link && /^https?:\/\//i.test(kg.link) ? { url: kg.link } : {}),
			modelVersion: "google_lens",
		});
	}

	for (const match of data.visual_matches ?? []) {
		if (!match.title?.trim()) continue;
		hits.push({
			engineId: "serpapi_lens",
			title: match.title.trim().slice(0, 200),
			kind: "unknown",
			year: parseYearFromText(match.title),
			...(match.source ? { excerpt: match.source.slice(0, 120) } : {}),
			...(match.link && /^https?:\/\//i.test(match.link) ? { url: match.link } : {}),
			modelVersion: "google_lens",
		});
		if (hits.length >= 10) break;
	}

	return {
		status: "ok",
		hits,
		modelVersion: "google_lens",
	};
}
