import { createHash, randomBytes } from "node:crypto";
import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import type { CollectionDetail, CollectionSummary } from "./collections.ts";
import { json } from "./db.ts";
import type { DownloadView } from "./downloads.ts";
import { dismissInbox } from "./inbox.ts";
import { tr } from "./i18n.ts";
import { haveInLibrary } from "./library.ts";
import { type Operation, defineOperation, setMcpCheck } from "./registry.ts";
import { overCap, spentToday } from "./spend.ts";
import { type Candidate, type FindResult, type Title, getTitle } from "./titles.ts";
import { ReelixError, newId, nowIso } from "./util.ts";

/**
 * Reelix as an MCP server (docs/mcp-server.md): the clients the owner connected, what each may reach, and the locks
 * the registry applies to them. Their actor is `mcp:<client>` for an exact read and `mcp:<client>:<run>` inside an ask.
 */

export type McpLimits = { asks_per_day: number; downloads_per_day: number; tokens_per_day: number; usd_per_day: number };
export type McpClient = { id: string; name: string; kind: McpClientKind; may_ask: boolean; may_download: boolean; limits: McpLimits; created_at: string; last_used_at: string | null; revoked_at: string | null };
export type McpClientKind = "claude_code" | "other";

/** A new client's day (§5.4); a token count or cost of 0 is none. */
const MCP_DAY_LIMITS: McpLimits = { asks_per_day: 50, downloads_per_day: 10, tokens_per_day: 0, usd_per_day: 0 };
/** One ask (§5.4): its tool calls, the downloads it starts, and its minutes of work. */
export const MCP_RUN_LIMITS = { tool_calls: 30, downloads: 3, work_ms: 10 * 60_000 } as const;
export const MCP_QUESTION_MS = 24 * 3_600_000;

/** Deny by default (§4.2): the operations the exact reads run. Nothing else exists for a client. */
const MCP_READ_OPERATIONS: readonly string[] = ["library.list", "title.find", "download.status", "collections.list", "collections.get"];
/** What an ask's session reaches (§5.2), and nothing else, whichever tool asks. */
const MCP_SESSION_OPERATIONS: readonly string[] = [...MCP_READ_OPERATIONS, "title.trending", "release.search", "release.files", "download.add", "download.remove"];

