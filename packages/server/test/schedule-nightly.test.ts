import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NotificationDispatcher, addInbox, getInbox, inboxNeedsOwner, listInbox, nowIso, restoreRemoved, type Reelix } from "@reelix/core";
import type { Notice } from "@reelix/plugin";
import { insertTitle, tempApp, touch } from "../../core/test/helpers.ts";
import type { AgentHost } from "../src/agent/host.ts";
import { JobRunner, nextRunAt } from "../src/jobs.ts";
import { backup, registerNightly } from "../src/nightly.ts";

test("weekly schedules: the next run on the day and time; a changed schedule takes effect at once", () => {
	const thu = new Date(2026, 11, 10, 10, 0);
	assert.equal(nextRunAt("weekly sun 09:00", thu), new Date(2026, 11, 13, 9, 0).toISOString());
	assert.equal(nextRunAt("weekly thu 11:30", thu), new Date(2026, 11, 10, 11, 30).toISOString(), "later the same day");
	assert.equal(nextRunAt("weekly thu 10:00", thu), new Date(2026, 11, 17, 10, 0).toISOString(), "a week on at the very time");
	assert.throws(() => nextRunAt("weekly xyz 09:00", thu), /bad schedule/);

	const { app } = tempApp();
	const jobs = new JobRunner(app, {} as AgentHost);
	const next = () => (app.db.prepare("SELECT next_run_at FROM jobs WHERE id = 'x'").get() as { next_run_at: string }).next_run_at;
	jobs.schedule("x", "nightly", "daily 03:30");
	app.db.prepare("UPDATE jobs SET next_run_at = '2099-01-01T00:00:00.000Z' WHERE id = 'x'").run();
	jobs.schedule("x", "nightly", "daily 03:30");
	assert.equal(next(), "2099-01-01T00:00:00.000Z", "the same schedule keeps its next run");
	jobs.schedule("x", "nightly", "daily 05:00");
	assert.equal(new Date(next()).getHours(), 5);
	assert.ok(Date.parse(next()) - Date.now() <= 86_400_000, "the new time, not after the old one");

	jobs.schedule("x", "nightly", "weekly wed 18:15");
	const weekly = new Date(next());
	assert.equal(weekly.getDay(), 3);
	assert.equal(weekly.getHours(), 18);
	assert.equal(weekly.getMinutes(), 15);
	jobs.unschedule("x");
	assert.equal(app.db.prepare("SELECT 1 FROM jobs WHERE id = 'x'").get(), undefined);
	app.close();
});

/** Run with the server's clock in another time zone (the scheduler runs on the process's local time). */
function inZone<T>(zone: string, fn: () => T): T {
	const before = process.env.TZ;
	process.env.TZ = zone;
	try {
		return fn();
	} finally {
		if (before === undefined) delete process.env.TZ;
		else process.env.TZ = before;
	}
}

test("a clock change on one day does not move the hour of a run on another", () => {
	inZone("America/New_York", () => {
		// Sunday 8 March 2026: 02:00 becomes 03:00. Monday is an ordinary day.
		const springSunday = new Date("2026-03-08T16:00:00Z");
		assert.equal(nextRunAt("weekly mon 02:30", springSunday), "2026-03-09T06:30:00.000Z", "Monday 02:30, not 03:30");
		assert.equal(nextRunAt("daily 02:30", springSunday), "2026-03-09T06:30:00.000Z");
		assert.equal(nextRunAt("weekly sun 02:30", new Date("2026-03-07T17:00:00Z")), "2026-03-08T07:30:00.000Z", "a time the day skips comes after the gap");
		assert.equal(nextRunAt("weekly sun 02:30", new Date("2026-03-08T07:30:00Z")), "2026-03-15T06:30:00.000Z", "and the week after is at 02:30 again");
		assert.equal(nextRunAt("daily 02:30", new Date("2026-03-08T07:30:00Z")), "2026-03-09T06:30:00.000Z");
		// Sunday 1 November 2026: 02:00 becomes 01:00, so 01:30 comes twice. The run is at the first, once.
		assert.equal(nextRunAt("weekly sun 01:30", new Date("2026-10-31T16:00:00Z")), "2026-11-01T05:30:00.000Z");
		assert.equal(nextRunAt("weekly sun 01:30", new Date("2026-11-01T05:30:00Z")), "2026-11-08T06:30:00.000Z", "not again an hour later");
		assert.equal(nextRunAt("daily 01:30", new Date("2026-11-01T05:30:00Z")), "2026-11-02T06:30:00.000Z");
		assert.equal(nextRunAt("weekly mon 01:30", new Date("2026-11-01T17:00:00Z")), "2026-11-02T06:30:00.000Z");
		assert.equal(nextRunAt("daily 03:30", new Date("2026-11-01T05:30:00Z")), "2026-11-01T08:30:00.000Z", "03:30 on the long day is 03:30 by the clock");

	});
});

