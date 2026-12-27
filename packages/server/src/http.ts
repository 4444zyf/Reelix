import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { brotliCompress as brotliCb, constants as zlibConstants, gzip as gzipCb } from "node:zlib";

const brotliCompress = promisify(brotliCb);
const gzipCompress = promisify(gzipCb);

const SSE_MAX_QUEUE = 500;
const SSE_MAX_BYTES = 4 * 1024 * 1024;
const STATIC_CACHE_MAX_ENTRIES = 64;
const STATIC_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const COMPRESSIBLE_EXTS = new Set([".js", ".mjs", ".css", ".html", ".json", ".svg", ".txt", ".xml", ".webmanifest"]);
const compressedCache = new Map<string, Buffer>();
let compressedCacheBytes = 0;

function pickEncoding(header: string | undefined): "br" | "gzip" | undefined {
	if (!header) return undefined;
	if (/\bbr\b/i.test(header)) return "br";
	if (/\bgzip\b/i.test(header)) return "gzip";
	return undefined;
}

function cacheCompressed(key: string, buf: Buffer): void {
	if (buf.length > 4 * 1024 * 1024) return;
	const prev = compressedCache.get(key);
	if (prev) {
		compressedCacheBytes = Math.max(0, compressedCacheBytes - prev.length);
		compressedCache.delete(key);
	}
	compressedCache.set(key, buf);
	compressedCacheBytes += buf.length;
	while (compressedCache.size > STATIC_CACHE_MAX_ENTRIES || compressedCacheBytes > STATIC_CACHE_MAX_BYTES) {
		const oldest = compressedCache.keys().next().value;
		if (oldest === undefined) break;
		const old = compressedCache.get(oldest);
		compressedCache.delete(oldest);
		if (old) compressedCacheBytes = Math.max(0, compressedCacheBytes - old.length);
	}
}
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import {
	type Reelix,
	answerInbox,
	dismissInbox,
	errorMessage,
	getInbox,
	libraryOverview,
	listDownloads,
	listInbox,
	newId,
	openInboxIds,
	operationInfo,
	originAllowed,
	ownerLanguage,
	ReelixError,
	replaceInvitations,
	runOperation,
	THEME_FILE_TYPES,
	installedThemes,
	LANGUAGES,
	LISTEN_MAX_BYTES,
	activeSpeech,
	listen,
	themeDir,
} from "@reelix/core";
import type { OpCtx } from "@reelix/core";
import { type AgentHost, QUESTION_WAITING, threadTitleFromMessage } from "./agent/host.ts";
import { AttemptLimit, COOKIE, clearCookie, hashPassword, makeSessionCookie, validSession, verifyPassword } from "./auth.ts";
import { browserGrantCookie, browserOwner, browserRequestProblem } from "./browser/auth.ts";
import type { BrowserHandoffManager } from "./browser/handoff.ts";
import { browserRoutes, browserSse } from "./browser/routes.ts";
import type { BrowserService } from "./browser/service.ts";
import { BrowserStreamError, type BrowserStreamHub } from "./browser/stream.ts";
import type { JobRunner } from "./jobs.ts";
import { MAX_IMAGE_BYTES, cleanupExpiredChatAttachments, imageMimeType, isAllowedArtifactPath, makeThumb, readChatAttachment, saveChatAttachment } from "./media.ts";
import type { McpAsks } from "./mcp-ask.ts";
import { mcpRoutes } from "./mcp.ts";
import type { PluginRoutes } from "./plugins/routes.ts";
import { POSTER_PATH, posterFile } from "./posters.ts";
import { currentSuggestions } from "./suggestions.ts";

/** `devPlugin`: the folder `reelix plugin dev` loads; the web UI shows a banner while it is set. */
/** `asks`: outside agents' asks through `/mcp` (docs/mcp-server.md §5). */
export type ServerDeps = { app: Reelix; host: AgentHost; jobs: JobRunner; webDir?: string; routes?: PluginRoutes; devPlugin?: string; asks?: McpAsks; browser?: BrowserService; streamHub?: BrowserStreamHub; handoffs?: BrowserHandoffManager };

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain", ".webmanifest": "application/manifest+json" };

function opError(c: Context, e: unknown) {
	const code = e instanceof ReelixError ? e.code : "error";
	const status =
		code === "invalid_input" || code === "too_late" || code === "unknown_operation" || code === "unknown_setting" || code === "bad_source" || code === "not_pinned" || code === "refused" || code === "incompatible" || code === "not_installed"
			? 400
			: code === "file_too_large"
				? 413
				: code === "owner_only"
				? 403
				: code === "not_found" || code === "unknown_title" || code === "unknown_plugin"
					? 404
					: code === "exists" || code === "changed" || code === "nothing_to_approve" || code === "thread_running"
						? 409
						: 500;
	return c.json({ error: errorMessage(e), code }, status);
}

