import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { type Reelix, LANGUAGES, ReelixError, errorMessage, guestInvite, guestPosterPath, guestView, guestVote, livePlan } from "@reelix/core";
import { posterFile } from "./posters.ts";

/*
 * The guests' own listener (docs/film-night.md §5.2): a separate small app on its own port that knows four routes and
 * nothing else. It shares no code path with the signed-in web app: no cookie is set or read, no forwarded address is
 * believed, and a token reaches only its own ballot. It runs only while a film night is live.
 */

const DIR = join(import.meta.dirname, "film-night-guest");
const BODY_MAX = 1024;
const PER_INVITE_MINUTE = 30;
const PER_PLAN_HOUR = 600;
const WRONG_PER_MINUTE = 20;

/** The page: one document with its own script and style inlined, and the hashes its Content-Security-Policy allows. */
function buildPage(): { html: string; csp: string } {
	const strings = Object.fromEntries(LANGUAGES.map((l) => [l, JSON.parse(readFileSync(join(DIR, "locales", `${l}.json`), "utf8"))]));
	const script = readFileSync(join(DIR, "page.js"), "utf8").replace("/*STRINGS*/ {}", () => JSON.stringify(strings).replace(/</g, "\\u003c"));
	const style = readFileSync(join(DIR, "page.css"), "utf8");
	const html = readFileSync(join(DIR, "page.html"), "utf8").replace("/*STYLE*/", () => style).replace("/*SCRIPT*/", () => script);
	const sha = (s: string) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
	const csp = `default-src 'none'; script-src ${sha(script)}; style-src ${sha(style)}; img-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
	return { html, csp };
}

/** Counts in a sliding window, per key. */
class Window {
	private hits = new Map<string, number[]>();
	private ms: number;
	private max: number;
	constructor(ms: number, max: number) {
		this.ms = ms;
		this.max = max;
	}
	/** Count one; false once the key has reached its limit in the window. */
	take(key: string, now = Date.now()): boolean {
		if (this.hits.size > 64) {
			for (const [k, list] of this.hits) {
				const fresh = list.filter((t) => now - t < this.ms);
				if (fresh.length) this.hits.set(k, fresh);
				else this.hits.delete(k);
			}
		}
		const kept = (this.hits.get(key) ?? []).filter((t) => now - t < this.ms);
		if (kept.length >= this.max) {
			this.hits.set(key, kept);
			return false;
		}
		kept.push(now);
		this.hits.set(key, kept);
		return true;
	}
}

/** The guest listener's app. */
export function guestApp(app: Reelix): Hono {
	const page = buildPage();
	const perInvite = new Window(60_000, PER_INVITE_MINUTE);
	const perPlan = new Window(3_600_000, PER_PLAN_HOUR);
	const wrong = new Window(60_000, WRONG_PER_MINUTE);
	const api = new Hono();

	api.use("*", async (c, next) => {
		await next();
		c.header("cache-control", "no-store");
		c.header("referrer-policy", "no-referrer");
		c.header("x-robots-tag", "noindex");
		c.header("x-content-type-options", "nosniff");
		c.header("content-security-policy", page.csp);
	});

	const gone = (c: Context) => c.json({ error: "not found" }, 404);
	const busy = (c: Context) => c.json({ error: "too many requests" }, 429);

	/** The invitation of this request's token, within the limits; otherwise the answer to send. Every dead or unknown token is answered alike. */
	const invitation = (c: Context) => {
		const token = c.req.header("x-reelix-vote") ?? "";
		const g = guestInvite(app, token);
		if (!g) {
			return { stop: wrong.take("all") ? gone(c) : busy(c) };
		}
		if (!perInvite.take(`${g.plan.id}:${g.invite.number}`) || !perPlan.take(g.plan.id)) return { stop: busy(c) };
		return { g, token };
	};

	api.get("/", (c) => c.html(page.html));

	api.get("/vote", (c) => {
		const r = invitation(c);
		if (r.stop) return r.stop;
		const lang = LANGUAGES.find((lang) => lang === c.req.query("lang")) ?? "en";
		return c.json(guestView(app, r.g, lang));
	});

	api.post("/vote", async (c) => {
		// Writes come from the page itself: its own address, or the guest address the owner set. The web app's allowed origins do not count.
		if (!sameOrigin(app, c.req.header("origin"), c.req.header("host"))) return c.json({ error: "cross-site request refused" }, 403);
		if (Number(c.req.header("content-length") ?? 0) > BODY_MAX) return c.json({ error: "too large" }, 413);
		const r = invitation(c);
		if (r.stop) return r.stop;
		const raw = await bodyUpTo(c.req.raw, BODY_MAX);
		const current = guestInvite(app, r.token);
		if (!current) return gone(c);
		if (!raw) return c.json({ error: "too large" }, 413);
		let body: unknown;
		try {
			body = JSON.parse(new TextDecoder().decode(raw));
		} catch {
			return c.json({ error: "send JSON" }, 400);
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "send JSON" }, 400);
		try {
			return guestVote(app, current, body) ? c.json({ ok: true }) : c.json({ error: "voting has closed" }, 409);
		} catch (e) {
			return c.json({ error: e instanceof ReelixError ? e.message : "refused" }, 400);
		}
	});

	api.get("/poster/:n{[1-3]}", async (c) => {
		const r = invitation(c);
		if (r.stop) return r.stop;
		const path = guestPosterPath(app, r.g, Number(c.req.param("n")));
		const file = path ? await posterFile(app, path).catch(() => undefined) : undefined;
		if (!file || !guestInvite(app, r.token)) return gone(c);
		return c.body(readFileSync(file), 200, { "content-type": file.endsWith(".png") ? "image/png" : file.endsWith(".webp") ? "image/webp" : "image/jpeg" });
	});

	api.all("*", gone);
	api.onError((e, c) => {
		console.warn(`guest listener: ${errorMessage(e)}`);
		return c.json({ error: "failed" }, 500);
	});
	return api;
}

/** The Origin of a write: the listener's own address as the browser reached it, or the origin of `web.guest_url`. */
function sameOrigin(app: Reelix, origin: string | undefined, host: string | undefined): boolean {
	if (!origin || !host) return false;
	try {
		if (origin === new URL(`http://${host}`).origin) return true;
		return !!app.config.web.guest_url && origin === new URL(app.config.web.guest_url).origin;
	} catch {
		return false;
	}
}

