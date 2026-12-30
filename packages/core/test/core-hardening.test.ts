import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Reelix } from "../src/app.ts";
import { configChange, dataPaths, loadConfig, parseConfig, validateScheduleTime, validateTimeZone } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { addInbox, approvedReviewAnswer, listInbox, listInboxPage, openInboxIds } from "../src/inbox.ts";
import { acquireLock, serverAlive } from "../src/lock.ts";
import { ReelixError } from "../src/util.ts";
import { dropRecentTables } from "./helpers.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "reelix-hardening-"));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => rmSync(dir, { recursive: true, force: true }));
}

function waitForEvent(app: Reelix, predicate: (e: { type: string; [k: string]: unknown }) => boolean, timeoutMs = 4000): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			app.events.off("event", onEvent);
			reject(new Error("Timed out waiting for Reelix event"));
		}, timeoutMs);
		const onEvent = (e: { type: string; [k: string]: unknown }) => {
			if (!predicate(e)) return;
			clearTimeout(timer);
			app.events.off("event", onEvent);
			resolve();
		};
		app.events.on("event", onEvent);
	});
}

function runNodeScript(code: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

// ---------------------------------------------------------------- H9: lock.ts

test("H9 lock: live PID rejection, dead/corrupt takeover, and safe release", async () => {
	await withTempDir(async (dir) => {
		const paths = dataPaths(dir);
		mkdirSync(paths.root, { recursive: true });

		// Spawn a live child process so its PID differs from process.pid.
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
		try {
			assert.ok(sleeper.pid);
			writeFileSync(paths.lock, `${sleeper.pid} server\n`);
			assert.equal(serverAlive(paths), true);
			assert.equal(acquireLock(paths, "cli"), undefined);
		} finally {
			sleeper.kill("SIGKILL");
			await new Promise<void>((resolve) => sleeper.once("close", () => resolve()));
		}

		// After the child dies, its stale lock is taken over cleanly.
		assert.equal(serverAlive(paths), false);
		const release = acquireLock(paths, "server");
		assert.ok(release);
		assert.equal(existsSync(`${paths.lock}.takeover`), false);
		assert.equal(readFileSync(paths.lock, "utf8").trim(), `${process.pid} server`);

		// release() must not unlink a lockfile now owned by another PID.
		writeFileSync(paths.lock, "999999 server\n");
		release();
		assert.equal(existsSync(paths.lock), true);
		assert.equal(readFileSync(paths.lock, "utf8").trim(), "999999 server");

		// Corrupt content and empty content are treated as stale and taken over.
		writeFileSync(paths.lock, "not-a-pid server\n");
		const release2 = acquireLock(paths, "cli");
		assert.ok(release2);
		release2();
		assert.equal(existsSync(paths.lock), false);

		writeFileSync(paths.lock, "");
		const release3 = acquireLock(paths, "cli");
		assert.ok(release3);
		release3();
		assert.equal(existsSync(paths.lock), false);
		assert.equal(existsSync(`${paths.lock}.takeover`), false);
	});
});

test("H9 lock: concurrent stale-lock takeover across processes yields exactly one winner", async () => {
	await withTempDir(async (dir) => {
		const paths = dataPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		// Guaranteed-dead PID: spawn and reap a short-lived child.
		const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
		const deadPid = dead.pid!;
		await new Promise<void>((resolve) => dead.once("close", () => resolve()));
		writeFileSync(paths.lock, `${deadPid} server\n`);

		const lockModuleUrl = new URL("../src/lock.ts", import.meta.url).href;
		const configModuleUrl = new URL("../src/config.ts", import.meta.url).href;
		const script = `
			import { acquireLock } from ${JSON.stringify(lockModuleUrl)};
			import { dataPaths } from ${JSON.stringify(configModuleUrl)};
			const release = acquireLock(dataPaths(process.env.LOCK_DIR), "server");
			if (release) {
				console.log("WON:" + process.pid);
				setTimeout(() => { release(); process.exit(0); }, 2000);
			} else {
				console.log("LOST:" + process.pid);
			}
		`;
		const results = await Promise.all(Array.from({ length: 6 }, () => runNodeScript(script, { LOCK_DIR: dir })));
		for (const r of results) {
			assert.equal(r.code, 0, r.stderr);
		}
		const winners = results.filter((r) => r.stdout.trim().startsWith("WON:"));
		const losers = results.filter((r) => r.stdout.trim().startsWith("LOST:"));
		assert.equal(winners.length, 1, `Expected 1 winner, got outputs: ${results.map((r) => r.stdout.trim()).join(", ")}`);
		assert.equal(losers.length, 5);
		assert.equal(existsSync(paths.lock), false);
		assert.equal(existsSync(`${paths.lock}.takeover`), false);
	});
});

// ---------------------------------------------------------------- H9 & Migration #28: db.ts

test("H9 db: Migration #28 schema, handles backfill, idempotency, and dropRecentTables rewind", async () => {
	await withTempDir(async (dir) => {
		const dbPath = join(dir, "reelix.db");
		let db = openDb(dbPath);
		try {
			const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_moves'").get();
			assert.ok(table);

			const cols = (t: string) => new Set((db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((r) => r.name));
			assert.ok(cols("job_runs").has("parked_inbox_id"));
			assert.ok(cols("job_runs").has("resume_text"));
			assert.ok(cols("follow_episodes").has("attempt_gen"));
			assert.ok(cols("handles").has("provider"));
			assert.ok(cols("handles").has("ref"));
			assert.ok(cols("handles").has("last_used_at"));

			const indexes = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name));
			for (const idx of ["handles_provider_ref", "handles_last_used", "downloads_state_added", "inbox_status_created_id"]) {
				assert.ok(indexes.has(idx), `missing index ${idx}`);
			}

			// Re-opening is idempotent and keeps a single schema_version row at 29.
			const versions = db.prepare("SELECT v FROM schema_version").all() as { v: number }[];
			assert.deepEqual(versions.map((r) => r.v), [29]);

			// Rewind through dropRecentTables to v19 so migrations 20..29 (including mcp_clients and handles backfill) replay cleanly.
			dropRecentTables(db);
			db.exec("ALTER TABLE job_runs DROP COLUMN due_at; DROP INDEX IF EXISTS inbox_programme;");
			db.prepare("UPDATE schema_version SET v = 19").run();
			db.prepare("INSERT INTO handles (id, payload_json, created_at) VALUES ('h1', ?, '2026-01-02T03:04:05.000Z')").run(
				JSON.stringify({ provider: "jackett", ref: "ref-123" }),
			);
			db.close();

			db = openDb(dbPath);
			const h1 = db.prepare("SELECT provider, ref, last_used_at FROM handles WHERE id = 'h1'").get() as {
				provider: string;
				ref: string;
				last_used_at: string;
			};
			assert.deepEqual({ ...h1 }, { provider: "jackett", ref: "ref-123", last_used_at: "2026-01-02T03:04:05.000Z" });
			assert.deepEqual((db.prepare("SELECT v FROM schema_version").all() as { v: number }[]).map((r) => r.v), [29]);
		} finally {
			db.close();
		}
	});
});

