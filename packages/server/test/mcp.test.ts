import assert from "node:assert/strict";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Hono } from "hono";
import { MCP_RUN_LIMITS, addInbox, answerInbox, approvalRequest, createApproval, destructiveApproval, dismissInbox, hasApproval, listMcpClients, nowIso, openDb, runOperation, spendDay } from "@reelix/core";
import { insertTitle, tempApp } from "../../core/test/helpers.ts";
import { startFakeTmdb } from "../../core/test/fakes/tmdb.ts";
import { AgentHost, REPO_ROOT } from "../src/agent/host.ts";
import { buildMcpTools } from "../src/agent/mcp-tools.ts";
import { mcpSystemPrompt } from "../src/agent/prompt.ts";
import { JobRunner } from "../src/jobs.ts";
import { MCP_ASK, McpAsks } from "../src/mcp-ask.ts";
import { webApp } from "../src/http.ts";
import { addressMatches, mcpDoor, mcpRoutes } from "../src/mcp.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startPlugins } from "@reelix/plugin-testing";
import { makeTorrent } from "../../core/test/fakes/bencode.ts";
import { startFakeQb } from "../../../plugins/qbittorrent/test/fake-qbittorrent.ts";
import { Watcher } from "../src/watcher.ts";

type App = ReturnType<typeof tempApp>["app"];

async function addClient(app: App, o: { may_ask?: boolean; may_download?: boolean; name?: string } = {}) {
	const r = await runOperation(app, "mcp.client_add", { name: o.name ?? "Home Assistant" }, { actor: "owner:web" });
	const { client, token } = r.output as { client: { id: string }; token: string };
	if (o.may_ask || o.may_download) await runOperation(app, "mcp.client_change", { id: client.id, may_ask: !!o.may_ask, may_download: !!o.may_download }, { actor: "owner:web" });
	return { id: client.id, token, actionId: r.actionId! };
}

/** The web server's `/mcp`, reached as if from `from`. */
function door(app: App, asks?: McpAsks, from = "127.0.0.1") {
	const api = new Hono();
	mcpRoutes(api, app, asks);
	return doorOf(api, from);
}

function doorOf(api: Hono, from: string) {
	// As Node's server hands it over: the connecting address, and the Host header the client sent.
	const fetch = (input: string | URL | Request, init?: RequestInit) => {
		const req = new Request(input, init);
		if (!req.headers.has("host")) req.headers.set("host", new URL(req.url).host);
		return Promise.resolve(api.fetch(req, { incoming: { socket: { remoteAddress: from } } }));
	};
	return { fetch, post: (headers: Record<string, string>, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }) => fetch("http://localhost:7878/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) }) };
}

async function connect(app: App, token: string, mode: unknown, asks?: McpAsks) {
	const d = door(app, asks);
	const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } } as never);
	await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost:7878/mcp"), { fetch: d.fetch as never, authProvider: { token: async () => token } }));
	return client;
}

const answerOf = (r: any) => JSON.parse(r.content[0].text);

// ------------------------------------------------------------------ stage 1, step 1: the pinned SDK serves both revisions

for (const [mode, version] of [[{ pin: "2026-07-28" }, "2026-07-28"], ["legacy", "2025-11-25"], ["auto", "2026-07-28"]] as const) {
	test(`the SDK serves revision ${version} from the Hono route (client mode ${JSON.stringify(mode)})`, async () => {
		const { app } = tempApp();
		insertTitle(app, { id: "movie:1", kind: "movie", tmdb_id: 1, name: "Sintel", year: 2010 });
		app.db.prepare("UPDATE titles SET library_folder = '/media/library/Movies/Sintel (2010)', notes = 'the owner''s private note' WHERE id = 'movie:1'").run();
		const { token } = await addClient(app);
		const client = await connect(app, token, mode);
		assert.equal((client as any).getNegotiatedProtocolVersion?.() ?? (client.transport as any)?.protocolVersion, version);
		const tools = await client.listTools();
		assert.deepEqual(tools.tools.map((t) => t.name).sort(), ["reelix_collection", "reelix_collections", "reelix_downloads", "reelix_library", "reelix_title"]);
		const r = await client.callTool({ name: "reelix_library", arguments: {} });
		assert.deepEqual(answerOf(r), { titles: [{ id: "movie:1", kind: "movie", name: "Sintel", original_name: "Sintel", year: 2010, files: 0 }] });
		await client.close();
		app.close();
	});
}

