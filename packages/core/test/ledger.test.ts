import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { type Operation, reconcileOnStartup, runOperation } from "../src/registry.ts";
import { ReelixError } from "../src/util.ts";
import { tempApp as emptyApp } from "./helpers.ts";

let runs = 0;
let world = new Set<string>();
const TEST_ADD = {
	name: "test.add",
	summary: "test",
	effect: "write",
	input: Type.Object({ thing: Type.String(), fail: Type.Optional(Type.Boolean()), timeout: Type.Optional(Type.Boolean()) }),
	async run(_ctx, i: any) {
		runs++;
		if (i.fail) throw new ReelixError("refused", "no");
		world.add(i.thing);
		if (i.timeout) throw new ReelixError("network_timeout", "slow");
		return { added: i.thing };
	},
	async reconcile(_ctx, i: any) {
		return world.has(i.thing) ? { status: "succeeded", output: { added: i.thing, reconciled: true } } : { status: "failed" };
	},
} satisfies Operation<any>;

function tempApp() {
	const t = emptyApp();
	t.app.operations.add(TEST_ADD);
	return t;
}

test("same request id returns the first result without running again", async () => {
	const { app } = tempApp();
	runs = 0;
	const a = await runOperation(app, "test.add", { thing: "x" }, { actor: "owner:cli", requestId: "r1" });
	const b = await runOperation(app, "test.add", { thing: "x" }, { actor: "owner:cli", requestId: "r1" });
	assert.equal(runs, 1);
	assert.equal(b.repeated, true);
	assert.deepEqual(b.output, a.output);
	// a new request for the same thing runs
	await runOperation(app, "test.add", { thing: "x" }, { actor: "owner:cli", requestId: "r2" });
	assert.equal(runs, 2);
	app.close();
});

test("timeouts leave 'unknown'; reconcile settles them; failures are recorded", async () => {
	const { app } = tempApp();
	world = new Set();
	await assert.rejects(runOperation(app, "test.add", { thing: "y", timeout: true }, { actor: "agent:t1", requestId: "r3" }));
	assert.equal((app.db.prepare("SELECT status FROM actions WHERE request_id = 'r3'").get() as any).status, "unknown");
	// a retry of the same request reconciles instead of adding twice
	const before = runs;
	const r = await runOperation(app, "test.add", { thing: "y", timeout: true }, { actor: "agent:t1", requestId: "r3" });
	assert.equal(runs, before);
	assert.equal((r.output as any).reconciled, true);

	await assert.rejects(runOperation(app, "test.add", { thing: "z", fail: true }, { actor: "owner:web", requestId: "r4" }));
	assert.equal((app.db.prepare("SELECT status FROM actions WHERE request_id = 'r4'").get() as any).status, "failed");
	await assert.rejects(runOperation(app, "test.add", { thing: "z", fail: true }, { actor: "owner:web", requestId: "r4" }), /already ran and failed/);
	app.close();
});

test("restart: pending entries become unknown and are reconciled", async () => {
	const { app } = tempApp();
	world = new Set(["w"]);
	app.db.prepare("INSERT INTO actions (request_id, op, effect, actor, input_json, status, started_at) VALUES ('r5', 'test.add', 'write', 'job:1', '{\"thing\":\"w\"}', 'pending', datetime('now'))").run();
	app.db.prepare("INSERT INTO actions (request_id, op, effect, actor, input_json, status, started_at) VALUES ('r6', 'test.add', 'write', 'job:1', '{\"thing\":\"never\"}', 'pending', datetime('now'))").run();
	const r = await reconcileOnStartup(app);
	assert.equal(r.settled, 2);
	const st = Object.fromEntries((app.db.prepare("SELECT request_id, status FROM actions").all() as any[]).map((x) => [x.request_id, x.status]));
	assert.deepEqual(st, { r5: "succeeded", r6: "failed" });
	app.close();
});