/** Wait until a condition holds. */
async function until(done: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
	assert.ok(done(), "timed out");
}

test("a late weekly run keeps its due time and queues atomically with the next run", async () => {
	const { app } = tempApp();
	const jobs = new JobRunner(app, {} as AgentHost);
	jobs.schedule("weekly-test", "weekly-test", "weekly sun 09:00");
	jobs.register("weekly-test", async ({ run }) => ({ state: "succeeded", summary: run.due_at! }));
	try {
		// Due on Sunday 6 December 2026 at 09:00; the NAS was off until some later week.
		const due = new Date(2020, 11, 6, 9, 0).toISOString();
		app.db.prepare("UPDATE jobs SET next_run_at = ? WHERE id = 'weekly-test'").run(due);
		const state = () => app.db.prepare("SELECT state, due_at, summary FROM job_runs WHERE kind = 'weekly-test'").all() as { state: string; due_at: string; summary: string }[];
		// A failure while queuing leaves the schedule where it was: the run is not lost.
		const prepare = app.db.prepare.bind(app.db);
		app.db.prepare = ((sql: string) => {
			if (sql.startsWith("UPDATE jobs SET next_run_at")) throw new Error("disk full");
			return prepare(sql);
		}) as typeof app.db.prepare;
		await assert.rejects(jobs.tick(), /disk full/);
		app.db.prepare = prepare;
		assert.deepEqual(state(), [], "no run without its schedule moved on");
		assert.equal((app.db.prepare("SELECT next_run_at FROM jobs WHERE id = 'weekly-test'").get() as { next_run_at: string }).next_run_at, due);

		await jobs.tick();
		assert.ok((app.db.prepare("SELECT next_run_at FROM jobs WHERE id = 'weekly-test'").get() as { next_run_at: string }).next_run_at > nowIso(), "the schedule moved on");
		await until(() => state()[0]?.state === "succeeded");
		assert.equal(state()[0]!.due_at, due);
		assert.equal(state()[0]!.summary, due);
	} finally {
		jobs.stop();
		app.close();
	}
});

test("a quiet morning summary that a later run of the day finds a problem for is rewritten and sent once", async () => {
	const { app } = tempApp();
	const opened: { id: string; urgent: boolean }[] = [];
	app.events.on("event", (e: { type: string; status?: string; item?: { id: string; payload: { urgent?: boolean } } }) => e.type === "inbox" && e.status === "open" && opened.push({ id: e.item!.id, urgent: !!e.item!.payload.urgent }));
	const summary = (title: string, urgent: boolean) => addInbox(app, { kind: "summary", title, body: `${title}.`, summary: title, payload: { urgent }, dedupeKey: "summary:2026-12-08" });
	const quiet = summary("All well", false);
	assert.equal(inboxNeedsOwner(quiet), false);
	assert.equal(summary("Still well", false).title, "All well", "a second quiet one changes nothing");
	const raised = summary("Low disk space", true);
	assert.deepEqual([raised.id, raised.title, raised.body, raised.summary, raised.payload.urgent, raised.created_at], [quiet.id, "Low disk space", "Low disk space.", "Low disk space", true, quiet.created_at], "the same item, now the problem");
	assert.equal(inboxNeedsOwner(raised), true);
	assert.equal(summary("Low disk space, again", true).title, "Low disk space", "an urgent one is not sent twice");
	assert.deepEqual(opened, [
		{ id: quiet.id, urgent: false },
		{ id: quiet.id, urgent: true },
	]);
	assert.equal((app.db.prepare("SELECT COUNT(*) n FROM inbox").get() as { n: number }).n, 1);
	app.close();
});

test("delivery rules keep routine summaries in the Inbox and send questions and urgent notices", () => {
	assert.equal(inboxNeedsOwner({ kind: "summary", payload: { urgent: false } }), false);
	assert.equal(inboxNeedsOwner({ kind: "summary", payload: { urgent: true } }), true);
	assert.equal(inboxNeedsOwner({ kind: "notice", payload: {} }), false);
	assert.equal(inboxNeedsOwner({ kind: "question", payload: {} }), true);
});