async function bodyUpTo(req: Request, limit: number): Promise<Uint8Array | undefined> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = req.body?.getReader();
	if (!reader) return new Uint8Array();
	for (let next = await reader.read(); !next.done; next = await reader.read()) {
		size += next.value.length;
		if (size > limit) {
			await reader.cancel();
			return undefined;
		}
		chunks.push(next.value);
	}
	return new Uint8Array(Buffer.concat(chunks));
}

/** Opens the guest port while a film night is live and closes it when none is (§5.2). */
export class GuestListener {
	private server?: Server;
	/** The port asked for (`web.guest_port`), and the one it got. */
	private wanted?: number;
	private port?: number;
	private syncing: Promise<void> = Promise.resolve();
	private stopped = false;
	private onEvent = (e: { type: string }) => {
		if (e.type === "film_night" || e.type === "config") void this.sync();
	};

	private app: Reelix;

	constructor(app: Reelix) {
		this.app = app;
		app.events.on("event", this.onEvent);
	}

	/** The port it listens on now; undefined while closed. */
	get listening(): number | undefined {
		return this.server ? this.port : undefined;
	}

	sync(): Promise<void> {
		this.syncing = this.syncing.then(() => this.apply()).catch((e) => console.warn(`The guest listener: ${errorMessage(e)}`));
		return this.syncing;
	}

	private async apply(): Promise<void> {
		if (this.stopped) return;
		const want = livePlan(this.app) ? this.app.config.web.guest_port : undefined;
		if (this.server && this.wanted === want) return;
		await this.closeServer();
		if (want === undefined || this.stopped) return;
		const server = createServer(getRequestListener(guestApp(this.app).fetch));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(want, this.app.config.web.host, () => resolve());
		});
		this.server = server;
		this.wanted = want;
		this.port = (server.address() as { port: number }).port;
		console.log(`Film night: guests vote on port ${this.port}.`);
	}

	async close(): Promise<void> {
		this.stopped = true;
		this.app.events.off("event", this.onEvent);
		await this.syncing;
		await this.closeServer();
	}

	private async closeServer(): Promise<void> {
		const s = this.server;
		this.server = undefined;
		if (!s) return;
		await new Promise<void>((resolve) => {
			s.close(() => resolve());
			s.closeAllConnections();
		});
	}
}