test("H9 db: concurrent openDb calls initialize schema_version once without errors", async () => {
	await withTempDir(async (dir) => {
		const dbPath = join(dir, "concurrent.db");
		const dbModuleUrl = new URL("../src/db.ts", import.meta.url).href;
		const script = `
			import { openDb } from ${JSON.stringify(dbModuleUrl)};
			const db = openDb(process.env.DB_PATH);
			db.close();
			console.log("OK");
		`;
		const results = await Promise.all(Array.from({ length: 4 }, () => runNodeScript(script, { DB_PATH: dbPath })));
		for (const r of results) {
			assert.equal(r.code, 0, r.stderr);
			assert.equal(r.stdout.trim(), "OK");
		}
		const db = new DatabaseSync(dbPath);
		try {
			const versions = db.prepare("SELECT v FROM schema_version").all() as { v: number }[];
			assert.deepEqual(versions.map((r) => r.v), [29]);
		} finally {
			db.close();
		}
	});
});

// ---------------------------------------------------------------- H14 & M32: config.ts

test("H14 & M32 config: schedule.nightly_at and schedule.timezone validation", async () => {
	for (const ok of ["00:00", "03:30", "12:59", "23:59"]) {
		assert.equal(validateScheduleTime(ok), ok);
	}
	for (const bad of ["3:5", "25:00", "12:60", "foo", "", "24:00", "03:30:00"]) {
		assert.throws(() => validateScheduleTime(bad), (err: unknown) => err instanceof ReelixError && err.code === "invalid_input");
		assert.throws(() => parseConfig({ schedule: { nightly_at: bad } }), (err: unknown) => err instanceof ReelixError && err.code === "config_invalid");
	}

	for (const ok of ["UTC", "Asia/Shanghai", "America/New_York"]) {
		assert.equal(validateTimeZone(ok), ok);
	}
	for (const bad of ["Mars/Phobos", "", "   ", "Not/AZone"]) {
		assert.throws(() => validateTimeZone(bad), (err: unknown) => err instanceof ReelixError && err.code === "invalid_input");
		assert.throws(() => parseConfig({ schedule: { timezone: bad } }), (err: unknown) => err instanceof ReelixError && err.code === "config_invalid");
	}

	const cfg = parseConfig({});
	assert.throws(() => configChange({ config: cfg, secrets: {} }, { path: "schedule.nightly_at", value: "3:5" }), (e: unknown) => e instanceof ReelixError && e.code === "invalid_input");
	assert.throws(() => configChange({ config: cfg, secrets: {} }, { path: "schedule.timezone", value: "Mars/Phobos" }), (e: unknown) => e instanceof ReelixError && e.code === "invalid_input");
	assert.throws(() => configChange({ config: cfg, secrets: {} }, { path: "schedule", value: { nightly_at: "25:00" } }), (e: unknown) => e instanceof ReelixError && e.code === "invalid_input");
	assert.deepEqual(configChange({ config: cfg, secrets: {} }, { path: "schedule.nightly_at", value: "04:15" }), { value: "04:15", needsOwner: false });
	assert.deepEqual(configChange({ config: cfg, secrets: {} }, { path: "schedule.timezone", value: "Asia/Shanghai" }), { value: "Asia/Shanghai", needsOwner: false });

	await withTempDir(async (dir) => {
		const app = new Reelix(dir);
		try {
			assert.throws(() => app.setConfig("schedule.nightly_at", "3:5"));
			assert.equal(existsSync(app.paths.config), false);
			assert.throws(() => app.setConfig("schedule.timezone", "Mars/Phobos"));
			assert.equal(existsSync(app.paths.config), false);

			app.setConfig("schedule.nightly_at", "04:00");
			app.setConfig("schedule.timezone", "Asia/Shanghai");
			const beforeYaml = readFileSync(app.paths.config, "utf8");
			assert.throws(() => app.setConfig("schedule.nightly_at", "25:00"));
			assert.equal(readFileSync(app.paths.config, "utf8"), beforeYaml);

			// Hand-editing an invalid schedule value falls back to last-good with a warning.
			writeFileSync(app.paths.config, "schedule:\n  nightly_at: '3:5'\n  timezone: Mars/Phobos\n");
			const loaded = loadConfig(app.paths, () => {});
			assert.equal(loaded.config.schedule.nightly_at, "04:00");
			assert.equal(loaded.config.schedule.timezone, "Asia/Shanghai");
			assert.ok(loaded.warning?.includes("invalid"));
		} finally {
			app.close();
		}
	});
});

