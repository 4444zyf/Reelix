import { execFile } from "node:child_process";
import type { PlayRequest } from "@reelix/plugin";

export const DEFAULT_MACOS_BMH = "/Applications/网易爆米花.app/Contents/MacOS/bmh";
export const DEFAULT_WINDOWS_BMH = "bmh-cli.exe";

export type BmhConfig = { cliPath: string; sshTarget?: string };
export type BmhRunResult = { ok: boolean; stdout: string; stderr: string; code: number | null; error?: string; enoent?: boolean };
export type BmhSource = { id: string; name?: string; type?: string };

const SSH_USER_HOST = /^[A-Za-z0-9._-]+@[A-Za-z0-9._:-]+$/;
const SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Returns an error message when `cliPath` is empty or contains control characters. */
export function validateCliPath(cliPath: string): string | undefined {
	const p = cliPath.trim();
	if (!p) return "CLI path is required.";
	if (/[\r\n\0]/.test(p)) return "CLI path must not contain control characters.";
	return undefined;
}

/** Validates an optional SSH destination (`user@host` or host alias) without allowing SSH flags or shell syntax. */
export function validateSshTarget(target: string): string | undefined {
	const t = target.trim();
	if (!t) return undefined;
	if (t.startsWith("-")) return "SSH target must not start with '-'.";
	if (!SSH_USER_HOST.test(t) && !SSH_HOST.test(t)) return "SSH target must be user@host or a host alias.";
	return undefined;
}

/** True when a CLI argument value is non-empty, does not start with `-`, and contains no whitespace/control chars. */
export function isSafeToken(value: string | undefined): value is string {
	if (typeof value !== "string") return false;
	const v = value.trim();
	if (!v || v.startsWith("-")) return false;
	return !/[\s\r\n\0]/.test(v);
}

/** Single-quote one argument for safe POSIX remote execution over SSH. */
export function posixQuote(arg: string): string {
	return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds `bmh play ...` argv from a `PlayRequest`:
 * - Uses `--credentials-id <id> --item-id <item>` when both are configured/available.
 * - Otherwise falls back to `--tmdb-id <tmdb>`.
 * - Media type is `2` for movies and `3` for series (per NetEase Popcorn's official `commands.md`).
 */
export function buildPlayArgs(req: PlayRequest, opts: { credentialsId?: string } = {}): string[] | null {
	const mediaType = req.series ? "3" : "2";
	const epArgs =
		req.series && Number.isInteger(req.season) && req.season! >= 0 && Number.isInteger(req.episode) && req.episode! >= 0
			? ["--season", String(req.season), "--episode", String(req.episode)]
			: [];

	const serverItemId = req.series ? req.server?.showItemId : req.server?.itemId;
	if (isSafeToken(opts.credentialsId) && isSafeToken(serverItemId)) {
		return ["play", "--credentials-id", opts.credentialsId.trim(), "--item-id", serverItemId.trim(), "--media-type", mediaType, ...epArgs];
	}
	if (Number.isInteger(req.ids.tmdb) && req.ids.tmdb! > 0) {
		return ["play", "--tmdb-id", String(req.ids.tmdb), "--media-type", mediaType, ...epArgs];
	}
	return null;
}

/** Executes `bmh` locally or over non-interactive SSH with `shell: false`. Never throws. */
export function runBmh(cfg: BmhConfig, args: string[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<BmhRunResult> {
	const cliPath = cfg.cliPath.trim();
	const pathErr = validateCliPath(cliPath);
	if (pathErr) return Promise.resolve({ ok: false, stdout: "", stderr: "", code: null, error: pathErr });

	const sshTarget = cfg.sshTarget?.trim() || "";
	const sshErr = validateSshTarget(sshTarget);
	if (sshErr) return Promise.resolve({ ok: false, stdout: "", stderr: "", code: null, error: sshErr });

	const file = sshTarget ? "ssh" : cliPath;
	const execArgs = sshTarget
		? ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", sshTarget, [cliPath, ...args].map(posixQuote).join(" ")]
		: args;

	return new Promise((resolve) => {
		try {
			execFile(
				file,
				execArgs,
				{
					shell: false,
					timeout: opts.timeoutMs ?? 15_000,
					maxBuffer: 1024 * 1024,
					signal: opts.signal,
					encoding: "utf8",
				},
				(err, stdout, stderr) => {
					const out = typeof stdout === "string" ? stdout : "";
					const errOut = typeof stderr === "string" ? stderr : "";
					if (!err) {
						resolve({ ok: true, stdout: out, stderr: errOut, code: 0 });
						return;
					}
					const code = typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null;
					const enoent = (err as { code?: unknown }).code === "ENOENT";
					const message = errOut.trim() || out.trim() || err.message || "CLI failed.";
					resolve({ ok: false, stdout: out, stderr: errOut, code, error: message, enoent });
				},
			);
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			resolve({ ok: false, stdout: "", stderr: "", code: null, error: message });
		}
	});
}

function asArray(parsed: unknown, keys: string[]): unknown[] | undefined {
	if (Array.isArray(parsed)) return parsed;
	if (parsed && typeof parsed === "object") {
		const obj = parsed as Record<string, unknown>;
		for (const k of keys) {
			if (Array.isArray(obj[k])) return obj[k] as unknown[];
		}
		if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
			const inner = obj.data as Record<string, unknown>;
			for (const k of keys) {
				if (Array.isArray(inner[k])) return inner[k] as unknown[];
			}
		}
	}
	return undefined;
}

/** Extracts normalized source entries from `bmh list-filter-sources` output when JSON is returned. */
export function parseSourcesOutput(stdout: string): { sources: BmhSource[]; raw: string } {
	const raw = stdout.trim();
	if (!raw) return { sources: [], raw };
	try {
		const parsed = JSON.parse(raw) as unknown;
		const rows = asArray(parsed, ["sources", "items", "data"]) ?? [];
		const sources: BmhSource[] = [];
		for (const row of rows) {
			if (!row || typeof row !== "object") continue;
			const r = row as Record<string, unknown>;
			const idRaw = r.credentials_id ?? r.credentialsId ?? r.id;
			if (typeof idRaw !== "string" && typeof idRaw !== "number") continue;
			const id = String(idRaw).trim();
			if (!id) continue;
			const nameRaw = r.name ?? r.title ?? r.host;
			const typeRaw = r.type ?? r.source_type ?? r.protocol;
			sources.push({
				id,
				...(typeof nameRaw === "string" && nameRaw.trim() ? { name: nameRaw.trim() } : {}),
				...(typeof typeRaw === "string" && typeRaw.trim() ? { type: typeRaw.trim() } : {}),
			});
		}
		return { sources, raw };
	} catch {
		return { sources: [], raw };
	}
}

/** Extracts result entries from `bmh search --keyword ...` output when JSON is returned. */
export function parseSearchOutput(stdout: string): { results: unknown[]; raw: string } {
	const raw = stdout.trim();
	if (!raw) return { results: [], raw };
	try {
		const parsed = JSON.parse(raw) as unknown;
		const results = asArray(parsed, ["items", "results", "data"]) ?? [];
		return { results, raw };
	} catch {
		return { results: [], raw };
	}
}
