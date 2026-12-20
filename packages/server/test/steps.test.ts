import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { tempApp } from "../../core/test/helpers.ts";
import { AgentHost, REPO_ROOT } from "../src/agent/host.ts";
import { describeToolCall, withStepNote } from "../src/agent/tools.ts";

/**
 * Steps in an answer (docs/2026-11-17-reelix-design.md §7): each tool call is a line in the owner's language, the
 * model's own when it wrote one (`doing`), with Reelix's line for what really ran beside it; no tool receives `doing`.
 */

test("a step's line: Reelix's phrase in the owner's language, and the model's own with what ran beside it", () => {
	const { app } = tempApp();
	try {
		assert.deepEqual(describeToolCall(app, "title_find", { query: "Spider-Man" }), { label: "Looking up “Spider-Man”" });
		assert.deepEqual(describeToolCall(app, "bash", { command: "ls /media\necho more" }), { label: "Running: ls /media" });
		assert.deepEqual(describeToolCall(app, "organise", { mode: "apply" }), { label: "Filing into the library" });
		assert.deepEqual(describeToolCall(app, "release_search", { query: "Dune", season: 2 }), { label: "Searching releases for Dune S2" });
		assert.deepEqual(describeToolCall(app, "show", { kind: "title", id: "movie:1" }), { label: "Showing a title card" });
		// An operation run by name reads like its typed tool; one without a phrase, or without the thing its phrase names, is named plainly.
		assert.deepEqual(describeToolCall(app, "reelix", { command: "download.pause", input: { hash: "abc" } }), { label: "Pausing a download" });
		assert.deepEqual(describeToolCall(app, "reelix", { command: "theme list" }), { label: "Running theme.list" });
		assert.deepEqual(describeToolCall(app, "reelix", { command: "library.remove", input: {} }), { label: "Running library.remove" });
		assert.deepEqual(describeToolCall(app, "reelix", { command: "help" }), { label: "Listing what Reelix can do" });
		assert.deepEqual(describeToolCall(app, "browser_open", { url: "https://example.com" }), { label: "Using browser open" });

		// The model's own line leads; what ran stays beside it. It is one line, and never a secret.
		app.setSecret("tmdb.api_key", "s3cr3t-key-value");
		assert.deepEqual(describeToolCall(app, "bash", { doing: "Looking at what is\n in the media folder", command: "ls /media" }), { label: "Looking at what is in the media folder", ran: "Running: ls /media" });
		assert.equal(describeToolCall(app, "bash", { doing: "Using s3cr3t-key-value", command: "true" }).label.includes("s3cr3t-key-value"), false);
		assert.deepEqual(describeToolCall(app, "title_find", { doing: "   ", query: "Dune" }), { label: "Looking up “Dune”" }, "an empty line counts as none");
		assert.deepEqual(describeToolCall(app, "title_find", { query: { toString: null } }), { label: "Running title.find" });
		assert.deepEqual(describeToolCall(app, "plugin_example", { doing: "a real tool argument" }, false), { label: "Using plugin example" });

		app.setConfig("language", "zh");
		assert.deepEqual(describeToolCall(app, "title_find", { query: "蜘蛛侠" }), { label: "查找“蜘蛛侠”" });
		app.setConfig("language", "ru");
		assert.equal(describeToolCall(app, "download_status", {}).label, "Проверяю загрузки");
	} finally {
		app.close();
	}
});

test("a tool with the model's line: the field is in its parameters and never reaches the tool", async () => {
	const seen: unknown[] = [];
	const tool = {
		name: "t",
		parameters: Type.Object({ path: Type.String(), limit: Type.Optional(Type.Number()) }),
		prepareArguments: (a: any) => ({ path: String(a.path ?? a.file) }),
		execute: async (_id: string, params: unknown) => void seen.push(params),
	};
	const wrapped = withStepNote(tool);
	assert.deepEqual(Object.keys((wrapped.parameters as any).properties), ["doing", "path", "limit"]);
	assert.deepEqual((wrapped.parameters as any).required, ["path"], "it is optional");
	assert.deepEqual(wrapped.prepareArguments!({ file: "/a", doing: "Reading a" }), { path: "/a", doing: "Reading a" }, "kept for the record of the call");
	await wrapped.execute("1", { path: "/a", doing: "Reading a" });
	assert.deepEqual(seen, [{ path: "/a" }]);
	const own = { name: "o", parameters: Type.Object({ doing: Type.String() }), execute: async () => undefined };
	assert.equal(withStepNote(own), own, "a tool with a field of that name is left alone");
});