test("a legacy request is answered with one JSON object, not a stream; GET and DELETE are 405", async () => {
	const { app } = tempApp();
	const { token } = await addClient(app);
	const d = door(app);
	const init = await d.post({ authorization: `Bearer ${token}` }, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
	assert.equal(init.status, 200);
	assert.match(init.headers.get("content-type") ?? "", /application\/json/);
	assert.equal((await init.json()).result.protocolVersion, "2025-11-25");
	assert.equal(init.headers.get("mcp-session-id"), null, "no session id");
	for (const method of ["GET", "DELETE"]) assert.equal((await d.fetch("http://localhost:7878/mcp", { method, headers: { authorization: `Bearer ${token}` } })).status, 405);
	app.close();
});

test("a 2026-07-28 request whose Mcp-Method header disagrees with its body is refused by the SDK", async () => {
	const { app } = tempApp();
	const { token } = await addClient(app);
	const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
	const r = await door(app).post({ authorization: `Bearer ${token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" }, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: meta } });
	assert.equal(r.status, 400);
	app.close();
});

// ------------------------------------------------------------------ the door (§4.3)

test("the network rule: this machine, a listed tunnel, a listed proxy that says https; never the plain network", () => {
	const { app } = tempApp();
	const host = "localhost:7878";
	assert.deepEqual(mcpDoor(app, "127.0.0.1", { host }), { ok: true, from: "127.0.0.1" });
	assert.equal(mcpDoor(app, "::1", { host: "[::1]:7878" }).ok, true);
	assert.equal(mcpDoor(app, "::ffff:127.0.0.1", { host: "127.0.0.1" }).ok, true);
	assert.equal(mcpDoor(app, "127.0.0.1", { host, forwardedProto: "https" }).ok, false, "a loopback proxy must be listed");
	// A relay on this machine that adds no header still passes on the name its caller used.
	for (const relayed of ["nas.lan:8080", "192.168.1.5:7878", "localhost.evil.example", "[2001:db8::5]:7878", "", undefined]) assert.equal(mcpDoor(app, "127.0.0.1", { host: relayed }).ok, false, `relayed for ${relayed}`);
	assert.equal(mcpDoor(app, "192.168.1.20", {}).ok, false, "the home network, unlisted");
	app.setConfig("mcp.allow_from", [
		{ address: "10.8.0.0/24", via: "tunnel" },
		{ address: "192.168.1.5", via: "proxy" },
		{ address: "127.0.0.1", via: "proxy" },
	]);
	assert.deepEqual(mcpDoor(app, "::ffff:10.8.0.7", { host: "nas.vpn:7878" }), { ok: true, from: "10.8.0.7" });
	assert.equal(mcpDoor(app, "10.8.1.7", {}).ok, false);
	assert.equal(mcpDoor(app, "192.168.1.5", {}).ok, false, "the proxy did not say https");
	assert.equal(mcpDoor(app, "192.168.1.5", { forwardedProto: "http" }).ok, false);
	assert.equal(mcpDoor(app, "127.0.0.1", { forwardedProto: "http" }).ok, false);
	assert.equal(mcpDoor(app, "192.168.1.5", { forwardedProto: "https, http" }).ok, false);
	assert.deepEqual(mcpDoor(app, "192.168.1.5", { forwardedProto: "https", forwardedFor: "6.6.6.6, 203.0.113.9" }), { ok: true, from: "203.0.113.9" });
	assert.equal(mcpDoor(app, "192.168.1.6", { forwardedProto: "https" }).ok, false, "only the listed proxy may say so");
	assert.equal(addressMatches("2001:db8::5", "2001:db8::/64"), true);
	assert.equal(addressMatches("192.168.1.5", "not an address"), false);
	assert.equal(addressMatches("192.168.1.5", "192.168.1.0/99"), false);
	app.close();
});

test("the door refuses the plain network, another site's Origin, no token and a wrong one, with the sign-in limit", async () => {
	const { app } = tempApp();
	const { token } = await addClient(app);
	assert.equal((await door(app, undefined, "192.168.1.20").post({ authorization: `Bearer ${token}` })).status, 403, "a valid token over the plain network is refused");
	assert.equal((await door(app).post({ authorization: `Bearer ${token}`, origin: "https://evil.example" })).status, 403);
	app.setConfig("web.allowed_origins", ["https://reelix.example.net"]);
	assert.equal((await door(app).post({ authorization: `Bearer ${token}`, origin: "https://reelix.example.net" })).status, 200, "an origin Reelix allows");
	const none = await door(app).post({});
	assert.equal(none.status, 401);
	assert.match(none.headers.get("www-authenticate") ?? "", /^Bearer/);
	const d = door(app, undefined, "127.0.0.2");
	for (let i = 0; i < 4; i++) assert.equal((await d.post({ authorization: "Bearer wrong" })).status, 401);
	assert.equal((await d.post({ authorization: "Bearer wrong" })).status, 401, "the fifth wrong token");
	assert.equal((await d.post({ authorization: `Bearer ${token}` })).status, 429, "then even a right one waits");
	assert.equal((await door(app).post({ authorization: `Bearer ${token}` })).status, 200, "counted per address");
	assert.equal((await door(app).post({ authorization: `Bearer ${token}`, host: "nas.lan:8080" })).status, 403, "a valid token relayed by something on this machine");
	app.close();
});

test("wrong passwords at the web sign-in, whatever address they claim, never lock a client out of /mcp", async () => {
	const { app } = tempApp();
	const { token } = await addClient(app);
	// The web server as it runs: the sign-in and `/mcp` in one app.
	const api = webApp({ app, host: { listThreads: () => [] } as never, jobs: {} as never });
	const login = (claimed: string) => api.request("http://localhost:7878/api/login", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": claimed }, body: JSON.stringify({ password: "wrong" }) });
	for (const claimed of ["127.0.0.9", "mcp:127.0.0.9"]) {
		for (let i = 0; i < 5; i++) assert.equal((await login(claimed)).status, 401);
		assert.equal((await login(claimed)).status, 429, "the sign-in itself waits");
	}
	assert.equal((await doorOf(api, "127.0.0.9").post({ authorization: `Bearer ${token}` })).status, 200);
	app.close();
});

// ------------------------------------------------------------------ clients and tokens (§4.3, §4.4)

test("a token is shown once, kept only as a hash and never in the ledger; the client operations are the owner's", async () => {
	const { app } = tempApp();
	const { id, token, actionId } = await addClient(app);
	assert.match(token, /^rxm_[\w-]{43}$/);
	const row = app.db.prepare("SELECT * FROM mcp_clients WHERE id = ?").get(id) as any;
	assert.notEqual(row.token_hash, token);
	assert.equal(row.token_hash.length, 64);
	const ledger = app.db.prepare("SELECT input_json, output_json FROM actions WHERE id = ?").get(actionId) as any;
	assert.ok(!ledger.output_json.includes(token) && !ledger.input_json.includes(token));
	assert.ok(!JSON.stringify(listMcpClients(app)).includes(token));
	assert.ok(!JSON.stringify(listMcpClients(app)).includes(row.token_hash), "not even the hash is listed");
	for (const actor of ["agent:t1", "job:j1", "plugin:p", `mcp:${id}`]) {
		await assert.rejects(runOperation(app, "mcp.client_add", { name: "x" }, { actor }), (e: any) => e.code === "owner_only");
		await assert.rejects(runOperation(app, "mcp.client_revoke", { id }, { actor }));
	}
	assert.equal(((await runOperation(app, "mcp.clients", {}, { actor: "agent:t1" })).output as unknown[]).length, 1, "the assistant can say which clients exist");
	app.close();
});

test("mcp.client_add and mcp.clients omit kind, and Migration #29 drops mcp_clients.kind while keeping rows", async () => {
	const { app, root } = tempApp();
	const r = await runOperation(app, "mcp.client_add", { name: "Home Assistant" }, { actor: "owner:web" });
	const added = (r.output as { client: Record<string, unknown> }).client;
	assert.equal("kind" in added, false);
	const listed = (await runOperation(app, "mcp.clients", {}, { actor: "owner:web" })).output as Record<string, unknown>[];
	assert.equal(listed.length, 1);
	assert.equal("kind" in listed[0]!, false);
	assert.equal("kind" in listMcpClients(app)[0]!, false);

	// Rewind to v28 with a legacy `kind` column and two rows, then re-open to replay Migration #29.
	app.db.exec("DELETE FROM mcp_clients; ALTER TABLE mcp_clients ADD COLUMN kind TEXT NOT NULL DEFAULT 'other'; UPDATE schema_version SET v = 28;");
	app.db.prepare("INSERT INTO mcp_clients (id, name, kind, token_hash, limits_json, created_at) VALUES (?, ?, ?, ?, '{}', ?)").run("mc_1", "Legacy One", "legacy", "1".repeat(64), nowIso());
	app.db.prepare("INSERT INTO mcp_clients (id, name, kind, token_hash, limits_json, created_at) VALUES (?, ?, ?, ?, '{}', ?)").run("mc_2", "Legacy Two", "other", "2".repeat(64), nowIso());
	app.close();

	const db = openDb(join(root, "data", "reelix.db"));
	try {
		assert.equal((db.prepare("SELECT v FROM schema_version").get() as { v: number }).v, 29);
		const cols = (db.prepare("PRAGMA table_info('mcp_clients')").all() as { name: string }[]).map((c) => c.name);
		assert.equal(cols.includes("kind"), false);
		const rows = (db.prepare("SELECT id, name FROM mcp_clients ORDER BY id").all() as { id: string; name: string }[]).map((row) => ({ id: row.id, name: row.name }));
		assert.deepEqual(rows, [
			{ id: "mc_1", name: "Legacy One" },
			{ id: "mc_2", name: "Legacy Two" },
		]);
	} finally {
		db.close();
	}
});

// ------------------------------------------------------------------ the list (§4.2, §5.2)

test("deny by default: a client's reads reach the three operations only; admin is always refused", async () => {
	const { app } = tempApp();
	const { id } = await addClient(app, { may_ask: true, may_download: true });
	const actor = `mcp:${id}`;
	for (const op of ["title.show", "library.remove", "download.add", "download.remove", "config.show", "secret.list", "inbox.list", "inbox.answer", "release.search", "activity", "mcp.clients", "follow.add"]) {
		await assert.rejects(runOperation(app, op, {}, { actor }), (e: any) => ["not_allowed", "owner_only", "invalid_input"].includes(e.code), op);
	}
	await assert.rejects(runOperation(app, "inbox.answer", { id: "x", answer: "y" }, { actor }), /not available to other agents/);
	await assert.rejects(runOperation(app, "config.set", { path: "language", value: "en" }, { actor }), (e: any) => e.code === "owner_only");
	await assert.rejects(runOperation(app, "proposal.decide", { id: "p", approve: true }, { actor: `${actor}:job_1` }), (e: any) => e.code === "owner_only");
	assert.ok((await runOperation(app, "library.list", {}, { actor })).output);
	await assert.rejects(runOperation(app, "library.list", {}, { actor: "mcp:mc_nobody" }), (e: any) => e.code === "revoked");
	app.close();
});

test("answers carry only their listed fields, every string redacted: no paths, notes or reasons", async () => {
	const { app } = tempApp();
	const tmdb = await startFakeTmdb();
	app.setConfig("tmdb.base_url", tmdb.url);
	app.setSecret("tmdb.api_key", tmdb.apiKey);
	app.setSecret("jackett.api_key", "SUPERSECRET123");
	insertTitle(app, { id: "tv:95396", kind: "tv", tmdb_id: 95396, name: "Severance", year: 2022 });
	app.db.prepare("UPDATE titles SET notes = 'private note', seasons_json = ?, library_folder = '/media/library/Shows/Severance' WHERE id = 'tv:95396'").run(JSON.stringify([{ season_number: 0, episode_count: 3 }, { season_number: 1, episode_count: 9 }]));
	const file = join(app.paths.root, "S01E01.mkv");
	writeFileSync(file, "video");
	const fileId = (app.db.prepare("INSERT INTO files (title_id, dest, kind, created_at) VALUES ('tv:95396', ?, 'video', ?) RETURNING id").get(file, nowIso()) as { id: number }).id;
	app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, 1, 1)").run(fileId);
	app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, reason, note, save_path, content_path, progress, size, added_at) VALUES (?, 'tv:95396', 'Severance.S01 SUPERSECRET123', 'downloading', 'the reason', 'a note', '/media/torrents', '/media/torrents/x', 0.5, 1000, ?)").run("a".repeat(40), nowIso());
	const { token } = await addClient(app);
	const client = await connect(app, token, { pin: "2026-07-28" });
	const lib = JSON.stringify(answerOf(await client.callTool({ name: "reelix_library", arguments: { query: "seve" } })));
	const title = answerOf(await client.callTool({ name: "reelix_title", arguments: { query: "tv:95396" } }));
	const dls = answerOf(await client.callTool({ name: "reelix_downloads", arguments: {} }));
	assert.deepEqual(Object.keys(title.match).sort(), ["id", "in_library", "kind", "name", "original_name", "overview", "seasons", "year"]);
	assert.equal(title.match.in_library, true);
	assert.ok(title.match.seasons.some((s: any) => s.season === 1 && s.held === 1), JSON.stringify(title.match.seasons));
	assert.deepEqual(Object.keys(dls.downloads[0]).sort(), ["eta_seconds", "hash", "name", "progress", "size", "state", "title"]);
	assert.equal(dls.downloads[0].name.includes("SUPERSECRET123"), false, "redacted");
	for (const s of [lib, JSON.stringify(title), JSON.stringify(dls)]) assert.ok(!/\/media|S01E01\.mkv|private note|the reason|a note|SUPERSECRET/.test(s), s);
	await client.close();
	await tmdb.close();
	app.close();
});

test("each call is recorded with its redacted words (2,000 characters at most), kept 30 days", async () => {
	const { app, asks } = world();
	app.setSecret("jackett.api_key", "SUPERSECRET123");
	const { id, token } = await addClient(app);
	app.db.prepare("INSERT INTO mcp_calls (client, tool, at, duration_ms, outcome, words) VALUES (?, 'old', ?, 1, 'ok', '')").run(id, new Date(Date.now() - 31 * 86_400_000).toISOString());
	const client = await connect(app, token, { pin: "2026-07-28" });
	await client.callTool({ name: "reelix_library", arguments: { query: `SUPERSECRET123 ${"x".repeat(3000)}` } });
	await client.callTool({ name: "reelix_downloads", arguments: { hash: "zz" } });
	const calls = app.db.prepare("SELECT tool, outcome, words FROM mcp_calls WHERE client = ? ORDER BY id").all(id) as any[];
	assert.deepEqual(calls.map((c) => c.tool), ["reelix_library", "reelix_downloads"], "the old call is gone");
	assert.ok(calls[0].words.length <= 2000 && !calls[0].words.includes("SUPERSECRET123"));
	assert.equal(listMcpClients(app)[0]!.today.calls, 2);
	app.db.prepare("UPDATE mcp_calls SET at = ? WHERE client = ?").run(new Date(Date.now() - 31 * 86_400_000).toISOString(), id);
	asks.start();
	assert.deepEqual(listMcpClients(app)[0]!.last_calls, [], "old calls are pruned without a new tool invocation");
	await client.close();
	app.close();
});

// ------------------------------------------------------------------ stage 2: the locks of an ask (§5.2-§5.4)

/** A stand-in for the pi host: scripted turns, no model. */
function stubHost(app: App, script: (prompt: string, threadId: string) => Promise<{ state: string; text: string; parkedOn?: string }>) {
	const prompts: string[] = [];
	/** The abort signal each turn was given, in order. */
	const signals: (AbortSignal | undefined)[] = [];
	let reached = false;
	return {
		prompts,
		signals,
		cap(v: boolean) {
			reached = v;
		},
		runtime: {},
		spendToday: () => ({ usd: 0, tokens: 0, capUsd: 1, capTokens: 1, reached }),
		createThread(name: string, kind: string, extra: any = {}) {
			const id = `t_${Math.random().toString(36).slice(2)}`;
			app.db.prepare("INSERT INTO threads (id, name, kind, job_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, kind, extra.job_run_id ?? null, nowIso(), nowIso());
			return app.db.prepare("SELECT * FROM threads WHERE id = ?").get(id);
		},
		getThread: (id: string) => app.db.prepare("SELECT * FROM threads WHERE id = ?").get(id),
		unload() {},
		async runToEnd(threadId: string, prompt: string, signal?: AbortSignal) {
			signal?.throwIfAborted();
			prompts.push(prompt);
			signals.push(signal);
			return Promise.race([script(prompt, threadId), new Promise<{ state: string; text: string }>((r) => signal?.addEventListener("abort", () => r({ state: "interrupted", text: "" }), { once: true }))]);
		},
		globalListeners: new Set(),
	};
}

async function settle(app: App, id: string, want: string[]) {
	for (let i = 0; i < 200; i++) {
		const s = (app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(id) as any).state;
		if (want.includes(s)) return s;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("run did not settle");
}

function world(script: (prompt: string, threadId: string) => Promise<{ state: string; text: string; parkedOn?: string }> = async () => ({ state: "done", text: "Found it." })) {
	const { app } = tempApp();
	const host = stubHost(app, script);
	const jobs = new JobRunner(app, host as never);
	jobs.start();
	const asks = new McpAsks(app, jobs);
	// A stopped runner touches the database no more: closing stops it first.
	const close = app.close.bind(app);
	app.close = () => (asks.stop(), jobs.stop(), close());
	return { app, host, jobs, asks };
}

const clientOf = (app: App, id: string) => listMcpClients(app).find((c) => c.id === id)!;

function runningAsk(app: App, id: string, run: string) {
	app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, created_at) VALUES (?, ?, '{}', 'running', ?)").run(run, MCP_ASK, nowIso());
	app.db.prepare("INSERT INTO mcp_asks (run, client, request_id, created_at) VALUES (?, ?, ?, ?)").run(run, id, run, nowIso());
}

test("MCP tools enforce the ask switch, a required request ID, and handle ownership", async () => {
	const { app, asks } = world();
	const first = await addClient(app, { may_ask: true });
	const second = await addClient(app);
	const a = await connect(app, first.token, { pin: "2026-07-28" }, asks);
	const b = await connect(app, second.token, "legacy", asks);
	try {
		assert.deepEqual((await b.listTools()).tools.map((t) => t.name).sort(), ["reelix_collection", "reelix_collections", "reelix_downloads", "reelix_library", "reelix_status", "reelix_title"]);
		assert.equal((await a.callTool({ name: "reelix_ask", arguments: { request: "Check the library" } })).isError, true);
		await assert.rejects(b.callTool({ name: "reelix_ask", arguments: { request: "Check the library", request_id: "first" } }), /Tool reelix_ask not found/);
		const input = { request: `Check the library. ${first.token}`, request_id: "first", wait_seconds: 5 };
		const result = answerOf(await a.callTool({ name: "reelix_ask", arguments: input }));
		assert.equal(result.state, "done");
		assert.equal(answerOf(await a.callTool({ name: "reelix_ask", arguments: input })).handle, result.handle);
		assert.equal(answerOf(await a.callTool({ name: "reelix_status", arguments: { handle: result.handle } })).state, "done");
		assert.equal((await b.callTool({ name: "reelix_status", arguments: { handle: result.handle } })).isError, true);
		assert.doesNotMatch(JSON.stringify(app.db.prepare("SELECT payload_json FROM job_runs WHERE id = ?").get(result.handle)), /rxm_/);
		assert.doesNotMatch(JSON.stringify(clientOf(app, first.id).last_calls), /rxm_/);
	} finally {
		await a.close();
		await b.close();
		app.close();
	}
});

test("the real restricted session stops at the cap before a second model call", async () => {
	const { app } = tempApp();
	const host = new AgentHost(app, { piDir: app.paths.pi, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => assert.fail("unexpected notification") });
	const fake = createFauxCore({ provider: "mcp-test", models: [{ id: "scripted" }] });
	const model = fake.getModel();
	host.modelFor = () => ({ spec: `${model.provider}/${model.id}`, model });
	host.runtime = await ModelRuntime.create({ authPath: join(app.paths.pi, "auth.json"), refreshOnCreate: false });
	host.runtime.registerProvider(model.provider, { api: model.api, apiKey: "test-key", baseUrl: "http://127.0.0.1:1", models: [model], streamSimple: fake.streamSimple });
	const jobs = new JobRunner(app, host);
	jobs.start();
	const asks = new McpAsks(app, jobs);
	try {
		const { id } = await addClient(app, { may_ask: true });
		await runOperation(app, "mcp.client_change", { id, limits: { tokens_per_day: 1 } }, { actor: "owner:web" });
		fake.setResponses([fauxAssistantMessage(fauxToolCall("library_list", {})), fauxAssistantMessage("The cap did not stop me.")]);
		const result = await asks.ask(clientOf(app, id), { request: "Check the library", request_id: "first", wait_seconds: 5 });
		assert.equal(result.state, "stopped", result.answer);
		const session = [...host.threads.values()][0]?.session;
		const allowed = ["collections_get", "collections_list", "download_remove", "download_status", "library_list", "read", "release_files", "release_search", "title_find", "title_trending"];
		assert.deepEqual(session?.getActiveToolNames().sort(), allowed);
		assert.deepEqual(session?.getCallableToolNames().sort(), allowed);
		assert.match(result.answer!, /daily model limit/);
		assert.equal(fake.state.callCount, 1);
		const tokens = clientOf(app, id).today.tokens;
		assert.ok(tokens > 0);
		assert.equal((app.db.prepare("SELECT tokens FROM spend WHERE scope = 'background'").get())?.tokens, tokens);
	} finally {
		jobs.stop();
		for (const id of host.threads.keys()) host.unload(id);
		app.close();
	}
});

test("the same request_id from the same client answers with the same handle: a lost reply cannot start a second run", async () => {
	const { app, asks, host } = world();
	const { id } = await addClient(app, { may_ask: true });
	const a = await asks.ask(clientOf(app, id), { request: "is Severance in?", request_id: "r1", wait_seconds: 5 });
	assert.equal(a.state, "done");
	assert.equal(a.answer, "Found it.");
	const b = await asks.ask(clientOf(app, id), { request: "is Severance in?", request_id: "r1" });
	assert.equal(b.handle, a.handle);
	assert.equal(host.prompts.length, 1, "one run");
	assert.equal((app.db.prepare("SELECT COUNT(*) n FROM job_runs WHERE kind = ?").get(MCP_ASK) as any).n, 1);
	assert.match(host.prompts[0]!, /a program the owner connected \(not the owner\)/);
	const thread = app.db.prepare("SELECT kind FROM threads WHERE job_run_id = ?").get(a.handle) as any;
	assert.equal(thread.kind, "mcp", "a session of its own kind");
	const other = await addClient(app, { may_ask: true, name: "Other" });
	await assert.rejects(asks.status(clientOf(app, other.id), a.handle), /No request/, "a handle belongs to its client");
	app.close();
});

test("one run per client at once; asks per day; a cap stops the run instead of queueing it for tomorrow", async () => {
	let release!: () => void;
	const { app, asks, host } = world(() => new Promise((r) => (release = () => r({ state: "done", text: "ok" }))));
	const { id } = await addClient(app, { may_ask: true });
	const first = await asks.ask(clientOf(app, id), { request: "a", request_id: "1" });
	assert.equal(first.state, "working");
	await assert.rejects(asks.ask(clientOf(app, id), { request: "b", request_id: "2" }), new RegExp(first.handle));
	await settle(app, first.handle, ["running"]);
	release();
	await settle(app, first.handle, ["succeeded"]);
	await runOperation(app, "mcp.client_change", { id, limits: { asks_per_day: 1 } }, { actor: "owner:web" });
	await assert.rejects(asks.ask(clientOf(app, id), { request: "c", request_id: "3" }), /daily request limit \(1\)/);
	await runOperation(app, "mcp.client_change", { id, limits: { asks_per_day: 50 } }, { actor: "owner:web" });
	host.cap(true);
	const capped = await asks.ask(clientOf(app, id), { request: "d", request_id: "4", wait_seconds: 5 });
	assert.equal(capped.state, "stopped");
	assert.match(capped.answer!, /daily limit/);
	const run = app.db.prepare("SELECT state, lease_until FROM job_runs WHERE id = ?").get(capped.handle) as any;
	assert.equal(run.state, "interrupted", "not queued for tomorrow");
	app.close();
});

test("a client's own day of tokens stops its runs", async () => {
	const { app, asks, host } = world();
	const { id } = await addClient(app, { may_ask: true });
	await runOperation(app, "mcp.client_change", { id, limits: { tokens_per_day: 100 } }, { actor: "owner:web" });
	app.db.prepare("INSERT INTO spend (day, scope, usd, tokens) VALUES (?, ?, 0, 100)").run(spendDay(), `mcp:${id}`);
	const v = await asks.ask(clientOf(app, id), { request: "a", request_id: "1", wait_seconds: 5 });
	assert.equal(v.state, "stopped");
	assert.equal(host.prompts.length, 0, "no model call");
	app.close();
});

test("a run's deadline is 10 minutes of work; time parked does not count", async () => {
	let inbox = "";
	let finish!: () => void;
	const settled = new Promise<void>((resolve) => { finish = resolve; });
	const { app, asks, host } = world(async (prompt, threadId) => {
		if (prompt.startsWith("The owner approved")) {
			// A slow tool that settles only after the deadline cancelled the turn.
			await settled;
			return { state: "done", text: "A slow tool settled after cancellation." };
		}
		await new Promise((r) => setTimeout(r, 40));
		const run = (app.db.prepare("SELECT job_run_id FROM threads WHERE id = ?").get(threadId) as any).job_run_id;
		inbox = addInbox(app, { kind: "question", title: "asks to remove a download", options: ["Approve", "Decline"], source: `mcp:x:${run}`, job_run_id: run, payload: { approval: approvalRequest("download.remove", { hash: "a".repeat(40), delete_data: false }, `mcp:x:${run}`, new Date(Date.now() + 3600_000).toISOString(), { hash: "a".repeat(40) }) } }).id;
		return { state: "done", text: "Asked.", parkedOn: inbox };
	});
	const worked = (run: string) => (app.db.prepare("SELECT work_ms FROM mcp_asks WHERE run = ?").get(run) as { work_ms: number }).work_ms;
	try {
		const { id } = await addClient(app, { may_ask: true });
		const v = await asks.ask(clientOf(app, id), { request: "remove X", request_id: "1", wait_seconds: 5 });
		assert.equal(v.state, "waiting_for_owner");
		const first = worked(v.handle);
		assert.ok(first >= 30 && first < 400, `the first turn's work is kept: ${first} ms`);
		// Parked for longer than the first turn worked: none of it is counted.
		await new Promise((r) => setTimeout(r, 400));
		assert.equal(worked(v.handle), first);
		// With 150 ms of its 10 minutes left, the resumed turn is cut at what is left, not at a fresh 10 minutes.
		app.db.prepare("UPDATE mcp_asks SET work_ms = ? WHERE run = ?").run(MCP_RUN_LIMITS.work_ms - 150, v.handle);
		const resumed = Date.now();
		answerInbox(app, inbox, "Approve", "owner:web");
		await settle(app, v.handle, ["interrupted"]);
		assert.ok(Date.now() - resumed >= 100, "not before its time was used up");
		assert.match(host.prompts.at(-1)!, /The owner approved/, "the resumed turn had started");
		assert.equal(host.signals.at(-1)?.aborted, true, "the turn itself was told to stop");
		assert.match(asks.view(v.handle).answer!, /10 minutes/);
		finish();
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(asks.view(v.handle).state, "stopped", "what the slow tool said afterwards changes nothing");
		assert.ok(worked(v.handle) >= MCP_RUN_LIMITS.work_ms - 50, "both turns' work is added up");
	} finally {
		finish();
		await new Promise<void>((resolve) => setImmediate(resolve));
		app.close();
	}
});

test("a removal waits for the owner: approved, the run goes back through the queue; declined or 24 hours unanswered, it ends", async () => {
	let inbox = "";
	const { app, asks, host, jobs } = world(async (prompt, threadId) => {
		if (prompt.startsWith("The owner approved")) return { state: "done", text: "Removed." };
		const run = (app.db.prepare("SELECT job_run_id FROM threads WHERE id = ?").get(threadId) as any).job_run_id;
		inbox = addInbox(app, { kind: "question", title: "Home Assistant (another agent) asks to remove a download", body: "Remove the torrent X", options: ["Approve", "Decline"], source: `mcp:x:${run}`, job_run_id: run, payload: { approval: approvalRequest("download.remove", { hash: "a".repeat(40), delete_data: false }, `mcp:x:${run}`, new Date(Date.now() + 3600_000).toISOString(), { hash: "a".repeat(40) }) } }).id;
		return { state: "done", text: "Asked.", parkedOn: inbox };
	});
	const { id } = await addClient(app, { may_ask: true });
	const v = await asks.ask(clientOf(app, id), { request: "remove X", request_id: "1", wait_seconds: 5 });
	assert.equal(v.state, "waiting_for_owner");
	assert.match(v.waiting!, /asks to remove/);
	await assert.rejects(runOperation(app, "inbox.answer", { id: inbox, answer: "Approve" }, { actor: `mcp:${id}:${v.handle}` }), /not available/);
	assert.throws(() => answerInbox(app, inbox, "Approve", `mcp:${id}`), /cannot answer/);
	let release!: () => void;
	const busy = new Promise<void>((resolve) => { release = resolve; });
	jobs.register("busy", async () => { await busy; return { state: "succeeded", summary: "" }; });
	const occupying = [jobs.enqueue("busy", {}), jobs.enqueue("busy", {})];
	for (const slot of occupying) await settle(app, slot, ["running"]);
	answerInbox(app, inbox, "Approve", "owner:web");
	assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(v.handle))?.state, "queued");
	assert.equal(host.prompts.length, 1, "an approved turn waits for a slot");
	release();
	assert.equal(await settle(app, v.handle, ["succeeded", "failed", "interrupted"]), "succeeded");
	assert.match(host.prompts.at(-1)!, /The owner approved/);

	const w = await asks.ask(clientOf(app, id), { request: "remove X", request_id: "2", wait_seconds: 5 });
	assert.equal(w.state, "waiting_for_owner");
	answerInbox(app, inbox, "Decline", "owner:web");
	assert.equal(await settle(app, w.handle, ["interrupted", "succeeded"]), "interrupted");
	assert.match(asks.view(w.handle).answer!, /declined/);

	const x = await asks.ask(clientOf(app, id), { request: "remove X", request_id: "3", wait_seconds: 5 });
	app.db.prepare("UPDATE inbox SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 25 * 3_600_000).toISOString(), inbox);
	asks.expire();
	assert.equal(asks.view(x.handle).state, "stopped");
	assert.equal((app.db.prepare("SELECT status FROM inbox WHERE id = ?").get(inbox) as any).status, "dismissed");
	assert.throws(() => jobs.continueInChat(x.handle), (e: any) => e.code === "not_allowed", "never continued in chat");
	const y = await asks.ask(clientOf(app, id), { request: "remove X", request_id: "4", wait_seconds: 5 });
	assert.equal(y.state, "waiting_for_owner");
	dismissInbox(app, inbox);
	assert.equal(asks.view(y.handle).state, "stopped");
	app.close();
});

test("a restart between the owner's answer and the run's next step leaves no run parked", async () => {
	const { app, asks, host } = world(async () => ({ state: "done", text: "Removed." }));
	const { id } = await addClient(app, { may_ask: true });
	// As the database stood when Reelix stopped: the run parked, its question already answered or dismissed.
	const parked = (run: string, status: "answered" | "dismissed", answer: string | null) => {
		app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, created_at) VALUES (?, ?, ?, 'parked', ?)").run(run, MCP_ASK, JSON.stringify({ client: id, request: "remove X" }), nowIso());
		app.db.prepare("INSERT INTO mcp_asks (run, client, request_id, created_at) VALUES (?, ?, ?, ?)").run(run, id, run, nowIso());
		const actor = `mcp:${id}:${run}`;
		const q = addInbox(app, { kind: "question", title: "asks to remove a download", options: ["Approve", "Decline"], source: actor, job_run_id: run, payload: { approval: approvalRequest("download.remove", { hash: "a".repeat(40), delete_data: false }, actor, new Date(Date.now() + 3600_000).toISOString(), { hash: "a".repeat(40) }) } });
		app.db.prepare("UPDATE inbox SET status = ?, answer = ?, answered_at = ? WHERE id = ?").run(status, answer, nowIso(), q.id);
	};
	parked("job_declined", "answered", "Decline");
	parked("job_dismissed", "dismissed", null);
	parked("job_approved", "answered", "Approve");
	await assert.rejects(asks.ask(clientOf(app, id), { request: "b", request_id: "2" }), /One request at a time/);
	asks.start();
	assert.equal(asks.view("job_declined").state, "stopped");
	assert.match(asks.view("job_declined").answer!, /declined/);
	assert.equal(asks.view("job_dismissed").state, "stopped");
	assert.equal(await settle(app, "job_approved", ["succeeded", "interrupted"]), "succeeded", "through the queue and its checks");
	assert.match(host.prompts.at(-1)!, /The owner approved/);
	assert.equal((await asks.ask(clientOf(app, id), { request: "b", request_id: "2", wait_seconds: 5 })).state, "done", "the client's place is free again");
	app.close();
});

