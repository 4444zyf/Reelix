import assert from "node:assert/strict";
import { test } from "node:test";
import { ReelixError, answerInbox, expireOpenHandoffInbox, getInbox, settleHandoffInbox, upsertHandoffInbox } from "../src/index.ts";
import { tempApp } from "./helpers.ts";

test("handoff-backed Inbox items replace prior open duplicates, block generic answers, and reconcile on startup", () => {
	const { app } = tempApp();
	try {
		const emitted: { id: string; status: string }[] = [];
		app.events.on("event", (e: any) => {
			if (e.type === "inbox") emitted.push({ id: e.id, status: e.status });
		});

		const first = upsertHandoffInbox(app, {
			handoffId: "hf_one",
			handoffState: "pending",
			owner: "plugin:sites",
			title: "Sign in required",
			dedupeKey: "login:example",
			modes: ["builtin"],
			forPlugin: "sites",
		});
		assert.equal(first.status, "open");
		assert.equal(first.kind, "verification");
		assert.deepEqual(first.payload, {
			handoffId: "hf_one",
			handoffState: "pending",
			owner: "plugin:sites",
			urgent: true,
			forPlugin: "sites",
			dedupeKey: "login:example",
			modes: ["builtin"],
		});

		// Same owner + dedupeKey dismisses prior open row and creates a fresh item.
		const second = upsertHandoffInbox(app, {
			handoffId: "hf_two",
			handoffState: "pending",
			owner: "plugin:sites",
			title: "Sign in required again",
			dedupeKey: "login:example",
			modes: ["builtin", "external"],
			forPlugin: "sites",
		});
		assert.notEqual(second.id, first.id);
		assert.equal(getInbox(app, first.id)?.status, "dismissed");
		assert.equal(getInbox(app, second.id)?.status, "open");
		assert.deepEqual(emitted, [
			{ id: first.id, status: "open" },
			{ id: first.id, status: "dismissed" },
			{ id: second.id, status: "open" },
		]);

		// Generic answerInbox is rejected server-side.
		assert.throws(
			() => answerInbox(app, second.id, "secret-code", "owner:web"),
			(err: unknown) => err instanceof ReelixError && err.code === "use_handoff",
		);
		assert.equal(getInbox(app, second.id)?.status, "open");
		assert.equal(getInbox(app, second.id)?.answer, null);

		// Manager-owned settlement records sanitized status only.
		const active = settleHandoffInbox(app, second.id, "active_builtin");
		assert.equal(active?.status, "open");
		assert.equal(active?.payload.handoffState, "active_builtin");
		const done = settleHandoffInbox(app, second.id, "completed");
		assert.equal(done?.status, "answered");
		assert.equal(done?.answer, "completed");
		assert.equal(done?.payload.handoffState, "completed");

		// Startup reconciliation expires remaining open handoff items.
		const orphan = upsertHandoffInbox(app, {
			handoffId: "hf_orphan",
			handoffState: "active_external",
			owner: "model:anthropic",
			title: "Finish sign-in",
			modes: ["builtin", "external"],
		});
		assert.equal(expireOpenHandoffInbox(app), 1);
		assert.equal(getInbox(app, orphan.id)?.status, "dismissed");
		assert.equal(getInbox(app, orphan.id)?.answer, "expired");
		assert.equal(getInbox(app, orphan.id)?.payload.handoffState, "expired");
	} finally {
		app.close();
	}
});
