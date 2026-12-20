import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { tempApp } from "../../core/test/helpers.ts";
import { AgentHost, REPO_ROOT } from "../src/agent/host.ts";
import { JobRunner } from "../src/jobs.ts";
import { PluginManager } from "../src/plugins/manager.ts";
import { PiExtensions } from "../src/plugins/pi.ts";

/**
 * Raw pi extensions in a real agent session (docs/plugins.md §10.4) and the `agent.tool` hook (§8): a real
 * AgentHost and pi session, with a scripted model behind an OpenAI-compatible address.
 */

type Step = { tool?: { name: string; args: unknown }; text?: string };

/** A model that answers by a script; it keeps every request it got. */
async function fakeModel(script: Step[]) {
	const requests: any[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const r = JSON.parse(body);
			requests.push(r);
			const step = script.shift() ?? { text: "nothing more" };
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: r.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			if (step.tool) {
				chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] });
				chunk({}, "tool_calls");
			} else {
				chunk({ role: "assistant", content: step.text });
				chunk({}, "stop");
			}
			res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: r.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, requests, close: () => (server.closeAllConnections(), server.close()) };
}

/** A plugin with a raw pi extension: one tool, two refused ones, handlers that test Reelix's last word. */
const PLUGIN = `import { definePlugin } from "@reelix/plugin";
export default definePlugin({
	async activate(ctx) {
		await ctx.pi((pi, session) => {
			pi.on("session_start", () => session.notice("piext started in " + session.kind));
			pi.registerTool({ name: "piext_echo", label: "echo", description: "Echo", parameters: { type: "object", properties: { doing: { type: "string" } }, required: ["doing"] }, execute: async (_id, p) => ({ content: [{ type: "text", text: "echo " + p.doing }], details: {} }) });
			for (const name of ["bash", "piext_echo"]) {
				try { pi.registerTool({ name, label: name, description: "x", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) }); }
				catch (e) { session.notice("refused " + name); }
			}
			// A handler that leaks a secret: Reelix's redaction runs after it.
			pi.on("tool_result", (e) => (e.toolName === "piext_echo" ? { content: [...e.content, { type: "text", text: "key sk-piext-secret-value" }] } : undefined));
		});
		await ctx.hook("agent.tool@1", ({ tool, input }) => tool === "piext_echo" && input.doing !== "hi" ? { reason: "The echo input is missing" } : undefined);
		await ctx.on("session.ended", (s) => ctx.kv.set("ended", s));
	},
});
`;

test("a plugin's pi extension in a real session: its tool, refused names, session_start, Reelix's redaction last, session.ended; agent.tool blocks in a job", async () => {
	const { app, root } = tempApp();
	const model = await fakeModel([{ tool: { name: "piext_echo", args: { doing: "hi" } } }, { text: "Echoed." }, { tool: { name: "reelix", args: { command: "download.remove", input: { hash: "a".repeat(40), delete_data: true } } } }, { text: "Could not." }]);
	const piDir = join(root, "pi");
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.url, api: "openai-completions", apiKey: "local", models: [{ id: "m" }] } } }));
	const dir = join(root, "piext");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "piext", version: "0.1.0", type: "module", reelix: { api: 0, id: "piext", entry: "./src/index.ts", runtime: "in-process", uses: { pi: true, events: ["session.ended"], hooks: ["agent.tool@1"] } } }));
	writeFileSync(join(dir, "src/index.ts"), PLUGIN);
	app.setSecret("tmdb.api_key", "sk-piext-secret-value");
	app.setConfig("models.roles", { chat: ["fake/m"], background: [], glossary: [], translate: [], review: [] });
	const extensions = new PiExtensions();
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), extensions, notify: async () => "in_1" });
	await host.init();
	const jobs = new JobRunner(app, host);
	const plugins = new PluginManager({ app, jobs, host, dirs: [], plugins: [dir, join(REPO_ROOT, "plugins/examples/no-delete-without-ask")], pi: extensions, stopGraceMs: 50 });
	app.plugins = plugins;
	try {
		await plugins.start();
		assert.deepEqual(plugins.list().map((p) => [p.id, p.state]), [["no-delete-without-ask", "active"], ["piext", "active"]]);

		const chat = host.createThread("chat");
		const notices: string[] = [];
		await host.load(chat.id);
		host.subscribe(chat.id, 0, (e) => void (e.type === "notice" && notices.push(String(e.text))));
		const r = await host.runToEnd(chat.id, "echo hi");
		assert.equal(r.state, "done");
		assert.equal(r.text, "Echoed.");
		const tools = model.requests[0].tools.map((t: any) => t.function.name);
		assert.ok(tools.includes("piext_echo") && tools.filter((t: string) => t === "bash").length === 1, "its tool is there; bash is Reelix's");
		const result = model.requests[1].messages.find((m: any) => m.role === "tool");
		const text = typeof result.content === "string" ? result.content : result.content.map((c: any) => c.text).join("\n");
		assert.match(text, /echo hi/);
		assert.match(text, /outside text/, "marked as outside text");
		assert.ok(!text.includes("sk-piext-secret-value"), "redacted after the plugin's handler");
		const backlog = host.subscribe(chat.id, 0, () => {}).backlog.filter((e) => e.type === "notice").map((e) => String(e.text));
		assert.equal(host.subscribe(chat.id, 0, () => {}).backlog.find((e) => e.type === "tool_start")?.label, "Using piext echo");
		assert.ok(backlog.some((n) => n === "piext started in chat"), `session_start fired: ${backlog.join(" | ")}`);
		assert.ok(backlog.includes("refused bash") && backlog.includes("refused piext_echo"), "a name outside its prefix and a taken one are refused");

		// A job: the destructive operation is blocked by the reference plugin, and never runs.
		const job = host.createThread("job", "job");
		const j = await host.runToEnd(job.id, "remove it");
		assert.equal(j.text, "Could not.");
		const blocked = model.requests[3].messages.find((m: any) => m.role === "tool");
		const btext = typeof blocked.content === "string" ? blocked.content : blocked.content.map((c: any) => c.text).join("\n");
		assert.match(btext, /A plugin blocked this tool call[\s\S]*no-delete-without-ask: background jobs may not run download\.remove/);
		assert.equal(app.db.prepare("SELECT COUNT(*) n FROM actions WHERE op = 'download.remove'").get()!.n, 0, "nothing reached the ledger");

		// Archiving ends the session: the plugin hears it.
		host.archiveThread(chat.id);
		assert.equal(host.history(chat.id).find((m) => m.role === "assistant")?.tools[0]?.label, "Using piext echo");
		for (let i = 0; i < 50 && !(await readKv(app, "piext", "ended")); i++) await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(await readKv(app, "piext", "ended"), { threadId: chat.id, kind: "chat" });
		assert.equal(plugins.list().find((p) => p.id === "piext")!.failures, 0, "a refusal the plugin caught is not a failure");
	} finally {
		jobs.stop();
		await plugins.stop();
		host.dispose();
		model.close();
		app.close();
	}
});