test("revocation ends queued and parked runs, aborts the running one, dismisses its questions and drops its unused approvals", async () => {
	const { app, asks, host } = world(() => new Promise(() => undefined));
	const { id } = await addClient(app, { may_ask: true });
	const running = await asks.ask(clientOf(app, id), { request: "a", request_id: "1" });
	await settle(app, running.handle, ["running"]);
	for (let i = 0; i < 200 && !host.signals.length; i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal(host.signals[0]?.aborted, false, "the turn is under way");
	const parked = "job_parked";
	app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, created_at) VALUES (?, ?, ?, 'parked', ?)").run(parked, MCP_ASK, JSON.stringify({ client: id, request: "b" }), nowIso());
	app.db.prepare("INSERT INTO mcp_asks (run, client, request_id, created_at) VALUES (?, ?, 'p', ?)").run(parked, id, nowIso());
	const actor = `mcp:${id}:${parked}`;
	const q = addInbox(app, { kind: "question", title: "remove?", options: ["Approve", "Decline"], source: actor, job_run_id: parked });
	createApproval(app, { ...approvalRequest("download.remove", { hash: "b".repeat(40), delete_data: false }, actor, new Date(Date.now() + 3600_000).toISOString()), approvedBy: "owner:web" });
	await runOperation(app, "mcp.client_revoke", { id }, { actor: "owner:web" });
	assert.equal(host.signals[0]?.aborted, true, "the running turn itself is told to stop, at once");
	assert.match(String(host.signals[0]?.reason), /revoked/);
	assert.equal(await settle(app, running.handle, ["interrupted"]), "interrupted");
	assert.equal(await settle(app, parked, ["interrupted"]), "interrupted");
	assert.equal(host.prompts.length, 1, "nothing ran after it");
	assert.match(asks.view(running.handle).answer!, /revoked/);
	assert.equal((app.db.prepare("SELECT status FROM inbox WHERE id = ?").get(q.id) as any).status, "dismissed");
	assert.equal(hasApproval(app, "download.remove", { hash: "b".repeat(40), delete_data: false }, actor), false);
	app.close();
});