test("nightly attaches structured low-space cleanup and reconciles one path-free trash reminder", async () => {
	const { app, library, root } = tempApp();
	const host = { spendToday: () => ({ reached: false }) } as AgentHost;
	const jobs = new JobRunner(app, host);
	const expires = new Date(Date.now() + 3 * 86_400_000).toISOString();
	const makeTrash = (name: string, expiry = expires) => {
		const dest = join(library, "Movies", `${name}.mkv`);
		const trash = touch(join(library, "Movies", ".reelix-trash", `${name}.mkv`), 42);
		return Number(app.db.prepare("INSERT INTO removed (dest, trash_path, removed_at, expires_at) VALUES (?, ?, ?, ?) RETURNING id").get(dest, trash, nowIso(), expiry)!.id);
	};
	app.setConfig("downloads", join(root, "downloads-not-mounted"));
	app.plugins = {} as NonNullable<Reelix["plugins"]>;
	const provider = {
		plugin: "fixture", builtIn: false, order: 0, signal: new AbortController().signal,
		track: <T>(fn: () => Promise<T>) => fn(), isOpen: () => true, onFailure() {},
	};
	const nothing = async () => {};
	const detachDownloader = app.seams.register("reelix:downloader@1", {
		id: "qbittorrent", label: "Test downloader",
		add: async () => ({ id: "0".repeat(40), duplicate: false }), get: async () => undefined,
		list: async () => [], files: async () => [], start: nothing, stop: nothing, remove: nothing,
		setWanted: nothing, addMark: nothing, freeSpace: async () => 40 * 1024 ** 3, defaultFolder: async () => "/remote",
	}, provider);
	const notices: Notice[] = [];
	const detachNotifier = app.seams.register("reelix:notifier@1", {
		id: "phone", label: "Test phone", can: { images: false, answers: false, update: false },
		send: async (notice) => { notices.push(notice); return {}; },
	}, provider);
	const dispatcher = new NotificationDispatcher(app);
	dispatcher.start();
	try {
		registerNightly(app, jobs);
		const run = async () => {
			const id = jobs.enqueue("nightly", {});
			await jobs.tick();
			await until(() => app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(id)?.state === "succeeded");
		};
		const first = makeTrash("first");
		const second = makeTrash("second");
		makeTrash("expired", new Date(Date.now() - 60_000).toISOString());
		// Low space is already urgent when there are no shown culls.
		await run();
		const item = listInbox(app).find((it) => it.payload?.trashExpiring)!;
		const summary = listInbox(app).find((it) => it.kind === "summary")!;
		assert.equal(summary.payload.cleanup, undefined);
		assert.deepEqual(item.payload.trashExpiring.ids, [first, second]);
		assert.equal(item.payload.trashExpiring.bytes, 84);
		await until(() => notices.some((n) => n.inboxId === item.id));
		const notice = notices.find((n) => n.inboxId === item.id)!;
		assert.equal(notice.path, `/inbox?item=${item.id}`);
		assert.equal(notice.answer.kind, "none");
		assert.equal(notice.urgent, true);
		assert.doesNotMatch(JSON.stringify(notice), /Movies|\.mkv|remote/);

		insertTitle(app, { id: "movie:42", kind: "movie", name: "Cull title" });
		app.db.prepare("INSERT INTO downloads (hash, name, state, size, added_at) VALUES ('h', 'Film', 'removed', 100, ?)").run(nowIso());
		app.db.prepare("INSERT INTO files (title_id, dest, kind, download_hash, created_at) VALUES ('movie:42', ?, 'video', 'h', ?)").run(join(library, "Movies", "unused"), nowIso());
		const finding = app.db.prepare("INSERT INTO curator_findings (key, kind, title_id, state, facts_json, first_seen) VALUES (?, 'cull', 'movie:42', ?, ?, ?)");
		finding.run("cull:movie:42", "shown", JSON.stringify({ entry: { bytes: 30 }, data: { bytes: 100 } }), nowIso());
		finding.run("cull:candidate", "candidate", "{}", nowIso());

		assert.deepEqual(restoreRemoved(app, [first]).outcomes.map((o) => o.status), ["restored"]);
		await run();
		assert.equal(notices.filter((n) => n.inboxId === item.id).length, 1);
		assert.deepEqual(getInbox(app, summary.id)?.payload.cleanup, { count: 1, data_bytes: 100, entry_bytes: 30, unknown_count: 0 });
		const third = makeTrash("third");
		await run();
		await until(() => notices.filter((n) => n.inboxId === item.id).length === 2);
		assert.deepEqual(getInbox(app, item.id)?.payload.trashExpiring.ids, [second, third]);
		assert.equal(listInbox(app, { status: "open" }).filter((i) => i.payload?.trashExpiring).length, 1);

		assert.equal(restoreRemoved(app, [second, third]).restored.length, 2);
		assert.equal(getInbox(app, item.id)?.status, "dismissed");
	} finally {
		dispatcher.stop();
		detachNotifier();
		detachDownloader();
		jobs.stop();
		app.close();
	}
});