/** A model behind an OpenAI-compatible address: its first answer calls a tool with what `call` gives, its next says "Done.". */
async function toolModel(call: () => { name: string; arguments: Record<string, unknown> }) {
	const requests: any[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const r = JSON.parse(body);
			requests.push(r);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: r.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			if (r.messages.at(-1).role === "tool") {
				chunk({ role: "assistant", content: "Done." });
				chunk({}, "stop");
			} else {
				const c = call();
				chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }] });
				chunk({}, "tool_calls");
			}
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, requests, close: () => (server.closeAllConnections(), server.close()) };
}

test("the assistant describes its steps: the model is given the field, its line is shown live and after a reload, and the switch takes it away", async () => {
	const { app, root } = tempApp();
	let args: Record<string, unknown> = { doing: "Checking what you have approved in advance" };
	const model = await toolModel(() => ({ name: "standing_list", arguments: args }));
	const piDir = join(root, "pi");
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.url, api: "openai-completions", apiKey: "local", models: [{ id: "m" }] } } }));
	app.setConfig("models.roles", { chat: ["fake/m"], background: [], glossary: [], translate: [], review: [] });
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	await host.init();
	const sent = (name: string) => model.requests.at(-1).tools.find((t: any) => t.function.name === name).function.parameters;
	const system = () => JSON.stringify(model.requests.at(-1).messages[0].content);
	try {
		const chat = host.createThread("chat");
		const first = await host.runToEnd(chat.id, "what did I approve?");
		assert.equal(first.text, "Done.");
		assert.ok(sent("standing_list").properties.doing, "typed tools have the field");
		assert.ok(sent("bash").properties.doing, "and the shell");
		assert.ok(!(sent("bash").required ?? []).includes("doing"));
		assert.match(system(), /Every tool has a `doing` field/);

		const events = host.subscribe(chat.id, 0, () => {}).backlog;
		const start = events.find((e) => e.type === "tool_start") as any;
		assert.deepEqual([start.label, start.ran], ["Checking what you have approved in advance", "Checking standing approvals"]);
		assert.equal((events.find((e) => e.type === "tool_end") as any).isError, false, "the tool ran without the field");
		assert.ok(events.filter((e) => e.type === "assistant_start" || e.type === "assistant_end").every((e) => typeof e.at === "number"));
		const answer = host.history(chat.id).find((m) => m.role === "assistant") as any;
		assert.deepEqual([answer.tools[0].label, answer.tools[0].ran, answer.tools.length], ["Checking what you have approved in advance", "Checking standing approvals", 1], "the same after a reload");
		assert.ok(answer.workedMs >= 0, "with the time the answer took");

		// Off: the next message's tools have no such field, the prompt does not ask for it, and Reelix's phrase is the line.
		app.setConfig("chat.describe_steps", false);
		args = { doing: "This model still remembers the field" };
		await host.runToEnd(chat.id, "and now?");
		assert.equal(sent("standing_list").properties.doing, undefined);
		assert.equal(sent("bash").properties.doing, undefined);
		assert.doesNotMatch(system(), /`doing` field/);
		const live = host.subscribe(chat.id, 0, () => {}).backlog.filter((e) => e.type === "tool_start").at(-1)!;
		assert.deepEqual([live.label, live.ran], ["Checking standing approvals", undefined]);
		host.unload(chat.id);
		const [original, second] = host.history(chat.id).filter((m) => m.role === "assistant");
		assert.equal(original?.tools[0]?.label, "Checking what you have approved in advance");
		assert.deepEqual([second?.tools[0]?.label, second?.tools[0]?.ran], ["Checking standing approvals", undefined]);
	} finally {
		host.dispose();
		model.close();
		app.close();
	}
});