/** `mcp:<client>` or `mcp:<client>:<run>`. */
export function mcpActor(actor: string): { client: string; run?: string } | undefined {
	const m = /^mcp:([^:]+)(?::(.+))?$/.exec(actor);
	return m ? { client: m[1]!, run: m[2] } : undefined;
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Local midnight as an ISO time: every daily count starts there. */
function dayStart(at = new Date()): string {
	const d = new Date(at);
	d.setHours(0, 0, 0, 0);
	return d.toISOString();
}

type ClientRow = { id: string; name: string; kind: McpClientKind; token_hash: string; may_ask: number; may_download: number; limits_json: string; created_at: string; last_used_at: string | null; revoked_at: string | null };

const toClient = (r: ClientRow): McpClient => ({ id: r.id, name: r.name, kind: r.kind, may_ask: !!r.may_ask, may_download: !!r.may_download, limits: { ...MCP_DAY_LIMITS, ...json<Partial<McpLimits>>(r.limits_json, {}) }, created_at: r.created_at, last_used_at: r.last_used_at, revoked_at: r.revoked_at });

export function getMcpClient(app: Reelix, id: string): McpClient | undefined {
	const r = app.db.prepare("SELECT * FROM mcp_clients WHERE id = ?").get(id) as ClientRow | undefined;
	return r ? toClient(r) : undefined;
}

/** The client a bearer token belongs to, if it is not revoked. Marks it used. */
export function clientOfToken(app: Reelix, token: string): McpClient | undefined {
	if (!/^rxm_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
	const r = app.db.prepare("SELECT * FROM mcp_clients WHERE token_hash = ? AND revoked_at IS NULL").get(hashToken(token)) as ClientRow | undefined;
	if (!r) return undefined;
	app.db.prepare("UPDATE mcp_clients SET last_used_at = ? WHERE id = ?").run(nowIso(), r.id);
	return toClient(r);
}

/** The client of an actor, refused when it is gone or revoked (§5.4: the grant is checked again). */
export function liveClient(app: Reelix, client: string): McpClient {
	const c = getMcpClient(app, client);
	if (!c || c.revoked_at) throw new ReelixError("revoked", "This client's access was revoked by the owner.");
	return c;
}

/** What a client spent today on models, counted under `mcp:<client>`. */
export const mcpSpentToday = (app: Reelix, client: string) => spentToday(app, `mcp:${client}`);

/** Why an admitted run cannot continue today (§5.4). */
export function mcpCapReached(app: Reelix, c: McpClient): string | undefined {
	if (mcpAsksToday(app, c.id) > c.limits.asks_per_day) return tr(app, "mcp.askCap", { limit: c.limits.asks_per_day });
	const own = mcpSpentToday(app, c.id);
	if (overCap(own.tokens, c.limits.tokens_per_day) || overCap(own.usd, c.limits.usd_per_day)) return tr(app, "mcp.clientCap");
	const bg = spentToday(app, "background");
	const l = app.config.limits;
	if (overCap(bg.usd, l.background_daily_usd) || overCap(bg.tokens, l.background_daily_tokens)) return tr(app, "mcp.backgroundCap");
	return undefined;
}

/** Downloads a client's runs started since `since`, or one run's: every add that did not fail counts. */
export function mcpDownloads(app: Reelix, actor: { client: string; run?: string }, since?: string): number {
	const who = actor.run ? "actor = ?" : "actor GLOB ?";
	const value = actor.run ? `mcp:${actor.client}:${actor.run}` : `mcp:${actor.client}:*`;
	return (app.db.prepare(`SELECT COUNT(*) n FROM actions WHERE op = 'download.add' AND ${who} AND status != 'failed'${since ? " AND started_at >= ?" : ""}`).get(...(since ? [value, since] : [value])) as { n: number }).n;
}

/**
 * The name of the client whose ask added a download, by the ledger. Such a download never starts an ordinary agent job:
 * that job would have a shell, outside the client's grant, limits and revocation (§5.2).
 */
export function mcpDownloadClient(app: Reelix, hash: string): string | undefined {
	const added = app.db.prepare("SELECT actor FROM actions WHERE op = 'download.add' AND actor GLOB 'mcp:*' AND status = 'succeeded' AND json_extract(output_json, '$.hash') = ? ORDER BY id DESC LIMIT 1").get(hash) as { actor: string } | undefined;
	const who = added && mcpActor(added.actor);
	return who && (getMcpClient(app, who.client)?.name ?? who.client);
}

export const mcpAsksToday = (app: Reelix, client: string): number => (app.db.prepare("SELECT COUNT(*) n FROM mcp_asks WHERE client = ? AND created_at >= ?").get(client, dayStart()) as { n: number }).n;

/**
 * The registry's lock for an outside agent (§4.2, §5.2, §5.4), before anything runs: the client exists and is not revoked,
 * `admin` is refused, the operation is on the list for this kind of actor, and an ask stays inside its counts.
 */
export function checkMcpRun(app: Reelix, actor: { client: string; run?: string }) {
	const c = liveClient(app, actor.client);
	const ask = app.db.prepare("SELECT 1 FROM mcp_asks a JOIN job_runs r ON r.id = a.run WHERE a.run = ? AND a.client = ? AND r.state = 'running'").get(actor.run ?? null, actor.client);
	if (!ask) throw new ReelixError("not_allowed", "This run is not an ask of this client.");
	if (!c.may_ask) throw new ReelixError("not_allowed", "This client may no longer ask the assistant.");
	const cap = mcpCapReached(app, c);
	if (cap) throw new ReelixError("limit", cap);
	return c;
}

export function countMcpTool(app: Reelix, run: string): void {
	const count = app.db.prepare("UPDATE mcp_asks SET tool_calls = tool_calls + 1 WHERE run = ? AND tool_calls < ?").run(run, MCP_RUN_LIMITS.tool_calls);
	if (!count.changes) throw new ReelixError("limit", tr(app, "mcp.toolCap", { limit: MCP_RUN_LIMITS.tool_calls }));
}

function checkMcpCall(app: Reelix, op: Operation, actor: { client: string; run?: string }, input: unknown): void {
	if (op.effect === "admin") throw new ReelixError("owner_only", `${op.name} is for the owner only.`);
	const list = actor.run ? MCP_SESSION_OPERATIONS : MCP_READ_OPERATIONS;
	if (!list.includes(op.name)) throw new ReelixError("not_allowed", `${op.name} is not available to other agents.`);
	if (!actor.run) {
		liveClient(app, actor.client);
		return;
	}
	const c = checkMcpRun(app, actor);
	countMcpTool(app, actor.run);
	if (op.name !== "download.add") return;
	const i = input as { handle?: string; magnet?: string; title_id?: string; allow_hidden?: boolean; allow_rar?: boolean };
	if (!c.may_download) throw new ReelixError("not_allowed", "This client may not start downloads.");
	if (i.magnet || i.allow_hidden || i.allow_rar || !i.handle || !i.title_id) throw new ReelixError("not_allowed", "A download from another agent takes a release handle and a title only.");
	if (mcpDownloads(app, actor) >= MCP_RUN_LIMITS.downloads) throw new ReelixError("limit", tr(app, "mcp.runDownloadCap", { limit: MCP_RUN_LIMITS.downloads }));
	if (mcpDownloads(app, { client: actor.client }, dayStart()) >= c.limits.downloads_per_day) throw new ReelixError("limit", tr(app, "mcp.dayDownloadCap", { limit: c.limits.downloads_per_day }));
}

setMcpCheck((app, op, actor, input) => {
	const who = mcpActor(actor);
	if (!who) throw new ReelixError("not_allowed", "Not a client of Reelix's MCP server.");
	checkMcpCall(app, op, who, input);
});

// ------------------------------------------------------------------ answers: fields copied by name (§4.2)

/** Every string in an answer goes through redaction: an operation's `output` is not redacted. */
export function redactDeep<T>(app: Reelix, v: T): T {
	if (typeof v === "string") return app.redact(v) as T;
	if (Array.isArray(v)) return v.map((x) => redactDeep(app, x)) as T;
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(app, x)])) as T;
	return v;
}