test("inside an ask the registry counts: 30 tool calls, downloads only when allowed, 3 a run and the client's day, a handle and a title only", async () => {
	const { app } = tempApp();
	const { id } = await addClient(app, { may_ask: true });
	const run = "job_r1";
	runningAsk(app, id, run);
	const actor = `mcp:${id}:${run}`;
	const add = { handle: "h1", title_id: "movie:1" };
	const refused = (code: string) => (e: any) => e.code === code;
	await assert.rejects(runOperation(app, "download.add", add, { actor }), /may not start downloads/);
	await runOperation(app, "mcp.client_change", { id, may_download: true }, { actor: "owner:web" });
	for (const bad of [{ magnet: "magnet:?xt=urn:btih:abc", title_id: "movie:1" }, { ...add, allow_hidden: true }, { ...add, allow_rar: true }, { handle: "h1" }]) await assert.rejects(runOperation(app, "download.add", bad, { actor }), refused("not_allowed"));
	// Past the gate it reaches the operation itself (no such handle here).
	await assert.rejects(runOperation(app, "download.add", add, { actor }), (e: any) => !["not_allowed", "limit"].includes(e.code));
	const ledger = app.db.prepare("INSERT INTO actions (request_id, op, effect, actor, input_json, status, started_at) VALUES (?, 'download.add', 'write', ?, '{}', 'succeeded', ?)");
	for (let i = 0; i < MCP_RUN_LIMITS.downloads; i++) ledger.run(`d${i}`, actor, nowIso());
	await assert.rejects(runOperation(app, "download.add", add, { actor }), /started its 3 downloads/);
	runningAsk(app, id, "job_r2");
	for (let i = 0; i < 7; i++) ledger.run(`e${i}`, `mcp:${id}:job_old`, nowIso());
	await assert.rejects(runOperation(app, "download.add", add, { actor: `mcp:${id}:job_r2` }), /10 downloads for today/);
	app.db.prepare("UPDATE mcp_asks SET tool_calls = ? WHERE run = ?").run(MCP_RUN_LIMITS.tool_calls, run);
	await assert.rejects(runOperation(app, "library.list", {}, { actor }), /30 tool calls/);
	await assert.rejects(runOperation(app, "library.list", {}, { actor: `mcp:${id}:job_unknown` }), refused("not_allowed"));
	app.close();
});

