import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { addInbox, nowIso } from "@reelix/core";
import { tempApp } from "../../core/test/helpers.ts";
import { AgentHost, REPO_ROOT } from "../src/agent/host.ts";
import { JobRunner } from "../src/jobs.ts";

/**
 * A job's conversation is not a chat (docs/2026-11-17-reelix-design.md §4.5): it is not listed with the owner's,
 * takes no message, and "Continue in chat" makes it the owner's, with a prompt that says so.
 */

/** One model behind an OpenAI-compatible address that answers "Done." and keeps the system prompt of each request. */
async function oneModel() {
	const prompts: string[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const r = JSON.parse(body);
			const system = r.messages.find((m: any) => m.role === "system" || m.role === "developer");
			prompts.push(typeof system?.content === "string" ? system.content : JSON.stringify(system?.content ?? ""));
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: r.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			chunk({ role: "assistant", content: "Done." });
			chunk({}, "stop");
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, prompts, close: () => (server.closeAllConnections(), server.close()) };
}

async function settle(app: any, id: string, want: string[]) {
	for (let i = 0; i < 200; i++) {
		const s = (app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(id) as any).state;
		if (want.includes(s)) return s;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("job did not settle");
}

test("a job's conversation stays out of the chat list and takes no message until the owner continues it", async () => {
	const { app, root } = tempApp();
	const model = await oneModel();
	const piDir = join(root, "pi");
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.url, api: "openai-completions", apiKey: "local", models: [{ id: "m" }] } } }));
	app.setConfig("models.roles", { chat: ["fake/m"], background: ["fake/m"], glossary: [], translate: [], review: [] });
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	await host.init();
	const jobs = new JobRunner(app, host);
	try {
		const mine = host.createThread("Mine", "chat");
		const id = jobs.enqueue("agent", { prompt: "check the downloads", title: "Nightly check" });
		await jobs.tick();
		assert.equal(await settle(app, id, ["succeeded", "failed"]), "succeeded");
		const job = app.db.prepare("SELECT * FROM threads WHERE job_run_id = ?").get(id) as any;
		assert.equal(job.kind, "job");
		assert.deepEqual(host.listThreads().map((t) => t.id), [mine.id], "only the owner's conversation is listed");
		assert.deepEqual(host.listThreads(true).map((t) => t.id), [mine.id], "archived or not");
		await assert.rejects(host.send(job.id, "hello"), (e: any) => e.code === "job_conversation", "no message into a job's conversation");
		assert.doesNotMatch(model.prompts.at(-1)!, /taken it over/, "the job ran with the job's prompt");

		host.unload(job.id);
		await host.load(job.id);
		assert.equal(host.threadSeq(job.id), 0, "a previously unloaded conversation has no live events yet");
		const continuedEvents: string[] = [];
		const stream = host.subscribe(job.id, host.threadSeq(job.id), (event) => continuedEvents.push(event.type));
		const continued = jobs.continueInChat(id);
		assert.deepEqual([continued.id, continued.kind, continued.name], [job.id, "chat", "Nightly check"]);
		assert.equal(host.listThreads()[0]!.id, job.id, "now the owner's, at the top");
		assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(id) as any).state, "succeeded", "an ended run keeps its state");
		assert.equal(jobs.continueInChat(id).id, job.id, "continuing again returns it as it is");

		await host.runToEnd(job.id, "what did you find?");
		assert.equal(continuedEvents.at(-1), "run_end", "the open conversation stream follows the chat reply");
		stream.unsubscribe();
		assert.match(model.prompts.at(-1)!, /It began as the background job "Nightly check"/, "the agent is told the owner took it over");
		assert.match(host.subscribe(job.id, 0, () => {}).backlog.filter((e) => e.type === "user_message").at(-1)!.text as string, /what did you find/);

		const loadingId = jobs.enqueue("agent", { prompt: "pending job" });
		const loadingJob = host.createThread("Pending job", "job", { job_run_id: loadingId });
		const loading = host.load(loadingJob.id);
		jobs.continueInChat(loadingId);
		const [openedBefore, openedAfter] = await Promise.all([loading, host.load(loadingJob.id)]);
		assert.equal(openedBefore, openedAfter, "concurrent readers share the same runtime");
		assert.equal(openedAfter.kind, "chat");
		assert.equal(openedAfter.actor, `agent:${loadingJob.id}`);

		// Older releases could leave a queued job attached to a conversation that was already continued.
		const turns = model.prompts.length;
		app.db.prepare("UPDATE job_runs SET state = 'queued' WHERE id = ?").run(loadingId);
		await jobs.tick();
		assert.equal(await settle(app, loadingId, ["failed", "succeeded"]), "failed");
		assert.equal(model.prompts.length, turns, "a legacy queued job cannot write into the owner's chat");
	} finally {
		jobs.stop();
		host.dispose();
		model.close();
		app.close();
	}
});

test("continue in chat: refused while the job works; a waiting or queued run ends, and its open items go", () => {
	const { app } = tempApp();
	const host = new AgentHost(app, { piDir: join(app.paths.root, "pi"), binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	const jobs = new JobRunner(app, host);
	try {
		const run = (state: string) => {
			const id = `jr_${state}`;
			app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, created_at) VALUES (?, 'agent', '{}', ?, ?)").run(id, state, nowIso());
			host.createThread(`Job ${state}`, "job", { job_run_id: id });
			return id;
		};
		const working = run("running");
		assert.throws(() => jobs.continueInChat(working), (e: any) => e.code === "job_running");
		assert.equal((app.db.prepare("SELECT kind FROM threads WHERE job_run_id = ?").get(working) as any).kind, "job", "left as it was");

		const waiting = run("parked");
		const item = addInbox(app, { kind: "question", title: "Swap the release?", options: ["Swap", "Wait"] });
		app.db.prepare("UPDATE inbox SET job_run_id = ? WHERE id = ?").run(waiting, item.id);
		const dismissed: string[] = [];
		app.events.on("event", (event) => {
			if (event.type === "inbox" && event.status === "dismissed") dismissed.push(event.id);
		});
		app.db.exec("CREATE TEMP TRIGGER fail_handoff BEFORE UPDATE ON inbox BEGIN SELECT RAISE(ABORT, 'unable to dismiss'); END");
		assert.throws(() => jobs.continueInChat(waiting), /unable to dismiss/);
		assert.equal((app.db.prepare("SELECT kind FROM threads WHERE job_run_id = ?").get(waiting) as any).kind, "job");
		assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(waiting) as any).state, "parked");
		assert.deepEqual(dismissed, []);
		app.db.exec("DROP TRIGGER fail_handoff");
		jobs.continueInChat(waiting);
		const ended = app.db.prepare("SELECT state, summary FROM job_runs WHERE id = ?").get(waiting) as any;
		assert.equal(ended.state, "succeeded");
		assert.match(ended.summary, /continued in chat/);
		assert.equal((app.db.prepare("SELECT status FROM inbox WHERE id = ?").get(item.id) as any).status, "dismissed");
		assert.deepEqual(dismissed, [item.id], "other clients refresh their Inbox");

		const queued = run("queued");
		jobs.continueInChat(queued);
		assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(queued) as any).state, "succeeded", "the runner never takes it up again");

		assert.throws(() => jobs.continueInChat("jr_none"), (e: any) => e.code === "not_found");
	} finally {
		jobs.stop();
		app.close();
	}
});