test("H4: backup writes atomically, keeps prior same-day backup on failure, and preserves manually named files", () => {
	const { app } = tempApp();
	try {
		const dir = app.paths.backups;
		const manual = join(dir, "pre-upgrade-2026-11-01.db");
		const oldDb = join(dir, "reelix-2020-01-01.db");
		const oldCfg = join(dir, "config-2020-01-01.yaml");
		writeFileSync(manual, "manual");
		writeFileSync(oldDb, "old-db");
		writeFileSync(oldCfg, "old-cfg");
		writeFileSync(app.paths.config, "language: en\n");

		const out = backup(app);
		assert.ok(existsSync(out));
		assert.ok(existsSync(manual), "manually named old file is preserved");
		assert.equal(existsSync(oldDb), false, "old dated backup db is pruned");
		assert.equal(existsSync(oldCfg), false, "old dated backup config is pruned");
		const goodBytes = readFileSync(out);

		const origExec = app.db.exec.bind(app.db);
		app.db.exec = ((sql: string) => {
			if (sql.startsWith("VACUUM INTO")) {
				const m = /VACUUM INTO '([^']+)'/.exec(sql);
				if (m) writeFileSync(m[1]!, "partial");
				throw new Error("disk full");
			}
			return origExec(sql);
		}) as typeof app.db.exec;
		assert.throws(() => backup(app), /disk full/);
		app.db.exec = origExec;

		assert.deepEqual(readFileSync(out), goodBytes, "prior same-day backup remains intact");
		assert.equal(readdirSync(dir).some((n) => n.includes(".tmp.")), false, "temp file cleaned up on failure");
	} finally {
		app.close();
	}
});

test("M32: nextRunAt honors explicit timeZone across date boundary and DST, and registerNightly recomputes on timezone change", () => {
	const crossDay = new Date("2026-12-26T20:00:00.000Z"); // 2026-12-27 04:00 in Asia/Shanghai (Sun), 2026-12-26 20:00 in UTC (Sat)
	assert.equal(nextRunAt("daily 03:30", crossDay, "Asia/Shanghai"), "2026-12-27T19:30:00.000Z");
	assert.equal(nextRunAt("daily 03:30", crossDay, "UTC"), "2026-12-27T03:30:00.000Z");
	assert.equal(nextRunAt("weekly sun 03:30", crossDay, "Asia/Shanghai"), "2027-01-02T19:30:00.000Z");
	assert.equal(nextRunAt("weekly sun 03:30", crossDay, "UTC"), "2026-12-27T03:30:00.000Z");

	// Explicit timeZone handles spring-forward and fall-back without changing process TZ.
	assert.equal(nextRunAt("daily 02:30", new Date("2026-03-08T05:00:00Z"), "America/New_York"), "2026-03-08T07:30:00.000Z");
	assert.equal(nextRunAt("daily 02:30", new Date("2026-03-08T07:30:00Z"), "America/New_York"), "2026-03-09T06:30:00.000Z");
	assert.equal(nextRunAt("daily 01:30", new Date("2026-11-01T04:00:00Z"), "America/New_York"), "2026-11-01T05:30:00.000Z");
	assert.equal(nextRunAt("daily 01:30", new Date("2026-11-01T05:30:00Z"), "America/New_York"), "2026-11-02T06:30:00.000Z");

	const { app } = tempApp();
	const jobs = new JobRunner(app, {} as AgentHost);
	try {
		app.setConfig("schedule.nightly_at", "03:30");
		app.setConfig("schedule.timezone", "UTC");
		const reschedule = registerNightly(app, jobs);
		const next = () => (app.db.prepare("SELECT next_run_at FROM jobs WHERE id = 'nightly'").get() as { next_run_at: string }).next_run_at;
		const utcNext = next();
		app.setConfig("schedule.timezone", "Asia/Shanghai");
		reschedule();
		const shanghaiNext = next();
		assert.notEqual(shanghaiNext, utcNext, "changing schedule.timezone recomputes next_run_at immediately");
		assert.equal(shanghaiNext, nextRunAt("daily 03:30", new Date(), "Asia/Shanghai"));
	} finally {
		void jobs.stop();
		app.close();
	}
});