type LibraryOut = { titles: (Title & { file_count: number })[] };

/** `reelix_library`: per title its id, kind, name, original name, year and how many files; `query` narrows by name. */
export function libraryAnswer(o: LibraryOut, query?: string) {
	const q = query?.trim().toLowerCase();
	const titles = o.titles.filter((t) => !q || [t.name, t.original_name ?? "", ...t.names].some((n) => n.toLowerCase().includes(q)));
	return { titles: titles.map((t) => ({ id: t.id, kind: t.kind, name: t.name, original_name: t.original_name, year: t.year, files: t.file_count })) };
}

const candidateFields = (c: Candidate) => ({ id: c.id, kind: c.kind, name: c.name, original_name: c.original_name ?? null, year: c.year ?? null, overview: c.overview ?? null });

/** `reelix_title`: the match (with whether it is in the library and each season's episodes held) or the candidates. */
export function titleAnswer(app: Reelix, o: FindResult) {
	if (!o.resolved) return { candidates: o.candidates.map(candidateFields) };
	const t = getTitle(app, o.resolved.id) ?? o.resolved;
	const have = haveInLibrary(app, t);
	const seasons = t.kind === "tv" ? t.seasons.filter((s) => s.season_number > 0).map((s) => ({ season: s.season_number, episodes: s.episode_count, held: new Set(have.episodes.filter((e) => e.season === s.season_number).map((e) => e.episode)).size })) : undefined;
	return { match: { id: t.id, kind: t.kind, name: t.name, original_name: t.original_name, year: t.year, overview: t.overview, in_library: have.files.length > 0 || !!have.folder, ...(seasons ? { seasons } : {}) } };
}

/** `reelix_downloads`: hash, name, title name, state, progress, size and estimate. No reasons, notes or paths. */
export function downloadsAnswer(o: DownloadView[]) {
	return {
		downloads: o.map((d) => ({ hash: d.hash, name: d.name, title: d.title_name ?? null, state: d.state, progress: Math.round((d.live?.progress ?? d.progress) * 1000) / 1000, size: d.live?.size ?? d.size ?? null, eta_seconds: d.live?.etaSeconds ?? null })),
	};
}

/** `title_trending` inside an ask: id, kind, name, year and whether it is in the library. */
export function trendingAnswer(o: { items: { id: string; kind?: string; name: string; year?: number | null; in_library?: boolean }[] }) {
	return { items: o.items.map((x) => ({ id: x.id, kind: x.kind ?? null, name: x.name, year: x.year ?? null, in_library: !!x.in_library })) };
}