test("a removal from an ask needs the owner's record bound to the preview's target; no client path can make one", async () => {
	const { app } = tempApp();
	const { id } = await addClient(app, { may_ask: true });
	const run = "job_r1";
	runningAsk(app, id, run);
	const actor = `mcp:${id}:${run}`;
	const hash = "c".repeat(40);
	// The downloader stands in through the operation itself: what it would remove now, and the removal.
	const op = app.operations.get("download.remove")!;
	const { preview, run: remove } = op;
	let present = "X";
	op.preview = async (_ctx, i: any) => ({ text: `Remove the torrent ${present}`, target: { hash: i.hash, name: present } });
	op.run = async (_ctx, i: any) => ({ hash: i.hash, data_deleted: false });
	try {
		const input = { hash, delete_data: false };
		await assert.rejects(runOperation(app, "download.remove", input, { actor }), (e: any) => e.code === "approval_required");
		for (const by of [actor, `mcp:${id}`, "agent:t1", "plugin:p", "job:j"]) assert.throws(() => createApproval(app, { ...approvalRequest("download.remove", input, actor, new Date(Date.now() + 3600_000).toISOString(), { hash, name: "X" }), approvedBy: by }), /Only the owner/);
		createApproval(app, { ...approvalRequest("download.remove", input, actor, new Date(Date.now() + 3600_000).toISOString(), { hash, name: "X" }), approvedBy: "owner:web" });
		present = "Y";
		await assert.rejects(runOperation(app, "download.remove", input, { actor }), (e: any) => e.code === "approval_required", "another torrent under that hash now: the record does not cover it");
		present = "X";
		assert.ok((await runOperation(app, "download.remove", input, { actor })).actionId);
		await assert.rejects(runOperation(app, "download.remove", input, { actor, requestId: "again" }), (e: any) => e.code === "approval_required", "used once");
	} finally {
		op.preview = preview;
		op.run = remove;
	}
	app.close();
});

