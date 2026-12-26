import { BlockList, isIP } from "node:net";
import { McpServer, WebStandardStreamableHTTPServerTransport, createMcpHandler, fromJsonSchema, isLegacyRequest } from "@modelcontextprotocol/server";
import type { Context, Hono } from "hono";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { type McpClient, type Reelix, ReelixError, clientOfToken, collectionDetailAnswer, collectionsListAnswer, downloadsAnswer, errorMessage, getMcpClient, libraryAnswer, originAllowed, recordMcpCall, redactDeep, runOperation, titleAnswer } from "@reelix/core";
import { AttemptLimit } from "./auth.ts";
import { MAX_WAIT_S, type McpAsks } from "./mcp-ask.ts";

/**
 * Reelix as an MCP server (docs/mcp-server.md §4.3): `POST /mcp` on the web server, built on the official TypeScript
 * SDK. It answers the same machine, or a listed HTTPS proxy or encrypted tunnel; never the plain home network. Every
 * request carries a client's bearer token; there is no session cookie here.
 */

/** Calls a client may make in a minute (§4.4). */
const PER_MINUTE = 60;

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** An address as the socket gives it: `::ffff:192.168.1.5` is 192.168.1.5. */
const plain = (a: string) => a.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
const family = (a: string) => (isIP(a) === 6 ? "ipv6" : "ipv4");

/** Whether `address` is the address or inside the network (`10.8.0.0/24`) of one entry of `mcp.allow_from`. */
export function addressMatches(address: string, entry: string): boolean {
	const [base, bits, extra] = entry.trim().split("/");
	const a = plain(address);
	if (!base || !isIP(base) || !isIP(a) || extra !== undefined) return false;
	const list = new BlockList();
	if (bits === undefined) list.addAddress(base, family(base));
	else {
		if (!/^\d+$/.test(bits) || Number(bits) > (isIP(base) === 6 ? 128 : 32)) return false;
		list.addSubnet(base, Number(bits), family(base));
	}
	return list.check(a, family(a));
}

/** Whether a `Host` header names this machine by a loopback name: `localhost`, `127.0.0.1:7878`, `[::1]:7878`. */
function loopbackName(host: string | undefined): boolean {
	const name = /^(\[[^\]]+\]|[^:]*)(?::\d+)?$/.exec(host?.trim().toLowerCase() ?? "")?.[1]?.replace(/^\[|\]$/g, "");
	if (!name) return false;
	return name === "localhost" || (isIP(name) !== 0 && LOOPBACK.check(name, family(name)));
}

export type Door = { ok: true; from: string } | { ok: false; status: 403; error: string };

/**
 * The network rule (§4.3): the same machine; or a listed proxy that says the request came over HTTPS, the caller then
 * being the last address it added; or a listed tunnel. `from` is who wrong tokens are counted against.
 */
export function mcpDoor(app: Reelix, connecting: string, headers: { host?: string; forwardedProto?: string; forwardedFor?: string }): Door {
	const a = plain(connecting);
	const entry = app.config.mcp.allow_from.find((e) => addressMatches(a, e.address));
	if (!entry && isIP(a) && LOOPBACK.check(a, family(a))) {
		// A relay on this machine connects from loopback too. One that passes on the name its caller used, or says it forwards, is not this machine's own client.
		if (headers.forwardedProto === undefined && headers.forwardedFor === undefined && loopbackName(headers.host)) return { ok: true, from: a };
		return { ok: false, status: 403, error: "This request came through something on Reelix's own machine that relays it (it was not addressed to localhost, or carries a forwarding header). List that proxy under Settings → Services → Other agents; it must serve HTTPS." };
	}
	if (!entry) return { ok: false, status: 403, error: "Reelix's MCP server answers this machine, or a listed HTTPS proxy or encrypted tunnel (Settings → Services → Other agents); never the plain network." };
	if (entry.via === "tunnel") return { ok: true, from: a };
	if (headers.forwardedProto?.trim().toLowerCase() !== "https") return { ok: false, status: 403, error: "The listed proxy did not say this request came over HTTPS (X-Forwarded-Proto: https)." };
	const forwarded = plain(headers.forwardedFor?.split(",").at(-1)?.trim() ?? "");
	return { ok: true, from: isIP(forwarded) ? forwarded : a };
}

