import { randomUUID } from "node:crypto";
import { STATUS_CODES, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { ReelixError, type Reelix } from "@reelix/core";
import { validSession } from "../auth.ts";
import { browserGrantCookie, browserGrantToken, browserOwner, browserRequestProblem } from "./auth.ts";
import { detectTmpfsRoot } from "./ephemeral-launcher.ts";
import type { BrowserHandoffManager } from "./handoff.ts";
import type { BrowserService } from "./service.ts";
import { BROWSER_PAYLOAD_LIMIT, BrowserStreamError, type BrowserStreamHub, type BrowserTransport, browserConnection, browserInputProblem, encodeBrowserFrame } from "./stream.ts";

type BrowserRouteDeps = { app: Reelix; browser: BrowserService; streamHub: BrowserStreamHub; handoffs?: BrowserHandoffManager };
type Owner = NonNullable<ReturnType<typeof browserOwner>>;
const PREFIX = "/api/browser";
const BUFFER_LIMIT = 512 * 1024;

function failed(c: Context, error: unknown) {
	const problem = browserInputProblem(error);
	return c.json({ error: problem.message }, problem.status);
}

function handoffFailed(c: Context, error: unknown) {
	if (error instanceof ReelixError) {
		const status =
			error.code === "conflict" || error.code === "no_tmpfs" ? 409
				: error.code === "expired" ? 410
					: error.code === "busy" ? 429
						: error.code === "unavailable" ? 503
							: error.code === "invalid_config" || error.code === "invalid_input" ? 400
								: error.code === "not_found" ? 404
									: error.code === "owner_only" ? 403
										: 500;
		return c.json({ error: error.message, code: error.code }, status);
	}
	return failed(c, error);
}

function isSecure(c: Context): boolean {
	return c.req.url.startsWith("https") || c.req.header("x-forwarded-proto") === "https";
}

function ownerOf(c: Context, app: Reelix): Owner {
	const actor = browserOwner(app, c.req.header("cookie"));
	if (!actor) throw new BrowserStreamError(401, "Not signed in.");
	return actor;
}

export function browserRoutes(api: Hono, { app, browser, streamHub, handoffs }: BrowserRouteDeps): void {
	api.use(PREFIX + "/*", async (c, next) => {
		c.header("cache-control", "no-store");
		c.header("x-content-type-options", "nosniff");
		await next();
	});
	api.get(PREFIX + "/status", async (c) => {
		try {
			ownerOf(c, app);
			return c.json({
				ownerUsesCdp: browser.ownerUsesCdp(),
				ephemeralTmpfsReady: !!(await detectTmpfsRoot()),
				allowDiskEphemeralOauth: app.config.browser.allow_disk_ephemeral_oauth,
			});
		} catch (error) {
			return failed(c, error);
		}
	});
	api.get(PREFIX + "/tabs", (c) => {
		try {
			return c.json(browser.list(ownerOf(c, app)));
		} catch (error) {
			return failed(c, error);
		}
	});
	const limitBody = bodyLimit({ maxSize: BROWSER_PAYLOAD_LIMIT, onError: (c) => failed(c, new BrowserStreamError(413, "Browser input is too large.")) });
	api.post(PREFIX + "/tabs/open", limitBody, async (c) => {
		try {
			const body = await c.req.json<{ url?: unknown } | null>();
			ownerOf(c, app);
			if (typeof body?.url !== "string") throw new BrowserStreamError(400, "Enter an HTTP or HTTPS browser address.");
			return c.json(await browser.openOwner(body.url, c.req.raw.signal, { reuse: false }));
		} catch (error) {
			return failed(c, error);
		}
	});
	api.delete(PREFIX + "/tabs/:id", async (c) => {
		try {
			const actor = ownerOf(c, app);
			const tab = browser.authorization.authorizeTabAccess(actor, (c.req.param("id") ?? ""));
			await browser.closeTab(tab, c.req.raw.signal);
			return c.json({ ok: true });
		} catch (error) {
			return failed(c, error);
		}
	});
	api.get(PREFIX + "/tabs/:id/meta", async (c) => {
		try {
			const actor = ownerOf(c, app);
			const meta = await streamHub.metaFor(actor, (c.req.param("id") ?? ""), browserGrantToken(c.req.header("cookie")));
			ownerOf(c, app);
			return c.json(meta);
		} catch (error) {
			return failed(c, error);
		}
	});
	api.get(PREFIX + "/tabs/:id/stream", (c) => {
		try {
			const actor = ownerOf(c, app);
			return browserSse(c, browser, streamHub, actor, (c.req.param("id") ?? ""));
		} catch (error) {
			return failed(c, error);
		}
	});
	for (const name of ["input", "ack"] as const) {
		api.post(PREFIX + "/tabs/:id/" + name, limitBody, async (c) => {
			try {
				const body = await c.req.json();
				const actor = ownerOf(c, app);
				const token = browserGrantToken(c.req.header("cookie"));
				const tab = browser.authorization.authorizeTabAccess(actor, (c.req.param("id") ?? ""), token);
				return c.json(await streamHub.receivePost(actor, tab, token, body, name === "ack"));
			} catch (error) {
				return failed(c, error);
			}
		});
	}
	if (handoffs) {
		const base = PREFIX + "/handoffs";
		api.get(base, (c) => {
			try {
				return c.json(handoffs.list(ownerOf(c, app)));
			} catch (error) {
				return handoffFailed(c, error);
			}
		});
		api.get(base + "/:id", async (c) => {
			try {
				const actor = ownerOf(c, app);
				return c.json(await handoffs.detail(actor, c.req.param("id") ?? "", browserGrantToken(c.req.header("cookie"))));
			} catch (error) {
				return handoffFailed(c, error);
			}
		});
		api.post(base + "/:id/start-builtin", async (c) => {
			try {
				const actor = ownerOf(c, app);
				const result = await handoffs.startBuiltin(actor, c.req.param("id") ?? "", isSecure(c));
				if (result.grantCookie) c.header("set-cookie", result.grantCookie);
				return c.json({ tabId: result.tabId, view: result.view });
			} catch (error) {
				return handoffFailed(c, error);
			}
		});
		api.post(base + "/:id/start-external", async (c) => {
			try {
				const actor = ownerOf(c, app);
				const result = await handoffs.startExternal(actor, c.req.param("id") ?? "", isSecure(c));
				c.header("set-cookie", result.clearGrantCookie);
				return c.json({ view: result.view });
			} catch (error) {
				return handoffFailed(c, error);
			}
		});
		api.post(base + "/:id/submit", limitBody, async (c) => {
			try {
				const actor = ownerOf(c, app);
				const body = await c.req.json<{ value?: unknown; confirm?: unknown } | null>();
				return c.json(await handoffs.submit(actor, c.req.param("id") ?? "", body ?? {}));
			} catch (error) {
				return handoffFailed(c, error);
			}
		});
		api.post(base + "/:id/complete", async (c) => {
			try {
				const actor = ownerOf(c, app);
				return c.json(await handoffs.complete(actor, c.req.param("id") ?? ""));
			} catch (error) {
				return handoffFailed(c, error);
			}
		});
		api.post(base + "/:id/cancel", async (c) => {
			try {
				const actor = ownerOf(c, app);
				const view = await handoffs.cancel(actor, c.req.param("id") ?? "");
				c.header("set-cookie", browserGrantCookie("", 0, isSecure(c)));
				return c.json(view);
			} catch (error) {
				return handoffFailed(c, error);
			}
		});
	}
}

/** SSE uses one queued chunk and one pending control message per event type. */
export function browserSse(c: Context, browser: BrowserService, hub: BrowserStreamHub, actor: Owner, tabId: string, legacy = false, valid = () => validSession(browser.app, c.req.header("cookie"))): Response {
	const cookies = c.req.header("cookie");
	const token = legacy ? undefined : browserGrantToken(cookies);
	const tab = browser.authorization.authorizeTabAccess(actor, tabId, token);
	const connection = legacy
		? { viewerId: randomUUID(), connGen: 1 }
		: browserConnection(c.req.query("viewerId"), Number(c.req.query("connGen")));
	hub.checkConnection(actor, tab, connection);

	const encoder = new TextEncoder();
	const pending = new Map<string, string>();
	let output!: ReadableStreamDefaultController<Uint8Array>;
	let done = false;
	let disconnect: (() => void) | undefined;
	const queue = (event: string, data: string) => {
		if (done) return;
		const chunk = `event: ${event}\ndata: ${data}\n\n`;
		if ((output.desiredSize ?? 0) > 0 || event === "closed") output.enqueue(encoder.encode(chunk));
		else pending.set(event, chunk);
	};
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			output = controller;
		},
		pull() {
			const item = pending.entries().next();
			if (!item.done) {
				const [event, chunk] = item.value;
				pending.delete(event);
				output.enqueue(encoder.encode(chunk));
			} else {
				hub.resume(actor, connection.viewerId);
			}
		},
		cancel() {
			done = true;
			pending.clear();
			disconnect?.();
		},
	});
	const transport: BrowserTransport = {
		kind: legacy ? "legacy" : "sse",
		bufferedAmount: () => (output.desiredSize ?? 0) > 0 ? 0 : BUFFER_LIMIT + 1,
		control: (message) => {
			if (!legacy) queue(message.type, JSON.stringify(message));
		},
		frame: ({ data, format, width, height, frameSeq }, url) => {
			const image = data.toString("base64");
			queue("frame", JSON.stringify(legacy ? { data: image, url } : { data: image, format, width, height, frameSeq }));
		},
		heartbeat: () => {
			if (!done && (output.desiredSize ?? 0) > 0) output.enqueue(encoder.encode(": keepalive\n\n"));
			return !done;
		},
		close: () => {
			if (done) return;
			done = true;
			pending.clear();
			try { output.close(); } catch {}
		},
	};
	disconnect = hub.connect(actor, tab, token, connection, transport, valid);
	return c.body(body, 200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"x-accel-buffering": "no",
	});
}

