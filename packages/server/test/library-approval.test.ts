import assert from "node:assert/strict";
import { existsSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	answerInbox, approvalRequest, createApproval, getInbox, libraryRemovalApproval, listInbox, restoreRemoved, runOperation,
	watchApprovals, type LibraryRemovalInput,
} from "@reelix/core";
import { insertTitle, tempApp, touch } from "../../core/test/helpers.ts";
import { buildTools, postToInbox, type ToolContext } from "../src/agent/tools.ts";

const film = "movie:1";
const request: LibraryRemovalInput = { title_id: film, level: "entry" };
const future = () => new Date(Date.now() + 60_000).toISOString();
const approvalRequired = { code: "approval_required" };
const denied = { code: "not_allowed" };

function fixture() {
	const { app, library } = tempApp();
	const dest = touch(join(library, "Movies", "Film", "Film.mkv"));
	const insert = app.db.prepare("INSERT INTO files (title_id, dest, kind, linked, created_at) VALUES (?, ?, 'video', 0, '2020-01-01')");
	insertTitle(app, { id: film, kind: "movie", name: "Film" });
	insertTitle(app, { id: "movie:2", kind: "movie", name: "Other film" });
	insert.run(film, dest);
	watchApprovals(app);
	const approve = (actor: string, input = request, expiresAt = future()) => {
		const a = libraryRemovalApproval(app, input);
		return createApproval(app, { ...approvalRequest("library.remove", a.input, actor, expiresAt, a.target), approvedBy: "owner:web" });
	};
	const run = (actor: string, input = request) => runOperation(app, "library.remove", input, { actor });
	const context = (o: Partial<ToolContext> = {}): ToolContext => ({
		app, threadId: "thread", kind: "chat", actor: "agent:thread", mayApprove: () => true, emit() {},
		notify: async (n) => postToInbox(app, { ...n, source: o.actor ?? "agent:thread" }).id, ...o,
	});
	return { app, dest, approve, run, context };
}

function call(tc: ToolContext, id: string, input: LibraryRemovalInput, typed = true) {
	const tool = buildTools(tc).find((t) => t.name === (typed ? "library_remove" : "reelix"))!;
	return tool.execute(id, typed ? input : { command: "library.remove", input }, undefined as never, undefined as never, undefined as never);
}

test("library.remove rejects unapproved and expired actors and binds the approval to title, level, scope, bytes and one use", async () => {
	const { app, dest, approve, run } = fixture();
	try {
		const agent = "agent:thread";
		await assert.rejects(run(agent), approvalRequired);
		await assert.rejects(run("job:run"), approvalRequired);
		await assert.rejects(run("plugin:ordinary"), approvalRequired);
		await assert.rejects(run("mcp:client"), denied);
		await assert.rejects(runOperation(app, "library.remove", {}, { actor: "mcp:client" }), denied);
		approve(agent, request, "2020-01-01T00:00:00.000Z");
		await assert.rejects(run(agent), approvalRequired);

		const id = approve(agent);
		await assert.rejects(run(agent, { ...request, title_id: "movie:2" }), approvalRequired);
		await assert.rejects(run(agent, { ...request, level: "torrent" }), approvalRequired);
		await assert.rejects(run(agent, { ...request, season: 1, episodes: [2] }), approvalRequired);
		await assert.rejects(run(agent, { ...request, paths: [dest] }), approvalRequired);
		await assert.rejects(run(agent, { ...request, cull: "cull:movie:1" }), approvalRequired);
		truncateSync(dest, 40);
		await assert.rejects(run(agent), approvalRequired);
		assert.equal(app.db.prepare("SELECT used_at FROM approvals WHERE id = ?").get(id)?.used_at, null);
		truncateSync(dest, 16);
		assert.ok(existsSync(dest));
		await run(agent);
		assert.ok(app.db.prepare("SELECT used_at FROM approvals WHERE id = ?").get(id)?.used_at);
		assert.ok(!existsSync(dest));
		await assert.rejects(run(agent), approvalRequired);
		const removedId = Number(app.db.prepare("SELECT MAX(id) AS n FROM removed").get()?.n);
		assert.deepEqual(restoreRemoved(app, [removedId]).restored, [dest]);

		// The plugin still uses its existing operation-level approval rather than the agent snapshot.
		createApproval(app, { ...approvalRequest("library.remove", request, "plugin:ordinary", future()), approvedBy: "owner:web" });
		await run("plugin:ordinary");
		assert.ok(!existsSync(dest));
	} finally {
		app.close();
	}
});

