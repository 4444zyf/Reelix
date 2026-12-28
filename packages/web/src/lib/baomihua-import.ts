/**
 * Official NetEase Popcorn (网易爆米花) server-import deep-link builder.
 * Doc: https://bmh.163.com/help/20260116/40691_1282173.html
 * Never accepts or emits passwords or API keys.
 */

const BASE = "https://bmh.163.com/la/?";

/** Encodes a query value strictly per RFC 3986 (spaces as `%20`, never `+`). */
export function encodeRfc3986(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export type BaomihuaImportInput = {
	url: string;
	username: string;
	name?: string;
	service?: "jellyfin" | "emby";
	verifyTlsCert?: boolean;
};

export type BaomihuaImportResult =
	| {
			ok: true;
			url: string;
			parsed: { scheme: "http" | "https"; host: string; port: string; baseurl?: string };
	  }
	| { ok: false; reason: "missing_url" | "invalid_url" | "unsupported_scheme" | "missing_username" };

export function buildBaomihuaImportUrl(input: BaomihuaImportInput): BaomihuaImportResult {
	const rawUrl = input.url.trim();
	if (!rawUrl) return { ok: false, reason: "missing_url" };

	let u: URL;
	try {
		u = new URL(rawUrl);
	} catch {
		return { ok: false, reason: "invalid_url" };
	}

	if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: "unsupported_scheme" };
	const host = u.hostname.replace(/^\[|\]$/g, "");
	if (!host) return { ok: false, reason: "invalid_url" };

	const username = input.username.trim();
	if (!username) return { ok: false, reason: "missing_username" };

	const scheme: "http" | "https" = u.protocol === "https:" ? "https" : "http";
	const port = u.port || (scheme === "https" ? "443" : "80");
	const baseurl = u.pathname.replace(/\/+$/, "");

	const pairs: [string, string][] = [["import", input.service ?? "jellyfin"]];
	const name = input.name?.trim();
	if (name) pairs.push(["name", name]);
	pairs.push(["scheme", scheme]);
	pairs.push(["host", host]);
	pairs.push(["port", port]);
	pairs.push(["username", username]);
	if (scheme === "https" && input.verifyTlsCert !== undefined) {
		pairs.push(["verify_tls_cert", input.verifyTlsCert ? "true" : "false"]);
	}
	if (baseurl) pairs.push(["baseurl", baseurl]);

	const url = BASE + pairs.map(([k, v]) => `${k}=${encodeRfc3986(v)}`).join("&");
	return { ok: true, url, parsed: { scheme, host, port, ...(baseurl ? { baseurl } : {}) } };
}