test("the removal an ask asks the owner about is in the owner's language, and says whether the files go", async () => {
	const w = tempApp();
	const { app } = w;
	const qb = await startFakeQb({ downloadsDir: w.downloads, password: "pw" });
	app.setConfig("plugins.qbittorrent", { url: qb.url });
	app.setSecret("plugins.qbittorrent.password", "pw");
	const plugins = await startPlugins([join(import.meta.dirname, "../../../plugins/qbittorrent")], { app });
	try {
		const hash = qb.addOutside(makeTorrent("Old.Film.2001", [{ path: ["Old.Film.2001.mkv"], length: 2048 }]));
		app.db.prepare("INSERT INTO downloads (hash, name, state, size, added_at, downloader) VALUES (?, 'Old.Film.2001', 'complete', 2048, datetime('now'), 'qbittorrent')").run(hash);
		app.setConfig("language", "fr");
		const { id } = await addClient(app, { may_ask: true });
		const remove = app.operations.get("download.remove")!;
		// What the MCP tool puts in the Inbox body (mcp-tools.ts download_remove).
		const body = async (delete_data: boolean) => (await destructiveApproval(remove, { app, actor: `mcp:${id}:job_r1`, requestId: `r-${delete_data}` }, { hash, delete_data }))!.text;
		assert.equal(await body(false), "Retirer le torrent Old.Film.2001 (2.0 KB) du client de téléchargement ; ses fichiers restent sur le disque");
		assert.equal(await body(true), "Retirer le torrent Old.Film.2001 (2.0 KB) et supprimer ses fichiers");
	} finally {
		await plugins.close();
		app.close();
		await qb.close();
	}
});