// ---------------------------------------------------------------- M31: watchConfig

test("M31 watchConfig: detects initial creation and atomic temp+rename replacement", async () => {
	await withTempDir(async (dir) => {
		const app = new Reelix(dir);
		try {
			assert.equal(existsSync(app.paths.config), false);
			app.watchConfig();

			const created = waitForEvent(app, (e) => e.type === "config" && app.config.schedule.nightly_at === "05:10");
			writeFileSync(app.paths.config, "schedule:\n  nightly_at: '05:10'\n  timezone: UTC\n");
			await created;
			assert.equal(app.config.schedule.nightly_at, "05:10");
			assert.equal(app.config.schedule.timezone, "UTC");

			const replaced = waitForEvent(app, (e) => e.type === "config" && app.config.schedule.nightly_at === "06:20");
			const tmp = `${app.paths.config}.manual.tmp`;
			writeFileSync(tmp, "schedule:\n  nightly_at: '06:20'\n  timezone: Asia/Shanghai\n");
			renameSync(tmp, app.paths.config);
			await replaced;
			assert.equal(app.config.schedule.nightly_at, "06:20");
			assert.equal(app.config.schedule.timezone, "Asia/Shanghai");
		} finally {
			app.close();
		}
	});
});

// ---------------------------------------------------------------- H2: approvedReviewAnswer