function rejectUpgrade(socket: Duplex, status: number): void {
	socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function rawText(data: RawData): string {
	if (Buffer.isBuffer(data)) return data.toString();
	return (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)).toString();
}

type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
type UpgradeServer = {
	on(event: "upgrade", listener: UpgradeListener): unknown;
	off(event: "upgrade", listener: UpgradeListener): unknown;
};

export function attachBrowserUpgrade(server: UpgradeServer, { app, browser, streamHub }: BrowserRouteDeps): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: BROWSER_PAYLOAD_LIMIT });
	const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		let url: URL;
		try {
			url = new URL(req.url ?? "/", "http://localhost");
		} catch {
			socket.destroy();
			return;
		}
		const match = /^\/api\/browser\/tabs\/([^/]+)\/ws$/.exec(url.pathname);
		if (!match) {
			socket.destroy();
			return;
		}
		const header = (name: string) => {
			const value = req.headers[name];
			return typeof value === "string" ? value : undefined;
		};
		if (browserRequestProblem(app, header, "GET", true)) {
			rejectUpgrade(socket, 403);
			return;
		}
		const cookies = header("cookie");
		const actor = browserOwner(app, cookies);
		if (!actor) {
			rejectUpgrade(socket, 401);
			return;
		}
		try {
			const token = browserGrantToken(cookies);
			const tab = browser.authorization.authorizeTabAccess(actor, decodeURIComponent(match[1]!), token);
			const connection = browserConnection(url.searchParams.get("viewerId"), Number(url.searchParams.get("connGen")));
			streamHub.checkConnection(actor, tab, connection);
			wss.handleUpgrade(req, socket, head, (ws) => {
				let pong = true;
				const send = (data: string | Buffer) => {
					if (ws.readyState === WebSocket.OPEN) ws.send(data, (error) => { if (error) ws.terminate(); });
				};
				const pending = new Map<string, string>();
				const flush = () => {
					if (ws.readyState !== WebSocket.OPEN) return;
					for (const [kind, data] of pending) {
						if (ws.bufferedAmount > BUFFER_LIMIT) break;
						pending.delete(kind);
						send(data);
					}
				};
				const transport: BrowserTransport = {
					kind: "ws",
					bufferedAmount: () => ws.readyState === WebSocket.OPEN ? ws.bufferedAmount : Infinity,
					control: (message) => {
						if (message.type === "closed") send(JSON.stringify(message));
						else {
							pending.set(message.type, JSON.stringify(message));
							flush();
						}
					},
					frame: (frame) => send(encodeBrowserFrame(frame)),
					heartbeat: () => {
						if (!pong || ws.readyState !== WebSocket.OPEN) return false;
						pong = false;
						ws.ping();
						flush();
						return true;
					},
					close: (hard) => {
						pending.clear();
						if (hard) ws.terminate();
						else ws.close();
					},
				};
				ws.on("error", () => ws.terminate());
				ws.on("pong", () => { pong = true; });
				const disconnect = streamHub.connect(actor, tab, token, connection, transport, () => validSession(app, cookies));
				ws.on("close", disconnect);
				ws.on("message", (data, binary) => void streamHub.receiveWs(actor, tab, connection, binary ? undefined : rawText(data)));
			});
		} catch (error) {
			rejectUpgrade(socket, browserInputProblem(error).status);
		}
	};
	server.on("upgrade", upgrade);
	return () => {
		server.off("upgrade", upgrade);
		wss.close();
	};
}