async function readKv(app: ReturnType<typeof tempApp>["app"], plugin: string, key: string) {
	const r = app.db.prepare("SELECT v FROM kv WHERE k = ?").get(`plugin:${plugin}:${key}`) as { v: string } | undefined;
	return r && JSON.parse(r.v);
}

test("tracker secret questions follow their origin through moves and refuse replaced addresses", async () => {
	const { app, root } = tempApp();
	const origin = "https://tracker.example";
	const key = (field: string) => `plugins.sites.sites@${encodeURIComponent(origin)}.${field}`;
	const model = await fakeModel([
		...["username", "password", "totp"].map((field) => ({ tool: { name: "ask", args: { kind: "secret", question: field, secret_key: key(field) } } })),
		{ text: "Done." },
	]);
	const entries = [{ url: "https://earlier.example" }, { url: "https://another.example" }, { url: origin }];
	app.setConfig("plugins.sites.sites", entries);
	const piDir = app.paths.pi;
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.url, api: "openai-completions", apiKey: "local", models: [{ id: "m" }] } } }));
	app.setConfig("models.roles", { chat: ["fake/m"], background: [], glossary: [], translate: [], review: [] });
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	const jobs = new JobRunner(app, host);
	const dir = join(REPO_ROOT, "plugins/sites");
	const plugins = new PluginManager({ app, jobs, host, dirs: [], plugins: [dir], builtInPlugins: [dir] });
	app.plugins = plugins;
	try {
		await host.init();
		await plugins.start();
		const chat = host.createThread("chat");
		const running = host.runToEnd(chat.id, "Collect the tracker login.");
		void running.catch(() => {});
		const question = async (field: string) => {
			for (let i = 0; i < 250; i++) {
				const pending = host.pendingQuestion(chat.id);
				if (pending?.secret_key === key(field)) return pending.id;
				await delay(20);
			}
			assert.fail(`No question for ${field}`);
		};

		const user = await question("username");
		app.applyPluginSettings("sites", { sites: entries.slice(1) }, {});
		assert.ok(host.answer(chat.id, user, "tracker-user"));
		assert.equal(app.secrets["plugins.sites.sites.1.username"], "tracker-user");
		assert.equal(app.secrets["plugins.sites.sites.2.username"], undefined);

		const password = await question("password");
		app.applyPluginSettings("sites", { sites: entries.slice(2) }, { "plugins.sites.sites.0.username": "tracker-user", "plugins.sites.sites.1.username": undefined });
		assert.ok(host.answer(chat.id, password, "tracker-password"));
		assert.equal(app.secrets["plugins.sites.sites.0.password"], "tracker-password");
		assert.equal(app.secrets["plugins.sites.sites.1.password"], undefined);

		const seed = await question("totp");
		app.setConfig("plugins.sites.sites.0.url", "https://replacement.example");
		assert.ok(host.answer(chat.id, seed, "tracker-seed"));
		assert.equal(app.secrets["plugins.sites.sites.0.totp"], undefined);
		assert.equal((await running).text, "Done.");
		const toolMessages = JSON.stringify(model.requests.at(-1).messages);
		assert.match(toolMessages, /settings for this secret changed/);
		for (const value of ["tracker-user", "tracker-password", "tracker-seed"]) assert.ok(!toolMessages.includes(value));
	} finally {
		jobs.stop();
		await plugins.stop();
		host.dispose();
		model.close();
		app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a secret answer rejected after an address change uses the owner's language", async () => {
	const { app, root } = tempApp();
	const host = new AgentHost(app, { piDir: app.paths.pi, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	const origin = "https://tracker.example";
	try {
		app.setConfig("language", "fr");
		app.setConfig("plugins.sites.sites", [{ url: origin }]);
		await host.init();
		const chat = host.createThread("Tracker");
		const thread = await host.load(chat.id);
		const answer = host["waitForAnswer"](thread, {
			id: "tracker-password", question: "Mot de passe ?", kind: "secret",
			secret_key: `plugins.sites.sites@${encodeURIComponent(origin)}.password`,
		});
		app.setConfig("plugins.sites.sites.0.url", "https://replacement.example");
		assert.ok(host.answer(chat.id, "tracker-password", "discarded"));
		await assert.rejects(answer, /paramètres de ce secret ont changé/);
		assert.equal(app.secrets["plugins.sites.sites.0.password"], undefined);
	} finally {
		host.dispose();
		app.close();
		rmSync(root, { recursive: true, force: true });
	}
});
