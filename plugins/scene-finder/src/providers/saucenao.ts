import type { PluginContext } from "@reelix/plugin";
import type { EngineHit } from "../types.ts";
import { type ProviderCallResult, buildMultipart, decodeJson, errorText, isNetworkError, normalizeBaseUrl, parseYearFromText } from "./common.ts";

type SauceNaoResult = {
	header?: { similarity?: string; index_id?: number };
	data?: {
		source?: string;
		title?: string;
		anidb_aid?: number;
		part?: string;
		year?: string | number;
		est_time?: string;
		ext_urls?: string[];
	};
};

type SauceNaoResponse = {
	header?: { status?: number; message?: string; short_remaining?: number; long_remaining?: number };
	results?: SauceNaoResult[];
};

function parseEstTimeSeconds(est: string | undefined): number | undefined {
	if (!est) return undefined;
	const parts = est.trim().split(":").map((p) => Number(p));
	if (parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
	if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
	if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
	return undefined;
}

export async function searchSauceNao(
	ctx: PluginContext,
	baseUrl: string,
	bytes: Uint8Array,
	options: { apiKey?: string; db?: number; signal?: AbortSignal },
): Promise<ProviderCallResult> {
	if (!options.apiKey) {
		return { status: "needs_auth", hits: [], message: "SauceNAO API key is not configured." };
	}

	const base = normalizeBaseUrl(baseUrl);
	const db = options.db ?? 999;
	const form = buildMultipart(
		{
			output_type: "2",
			api_key: options.apiKey,
			db: String(db),
			numres: "8",
		},
		{ name: "file", filename: "scene.jpg", type: "image/jpeg", bytes },
	);

	let res;
	try {
		res = await ctx.http.fetch(`${base}/search.php`, {
			method: "POST",
			headers: { "content-type": form.type },
			body: form.body,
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
		return { status: "unavailable", hits: [], message: "SauceNAO redirect refused." };
	}
	if (res.status === 429) {
		return { status: "rate_limited", hits: [], message: "SauceNAO rate limited (HTTP 429)." };
	}
	if (res.status === 401 || res.status === 403) {
		return { status: "needs_auth", hits: [], message: `SauceNAO refused credentials (HTTP ${res.status}).` };
	}
	if (!res.ok) {
		return { status: "unavailable", hits: [], message: `SauceNAO answered HTTP ${res.status}.` };
	}

	const data = decodeJson<SauceNaoResponse>(res.bytes);
	if (!data) {
		return { status: "unavailable", hits: [], message: "SauceNAO returned invalid JSON." };
	}
	if (data.header?.status === -1) {
		return { status: "needs_auth", hits: [], message: data.header.message || "SauceNAO rejected API key." };
	}
	if (data.header?.status === -2 || data.header?.long_remaining === 0) {
		return { status: "rate_limited", hits: [], message: data.header.message || "SauceNAO rate limit reached." };
	}

	const hits: EngineHit[] = [];
	for (const item of data.results ?? []) {
		const indexId = item.header?.index_id;
		const title = item.data?.source?.trim() || item.data?.title?.trim();
		if (!title) continue;
		const scoreRaw = Number(item.header?.similarity);
		const score = Number.isFinite(scoreRaw) ? Math.round((scoreRaw / 100) * 1000) / 1000 : undefined;
		const kind: EngineHit["kind"] =
			indexId === 21 || indexId === 22
				? "anime"
				: indexId === 23
					? "movie"
					: indexId === 24
						? "tv"
						: "unknown";
		const year =
			typeof item.data?.year === "number"
				? item.data.year
				: typeof item.data?.year === "string"
					? Number(item.data.year) || parseYearFromText(item.data.year)
					: undefined;
		const partNum = item.data?.part ? Number(item.data.part) : NaN;
		const estTimeS = parseEstTimeSeconds(item.data?.est_time);
		const url = item.data?.ext_urls?.[0];

		hits.push({
			engineId: "saucenao",
			title,
			kind,
			...(year ? { year } : {}),
			...(item.data?.anidb_aid ? { anidbId: item.data.anidb_aid } : {}),
			...(Number.isInteger(partNum) && partNum > 0 ? { episode: partNum } : {}),
			...(estTimeS !== undefined ? { timestampS: estTimeS, timestampSource: "external_provider" as const } : {}),
			...(score !== undefined ? { score } : {}),
			...(url && /^https?:\/\//i.test(url) ? { url } : {}),
			modelVersion: `db:${db}`,
		});
		if (hits.length >= 8) break;
	}

	return { status: "ok", hits, modelVersion: `db:${db}` };
}
