import type { PluginContext } from "@reelix/plugin";
import type { EngineHit } from "../types.ts";
import { type ProviderCallResult, buildMultipart, decodeJson, errorText, isNetworkError, normalizeBaseUrl, parseRetryAfterMs } from "./common.ts";

type AnimeTraceModel = {
	id?: string;
	name?: string;
	model?: string;
	enabled?: boolean;
};

type ModelListCacheEntry = {
	model: string;
	expiresAt: number;
};

const MODEL_CACHE_TTL_MS = 30 * 60_000;
const modelCache = new Map<string, ModelListCacheEntry>();
const cooldownUntilByBase = new Map<string, number>();

export function clearAnimeTraceModelCache(): void {
	modelCache.clear();
	cooldownUntilByBase.clear();
}

export function getAnimeTraceCooldownRemainingMs(baseUrl: string): number {
	const base = normalizeBaseUrl(baseUrl);
	const until = cooldownUntilByBase.get(base) ?? 0;
	return Math.max(0, until - Date.now());
}

function pickEnabledModel(raw: unknown): string | undefined {
	const list = Array.isArray(raw)
		? raw
		: raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)
			? (raw as { data: unknown[] }).data
			: raw && typeof raw === "object" && Array.isArray((raw as { models?: unknown }).models)
				? (raw as { models: unknown[] }).models
				: [];

	for (const entry of list) {
		if (!entry || typeof entry !== "object") continue;
		const item = entry as AnimeTraceModel;
		if (item.enabled !== true) continue;
		const name = item.model || item.id || item.name;
		if (typeof name === "string" && name.trim()) return name.trim();
	}
	return undefined;
}

export async function resolveAnimeTraceModel(
	ctx: PluginContext,
	baseUrl: string,
	signal?: AbortSignal,
): Promise<{ model?: string; status: "ok" | "rate_limited" | "unavailable"; cooldownMs?: number; message?: string }> {
	const base = normalizeBaseUrl(baseUrl);
	const remaining = getAnimeTraceCooldownRemainingMs(base);
	if (remaining > 0) {
		return {
			status: "rate_limited",
			cooldownMs: remaining,
			message: ctx.t("warnings.engine_cooldown", { engine: "AnimeTrace", seconds: Math.ceil(remaining / 1000) }),
		};
	}
	const cached = modelCache.get(base);
	if (cached && cached.expiresAt > Date.now()) {
		return { model: cached.model, status: "ok" };
	}

	let res;
	try {
		res = await ctx.http.fetch(`${base}/v1/model/list`, {
			method: "GET",
			redirect: "manual",
			timeoutMs: 12_000,
			maxBytes: 512 * 1024,
			signal: signal ? AbortSignal.any([signal, ctx.signal]) : ctx.signal,
		});
	} catch (error) {
		if (signal?.aborted) throw signal.reason;
		if (ctx.signal.aborted) throw ctx.signal.reason;
		if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
		if (isNetworkError(error)) return { status: "unavailable", message: errorText(error) };
		throw error;
	}

	if (res.status === 429) {
		const cooldownMs = parseRetryAfterMs(res.headers, 60_000);
		cooldownUntilByBase.set(base, Date.now() + cooldownMs);
		return { status: "rate_limited", cooldownMs, message: ctx.t("providers.animetrace_models_rate_limited") };
	}
	if (!res.ok) return { status: "unavailable", message: ctx.t("providers.animetrace_models_http", { status: res.status }) };

	const data = decodeJson<unknown>(res.bytes);
	const model = pickEnabledModel(data);
	if (!model) {
		return { status: "unavailable", message: ctx.t("providers.animetrace_no_models") };
	}
	modelCache.set(base, { model, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
	return { model, status: "ok" };
}

type AnimeTraceCharacter = {
	name?: string;
	work?: string;
};

type AnimeTraceItem = {
	character?: AnimeTraceCharacter[];
};

type AnimeTraceResponse = {
	code?: number;
	message?: string;
	data?: AnimeTraceItem[];
};

export async function searchAnimeTrace(
	ctx: PluginContext,
	baseUrl: string,
	bytes: Uint8Array,
	options: { signal?: AbortSignal; model?: string } = {},
): Promise<ProviderCallResult> {
	const base = normalizeBaseUrl(baseUrl);
	const remaining = getAnimeTraceCooldownRemainingMs(base);
	if (remaining > 0) {
		return {
			status: "rate_limited",
			hits: [],
			cooldownMs: remaining,
			message: ctx.t("warnings.engine_cooldown", { engine: "AnimeTrace", seconds: Math.ceil(remaining / 1000) }),
		};
	}

	let model = options.model?.trim();
	if (!model) {
		const selected = await resolveAnimeTraceModel(ctx, base, options.signal);
		if (selected.status !== "ok" || !selected.model) {
			return { status: selected.status, hits: [], cooldownMs: selected.cooldownMs, message: selected.message };
		}
		model = selected.model;
	}

	const form = buildMultipart(
		{ model, ai_detect: "0" },
		{ name: "file", filename: "scene.jpg", type: "image/jpeg", bytes },
	);

	let res;
	try {
		res = await ctx.http.fetch(`${base}/v1/search`, {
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
		return { status: "unavailable", hits: [], message: ctx.t("providers.animetrace_redirect_refused") };
	}
	if (res.status === 429) {
		const cooldownMs = parseRetryAfterMs(res.headers, 60_000);
		cooldownUntilByBase.set(base, Date.now() + cooldownMs);
		return { status: "rate_limited", hits: [], cooldownMs, message: ctx.t("providers.animetrace_rate_limited") };
	}
	if (!res.ok) {
		return { status: "unavailable", hits: [], message: ctx.t("providers.animetrace_http", { status: res.status }) };
	}

	const data = decodeJson<AnimeTraceResponse>(res.bytes);
	if (!data || !Array.isArray(data.data)) {
		return { status: "unavailable", hits: [], message: data?.message || ctx.t("providers.animetrace_invalid_json") };
	}

	const hits: EngineHit[] = [];
	const seen = new Set<string>();
	for (const item of data.data) {
		for (const char of item.character ?? []) {
			const work = char.work?.trim();
			const character = char.name?.trim();
			if (!work && !character) continue;
			const key = `${work ?? ""}|${character ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			hits.push({
				engineId: "animetrace",
				title: (work || character)!,
				kind: "anime",
				...(character ? { character } : {}),
				modelVersion: model,
			});
			if (hits.length >= 8) break;
		}
		if (hits.length >= 8) break;
	}

	return {
		status: "ok",
		hits,
		modelVersion: model,
	};
}