test("a download an ask started never starts an agent job: stalled or not filed by code, it is left to the owner, also after the client is revoked", async () => {
	const w = tempApp();
	const { app } = w;
	const qb = await startFakeQb({ downloadsDir: w.downloads, password: "pw" });
	app.setConfig("plugins.qbittorrent", { url: qb.url });
	app.setSecret("plugins.qbittorrent.password", "pw");
	app.setConfig("path_maps.downloaders.qbittorrent", [{ theirs: qb.theirsRoot, ours: w.downloads }]);
	const plugins = await startPlugins([join(import.meta.dirname, "../../../plugins/qbittorrent")], { app });
	const host = stubHost(app, async () => ({ state: "done", text: "The agent, with its shell, dealt with it." }));
	const jobs = new JobRunner(app, host as never);
	jobs.start();
	const watcher = new Watcher(app, jobs);
	try {
		const { id } = await addClient(app, { may_ask: true, may_download: true });
		const old = new Date(Date.now() - 48 * 3_600_000).toISOString();
		// Two downloads without a title, so code cannot file them, and with no progress for two days: one the ledger says an ask added, one the owner's.
		const add = (name: string, actor: string) => {
			const hash = qb.addOutside(makeTorrent(name, [{ path: [`${name}.mkv`], length: 1000 }]));
			app.db.prepare("INSERT INTO downloads (hash, name, state, added_at, last_progress_at, downloader) VALUES (?, ?, 'downloading', ?, ?, 'qbittorrent')").run(hash, name, old, old);
			app.db.prepare("INSERT INTO actions (request_id, op, effect, actor, input_json, output_json, status, started_at) VALUES (?, 'download.add', 'write', ?, '{}', ?, 'succeeded', ?)").run(`add-${name}`, actor, JSON.stringify({ hash, name }), old);
			return hash;
		};
		const theirs = add("Asked.For.2019", `mcp:${id}:job_ask`);
		const owners = add("Owners.Own.2019", "agent:t1");
		await runOperation(app, "mcp.client_revoke", { id }, { actor: "owner:web" });
		const runs = (kind: string) => (app.db.prepare("SELECT payload_json FROM job_runs WHERE kind = ?").all(kind) as { payload_json: string }[]).map((r) => JSON.parse(r.payload_json).hash);
		const notices = () => (app.db.prepare("SELECT title, body FROM inbox WHERE kind = 'notice' ORDER BY rowid").all() as { title: string; body: string }[]);
		const idle = async () => {
			for (let i = 0; i < 300 && (app.db.prepare("SELECT COUNT(*) n FROM job_runs WHERE state IN ('queued', 'running')").get() as { n: number }).n; i++) await new Promise((r) => setTimeout(r, 10));
		};

		await watcher.tick();
		await idle();
		assert.deepEqual(runs("stalled"), [owners], "only the owner's own download gets the stalled job");
		assert.equal(host.prompts.length, 1);
		assert.match(host.prompts[0]!, /Owners\.Own\.2019/);
		assert.deepEqual(notices().map((n) => n.title), ["A download started by Home Assistant has stalled"]);
		assert.match(notices()[0]!.body, /Asked\.For\.2019 has made no progress for 48 hours/);

		qb.complete(theirs);
		qb.complete(owners);
		await watcher.tick();
		await idle();
		assert.deepEqual(runs("file_download").sort(), [theirs, owners].sort(), "both are tried by code");
		assert.equal(host.prompts.length, 2, "the agent files only the owner's own");
		assert.match(host.prompts[1]!, /Owners\.Own\.2019/);
		assert.ok(!host.prompts.some((p) => p.includes("Asked.For") || p.includes(theirs)), "no agent turn ever saw the client's download");
		assert.deepEqual(notices().map((n) => n.title), ["A download started by Home Assistant has stalled", "A download started by Home Assistant needs filing by hand"]);
		assert.match(notices()[1]!.body, /Asked\.For\.2019 finished, but Reelix could not file it by code: The download has no title recorded/);
		assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE kind = 'file_download' AND json_extract(payload_json, '$.hash') = ?").get(theirs) as { state: string }).state, "succeeded");
	} finally {
		jobs.stop();
		await plugins.close();
		app.close();
		await qb.close();
	}
});