/** Calls in the last minute, per client. */
class RateLimit {
	private calls = new Map<string, number[]>();
	allow(client: string, now = Date.now()): boolean {
		const recent = (this.calls.get(client) ?? []).filter((t) => t > now - 60_000);
		if (recent.length >= PER_MINUTE) {
			this.calls.set(client, recent);
			return false;
		}
		recent.push(now);
		this.calls.set(client, recent);
		return true;
	}
}

type Answer = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const REFUSED = new Set(["not_allowed", "owner_only", "revoked", "limit", "busy", "approval_required"]);

/** One tool: its JSON schema (typebox) for the SDK, and the call recorded with its words (§4.4). */
function addTool<S extends TSchema>(app: Reelix, server: McpServer, client: McpClient, name: string, description: string, input: S, fn: (args: Static<S>) => Promise<Record<string, unknown>>): void {
	server.registerTool(name, { description, inputSchema: fromJsonSchema(JSON.parse(JSON.stringify(input))) as never }, (async (args: unknown): Promise<Answer> => {
		const started = Date.now();
		try {
			if (!Value.Check(input, args)) throw new ReelixError("invalid_input", "Arguments do not match the tool schema.");
			// Fields copied by name into a new object, then every string redacted (§4.2).
			const answer = redactDeep(app, await fn(args));
			recordMcpCall(app, { client: client.id, tool: name, ms: Date.now() - started, outcome: "ok", input: args });
			return { content: [{ type: "text", text: JSON.stringify(answer) }], structuredContent: answer };
		} catch (e) {
			const code = e instanceof ReelixError ? e.code : "error";
			recordMcpCall(app, { client: client.id, tool: name, ms: Date.now() - started, outcome: REFUSED.has(code) ? "refused" : "error", input: args });
			return { content: [{ type: "text", text: app.redact(errorMessage(e)) }], isError: true };
		}
	}) as never);
}

/** The tools a client sees (§4.2, §5.1). Only clients with the ask grant may start a run. */
function mcpServerFor(app: Reelix, client: McpClient, asks: McpAsks | undefined): McpServer {
	const server = new McpServer({ name: "reelix", version: "0.1.0" });
	const actor = `mcp:${client.id}`;
	const read = async (op: string, input: unknown) => (await runOperation(app, op, input, { actor })).output as never;
	addTool(app, server, client, "reelix_library", "Titles in the owner's Reelix library (films, shows, anime): per title its id, kind, name, original name, year and number of files. Optional `query` narrows by name.", Type.Object({ query: Type.Optional(Type.String({ description: "part of a title's name" })) }), async (i: { query?: string }) => libraryAnswer(await read("library.list", {}), i.query));
	addTool(
		app,
		server,
		client,
		"reelix_title",
		"Identify a film or show by name (and year) through TMDB: the match, with whether it is in the library and, for a show, each season's episode count and how many episodes are held; or candidates to choose from.",
		Type.Object({ query: Type.String({ description: "a name, a TMDB or IMDb link or ID, or a release name" }), year: Type.Optional(Type.Integer()) }),
		async (i: { query: string; year?: number }) => titleAnswer(app, await read("title.find", { query: i.query, year: i.year })),
	);
	addTool(app, server, client, "reelix_downloads", "Reelix's downloads, or one by hash: hash, name, title, state, progress (0-1), size in bytes and estimated seconds left.", Type.Object({ hash: Type.Optional(Type.String({ description: "a download's hash, or its first 6+ characters" })) }), async (i: { hash?: string }) => downloadsAnswer(await read("download.status", i.hash ? { hash: i.hash } : { all_titles: true })));
	addTool(app, server, client, "reelix_collections", "The owner's collections (living groupings of films, shows and anime, including unowned titles): id, name, notes, locked state, and owned/missing counts.", Type.Object({ query: Type.Optional(Type.String({ description: "filter by name or notes" })) }), async (i: { query?: string }) => collectionsListAnswer(await read("collections.list", i.query ? { query: i.query } : {}), i.query));
	addTool(app, server, client, "reelix_collection", "Read one collection's notes, custom order, members, ownership status and item notes.", Type.Object({ id: Type.String({ description: "collection id (col_...)" }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })), offset: Type.Optional(Type.Integer({ minimum: 0 })) }), async (i: { id: string; limit?: number; offset?: number }) => collectionDetailAnswer(await read("collections.get", i)));
	if (client.may_ask && asks) {
		addTool(
			app,
			server,
			client,
			"reelix_ask",
			`Hand a request in words to Reelix's own assistant: find a title, choose a release${client.may_download ? ", start a download" : ""}, check on something. Returns a handle and a state: working, waiting_for_owner (the owner must decide in Reelix; nothing you do approves it), done, failed or stopped. Send your own unique request_id: the same one returns the same request, so a retry never starts a second run. One request at a time.`,
			Type.Object({ request: Type.String({ minLength: 1, maxLength: 4000 }), request_id: Type.String({ minLength: 1, maxLength: 200, description: "your own id for this request; reuse it to retry" }), wait_seconds: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_WAIT_S, description: "wait up to this long for an answer (default 30)" })) }),
			async (i: { request: string; request_id: string; wait_seconds?: number }) => await asks.ask(client, { ...i, wait_seconds: i.wait_seconds ?? 30 }),
		);
	}
	if (asks) addTool(app, server, client, "reelix_status", "The state of this client's request made with reelix_ask, by its handle.", Type.Object({ handle: Type.String(), wait_seconds: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_WAIT_S })) }), async (i) => asks.status(client, i.handle, i.wait_seconds));
	return server;
}

