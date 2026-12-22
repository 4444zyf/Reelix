import { randomUUID } from "node:crypto";
import type { EngineHit, EngineRunRecord } from "../types.ts";

export type MultipartFile = {
	name: string;
	filename: string;
	type: string;
	bytes: Uint8Array;
};

/**
 * Encodes `multipart/form-data` into a `Uint8Array` (matching `plugins/telegram/src/client.ts`).
 */
export function buildMultipart(fields: Record<string, string>, file?: MultipartFile): { body: Uint8Array; type: string } {
	const boundary = `reelix${randomUUID().replaceAll("-", "")}`;
	const chunks: Buffer[] = [];
	for (const [name, value] of Object.entries(fields)) {
		chunks.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
	}
	if (file) {
		chunks.push(
			Buffer.from(
				`--${boundary}\r\ncontent-disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\ncontent-type: ${file.type}\r\n\r\n`,
			),
			Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength),
			Buffer.from("\r\n"),
		);
	}
	chunks.push(Buffer.from(`--${boundary}--\r\n`));
	return {
		body: new Uint8Array(Buffer.concat(chunks)),
		type: `multipart/form-data; boundary=${boundary}`,
	};
}

export function normalizeBaseUrl(url: string): string {
	return url.trim().replace(/\/+$/, "");
}

export function isNetworkError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && code.startsWith("network");
}

export function parseRetryAfterMs(headers: Record<string, string>, fallbackMs = 60_000): number {
	const raw = headers["retry-after"];
	if (!raw) return fallbackMs;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 30 * 60_000);
	const dateMs = Date.parse(raw);
	if (Number.isFinite(dateMs) && dateMs > Date.now()) return Math.min(dateMs - Date.now(), 30 * 60_000);
	return fallbackMs;
}

export function parseYearFromText(text: string | undefined): number | undefined {
	if (!text) return undefined;
	const m = /\b(19\d{2}|20\d{2})\b/.exec(text);
	if (!m) return undefined;
	const year = Number(m[1]);
	return year >= 1900 && year <= 2100 ? year : undefined;
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function decodeJson<T>(bytes: Uint8Array): T | undefined {
	try {
		return JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8")) as T;
	} catch {
		return undefined;
	}
}

export function remainingTimeoutMs(deadlineAt: number | undefined, signal?: AbortSignal): number | undefined {
	signal?.throwIfAborted();
	if (deadlineAt === undefined) return undefined;
	const rem = deadlineAt - Date.now();
	if (rem <= 0) {
		throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
	}
	return Math.max(1, Math.trunc(rem));
}

export type ProviderCallResult = {
	status: EngineRunRecord["status"];
	hits: EngineHit[];
	message?: string;
	modelVersion?: string;
	cooldownMs?: number;
	/** Ephemeral signed preview URLs returned by `trace.moe` — NEVER stored in cache. */
	previewUrls?: { hitIndex: number; imageUrl: string }[];
};