/** Shared strict allowlisted projection for `reelix_collections` / `collections_list` (no paths, cover internals, or provenance). */
export function collectionsListAnswer(o: { collections: CollectionSummary[] }, query?: string) {
	const q = query?.trim().toLowerCase();
	const list = q ? o.collections.filter((c) => c.name.toLowerCase().includes(q) || c.notes.toLowerCase().includes(q)) : o.collections;
	return {
		collections: list.map((c) => ({
			id: c.id,
			name: c.name,
			notes: c.notes,
			locked: c.locked,
			item_count: c.item_count,
			owned_count: c.owned_count,
			missing_count: c.missing_count,
			updated_at: c.updated_at,
		})),
	};
}

/** Shared strict allowlisted projection for `reelix_collection` / `collections_get` (no exclusions, paths, or provenance). */
export function collectionDetailAnswer(d: CollectionDetail) {
	return {
		id: d.id,
		name: d.name,
		notes: d.notes,
		locked: d.locked,
		total_items: d.total_items,
		owned_count: d.owned_count,
		missing_count: d.missing_count,
		limit: d.limit,
		offset: d.offset,
		updated_at: d.updated_at,
		items: d.items.map((it) => ({
			position: it.position,
			title_id: it.title_id,
			kind: it.kind,
			media_class: it.media_class,
			name: it.name,
			original_name: it.original_name,
			year: it.year,
			in_library: it.in_library,
			file_count: it.file_count,
			note: it.note,
		})),
	};
}

// ------------------------------------------------------------------ the calls a client made (§4.4)

const KEEP_CALLS_DAYS = 30;
const MCP_WORDS_MAX = 2000;

export function recordMcpCall(app: Reelix, c: { client: string; tool: string; ms: number; outcome: "ok" | "error" | "refused"; input: unknown }): void {
	const words = JSON.stringify(redactDeep(app, c.input ?? {})).slice(0, MCP_WORDS_MAX);
	app.db.prepare("INSERT INTO mcp_calls (client, tool, at, duration_ms, outcome, words) VALUES (?, ?, ?, ?, ?, ?)").run(c.client, c.tool, nowIso(), Math.round(c.ms), c.outcome, words);
	pruneMcpCalls(app);
}

export function pruneMcpCalls(app: Reelix): void {
	app.db.prepare("DELETE FROM mcp_calls WHERE at < ?").run(new Date(Date.now() - KEEP_CALLS_DAYS * 86_400_000).toISOString());
}

export type McpCall = { tool: string; at: string; duration_ms: number; outcome: string; words: string };

/** Each client, today's use and its last 20 calls; never a token. */
export function listMcpClients(app: Reelix) {
	const since = dayStart();
	return (app.db.prepare("SELECT * FROM mcp_clients ORDER BY created_at").all() as ClientRow[]).map((r) => {
		const c = toClient(r);
		const calls = (app.db.prepare("SELECT COUNT(*) n FROM mcp_calls WHERE client = ? AND at >= ?").get(c.id, since) as { n: number }).n;
		const spent = mcpSpentToday(app, c.id);
		return {
			...c,
			today: { calls, asks: mcpAsksToday(app, c.id), downloads: mcpDownloads(app, { client: c.id }, since), tokens: spent.tokens, usd: spent.usd },
			last_calls: app.db.prepare("SELECT tool, at, duration_ms, outcome, words FROM mcp_calls WHERE client = ? ORDER BY id DESC LIMIT 20").all(c.id) as McpCall[],
		};
	});
}

// ------------------------------------------------------------------ operations (§4.4)

const Kind = Type.Union([Type.Literal("claude_code"), Type.Literal("other")]);
const ClientName = Type.String({ minLength: 1, maxLength: 80, pattern: "\\S" });
const Limits = Type.Object({
	asks_per_day: Type.Optional(Type.Integer({ minimum: 0 })),
	downloads_per_day: Type.Optional(Type.Integer({ minimum: 0 })),
	tokens_per_day: Type.Optional(Type.Integer({ minimum: 0, description: "0: none" })),
	usd_per_day: Type.Optional(Type.Number({ minimum: 0, description: "0: none" })),
});