/** `POST /mcp` on the web server; GET and DELETE are 405 (no streams, no sessions). */
export function mcpRoutes(api: Hono, app: Reelix, asks?: McpAsks): void {
	const limit = new RateLimit();
	// Wrong tokens are counted here alone: the web sign-in keeps its own count (§4.3).
	const wrong = new AttemptLimit();
	const build = (clientId: string | undefined) => {
		const client = clientId ? getMcpClient(app, clientId) : undefined;
		if (!client) throw new ReelixError("revoked", "unknown client");
		return mcpServerFor(app, client, asks);
	};
	// Revision 2026-07-28 through the SDK's handler; the 2025-11-25 handshake through its stateless transport, answering JSON.
	const modern = createMcpHandler((ctx) => build(ctx.authInfo?.clientId), { legacy: "reject" });
	const legacy = async (req: Request, clientId: string) => {
		const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		await build(clientId).connect(transport);
		return transport.handleRequest(req);
	};

	api.all("/mcp", async (c: Context<{ Bindings: { incoming?: { socket?: { remoteAddress?: string } } } }>) => {
		const door = mcpDoor(app, c.env?.incoming?.socket?.remoteAddress ?? "", { host: c.req.header("host"), forwardedProto: c.req.header("x-forwarded-proto"), forwardedFor: c.req.header("x-forwarded-for") });
		if (!door.ok) return c.json({ error: door.error }, door.status);
		const origin = c.req.header("origin");
		if (origin !== undefined && !originAllowed(app, origin, c.req.header("host"))) return c.json({ error: "cross-site request refused" }, 403);
		if (c.req.method !== "POST") return c.body(null, 405, { allow: "POST" });
		if (!wrong.allowed(door.from)) return c.json({ error: "too many attempts with a wrong token; wait 15 minutes" }, 429);
		const token = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
		const client = token ? clientOfToken(app, token) : undefined;
		if (!client) {
			wrong.failed(door.from);
			return c.json({ error: "a valid token is needed: Authorization: Bearer <token>" }, 401, { "www-authenticate": 'Bearer realm="reelix"' });
		}
		wrong.succeeded(door.from);
		if (!limit.allow(client.id)) return c.json({ error: `at most ${PER_MINUTE} calls a minute` }, 429, { "retry-after": "60" });
		const req = c.req.raw;
		return (await isLegacyRequest(req)) ? legacy(req, client.id) : modern.fetch(req, { authInfo: { token: "", clientId: client.id, scopes: [] } });
	});
}