test("library.remove with data needs a new approval if the download's byte count changes", async () => {
	const { app, dest, approve, run } = fixture();
	try {
		const actor = "agent:thread";
		const input = { ...request, level: "data" as const };
		app.db.prepare("INSERT INTO downloads (hash, name, state, size, added_at) VALUES ('hash', 'Transfer', 'filed', 100, '2020-01-01')").run();
		app.db.prepare("UPDATE files SET download_hash = 'hash' WHERE dest = ?").run(dest);
		const approval = approve(actor, input);
		app.db.prepare("UPDATE downloads SET size = 200 WHERE hash = 'hash'").run();
		await assert.rejects(run(actor, input), approvalRequired);
		assert.equal(app.db.prepare("SELECT used_at FROM approvals WHERE id = ?").get(approval)?.used_at, null);
		assert.ok(existsSync(dest));
	} finally {
		app.close();
	}
});

test("typed and generic removal ask the owner in chat, honor a refusal, and recheck after approval", async () => {
	const { app, dest, context } = fixture();
	try {
		let questions = 0;
		const tc = context({
			ask: async (q) => {
				questions++;
				assert.match(q.question, /Film \(movie:1\)/);
				assert.doesNotMatch(q.question, /\/Movies\//);
				if (questions === 2) truncateSync(dest, 40);
				return { value: q.options![questions === 1 ? 1 : 0]!, by: "owner:web" };
			},
		});
		const refused = await call(tc, "decline", request);
		assert.deepEqual(refused.details, { declined: true });
		assert.ok(existsSync(dest));
		await assert.rejects(call(tc, "stale", request, false), approvalRequired);
		assert.ok(existsSync(dest));
		const removed = await call(tc, "approve", request, false);
		assert.equal(removed.details.op, "library.remove");
		assert.equal(questions, 3);
		assert.ok(!existsSync(dest));
		assert.deepEqual(listInbox(app), []);
		const outside = context({ kind: "mcp", actor: "mcp:client", ask: async () => assert.fail("MCP cannot ask for approval") });
		await assert.rejects(call(outside, "typed", request), denied);
		await assert.rejects(call(outside, "generic", request, false), denied);
	} finally {
		app.close();
	}
});

test("job removal parks on an Inbox question, and channels without approval use the same path without parking", async () => {
	const { app, dest, context } = fixture();
	try {
		let parked: string | undefined;
		const job = context({ kind: "job", actor: "job:run", ask: async () => assert.fail("background jobs use the Inbox"), park: (id) => { parked = id; } });
		const waiting = await call(job, "job-ask", request);
		assert.deepEqual(waiting.details, { inboxId: parked, parked: true });
		assert.ok(existsSync(dest));
		const declined = getInbox(app, parked!)!;
		assert.equal(declined.payload.approval.requestedBy, "job:run");
		answerInbox(app, declined.id, declined.options[1]!, "owner:web");
		await assert.rejects(runOperation(app, "library.remove", request, { actor: job.actor }), approvalRequired);
		const again = await call(job, "job-again", request, false);
		const question = getInbox(app, again.details.inboxId)!;
		answerInbox(app, question.id, question.options[0]!, "owner:web");
		await call(job, "job-resume", request);
		assert.ok(!existsSync(dest));
		const removedId = Number(app.db.prepare("SELECT MAX(id) AS n FROM removed").get()?.n);
		restoreRemoved(app, [removedId]);

		const channel = context({
			kind: "channel", actor: "agent:channel", mayApprove: () => false,
			ask: async () => assert.fail("this channel cannot approve"), park: () => assert.fail("a channel does not park"),
		});
		const channelRequest = await call(channel, "channel-ask", { ...request, paths: [dest] }, false);
		const inbox = getInbox(app, channelRequest.details.inboxId)!;
		assert.ok(existsSync(dest));
		assert.doesNotMatch(JSON.stringify(inbox.payload), /\/Movies\//);
		answerInbox(app, inbox.id, inbox.options[0]!, "owner:web");
		await call(channel, "channel-approved", { ...request, paths: [dest] });
		assert.ok(!existsSync(dest));
	} finally {
		app.close();
	}
});

test("even an approved cull is checked against live collections at execution", async () => {
	const { app, dest, approve, run } = fixture();
	try {
		const key = "cull:movie:1";
		const input = { ...request, cull: key };
		app.db.prepare("INSERT INTO curator_findings (key, kind, title_id, facts_json, state, first_seen) VALUES (?, 'cull', ?, '{}', 'shown', '2020-01-01')").run(key, film);
		approve("agent:thread", input);
		await runOperation(app, "collections.create", { name: "Keep this", items: [{ title_id: film }] }, { actor: "owner:web" });
		await assert.rejects(run("agent:thread", input), { code: "cull_in_collection" });
		assert.ok(existsSync(dest));
	} finally {
		app.close();
	}
});