test("H2 inbox: approvedReviewAnswer checks only structured approval", async () => {
	await withTempDir(async (dir) => {
		const app = new Reelix(dir);
		try {
			const base = addInbox(app, {
				kind: "question",
				title: "Delete duplicate?",
				options: ["Approve removal", "Keep both"],
			});
			for (const freeText of ["do not approve", "never approve", "approve later", "", "Keep both"]) {
				assert.equal(approvedReviewAnswer({ ...base, answer: freeText }), false, `should reject "${freeText}"`);
			}
			assert.equal(approvedReviewAnswer({ ...base, answer: null }), false);
			assert.equal(approvedReviewAnswer({ ...base, answer: "Approve removal" }), true);

			// Single-option items are never treated as structured approval without optionActions.
			const single = addInbox(app, { kind: "question", title: "Notice?", options: ["Approve"] });
			assert.equal(approvedReviewAnswer({ ...single, answer: "Approve" }), false);

			// Explicit optionActions overrides positional options[0] and survives SQLite round-trip.
			const mapped = addInbox(app, {
				kind: "plan",
				title: "Remove files?",
				options: ["Keep", "Remove"],
				payload: { optionActions: { Keep: "decline", Remove: "approve" } },
			});
			assert.equal(approvedReviewAnswer({ ...mapped, answer: "Keep" }), false);
			assert.equal(approvedReviewAnswer({ ...mapped, answer: "Remove" }), true);
			assert.equal(approvedReviewAnswer({ ...mapped, answer: "toString" }), false);
			assert.equal(approvedReviewAnswer({ ...mapped, answer: "approve later" }), false);
		} finally {
			app.close();
		}
	});
});

// ---------------------------------------------------------------- M22: inbox pagination & openInboxIds

test("M22 inbox: listInboxPage paginates all 105 open items cleanly and openInboxIds is uncapped", async () => {
	await withTempDir(async (dir) => {
		const app = new Reelix(dir);
		try {
			const insert = app.db.prepare(
				"INSERT INTO inbox (id, kind, title, body, options_json, payload_json, source, status, created_at) VALUES (?, 'notice', ?, '', '[]', '{}', 'system', 'open', ?)",
			);
			const expectedIds: string[] = [];
			for (let i = 0; i < 105; i++) {
				// Share timestamps across groups of 3 to verify deterministic (created_at DESC, id DESC) tie-breaking.
				const ts = new Date(Date.UTC(2026, 0, 1, 0, Math.floor(i / 3), 0)).toISOString();
				const id = `in_${String(i).padStart(3, "0")}`;
				insert.run(id, `Item ${i}`, ts);
				expectedIds.push(id);
			}

			const allOpenIds = openInboxIds(app);
			assert.equal(allOpenIds.length, 105);

			const seen: string[] = [];
			let before: string | undefined;
			const sizes: number[] = [];
			for (;;) {
				const page = listInboxPage(app, { status: "open", before, limit: 40 });
				sizes.push(page.items.length);
				seen.push(...page.items.map((x) => x.id));
				if (!page.next_before) break;
				before = page.next_before;
			}
			assert.deepEqual(sizes, [40, 40, 25]);
			assert.equal(new Set(seen).size, 105);
			assert.deepEqual(seen, allOpenIds);
			assert.deepEqual(new Set(seen), new Set(expectedIds));

			// Default limit stays 100 and malformed cursor throws invalid_input.
			assert.equal(listInbox(app, { status: "open" }).length, 100);
			assert.equal(listInbox(app, { status: "open", limit: 999 }).length, 105);
			assert.throws(() => listInbox(app, { status: "open", before: "bad-cursor" }), (e: unknown) => e instanceof ReelixError && e.code === "invalid_input");
			assert.throws(() => listInboxPage(app, { status: "open", before: "a|b|c" }), (e: unknown) => e instanceof ReelixError && e.code === "invalid_input");
		} finally {
			app.close();
		}
	});
});