// ------------------------------------------------------------------ the session (§5.2)

test("an ask's session has its list of tools and nothing else; its prompt has the preferences note, not the library note", async () => {
	const { app } = tempApp();
	const { id } = await addClient(app, { may_ask: true });
	const client = clientOf(app, id);
	runningAsk(app, id, "job_1");
	const skills = join(app.paths.root, "skills-test");
	mkdirSync(join(skills, "acquire"), { recursive: true });
	writeFileSync(join(skills, "acquire", "SKILL.md"), "---\nname: acquire\n---\nsteps");
	writeFileSync(join(app.paths.root, "elsewhere.txt"), "secret");
	const tc = { app, threadId: "t1", kind: "mcp" as const, actor: `mcp:${id}:job_1`, emit: () => undefined, mayApprove: () => false, notify: async () => "in_1", park: () => undefined };
	const names = (c: typeof client) => buildMcpTools(tc, { client: c, skillDirs: [join(skills, "acquire")] }).map((t) => t.name).sort();
	assert.deepEqual(names(client), ["collections_get", "collections_list", "download_remove", "download_status", "library_list", "read", "release_files", "release_search", "title_find", "title_trending"]);
	assert.deepEqual(names({ ...client, may_download: true }), ["collections_get", "collections_list", "download_add", "download_remove", "download_status", "library_list", "read", "release_files", "release_search", "title_find", "title_trending"]);
	const read = buildMcpTools(tc, { client, skillDirs: [join(skills, "acquire")] }).find((t) => t.name === "read")!;
	assert.match(((await read.execute("c1", { path: join(skills, "acquire", "SKILL.md") }, undefined as never, undefined as never, undefined as never)).content[0] as { text: string }).text, /steps/);
	await assert.rejects(read.execute("c2", { path: join(app.paths.root, "elsewhere.txt") }, undefined as never, undefined as never, undefined as never), /Only the listed skills/);
	mkdirSync(app.paths.notes, { recursive: true });
	writeFileSync(join(app.paths.notes, "preferences.md"), "Prefer 1080p WEB-DL.");
	writeFileSync(join(app.paths.notes, "library.md"), "The NAS is at 10.0.0.2.");
	const prompt = mcpSystemPrompt(app, client);
	assert.match(prompt, /Prefer 1080p WEB-DL/);
	assert.doesNotMatch(prompt, /10\.0\.0\.2/);
	assert.match(prompt, /not the owner/);
	assert.doesNotMatch(prompt, /download_add/, "a client that may not download is not offered the tool");
	assert.match(prompt, /collections_list, collections_get/);
	assert.doesNotMatch(prompt, /# The owner's collections/, "automatic collection context is omitted from mcpSystemPrompt");
	app.close();
});

test("MCP collection projections enforce strict keys, redact secrets, omit exclusions/provenance, and deny every mutation", async () => {
	const { app } = tempApp();
	app.setSecret("tmdb.api_key", "SUPERSECRET_COL_KEY");
	insertTitle(app, { id: "movie:1", kind: "movie", tmdb_id: 1, name: "Sintel", year: 2010 });
	insertTitle(app, { id: "movie:2", kind: "movie", tmdb_id: 2, name: "Tears", year: 2012 });
	const col = (
		await runOperation(
			app,
			"collections.create",
			{
				name: "Open Films",
				notes: "Watch with key SUPERSECRET_COL_KEY",
				items: [
					{ title_id: "movie:1", note: "First" },
					{ title_id: "movie:2", note: "Removed soon" },
				],
			},
			{ actor: "owner:web" },
		)
	).output as { id: string };
	await runOperation(app, "collections.remove", { id: col.id, title_ids: ["movie:2"] }, { actor: "owner:web" });
	const { id: clientId, token } = await addClient(app, { may_ask: true });
	runningAsk(app, clientId, "job_col");
	const client = await connect(app, token, { pin: "2026-07-28" });
	try {
		const list = answerOf(await client.callTool({ name: "reelix_collections", arguments: {} }));
		assert.deepEqual(Object.keys(list), ["collections"]);
		assert.deepEqual(Object.keys(list.collections[0]).sort(), ["id", "item_count", "locked", "missing_count", "name", "notes", "owned_count", "updated_at"]);
		assert.doesNotMatch(JSON.stringify(list), /SUPERSECRET_COL_KEY/);

		const detail = answerOf(await client.callTool({ name: "reelix_collection", arguments: { id: col.id } }));
		assert.deepEqual(Object.keys(detail).sort(), ["id", "items", "limit", "locked", "missing_count", "name", "notes", "offset", "owned_count", "total_items", "updated_at"]);
		assert.deepEqual(Object.keys(detail.items[0]).sort(), ["file_count", "in_library", "kind", "media_class", "name", "note", "original_name", "position", "title_id", "year"]);
		assert.equal("exclusions" in detail, false);
		assert.doesNotMatch(JSON.stringify(detail), /SUPERSECRET_COL_KEY|added_by|note_by|cover_title_id/);

		// Direct and ask-session MCP actors cannot mutate collections.
		for (const actor of [`mcp:${clientId}`, `mcp:${clientId}:job_col`]) {
			for (const op of ["collections.create", "collections.update", "collections.delete", "collections.add", "collections.remove", "collections.reorder"]) {
				const input =
					op === "collections.create" ? { name: "bad" }
						: op === "collections.update" ? { id: col.id, name: "bad" }
							: op === "collections.delete" ? { id: col.id }
								: op === "collections.add" ? { id: col.id, items: [{ title_id: "movie:1" }] }
									: op === "collections.remove" ? { id: col.id, title_ids: ["movie:1"] }
										: { id: col.id, title_ids: ["movie:1"] };
				await assert.rejects(runOperation(app, op, input, { actor }), (e: any) => e.code === "not_allowed");
			}
		}
	} finally {
		await client.close();
		app.close();
	}
});
