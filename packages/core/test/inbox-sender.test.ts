import assert from "node:assert/strict";
import { test } from "node:test";
import { addInbox, listInbox } from "../src/inbox.ts";
import { tempApp } from "./helpers.ts";

/** The Inbox names a sender as the owner reads it, never by a raw thread or run id (#25). */
test("inbox: a sender is named by its conversation, its job, its plugin or as Reelix itself", () => {
	const { app } = tempApp();
	const thread = app.db.prepare("INSERT INTO threads (id, name, kind, job_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
	thread.run("t_chat", "Sintel subtitles", "chat", null, "2026-12-05T10:00:00Z", "2026-12-05T10:00:00Z");
	thread.run("t_job", "Check followed shows", "job", "jr_42", "2026-12-05T10:00:00Z", "2026-12-05T10:00:00Z");
	addInbox(app, { kind: "notice", title: "a", source: "agent:t_chat" });
	addInbox(app, { kind: "notice", title: "b", source: "job:jr_42" });
	addInbox(app, { kind: "notice", title: "c", source: "plugin:sites" });
	addInbox(app, { kind: "notice", title: "d", source: "job:jr_gone" });
	addInbox(app, { kind: "notice", title: "e" });
	const by = Object.fromEntries(listInbox(app).map((it) => [it.title, it.source_name]));
	assert.deepEqual(by, { a: "Sintel subtitles", b: "Check followed shows", c: "sites", d: "job:jr_gone", e: "Reelix" });
});