const clientLine = (c: ReturnType<typeof listMcpClients>[number]) =>
	`${c.id} | ${c.name} (${c.kind}) | ${c.revoked_at ? `revoked ${c.revoked_at.slice(0, 16)}` : `reads${c.may_ask ? ", may ask" : ""}${c.may_download ? ", may download" : ""}`} | last used ${c.last_used_at?.slice(0, 16) ?? "never"} | today ${c.today.calls} calls, ${c.today.asks} asks, ${c.today.downloads} downloads${c.last_calls.length ? `\n  last: ${c.last_calls.slice(0, 5).map((x) => `${x.at.slice(0, 16)} ${x.tool} ${x.outcome} ${x.words.slice(0, 80)}`).join("\n  last: ")}` : ""}`;

defineOperation({
	name: "mcp.clients",
	summary: "The other agents the owner connected to Reelix's MCP server, what each may do and what each asked lately",
	effect: "read",
	input: Type.Object({}),
	run: async (ctx) => listMcpClients(ctx.app),
	toText: (o: ReturnType<typeof listMcpClients>) => o.map(clientLine).join("\n") || "No other agents are connected.",
});

defineOperation({
	name: "mcp.client_add",
	summary: "Connect another agent: a client with its own token, shown once (owner only)",
	effect: "admin",
	input: Type.Object({ name: ClientName, kind: Type.Optional(Kind) }),
	positional: ["name"],
	// The token is in the answer once and nowhere else: not in the ledger.
	recordOutput: (o: { client: McpClient }) => ({ client: o.client }),
	async run(ctx, i) {
		const token = `rxm_${randomBytes(32).toString("base64url")}`;
		const id = newId("mc_");
		ctx.app.db.prepare("INSERT INTO mcp_clients (id, name, kind, token_hash, limits_json, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, ctx.app.redact(i.name.trim()), i.kind ?? "claude_code", hashToken(token), JSON.stringify(MCP_DAY_LIMITS), nowIso());
		return { client: getMcpClient(ctx.app, id)!, token };
	},
	toText: (o: { client: McpClient }) => `Added ${o.client.name} (${o.client.id}). Its token is shown once, on the owner's screen.`,
});

defineOperation({
	name: "mcp.client_change",
	summary: "Change a connected agent's name, whether it may ask the assistant or start downloads, and its daily limits (owner only)",
	effect: "admin",
	input: Type.Object({ id: Type.String(), name: Type.Optional(ClientName), may_ask: Type.Optional(Type.Boolean()), may_download: Type.Optional(Type.Boolean()), limits: Type.Optional(Limits) }),
	positional: ["id"],
	async run(ctx, i) {
		const c = liveClient(ctx.app, i.id);
		ctx.app.db
			.prepare("UPDATE mcp_clients SET name = ?, may_ask = ?, may_download = ?, limits_json = ? WHERE id = ?")
			.run(i.name === undefined ? c.name : ctx.app.redact(i.name.trim()), Number(i.may_ask ?? c.may_ask), Number(i.may_download ?? c.may_download), JSON.stringify({ ...c.limits, ...i.limits }), c.id);
		return getMcpClient(ctx.app, c.id)!;
	},
	toText: (c: McpClient) => `${c.name}: ${c.may_ask ? "may ask" : "reads only"}${c.may_download ? ", may start downloads" : ""}.`,
});

defineOperation({
	name: "mcp.client_revoke",
	summary: "Cut a connected agent off: its token stops working, its runs end and its open questions go (owner only)",
	effect: "admin",
	input: Type.Object({ id: Type.String() }),
	positional: ["id"],
	async run(ctx, i) {
		const c = liveClient(ctx.app, i.id);
		ctx.app.db.prepare("UPDATE mcp_clients SET revoked_at = ? WHERE id = ?").run(nowIso(), c.id);
		// Its open questions are dismissed and their unused approval records dropped (§5.4); the server ends its runs.
		const prefix = `mcp:${c.id}:*`;
		for (const it of ctx.app.db.prepare("SELECT id FROM inbox WHERE status = 'open' AND source GLOB ?").all(prefix) as { id: string }[]) dismissInbox(ctx.app, it.id);
		ctx.app.db.prepare("DELETE FROM approvals WHERE requested_by GLOB ? AND used_at IS NULL").run(prefix);
		ctx.app.emit({ type: "mcp.revoked", client: c.id });
		return getMcpClient(ctx.app, c.id)!;
	},
	toText: (c: McpClient) => `${c.name} is cut off.`,
});
