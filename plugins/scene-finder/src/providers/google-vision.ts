import type { PluginContext } from "@reelix/plugin";
import type { EngineHit } from "../types.ts";
import { type ProviderCallResult, decodeJson, errorText, isNetworkError, normalizeBaseUrl, parseYearFromText } from "./common.ts";

type VisionResponse = {
	responses?: {
		error?: { message?: string };
		webDetection?: {
			bestGuessLabels?: { label?: string }[];
			webEntities?: { description?: string; score?: number }[];
			pagesWithMatchingImages?: { url?: string; pageTitle?: string }[];
		};
	}[];
};

function stripHtmlTags(text: string): string {
	return text.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

export async function searchGoogleVision(
	ctx: PluginContext,
	baseUrl: string,
	bytes: Uint8Array,
	options: { apiKey?: string; signal?: AbortSignal },
): Promise<ProviderCallResult> {
	if (!options.apiKey) {
		return { status: "needs_auth", hits: [], message: "Google Cloud Vision API key is not configured." };
	}

	const base = normalizeBaseUrl(baseUrl);
	const payload = JSON.stringify({
		requests: [
			{
				image: {
					content: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
				},
				features: [{ type: "WEB_DETECTION", maxResults: 10 }],
			},
		],
	});

	let res;
	try {
		res = await ctx.http.fetch(`${base}/v1/images:annotate`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-goog-api-key": options.apiKey,
			},
			body: payload,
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
		return { status: "unavailable", hits: [], message: "Google Vision redirect refused." };
	}
	if (res.status === 429) {
		return { status: "rate_limited", hits: [], message: "Google Vision rate limited (HTTP 429)." };
	}
	if (res.status === 401 || res.status === 403) {
		return { status: "needs_auth", hits: [], message: `Google Vision refused credentials (HTTP ${res.status}).` };
	}
	if (!res.ok) {
		return { status: "unavailable", hits: [], message: `Google Vision answered HTTP ${res.status}.` };
	}

	const data = decodeJson<VisionResponse>(res.bytes);
	const first = data?.responses?.[0];
	if (!first) {
		return { status: "unavailable", hits: [], message: "Google Vision returned invalid JSON." };
	}
	if (first.error?.message) {
		return { status: "unavailable", hits: [], message: first.error.message };
	}

	const wd = first.webDetection;
	const hits: EngineHit[] = [];

	for (const label of wd?.bestGuessLabels ?? []) {
		const text = label.label?.trim();
		if (!text) continue;
		hits.push({
			engineId: "google_vision",
			title: text,
			kind: "unknown",
			year: parseYearFromText(text),
			score: 0.75,
			modelVersion: "WEB_DETECTION",
		});
	}

	for (const entity of wd?.webEntities ?? []) {
		const desc = entity.description?.trim();
		if (!desc) continue;
		hits.push({
			engineId: "google_vision",
			title: desc,
			kind: "unknown",
			year: parseYearFromText(desc),
			...(typeof entity.score === "number" ? { score: Math.min(1, Math.round(entity.score * 1000) / 1000) } : {}),
			modelVersion: "WEB_DETECTION",
		});
		if (hits.length >= 6) break;
	}

	for (const page of wd?.pagesWithMatchingImages ?? []) {
		const title = page.pageTitle ? stripHtmlTags(page.pageTitle) : undefined;
		if (!title) continue;
		hits.push({
			engineId: "google_vision",
			title: title.slice(0, 200),
			kind: "unknown",
			year: parseYearFromText(title),
			...(page.url && /^https?:\/\//i.test(page.url) ? { url: page.url } : {}),
			modelVersion: "WEB_DETECTION",
		});
		if (hits.length >= 10) break;
	}

	return {
		status: "ok",
		hits,
		modelVersion: "WEB_DETECTION",
	};
}