function parseNumberParam(raw: string | undefined): number | undefined {
	if (raw === undefined || raw === "") return undefined;
	const n = Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

/** A request's body, or undefined once it passes `limit` bytes. */
async function bodyUpTo(req: Request, limit: number): Promise<Uint8Array | undefined> {
	if (Number(req.headers.get("content-length")) > limit) return undefined;
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = req.body?.getReader();
	for (let next = await reader?.read(); next && !next.done; next = await reader!.read()) {
		size += next.value.length;
		if (size > limit) {
			void reader!.cancel().catch(() => undefined);
			return undefined;
		}
		chunks.push(next.value);
	}
	return Buffer.concat(chunks, size);
}

/** Routes shared by the web UI and the local socket. */
function opRoutes(api: Hono, d: ServerDeps, actorOf: (c: Context) => string, requestOf: (c: Context) => OpCtx["request"]) {
	api.get("/api/ops", (c) => c.json(d.app.operations.list().map(operationInfo)));
	api.post("/api/op/:name", async (c) => {
		const name = c.req.param("name");
		if (name === "mcp.client_add" || name.startsWith("model.login")) c.header("cache-control", "no-store");
		const input = await c.req.json().catch(() => ({}));
		try {
			const r = await runOperation(d.app, name, input, { actor: actorOf(c), requestId: c.req.header("x-request-id") ?? newId("web_"), request: requestOf(c) });
			return c.json({ output: r.output, text: r.text, actionId: r.actionId, repeated: r.repeated });
		} catch (e) {
			return opError(c, e);
		}
	});
}

/**
 * The owner's socket: only Reelix's own user can open it (§3.3). The caller is who its token says; without a
 * known token it counts as the agent (docs/plugins.md §11.3).
 */
export function socketApp(d: ServerDeps): Hono {
	const api = new Hono();
	opRoutes(api, d, (c) => d.host.tokens.actorOf(c.req.header("x-reelix-token")), () => undefined);
	return api;
}

/**
 * The agent's socket, the command line of the agent's shell (docs/plugins.md §11.3): in the image another
 * user can open it, so every call needs a session's token, and the owner's token is refused here.
 */
export function agentSocketApp(d: ServerDeps): Hono {
	const api = new Hono();
	const actor = (c: Context) => d.host.tokens.sessionActor(c.req.header("x-reelix-token"));
	api.use("*", async (c, next) => (actor(c) ? next() : c.json({ error: "This socket is for the agent's shell: it needs the token of a running session (REELIX_TOKEN).", code: "no_session" }, 401)));
	opRoutes(api, d, (c) => actor(c)!, () => undefined);
	return api;
}

/** The original browser API, served by the platform during the UI transition. */
export function legacyBrowserRoutes(api: Hono, browser: BrowserService, streamHub: BrowserStreamHub, owner: (c: Context) => ReturnType<typeof browserOwner>) {
	const prefix = "/api/plugins/browser";
	const tabOf = (c: Context) => {
		const actor = owner(c);
		if (!actor) throw new ReelixError("owner_only", "Sign in to use the browser.");
		// This legacy URL is outside the path of the OAuth view-grant cookie.
		return browser.authorization.authorizeTabAccess(actor, c.req.param("tab") ?? "");
	};
	const failed = (c: Context, error: unknown) => {
		if (error instanceof ReelixError && error.code === "not_found") return c.json({ error: "no such tab", code: "not_found" }, 400);
		return opError(c, error instanceof ReelixError ? error : new ReelixError("error", browser.app.redact(errorMessage(error))));
	};
	api.get(prefix + "/tabs", (c) => {
		const actor = owner(c);
		if (!actor) return c.json({ error: "not signed in" }, 401);
		c.header("cache-control", "no-store");
		return c.json(browser.list({ ...actor, diagnostic: c.req.query("diagnostic") === "true" }));
	});
	api.post(prefix + "/open", async (c) => {
		if (!owner(c)) return c.json({ error: "not signed in" }, 401);
		try {
			const body = await c.req.json().catch(() => ({}));
			return c.json(await browser.openOwner(String(body.url ?? ""), c.req.raw.signal));
		} catch (error) {
			return failed(c, error);
		}
	});
	api.get(prefix + "/:tab/stream", (c) => {
		const actor = owner(c);
		if (!actor) return c.json({ error: "not signed in" }, 401);
		try {
			return browserSse(c, browser, streamHub, actor, c.req.param("tab") ?? "", true, () => !!owner(c));
		} catch (error) {
			if (error instanceof BrowserStreamError) return c.json({ error: error.message }, error.status);
			return failed(c, error);
		}
	});
	api.post(prefix + "/:tab/input", async (c) => {
		try {
			const tab = tabOf(c);
			const body = await c.req.json().catch(() => ({}));
			return c.json(await browser.legacyInput(tab, body, c.req.raw.signal));
		} catch (error) {
			return failed(c, error);
		}
	});
}

export function webApp(d: ServerDeps): Hono {
	const { app, host } = d;
	const api = new Hono();

	// Other agents (docs/mcp-server.md §4.3): a door of its own, outside /api, with its own network, origin and token checks.
	mcpRoutes(api, app, d.asks);

	// Narrow session-free OAuth callback endpoint for plugins (docs/browser.md §4.4).
	const FRAME_DESTS = new Set(["iframe", "frame", "embed", "object", "fencedframe"]);
	const CALLBACK_PATH = /^\/api\/browser\/handoffs\/[^/]+\/callback$/;
	api.get("/api/browser/handoffs/:id/callback", (c) => {
		c.header("cache-control", "no-store");
		c.header("referrer-policy", "no-referrer");
		c.header("content-security-policy", "default-src 'none'");
		c.header("x-content-type-options", "nosniff");
		if (FRAME_DESTS.has(c.req.header("sec-fetch-dest") ?? "")) return c.text("Callbacks cannot load inside a frame.", 403);
		if (!d.handoffs) return c.text("Unknown callback.", 404);
		const result = d.handoffs.handleCallback(c.req.param("id") ?? "", c.req.query());
		return c.text(result.body, result.status);
	});

	// ---------------------------------------------------------------- protection (§7.3)
	api.use("/api/*", async (c, next) => {
		const path = c.req.path;
		if (c.req.method === "GET" && CALLBACK_PATH.test(path)) return next();
		const problem = browserRequestProblem(app, (name) => c.req.header(name), c.req.method);
		if (problem) return c.json({ error: problem }, 403);
		if (path === "/api/session" || path === "/api/login" || path === "/api/setup-password" || path === "/api/themes" || path.startsWith("/api/themes/")) return next(); // themes: public, the sign-in page is themed
		if (!validSession(app, c.req.header("cookie"))) return c.json({ error: "not signed in" }, 401);
		return next();
	});

	// `language` is public on purpose: the sign-in page is shown in the owner's language.
	api.get("/api/session", (c) => c.json({ authenticated: validSession(app, c.req.header("cookie")), needsPassword: !app.secrets["web.password_hash"], language: app.config.language ?? null }));
	api.post("/api/setup-password", async (c) => {
		if (app.secrets["web.password_hash"]) return c.json({ error: "password already set" }, 409);
		const { password } = await c.req.json();
		if (typeof password !== "string" || password.length < 8) return c.json({ error: "use at least 8 characters" }, 400);
		app.setSecret("web.password_hash", hashPassword(password));
		c.header("set-cookie", makeSessionCookie(app, c.req.url.startsWith("https")));
		return c.json({ ok: true });
	});
	const logins = new AttemptLimit();
	api.post("/api/login", async (c) => {
		const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? (c.env as any)?.incoming?.socket?.remoteAddress ?? "?";
		if (!logins.allowed(ip)) return c.json({ error: "too many attempts; wait 15 minutes", code: "too_many_attempts" }, 429);
		const { password } = await c.req.json().catch(() => ({}));
		if (!verifyPassword(String(password ?? ""), app.secrets["web.password_hash"])) {
			logins.failed(ip);
			return c.json({ error: "wrong password", code: "wrong_password" }, 401);
		}
		logins.succeeded(ip);
		c.header("set-cookie", makeSessionCookie(app, c.req.url.startsWith("https")));
		return c.json({ ok: true });
	});
	api.post("/api/logout", (c) => {
		const owner = browserOwner(app, c.req.header("cookie"));
		if (owner) d.browser?.authorization.revokeSession(owner.sessionHash); // Also disconnects this session through the hub subscription.
		c.header("set-cookie", clearCookie());
		if (d.browser) c.header("set-cookie", browserGrantCookie("", 0, c.req.url.startsWith("https")), { append: true });
		return c.json({ ok: true });
	});
	api.post("/api/password", async (c) => {
		const { current, password } = await c.req.json();
		if (!verifyPassword(String(current ?? ""), app.secrets["web.password_hash"])) return c.json({ error: "wrong current password", code: "wrong_current_password" }, 401);
		if (typeof password !== "string" || password.length < 8) return c.json({ error: "use at least 8 characters", code: "too_short" }, 400);
		app.setSecret("web.password_hash", hashPassword(password));
		d.browser?.authorization.clear(); // Also revokes all streams through the hub subscription.
		c.header("set-cookie", makeSessionCookie(app, c.req.url.startsWith("https")));
		if (d.browser) c.header("set-cookie", browserGrantCookie("", 0, c.req.url.startsWith("https")), { append: true });
		return c.json({ ok: true });
	});

	// The protection above has already refused any other origin; operations see only a checked one.
	opRoutes(api, d, () => "owner:web", (c) => {
		const origin = c.req.header("origin");
		return { origin: origin && originAllowed(app, origin, c.req.header("host")) ? origin : undefined };
	});

	// ---------------------------------------------------------------- status
	api.get("/api/status", async (c) => {
		// Reelix's spending on magpie changes as it works: read it again, at most once a minute.
		await host.router.refreshMagpie(60_000);
		const openInbox = (app.db.prepare("SELECT COUNT(*) n FROM inbox WHERE status = 'open'").get() as { n: number }).n;
		const downloads = app.db.prepare(`
			SELECT COUNT(CASE WHEN state IN ('added','downloading','complete') THEN 1 END) AS active,
				COUNT(CASE WHEN state IN ('stalled','needs_agent','gone') THEN 1 END) AS attention
			FROM downloads WHERE state IN ('added','downloading','complete','stalled','needs_agent','gone')
		`).get() as { active: number; attention: number };
		return c.json({
			spend: host.spendToday(),
			downloads,
			inbox: openInbox,
			models: host.availableModels(),
			model: host.router.describe(),
			configWarning: app.configWarning,
			jobs: d.jobs.summary(),
			version: "0.1.0",
			devPlugin: d.devPlugin,
			voice: !!activeSpeech(app),
		});
	});

	// ---------------------------------------------------------------- threads (§4.5)
	api.get("/api/threads", (c) => c.json(host.listThreads(c.req.query("archived") === "1")));
	api.post("/api/threads", async (c) => {
		const { name, attach, model_spec } = (await c.req.json().catch(() => ({}))) ?? {};
		try {
			if (model_spec != null && typeof model_spec !== "string") throw new ReelixError("invalid_input", "model_spec must be a string or null.");
			const title = String(name || "New chat").slice(0, 80);
			const t = model_spec?.trim() ? host.createThread(title, "chat", { model_spec }) : host.createThread(title, "chat");
			return c.json({ ...t, attach });
		} catch (e) {
			return opError(c, e);
		}
	});
	api.patch("/api/threads/:id", async (c) => {
		const id = c.req.param("id");
		if (!host.getThread(id)) return c.json({ error: "no such thread" }, 404);
		const body = await c.req.json().catch(() => undefined);
		try {
			if (!body || typeof body !== "object" || Array.isArray(body)) throw new ReelixError("invalid_input", "Expected a JSON object.");
			if (Object.hasOwn(body, "model_spec")) {
				if (body.model_spec !== null && typeof body.model_spec !== "string") throw new ReelixError("invalid_input", "model_spec must be a string or null.");
				host.setThreadModel(id, body.model_spec);
			}
			if (typeof body.name === "string") host.renameThread(id, body.name.slice(0, 80));
			if (typeof body.archived === "boolean") host.archiveThread(id, body.archived);
			return c.json(host.getThread(id));
		} catch (e) {
			return opError(c, e);
		}
	});
	api.get("/api/threads/:id", (c) => {
		const id = c.req.param("id");
		const t = host.getThread(id);
		if (!t) return c.json({ error: "no such thread" }, 404);
		return c.json({ thread: t, messages: host.history(id), seq: host.threadSeq(id), running: host.isRunning(id), pending: host.pendingQuestion(id) });
	});
	api.get("/api/threads/:id/attachments/:attachmentId", (c) => {
		const id = c.req.param("id");
		if (!host.getThread(id)) return c.text("not found", 404);
		try {
			const attachment = readChatAttachment(app, c.req.param("attachmentId"), id);
			return c.body(new Uint8Array(attachment.data), 200, { "content-type": attachment.mimeType, "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400" });
		} catch {
			return c.text("not found", 404);
		}
	});
	/**
	 * Threads whose composer holds words this server heard (`/api/voice/listen`), until a message is sent there.
	 * The server made the transcript, so the server remembers it: no flag from the page is asked or trusted.
	 */
	const dictated = new Set<string>();
	api.post("/api/threads/:id/messages", async (c) => {
		const id = c.req.param("id");
		const { text, images, attachments, files } = await c.req.json();
		if (!host.getThread(id)) return c.json({ error: "no such thread" }, 404);
		try {
			// Words this server heard for this thread's composer are in what comes next: it may not answer a question (docs/voice.md §6.3).
			const r = await host.send(id, String(text ?? ""), { images: Array.isArray(images) ? images : undefined, attachments: Array.isArray(attachments) ? attachments : undefined, files: Array.isArray(files) ? files : undefined, from: "web", chatOnly: dictated.has(id) });
			dictated.delete(id);
			const t = host.getThread(id)!;
			const title = threadTitleFromMessage(String(text ?? ""));
			if (t.name === "New chat" && title) host.renameThread(id, title);
			return c.json(r);
		} catch (e) {
			if (e instanceof ReelixError && (e.code === "question_waiting" || e.code === "job_conversation")) return c.json({ error: errorMessage(e), code: e.code }, 409);
			return opError(c, e);
		}
	});
	api.post("/api/threads/:id/answer", async (c) => {
		const { questionId, value } = await c.req.json();
		const ok = host.answer(c.req.param("id"), String(questionId), String(value ?? ""));
		return ok ? c.json({ ok }) : c.json({ error: "that question is no longer open" }, 409);
	});
	api.post("/api/threads/:id/continue", (c) => {
		const t = host.getThread(c.req.param("id"));
		if (!t) return c.json({ error: "no such thread" }, 404);
		if (!t.job_run_id) return c.json({ error: "this conversation is no job's" }, 400);
		return continued(c, t.job_run_id);
	});
	api.post("/api/threads/:id/abort", async (c) => {
		await host.abort(c.req.param("id"));
		return c.json({ ok: true });
	});
	/** Numbered events after `after`; a returning page catches up (§4.5). */
	api.get("/api/threads/:id/events", (c) => {
		const id = c.req.param("id");
		const rawAfter = Number(c.req.query("after") ?? c.req.header("last-event-id") ?? 0);
		const after = Number.isFinite(rawAfter) && rawAfter >= 0 ? rawAfter : 0;
		return streamSSE(c, async (stream) => {
			await host.load(id).catch(() => undefined);
			const queue: string[] = [];
			let queuedBytes = 0;
			let overflowed = false;
			let flushingBacklog = true;
			let lastBacklogSeq = after;
			let latestSeq = after;
			let wake: (() => void) | undefined;
			const enqueue = (e: any) => {
				if (typeof e?.seq === "number" && e.seq > latestSeq) latestSeq = e.seq;
				if (flushingBacklog && typeof e?.seq === "number" && e.seq <= lastBacklogSeq) return;
				if (overflowed || stream.aborted) return;
				const data = JSON.stringify(e);
				const payloadBytes = Buffer.byteLength(data);
				if (queue.length >= SSE_MAX_QUEUE || queuedBytes + payloadBytes > SSE_MAX_BYTES) {
					overflowed = true;
					queue.length = 0;
					queuedBytes = 0;
					wake?.();
					return;
				}
				queue.push(`${e.seq}\n${data}`);
				queuedBytes += payloadBytes;
				wake?.();
			};
			const { backlog, unsubscribe, gap, currentSeq } = host.subscribe(id, after, enqueue);
			if (currentSeq > latestSeq) latestSeq = currentSeq;
			if (gap) {
				unsubscribe();
				await stream.writeSSE({ event: "snapshot_required", data: JSON.stringify({ seq: currentSeq, reason: "gap" }) });
				return;
			}
			lastBacklogSeq = backlog.length ? backlog[backlog.length - 1]!.seq : after;
			stream.onAbort(() => {
				unsubscribe();
				wake?.();
			});
			try {
				for (const e of backlog) {
					if (stream.aborted || overflowed) break;
					if (e.seq > latestSeq) latestSeq = e.seq;
					await stream.writeSSE({ id: String(e.seq), event: "ui", data: JSON.stringify(e) });
				}
				flushingBacklog = false;
				while (!stream.aborted && !overflowed) {
					while (queue.length && !stream.aborted && !overflowed) {
						const entry = queue.shift()!;
						const nl = entry.indexOf("\n");
						const data = entry.slice(nl + 1);
						queuedBytes = Math.max(0, queuedBytes - Buffer.byteLength(data));
						await stream.writeSSE({ id: entry.slice(0, nl), event: "ui", data });
					}
					if (stream.aborted || overflowed) break;
					await new Promise<void>((r) => {
						const ping = setTimeout(() => {
							wake = undefined;
							r();
						}, 15_000);
						wake = () => {
							clearTimeout(ping);
							wake = undefined;
							r();
						};
					});
					if (!queue.length && !stream.aborted && !overflowed) await stream.writeSSE({ event: "ping", data: "" });
				}
				if (overflowed && !stream.aborted) {
					await stream.writeSSE({ event: "snapshot_required", data: JSON.stringify({ seq: latestSeq, reason: "overflow" }) });
				}
			} finally {
				unsubscribe();
			}
		});
	});

	/** App-wide events: downloads, inbox, actions, thread activity. */
	api.get("/api/events", (c) =>
		streamSSE(c, async (stream) => {
			const queue: string[] = [];
			let queuedBytes = 0;
			let overflowed = false;
			let wake: (() => void) | undefined;
			const enqueue = (event: unknown) => {
				if (overflowed || stream.aborted) return;
				const data = JSON.stringify(event);
				const payloadBytes = Buffer.byteLength(data);
				if (queue.length >= SSE_MAX_QUEUE || queuedBytes + payloadBytes > SSE_MAX_BYTES) {
					overflowed = true;
					queue.length = 0;
					queuedBytes = 0;
					wake?.();
					return;
				}
				queue.push(data);
				queuedBytes += payloadBytes;
				wake?.();
			};
			const onApp = (e: any) => enqueue({ ...e, item: undefined });
			const onUi = (e: any) => {
				if (e.type === "run_start" || e.type === "run_end" || e.type === "ask") {
					enqueue({ type: "thread", threadId: e.threadId, event: e.type });
				}
			};
			app.events.on("event", onApp);
			host.globalListeners.add(onUi);
			stream.onAbort(() => wake?.());
			try {
				while (!stream.aborted && !overflowed) {
					while (queue.length && !stream.aborted && !overflowed) {
						const data = queue.shift()!;
						queuedBytes = Math.max(0, queuedBytes - Buffer.byteLength(data));
						await stream.writeSSE({ event: "app", data });
					}
					if (stream.aborted || overflowed) break;
					await new Promise<void>((r) => {
						const ping = setTimeout(() => {
							wake = undefined;
							r();
						}, 15_000);
						wake = () => {
							clearTimeout(ping);
							wake = undefined;
							r();
						};
					});
					if (!queue.length && !stream.aborted && !overflowed) await stream.writeSSE({ event: "ping", data: "" });
				}
			} finally {
				app.events.off("event", onApp);
				host.globalListeners.delete(onUi);
			}
		}),
	);

	// ---------------------------------------------------------------- voice (docs/voice.md §6.1)
	/** Sign-ins with a recording being heard: one at a time each. */
	const listening = new Set<string>();
	/**
	 * A recording of the owner (16 kHz mono WAV) in, its words out, for the composer. Nothing is sent to the agent, and
	 * the audio is kept nowhere. Refused while the thread has a question waiting: voice never answers for the owner (§6.3).
	 */
	api.post("/api/voice/listen", async (c) => {
		const threadId = c.req.query("thread");
		if (threadId && !host.getThread(threadId)) return c.json({ error: "no such thread", code: "not_found" }, 404);
		if (threadId && host.pendingQuestion(threadId)) return c.json({ error: QUESTION_WAITING, code: "question_waiting" }, 409);
		if (c.req.header("content-type")?.split(";")[0]?.trim() !== "audio/wav") return c.json({ error: "send 16 kHz mono WAV as audio/wav", code: "bad_audio" }, 415);
		if (Number(c.req.header("content-length") ?? 0) > LISTEN_MAX_BYTES) return c.json({ error: "the recording is too long", code: "too_long" }, 413);
		const who = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(c.req.header("cookie") ?? "")?.[1] ?? "";
		if (listening.has(who)) return c.json({ error: "another recording is being heard", code: "busy" }, 429);
		listening.add(who);
		try {
			const audio = await bodyUpTo(c.req.raw, LISTEN_MAX_BYTES);
			if (!audio) return c.json({ error: "the recording is too long", code: "too_long" }, 413);
			const text = await listen(app, audio, c.req.raw.signal);
			if (text && threadId) dictated.add(threadId);
			return c.json({ text });
		} catch (e) {
			const code = e instanceof ReelixError ? e.code : "error";
			return c.json({ error: errorMessage(e), code }, code === "bad_audio" ? 415 : code === "too_long" ? 413 : code === "no_speech" ? 503 : 502);
		} finally {
			listening.delete(who);
		}
	});

	// ---------------------------------------------------------------- inbox
	api.get("/api/inbox", (c) => {
		try {
			return c.json(listInbox(app, {
				status: c.req.query("status") ?? "open",
				before: c.req.query("before") || undefined,
				limit: parseNumberParam(c.req.query("limit")),
			}));
		} catch (e) {
			return opError(c, e);
		}
	});
	api.get("/api/inbox/open-ids", (c) => c.json({ ids: openInboxIds(app) }));
	api.get("/api/inbox/:id", (c) => {
		const it = getInbox(app, c.req.param("id"));
		return it ? c.json(it) : c.json({ error: "no such inbox item", code: "not_found" }, 404);
	});
	api.post("/api/inbox/:id/answer", async (c) => {
		const { answer } = await c.req.json();
		try {
			return c.json(answerInbox(app, c.req.param("id"), String(answer ?? ""), "owner:web"));
		} catch (e) {
			return opError(c, e);
		}
	});
	api.post("/api/inbox/:id/dismiss", (c) => {
		dismissInbox(app, c.req.param("id"));
		return c.json({ ok: true });
	});
	/** "Continue in chat": the job's conversation becomes a chat conversation (§4.5). */
	const continued = (c: Context, jobRunId: string) => {
		try {
			return c.json(d.jobs.continueInChat(jobRunId));
		} catch (e) {
			const code = e instanceof ReelixError ? e.code : undefined;
			return c.json({ error: errorMessage(e), code }, code === "job_running" ? 409 : code === "not_found" ? 404 : code === "not_allowed" ? 400 : 500);
		}
	};
	api.post("/api/inbox/:id/continue", async (c) => {
		const it = getInbox(app, c.req.param("id"));
		if (!it?.job_run_id) return c.json({ error: "this item has no job conversation" }, 400);
		if (it.source?.startsWith("mcp:")) return c.json({ error: "another agent's request is never continued in chat" }, 400);
		return continued(c, it.job_run_id);
	});

	// ---------------------------------------------------------------- downloads & library
	api.get("/api/downloads", async (c) => {
		const activeOnly = c.req.query("active_only");
		const all = c.req.query("all");
		try {
			return c.json(await listDownloads(app, {
				all: all === "1" || all === "true",
				active_only: activeOnly === "1" || activeOnly === "true",
				hash: c.req.query("hash") || undefined,
				title_id: c.req.query("title_id") || undefined,
				limit: parseNumberParam(c.req.query("limit")),
				offset: parseNumberParam(c.req.query("offset")),
			}));
		} catch (e) {
			return opError(c, e);
		}
	});
	api.get("/api/library", (c) => {
		const rawSort = c.req.query("sort");
		const sort = rawSort === "recent" || rawSort === "name" || rawSort === "year" ? rawSort : undefined;
		return c.json(libraryOverview(app, {
			sort,
			recent_days: parseNumberParam(c.req.query("recent_days")),
			include_untracked: c.req.query("untracked") !== "0",
		}));
	});

	// ---------------------------------------------------------------- for you (docs/trends.md)
	api.get("/api/suggestions", async (c) => c.json(await currentSuggestions(app, host.router)));
	api.post("/api/suggestions/refresh", async (c) => c.json(await currentSuggestions(app, host.router, { refresh: true })));

	// ---------------------------------------------------------------- film night (docs/film-night.md §5.1)
	/**
	 * New invitations for an open film night, replacing the old ones: the only place a token ever leaves Reelix, to the
	 * signed-in owner's page. Not an operation, so no token is in a tool result, a transcript or the ledger.
	 */
	api.post("/api/film-night/:id/invitations", (c) => {
		try {
			const raw = app.config.web.guest_url?.trim();
			const base = raw ? new URL(raw).origin : `http://${new URL(c.req.url).hostname}:${app.config.web.guest_port}`;
			c.header("cache-control", "no-store");
			return c.json({ invitations: replaceInvitations(app, c.req.param("id")).map((i) => ({ number: i.number, url: `${base}/#${i.token}` })) });
		} catch (e) {
			return opError(c, e);
		}
	});

	// ---------------------------------------------------------------- jobs
	api.get("/api/jobs", (c) => c.json(d.jobs.list()));
	api.post("/api/jobs/:id/run", (c) => c.json(d.jobs.runNow(c.req.param("id"))));

	// ---------------------------------------------------------------- files: posters, images, uploads
	/** Posters are fetched by the server (through the proxy) so the owner's phone need not reach TMDB (§10). */
	api.get("/api/poster", async (c) => {
		const p = c.req.query("path") ?? "";
		const size = /^w\d+$|^original$/.test(c.req.query("size") ?? "") ? c.req.query("size")! : "w342";
		if (!POSTER_PATH.test(p)) return c.text("bad path", 400);
		let file: string | undefined;
		try {
			file = await posterFile(app, p, size);
		} catch {
			return c.text("poster unavailable", 502);
		}
		if (!file) return c.text("not found", 404);
		c.header("cache-control", "public, max-age=604800, immutable");
		return c.body(readFileSync(file), 200, { "content-type": MIME[extname(file)] ?? "image/jpeg" });
	});
	/** Installed web UI themes (manifests that pass theme.check); built-ins ship with the UI. */
	api.get("/api/themes", (c) => {
		c.header("cache-control", "no-cache");
		return c.json(installedThemes(app));
	});
	/** A file of an installed theme: only inside its folder, only the allowed types (no SVG). */
	api.get("/api/themes/:id/:file{.+}", (c) => {
		const dir = themeDir(app, c.req.param("id"));
		if (!dir) return c.text("not found", 404);
		let real: string;
		try {
			real = realpathSync(resolve(dir, c.req.param("file")));
		} catch {
			return c.text("not found", 404);
		}
		const type = THEME_FILE_TYPES[extname(real).toLowerCase()];
		if (!real.startsWith(realpathSync(dir) + "/") || !type) return c.text("not allowed", 403);
		c.header("cache-control", "no-cache");
		c.header("x-content-type-options", "nosniff");
		return c.body(readFileSync(real), 200, { "content-type": type });
	});
	/** Images the agent shows (screenshots, frames, QR codes): only from Reelix's own working folders. */
	api.get("/api/files", (c) => {
		const p = c.req.query("path") ?? "";
		let real: string;
		try {
			real = realpathSync(resolve(p));
		} catch {
			return c.text("not found", 404);
		}
		if (!isAllowedArtifactPath(app, real)) return c.text("not allowed", 403);
		return c.body(readFileSync(real), 200, { "content-type": MIME[extname(real).toLowerCase()]!, "x-content-type-options": "nosniff" });
	});
	/** Drop a file into chat (subtitle, archive, image): saved under the workspace. */
	api.post("/api/upload", async (c) => {
		const form = await c.req.formData();
		const f = form.get("file");
		if (!(f instanceof File)) return c.json({ error: "no file" }, 400);
		if (f.size > 200 * 1024 * 1024) return c.json({ error: "file too large" }, 413);
		const mimeType = imageMimeType(new Uint8Array(await f.slice(0, 16).arrayBuffer()));
		if (mimeType || f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(f.name)) {
			if (f.size > MAX_IMAGE_BYTES) return c.json({ error: "image too large" }, 413);
			if (!mimeType) return c.json({ error: "invalid image" }, 400);
			try {
				const { path, attachmentId, sha256 } = saveChatAttachment(app, new Uint8Array(await f.arrayBuffer()));
				return c.json({ path, name: f.name, size: f.size, type: mimeType, attachmentId, sha256 });
			} catch (e) {
				return opError(c, e);
			}
		}
		const dir = join(app.paths.workspace, "uploads", new Date().toISOString().slice(0, 10));
		mkdirSync(dir, { recursive: true });
		const name = `${randomBytes(3).toString("hex")}-${basename(f.name).replace(/[^\w.\-一-鿿 ]/g, "_")}`;
		const path = join(dir, name);
		try {
			await pipeline(Readable.fromWeb(f.stream() as any), createWriteStream(path));
		} catch (e) {
			try { rmSync(path, { force: true }); } catch {}
			throw e;
		}
		return c.json({ path, name: f.name, size: f.size, type: f.type });
	});

	// ---------------------------------------------------------------- plugin screens (docs/plugins.md §16, phase 8)
	// The page puts the document into a sandboxed frame; the frame asks the page, which runs only the plugin's own operations, as the plugin.
	api.get("/api/plugin-screens/:plugin", (c) => {
		try {
			if (!app.plugins) throw new ReelixError("not_found", "Plugins are not running.");
			const lang = LANGUAGES.find((l) => l === c.req.query("lang")) ?? ownerLanguage(app);
			return c.json(app.plugins.screen(c.req.param("plugin"), lang));
		} catch (e) {
			return opError(c, e);
		}
	});
	api.post("/api/plugin-screens/:plugin/run", async (c) => {
		const plugin = c.req.param("plugin");
		try {
			const body = await bodyUpTo(c.req.raw, 2 * 1024 * 1024);
			if (!body) return c.json({ error: "request body too large" }, 413);
			let args;
			try { args = JSON.parse(new TextDecoder().decode(body)); } catch {
				return c.json({ error: "invalid JSON" }, 400);
			}
			const { operation, input } = args ?? {};
			const op = typeof operation === "string" && /^[a-z][a-z0-9_]*$/.test(operation) ? app.operations.get(`${plugin}.${operation}`) : undefined;
			if (!op || op.plugin !== plugin) throw new ReelixError("unknown_operation", `${plugin} has no operation ${JSON.stringify(operation)}; a screen runs only its own plugin's operations.`);
			if (!app.plugins?.list().some((p) => p.id === plugin && p.state === "active" && p.screen)) throw new ReelixError("not_found", `${plugin} is not running, or has no screen.`);
			const r = await runOperation(app, op.name, input ?? {}, { actor: `plugin:${plugin}`, requestId: newId("screen_"), signal: c.req.raw.signal });
			return c.json({ output: r.output, text: r.text });
		} catch (e) {
			return opError(c, e);
		}
	});
	api.post("/api/plugin-screens/:plugin/upload", async (c) => {
		const plugin = c.req.param("plugin");
		if (!app.plugins?.list().some((p) => p.id === plugin && p.state === "active" && p.screen)) return c.json({ error: "plugin screen not found" }, 404);
		try {
			const body = await bodyUpTo(c.req.raw, MAX_IMAGE_BYTES + 64 * 1024);
			if (!body) return c.json({ error: "request body too large" }, 413);
			const form = await new Response(Buffer.from(body), { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData().catch(() => undefined);
			const file = form?.get("file");
			if (!(file instanceof File)) return c.json({ error: "no image file" }, 400);
			if (file.size > MAX_IMAGE_BYTES) return c.json({ error: "image too large" }, 413);
			const bytes = Buffer.from(await file.arrayBuffer());
			const mimeType = imageMimeType(bytes);
			if (!mimeType) return c.json({ error: "invalid image" }, 400);
			const thumbnail = await makeThumb({ bytes, mimeType }, c.req.raw.signal);
			cleanupExpiredChatAttachments(app);
			const { attachmentId, sha256 } = saveChatAttachment(app, bytes);
			return c.json({ attachmentId, sha256, mimeType, thumbDataUrl: `data:image/jpeg;base64,${thumbnail.bytes.toString("base64")}`, width: thumbnail.width, height: thumbnail.height });
		} catch (e) {
			return opError(c, e);
		}
	});

	// Plugins' routes (docs/plugins.md §6, §11.5): one route for all of them, behind the sign-in above.
	if (d.browser && d.streamHub) {
		browserRoutes(api, { app, browser: d.browser, streamHub: d.streamHub, handoffs: d.handoffs });
		legacyBrowserRoutes(api, d.browser, d.streamHub, (c) => browserOwner(app, c.req.header("cookie")));
	}
	const routes = d.routes;
	if (routes) api.all("/api/plugins/:plugin/*", (c) => routes.dispatch(c));

	// ---------------------------------------------------------------- the web UI (static)
	const webDir = d.webDir;
	api.get("*", async (c) => {
		if (!webDir || !existsSync(webDir)) return c.html("<!doctype html><title>Reelix</title><p>Reelix is running. The web UI is not built yet: <code>npm run web:build</code>.</p>");
		const root = resolve(webDir);
		let p = resolve(root, "." + decodeURIComponent(new URL(c.req.url).pathname));
		if (!p.startsWith(root)) return c.text("no", 400);
		let st = await stat(p).catch(() => undefined);
		if (!st || st.isDirectory()) {
			p = join(root, "index.html"); // client-side routes
			st = await stat(p).catch(() => undefined);
			if (!st) return c.text("not found", 404);
		}
		const ext = extname(p);
		const isImmutable = p.includes("/_astro/");
		if (isImmutable) c.header("cache-control", "public, max-age=31536000, immutable");
		else if (p.endsWith("/sw.js") || ext === ".webmanifest") c.header("cache-control", "no-cache"); // an installed app must see updates
		const compressible = COMPRESSIBLE_EXTS.has(ext) && st.size >= 1024;
		const encoding = compressible ? pickEncoding(c.req.header("accept-encoding")) : undefined;
		if (compressible) c.header("vary", "accept-encoding");
		const etag = `"${createHash("sha1").update(`${st.mtimeMs}:${st.size}:${p}:${encoding ?? "raw"}`).digest("hex").slice(0, 16)}"`;
		if (c.req.header("if-none-match") === etag) return c.body(null, 304);
		c.header("etag", etag);
		const contentType = MIME[ext] ?? "application/octet-stream";
		if (!encoding) {
			const raw = await readFile(p);
			return c.body(new Uint8Array(raw), 200, { "content-type": contentType });
		}
		const cacheKey = `${encoding}:${p}:${st.mtimeMs}`;
		let body = isImmutable ? compressedCache.get(cacheKey) : undefined;
		if (body) {
			compressedCache.delete(cacheKey);
			compressedCache.set(cacheKey, body);
		} else {
			const raw = await readFile(p);
			body = encoding === "br"
				? await brotliCompress(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
				: await gzipCompress(raw, { level: 6 });
			if (isImmutable) cacheCompressed(cacheKey, body);
		}
		return c.body(new Uint8Array(body), 200, { "content-type": contentType, "content-encoding": encoding });
	});
	return api;
}