test("input is validated against the schema", async () => {
	const { app } = tempApp();
	await assert.rejects(runOperation(app, "test.add", {}, { actor: "owner:cli" }), /thing/);
	await assert.rejects(runOperation(app, "config.set", { path: "limits.nope", value: "1" }, { actor: "owner:cli" }), /no setting/);
	app.close();
});

test("a number typed as text must be a plain one (UI audit M1)", async () => {
	const { app } = tempApp();
	const set = (value: string) => runOperation(app, "config.set", { path: "limits.background_daily_tokens", value }, { actor: "owner:cli" });
	for (const v of ["100.000", "100,000", "1e3", "1.5"]) await assert.rejects(set(v), (e: any) => e.code === "bad_value", v);
	await set("100000");
	assert.equal(app.config.limits.background_daily_tokens, 100000);
	await runOperation(app, "config.set", { path: "limits.background_daily_usd", value: "1.5" }, { actor: "owner:cli" });
	assert.equal(app.config.limits.background_daily_usd, 1.5);
	app.close();
});

test("the ledger never keeps a secret's value", async () => {
	const { app } = tempApp();
	await runOperation(app, "secret.set", { key: "plugins.jackett.api_key", value: "abcdef123456" }, { actor: "owner:cli", requestId: "s1" });
	assert.equal(app.secrets["plugins.jackett.api_key"], "abcdef123456");
	const row = app.db.prepare("SELECT input_json FROM actions WHERE request_id = 's1'").get() as { input_json: string };
	assert.deepEqual(JSON.parse(row.input_json), { key: "plugins.jackett.api_key", value: "[secret]" });
	app.close();
});

test("secrets are blanked from text", () => {
	const { app } = tempApp();
	app.setSecret("plugins.jackett.api_key", "abcdef123456");
	assert.equal(app.redact("key=abcdef123456 and http://x/dl?apikey=zzz&file=1"), "key=[secret:plugins.jackett.api_key] and http://x/dl?apikey=[redacted]&file=1");
	app.close();
});

test("a write stays succeeded when its response renderer throws", async () => {
	const { app } = emptyApp();
	let calls = 0;
	app.operations.add({
		name: "test.render", summary: "test", effect: "write", input: Type.Object({}),
		async run() { calls++; return { saved: true }; },
		async toText() { throw new Error("renderer failed"); },
	});
	try {
		const request = { actor: "owner:web", requestId: "renderer" };
		const first = await runOperation(app, "test.render", {}, request);
		assert.deepEqual(JSON.parse(first.text), { saved: true });
		assert.equal(app.db.prepare("SELECT status FROM actions WHERE request_id = ?").get(request.requestId)?.status, "succeeded");
		const retry = await runOperation(app, "test.render", {}, request);
		assert.equal(retry.repeated, true);
		assert.deepEqual(retry.output, first.output);
		assert.equal(calls, 1);
	} finally {
		app.close();
	}
});

test("simultaneous writes claim a request ID only once", async () => {
	const { app } = emptyApp();
	let start!: () => void;
	let finish!: () => void;
	const started = new Promise<void>((resolve) => { start = resolve; });
	const finished = new Promise<void>((resolve) => { finish = resolve; });
	let calls = 0;
	app.operations.add({
		name: "test.claim", summary: "test", effect: "write", input: Type.Object({}),
		async recordInput(input) { return input; },
		async run() {
			calls++;
			start();
			await finished;
			return { saved: true };
		},
	});
	const request = { actor: "owner:web", requestId: "simultaneous" };
	const first = runOperation(app, "test.claim", {}, request);
	const second = runOperation(app, "test.claim", {}, request);
	try {
		await started;
		await assert.rejects(second, { code: "in_progress" });
		finish();
		assert.equal((await first).repeated, undefined);
		assert.equal(calls, 1);
	} finally {
		finish();
		await Promise.allSettled([first, second]);
		app.close();
	}
});
