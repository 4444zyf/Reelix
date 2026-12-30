import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	Reelix, applyPlan, expiringTrash, followCalendar, getInbox, libraryOverview, libraryPlayLinks, libraryRemovalPreview, libraryStorage, listRemoved, nowIso,
	playTarget, reconcileExpiringTrash, reconcileLibraryMoves, registerApply, registerFolder, removalFiles, removeFromLibrary, removeLegacyProgrammeSchedule, restoreRemoved, runOperation, titleFiles,
} from "../src/index.ts";
import { kvSet } from "../src/db.ts";
import { insertTitle, tempApp, touch } from "./helpers.ts";

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();
const owner = { actor: "owner:web" };

test("migration 27 upgrades filing metadata, retires Programme jobs, and preserves historical Inbox items", () => {
	const { app, root } = tempApp();
	const configPath = app.paths.config;
	const old = "2021-02-03T08:00:00.000Z";
	const filed = "2022-04-05T09:00:00.000Z";
	const download = app.db.prepare("INSERT INTO downloads (hash, name, state, added_at, filed_at) VALUES ('known', 'Known', 'filed', ?, ?)");
	download.run(old, filed);
	app.db.exec(`
		DROP TABLE IF EXISTS library_moves;
		DROP INDEX IF EXISTS handles_provider_ref;
		DROP INDEX IF EXISTS handles_last_used;
		DROP INDEX IF EXISTS downloads_state_added;
		DROP INDEX IF EXISTS inbox_status_created_id;
		ALTER TABLE job_runs DROP COLUMN parked_inbox_id;
		ALTER TABLE job_runs DROP COLUMN resume_text;
		ALTER TABLE follow_episodes DROP COLUMN attempt_gen;
		ALTER TABLE handles DROP COLUMN provider;
		ALTER TABLE handles DROP COLUMN ref;
		ALTER TABLE handles DROP COLUMN last_used_at;
		ALTER TABLE files DROP COLUMN filed_at;
		ALTER TABLE removed DROP COLUMN download_hash;
		ALTER TABLE removed DROP COLUMN version_label;
		ALTER TABLE removed DROP COLUMN episodes_json;
		ALTER TABLE removed DROP COLUMN is_disc;
		ALTER TABLE removed DROP COLUMN original_created_at;
		ALTER TABLE removed DROP COLUMN original_filed_at;
		CREATE TABLE programmes (id TEXT PRIMARY KEY);
		CREATE UNIQUE INDEX inbox_programme ON inbox (json_extract(payload_json, '$.programme'))
			WHERE json_extract(payload_json, '$.programme') IS NOT NULL;
		ALTER TABLE mcp_clients ADD COLUMN kind TEXT NOT NULL DEFAULT 'other';
		UPDATE schema_version SET v = 26;
		INSERT INTO programmes VALUES ('old-issue');
		INSERT INTO jobs (id, kind, created_at) VALUES ('programme', 'programme', '2025-01-01'), ('nightly', 'nightly', '2025-01-01');
		INSERT INTO inbox (id, kind, title, body, payload_json, created_at)
			VALUES ('history', 'summary', 'Old issue', 'The old digest', '{"programme":"old-issue"}', '2025-01-01');
	`);
	const run = app.db.prepare("INSERT INTO job_runs (id, kind, state, created_at, summary) VALUES (?, ?, ?, ?, 'Previous summary')");
	for (const state of ["queued", "running", "waiting", "interrupted", "succeeded"]) run.run(state, "programme", state, old);
	run.run("other", "nightly", "queued", old);
	const file = app.db.prepare("INSERT INTO files (dest, kind, source, download_hash, created_at) VALUES (?, 'video', ?, ?, ?)");
	file.run("download", "src", "known", old);
	file.run("source-only", "src", null, old);
	file.run("hash-only", null, "absent", old);
	file.run("registered", null, null, old);
	app.close();
	writeFileSync(configPath, "schedule:\n  nightly_at: '02:30'\n  programme_day: off\n  programme_at: '09:00'\n");

	const upgraded = new Reelix(join(root, "data"));
	try {
		assert.equal(upgraded.db.prepare("SELECT v FROM schema_version").get()?.v, 29);
		assert.deepEqual(upgraded.db.prepare("SELECT filed_at FROM files ORDER BY id").all().map((r) => r.filed_at), [filed, old, old, null]);
		assert.deepEqual(upgraded.db.prepare("SELECT id FROM jobs").all().map((r) => r.id), ["nightly"]);
		assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('programmes','inbox_programme')").get()?.n, 0);
		for (const id of ["queued", "running", "waiting"]) {
			const row = upgraded.db.prepare("SELECT state, summary FROM job_runs WHERE id = ?").get(id)!;
			assert.equal(row.state, "interrupted");
			assert.equal(row.summary, "Weekly programme was removed.");
		}
		assert.equal(upgraded.db.prepare("SELECT summary FROM job_runs WHERE id = 'interrupted'").get()?.summary, "Previous summary");
		assert.equal(upgraded.db.prepare("SELECT state FROM job_runs WHERE id = 'succeeded'").get()?.state, "succeeded");
		assert.equal(upgraded.db.prepare("SELECT state FROM job_runs WHERE id = 'other'").get()?.state, "queued");
		assert.equal(getInbox(upgraded, "history")?.body, "The old digest");
		assert.equal(upgraded.config.schedule.nightly_at, "02:30");
		assert.equal(upgraded.configWarning, undefined);
		for (const path of [configPath, upgraded.paths.configGood]) assert.doesNotMatch(readFileSync(path, "utf8"), /programme_/);
		assert.equal(upgraded.operations.get("programme.show"), undefined);
		writeFileSync(configPath, "schedule: [broken\n");
		upgraded.reload();
		assert.match(upgraded.configWarning ?? "", /last good version/);
		assert.equal(upgraded.config.schedule.nightly_at, "02:30");
	} finally {
		upgraded.close();
	}
});

test("removeLegacyProgrammeSchedule removes only the legacy keys and reports whether persistence is needed", () => {
	const raw = { schedule: { programme_day: "off", programme_at: null, timezone: "Europe/Paris" } };
	assert.equal(removeLegacyProgrammeSchedule(raw), true);
	assert.deepEqual(raw, { schedule: { timezone: "Europe/Paris" } });
	assert.equal(removeLegacyProgrammeSchedule(raw), false);
	assert.equal(removeLegacyProgrammeSchedule({ schedule: [1, 2] }), false);
});

test("library arrivals use playable filing times, preserve timestamps on replay and restore, and summarize ten episodes", async () => {
	const { app, library, downloads } = tempApp();
	try {
		const titles = [
			{ id: "tv:1", kind: "tv", name: "Zebra", year: 2024 },
			{ id: "movie:2", kind: "movie", name: "Alpha", year: 2025 },
			{ id: "tv:3", kind: "tv", name: "Beta", year: 2023 },
		] as const;
		for (const title of titles) insertTitle(app, title);
		const registered = join(library, "Movies", "Alpha");
		registerFolder(app, "movie:2", registered, [{ path: touch(join(registered, "Alpha.mkv")), kind: "video" }]);
		const oldSource = touch(join(downloads, "old.mkv"));
		const oldDest = join(library, "Shows", "Beta", "Season 1", "old.mkv");
		applyPlan(app, { title_id: "tv:3", items: [{ source: oldSource, dest: oldDest, kind: "video", episodes: [{ season: 1, episode: 1 }] }] });
		app.db.prepare("UPDATE files SET filed_at = ? WHERE dest = ?").run(daysAgo(12), oldDest);
		const episodes = Array.from({ length: 11 }, (_, i) => ({ season: 2, episode: i + 1 }));
		const plan = { title_id: "tv:1", items: [
			{ source: touch(join(downloads, "new.mkv")), dest: join(library, "Shows", "Zebra", "Season 2", "new.mkv"), kind: "video" as const, episodes },
			{ source: touch(join(downloads, "new.srt")), dest: join(library, "Shows", "Zebra", "Season 2", "new.srt"), kind: "subtitle" as const },
		] };
		applyPlan(app, plan);
		const recent = daysAgo(1);
		app.db.prepare("UPDATE files SET filed_at = ? WHERE dest = ?").run(recent, plan.items[0]!.dest);
		applyPlan(app, plan);
		const listed = libraryOverview(app).titles;
		assert.deepEqual(listed.map((t) => [t.id, t.last_filed_at]), [["tv:1", recent], ["tv:3", titleFiles(app, "tv:3")[0]!.filed_at], ["movie:2", null]]);
		assert.equal(listed[0]!.recent_episodes!.length, 10);
		assert.deepEqual(listed[0]!.recent_episodes![0], { season: 2, episode: 11, filed_at: recent });
		assert.deepEqual(listed[1]!.recent_episodes, []);
		assert.deepEqual(libraryOverview(app, { sort: "name" }).titles.map((t) => t.id), ["movie:2", "tv:3", "tv:1"]);
		assert.deepEqual(libraryOverview(app, { sort: "year" }).titles.map((t) => t.id), ["movie:2", "tv:1", "tv:3"]);

		for (const title_id of ["tv:3", "movie:2"]) {
			await removeFromLibrary(app, { title_id, level: "entry" });
			const id = listRemoved(app, { title_id })[0]!.id;
			assert.equal(restoreRemoved(app, [id]).outcomes[0]!.status, "restored");
		}
		app.db.prepare("UPDATE titles SET updated_at = ?").run(nowIso());
		assert.deepEqual(libraryOverview(app, { recent_days: 7 }).titles.map((t) => t.id), ["tv:1"]);
		const result = await runOperation(app, "library.list", { recent_days: 7 }, owner);
		assert.match(result.text, /tv:1.*recent episodes: S2E11/);
		assert.doesNotMatch(result.text, /movie:2|tv:3/);
	} finally {
		app.close();
	}
});

test("restore round-trips links and whole discs with original metadata and distinct per-ID outcomes", async () => {
	const { app, library, downloads } = tempApp();
	try {
		insertTitle(app, { id: "tv:1", kind: "tv", name: "Series" });
		insertTitle(app, { id: "movie:2", kind: "movie", name: "Disc" });
		const discSource = join(downloads, "Disc");
		const discDest = join(library, "Movies", "Disc");
		const discFiles = ["BDMV/index.bdmv", "BDMV/STREAM/00042.m2ts"];
		discFiles.forEach((p) => touch(join(discSource, p)));
		applyPlan(app, { title_id: "movie:2", download_hash: "disc-hash", items: [{ source: discSource, dest: discDest, kind: "disc", version: "UHD" }] });

		const file = touch(join(downloads, "episode.mkv"), 18);
		const dest = join(library, "Shows", "Series", "Season 2", "Series S02E03.mkv");
		applyPlan(app, { title_id: "tv:1", download_hash: "episode-hash", items: [
			{ source: file, dest, kind: "video", episodes: [{ season: 2, episode: 3 }, { season: 2, episode: 4 }], version: "WEB" },
		] });
		const old = daysAgo(12);
		app.db.prepare("UPDATE files SET created_at = ?, filed_at = ?").run(old, old);
		const events: string[] = [];
		app.events.on("event", (e) => events.push(e.type));

		await removeFromLibrary(app, { title_id: "tv:1", level: "entry" });
		await removeFromLibrary(app, { title_id: "movie:2", level: "entry" });
		assert.equal(events.filter((event) => event === "library").length, 2);
		const episode = listRemoved(app, "tv:1")[0]!;
		const [disc, ...otherDiscRows] = listRemoved(app, "movie:2");
		assert.equal(disc!.is_disc, 1);
		assert.equal(disc!.kind, "unlinked");
		assert.equal(disc!.bytes, 32);
		assert.deepEqual(otherDiscRows, []);
		assert.equal(episode.title_name, "Series");
		assert.equal(episode.bytes, 18);
		assert.deepEqual(app.db.prepare("SELECT * FROM file_episodes").all(), []);
		touch(dest);
		assert.equal(restoreRemoved(app, [episode.id]).outcomes[0]!.status, "conflict");
		rmSync(dest);

		const legacyDest = join(library, "Movies", "Legacy.mkv");
		const legacySource = touch(join(downloads, "legacy.mkv"));
		const ins = app.db.prepare("INSERT INTO removed (source, dest, kind, removed_at) VALUES (?, ?, 'video', ?) RETURNING id");
		const legacy = Number(ins.get(legacySource, legacyDest, old)!.id);
		const missing = Number(ins.get(join(downloads, "missing"), join(library, "Movies", "Missing.mkv"), old)!.id);
		const result = restoreRemoved(app, [episode.id, disc!.id, legacy, missing, 999, episode.id]);
		assert.deepEqual(result.restored, [dest, discDest, legacyDest]);
		assert.deepEqual(result.outcomes.map((o) => o.status), ["restored", "restored", "restored", "unavailable", "unavailable", "already_restored"]);
		assert.equal(result.failed.length, 2);
		assert.equal(events.filter((event) => event === "library").length, 3);
		const [restored] = titleFiles(app, "tv:1");
		assert.deepEqual([restored!.download_hash, restored!.version_label, restored!.created_at, restored!.filed_at], ["episode-hash", "WEB", old, old]);
		assert.deepEqual(restored!.episodes.map((e) => [e.season, e.episode]), [[2, 3], [2, 4]]);
		assert.equal(statSync(dest).ino, statSync(file).ino);
		assert.equal(app.db.prepare("SELECT library_folder FROM titles WHERE id = 'tv:1'").get()?.library_folder, join(library, "Shows", "Series"));
		assert.deepEqual(titleFiles(app, "movie:2").map((f) => [f.dest, f.kind, f.download_hash, f.version_label]), [[discDest, "disc", "disc-hash", "UHD"]]);
		for (const p of discFiles) assert.equal(statSync(join(discDest, p)).ino, statSync(join(discSource, p)).ino);
		assert.equal(app.db.prepare("SELECT created_at FROM files WHERE dest = ?").get(legacyDest)?.created_at, old);
		assert.equal(app.db.prepare("SELECT filed_at FROM files WHERE dest = ?").get(legacyDest)?.filed_at, null);
		await assert.rejects(runOperation(app, "library.restore", { ids: Array.from({ length: 51 }, (_, i) => i + 1) }, owner), /51|50/);

		rmSync(discSource, { recursive: true });
		await removeFromLibrary(app, { title_id: "movie:2", level: "entry" });
		const trash = listRemoved(app, "movie:2")[0]!;
		assert.equal(trash.kind, "trash");
		assert.equal(trash.is_disc, 1);
		assert.equal(trash.bytes, 32);
		assert.ok(!existsSync(discDest));
		app.db.exec(`CREATE TRIGGER block_restore BEFORE INSERT ON files WHEN NEW.kind = 'disc'
			BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;`);
		const failed = restoreRemoved(app, [trash.id]).outcomes[0]!;
		assert.equal(failed.status, "failed");
		assert.equal(failed.error, "Could not restore the file.");
		assert.ok(existsSync(trash.trash_path!));
		assert.ok(!existsSync(discDest));
		app.db.exec("DROP TRIGGER block_restore");
		assert.deepEqual(restoreRemoved(app, [trash.id]).restored, [discDest]);
		assert.ok(discFiles.every((p) => existsSync(join(discDest, p))));
		assert.deepEqual(titleFiles(app, "movie:2").map((f) => [f.dest, f.kind]), [[discDest, "disc"]]);
	} finally {
		app.close();
	}
});

test("trash expiry uses the whole set, paginates reads, and keeps measured storage and the open notice current", async () => {
	const { app, library, downloads } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", name: "Kept One" });
		const put = app.db.prepare("INSERT INTO removed (title_id, dest, trash_path, expires_at, removed_at) VALUES ('movie:1', ?, ?, ?, ?) RETURNING id");
		const trash = join(library, "Movies", ".reelix-trash");
		const ids = Array.from({ length: 205 }, (_, n) => {
			const id = 205 - n;
			const path = touch(join(trash, String(id)), id);
			return Number(put.get(join(library, "Movies", `${id}.mkv`), path, new Date(Date.now() + (id + 1) * 60_000).toISOString(), nowIso())!.id);
		});
		put.get(join(library, "Movies", "unavailable.mkv"), join(trash, "missing"), daysAgo(-1), nowIso());
		app.db.prepare("INSERT INTO removed (source, dest, removed_at) VALUES (?, ?, ?)").run(touch(join(downloads, "source")), join(library, "Movies", "unlinked"), nowIso());
		assert.deepEqual(expiringTrash(app).map((r) => r.id), ids.toReversed());
		assert.equal(listRemoved(app).length, 50);
		assert.equal(listRemoved(app, { only_expiring: true, title_id: "movie:1", offset: 200 })[0]!.id, ids[4]);
		assert.deepEqual(listRemoved(app, { ids: [ids[0]!] }).map((r) => r.id), [ids[0]]);

		const storage = await libraryStorage(app);
		// Expired/unavailable rows are excluded from restorable trash counts (M6).
		assert.equal(storage.trash_count, 205);
		assert.equal(storage.trash_bytes, 205 * 206 / 2);
		assert.equal(storage.trash_unknown_count, 0);
		assert.equal(storage.restorable_unlinked_count, 1);
		assert.equal(storage.expiring_soon_count, 205);
		assert.equal(storage.expiring_soon_bytes, storage.trash_bytes);
		const seen: { id: string; status: string; urgent?: boolean }[] = [];
		app.events.on("event", (e) => {
			if (e.type === "inbox") seen.push({ id: e.id, status: e.status, urgent: (e.item as { payload?: { urgent?: boolean } } | undefined)?.payload?.urgent });
		});
		reconcileExpiringTrash(app);
		const { id } = seen[0]!;
		assert.equal(seen[0]!.urgent, true);
		reconcileExpiringTrash(app);
		assert.equal(seen.length, 1);
		assert.equal(restoreRemoved(app, [ids[0]!]).outcomes[0]!.status, "restored");
		assert.equal(seen[1]!.urgent, false);
		assert.equal(getInbox(app, id)?.payload.trashExpiring.count, 204);
		assert.equal(getInbox(app, id)?.payload.trashExpiring.bytes, storage.trash_bytes - 205);
		put.get(join(library, "Movies", "new.mkv"), touch(join(trash, "new"), 42), daysAgo(-2), nowIso());
		reconcileExpiringTrash(app);
		assert.deepEqual(seen[2], { id, status: "open", urgent: true });
		app.db.prepare("UPDATE removed SET expires_at = ? WHERE trash_path IS NOT NULL").run(daysAgo(1));
		reconcileExpiringTrash(app);
		assert.equal(getInbox(app, id)?.status, "dismissed");
	} finally {
		app.close();
	}
});

test("library.storage deduplicates shown culls by download hash and content path; free_only skips table and filesystem measurement", async () => {
	const { app, library, downloads } = tempApp();
	try {
		const content = touch(join(downloads, "content.mkv"), 80);
		const now = nowIso();
		const download = app.db.prepare("INSERT INTO downloads (hash, name, state, added_at, content_path, size) VALUES (?, ?, 'filed', ?, ?, ?)");
		download.run("shared", "Content", now, content, 80);
		download.run("duplicate", "Duplicate", now, content, 80);
		download.run("candidate", "Candidate", now, join(downloads, "candidate"), 999);
		const finding = app.db.prepare("INSERT INTO curator_findings (key, kind, title_id, state, facts_json, first_seen) VALUES (?, 'cull', ?, ?, ?, ?)");
		for (const [n, hash, state] of [[1, "shared", "shown"], [2, "shared", "shown"], [3, "duplicate", "shown"], [4, "candidate", "candidate"], [5, null, "shown"]] as const) {
			const title_id = `movie:${n}`;
			insertTitle(app, { id: title_id, kind: "movie", name: `Film ${n}` });
			finding.run(`cull:${title_id}`, title_id, state, JSON.stringify({ entry: { bytes: 10, unknown: false }, data: { bytes: 80, unknown: hash === null } }), now);
			app.db.prepare("INSERT INTO files (title_id, download_hash, dest, kind, created_at, filed_at) VALUES (?, ?, ?, 'video', ?, ?)")
				.run(title_id, hash, join(library, "Movies", `Film ${n}`), now, n === 1 ? now : null);
		}
		const full = await libraryStorage(app);
		assert.deepEqual([full.free_scope, full.cull_count, full.cull_data_bytes, full.cull_entry_bytes, full.cull_unknown_count, full.recent_7d_count],
			["downloads", 4, 80, 40, 1, 1]);
		app.db.exec("DROP TABLE removed; DROP TABLE curator_findings");
		const free = await libraryStorage(app, { free_only: true });
		assert.equal(free.free_scope, "downloads");
		assert.ok(free.free_bytes! >= 0);
		assert.equal(free.trash_count, 0);
		assert.equal(free.cull_count, 0);
	} finally {
		app.close();
	}
});

test("follow.list uses the configured local date, excludes inactive or undated episodes, and deduplicates across follows", async () => {
	const { app } = tempApp();
	try {
		insertTitle(app, { id: "tv:2", kind: "tv", name: "A Show" });
		insertTitle(app, { id: "tv:1", kind: "tv", name: "B Show" });
		app.setConfig("schedule.timezone", "America/New_York");
		const addFollow = app.db.prepare("INSERT INTO follows (id, title_id, instruction, active, created_at) VALUES (?, ?, 'watch', ?, ?)");
		for (const [id, title, active] of [["all", "tv:1", 1], ["season", "tv:1", 1], ["paused", "tv:1", 0], ["other", "tv:2", 1]] as const) {
			addFollow.run(id, title, active, nowIso());
		}
		const add = app.db.prepare("INSERT INTO follow_episodes (follow_id, season, episode, air_date, state) VALUES (?, 1, ?, ?, ?)");
		add.run("all", 1, "2026-03-07", "wanted");
		add.run("season", 1, "2026-03-07", "grabbed");
		add.run("all", 2, null, "wanted");
		add.run("all", 3, "2026-03-08", "filed");
		add.run("paused", 4, "2026-03-08", "wanted");
		add.run("other", 1, "2026-03-07", "wanted");
		add.run("other", 2, "2026-03-14", "wanted");
		const result = followCalendar(app, {}, new Date("2026-03-08T02:00:00Z"));
		assert.deepEqual([result.from, result.to], ["2026-03-07", "2026-03-14"]);
		assert.deepEqual(result.upcoming.map((e) => [e.title_id, e.episode, e.state]), [["tv:2", 1, "wanted"], ["tv:1", 1, "grabbed"]]);
		const range = await runOperation(app, "follow.list", { all: true, from: "2026-03-07", to: "2026-03-14" }, owner);
		assert.deepEqual((range.output as typeof result).upcoming, result.upcoming);
		await assert.rejects(runOperation(app, "follow.list", { from: "2026-02-30" }, owner), /valid YYYY-MM-DD/);
		const events: string[] = [];
		app.events.on("event", (e) => events.push(e.type));
		await runOperation(app, "follow.set", { id: "all", active: false }, owner);
		await runOperation(app, "follow.remove", { id: "paused" }, owner);
		await runOperation(app, "follow.check", {}, owner);
		assert.deepEqual(events.filter((type) => type === "follows"), ["follows", "follows", "follows"]);
	} finally {
		app.close();
	}
});

test("episode-scoped removal leaves other episodes’ subtitles in place", async () => {
	const { app, library } = tempApp();
	try {
		const title_id = "tv:1";
		insertTitle(app, { id: title_id, kind: "tv", name: "Series" });
		const folder = join(library, "Shows", "Series");
		const files = [1, 2].flatMap((episode) => {
			const path = join(folder, "Season 1", `Series S01E0${episode}`);
			return [
				{ path: touch(path + ".mkv"), kind: "video" as const, episodes: [{ season: 1, episode }] },
				{ path: touch(path + ".en.srt"), kind: "subtitle" as const },
			];
		});
		registerFolder(app, title_id, folder, files.filter((f) => f.kind === "video"));
		const insert = app.db.prepare("INSERT INTO files (title_id, dest, kind, linked, created_at) VALUES (?, ?, 'subtitle', 0, ?)");
		for (const sub of files.filter((f) => f.kind === "subtitle")) insert.run(title_id, sub.path, nowIso());
		await runOperation(app, "library.remove", { title_id, level: "entry", season: 1, episodes: [1] }, owner);
		assert.deepEqual(titleFiles(app, title_id).map((f) => f.dest), files.slice(2).map((f) => f.path).sort());
		assert.ok(files.slice(2).every((f) => existsSync(f.path)));
	} finally {
		app.close();
	}
});

test("removeFromLibrary reports exact restorable_ids, abort/change downloader guards, and safe restore errors", async () => {
	const { app, library, downloads } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", name: "Multi" });
		const src1 = touch(join(downloads, "d1.mkv"), 16);
		const src2 = touch(join(downloads, "d2.mkv"), 16);
		const dest1 = join(library, "Movies", "Multi", "d1.mkv");
		const dest2 = join(library, "Movies", "Multi", "d2.mkv");
		app.db.prepare("INSERT INTO downloads (hash, name, state, size, added_at, downloader, save_path, content_path) VALUES ('h1', 'D1', 'filed', 16, ?, 'fake', ?, ?)").run(nowIso(), downloads, src1);
		app.db.prepare("INSERT INTO downloads (hash, name, state, size, added_at, downloader, save_path, content_path) VALUES ('h2', 'D2', 'filed', 16, ?, 'fake', ?, ?)").run(nowIso(), downloads, src2);
		applyPlan(app, { title_id: "movie:1", download_hash: "h1", items: [{ source: src1, dest: dest1, kind: "video" }] });
		applyPlan(app, { title_id: "movie:1", download_hash: "h2", items: [{ source: src2, dest: dest2, kind: "video" }] });

		const controller = new AbortController();
		controller.abort();
		const aborted = await removeFromLibrary(app, { title_id: "movie:1", level: "data" }, {
			signal: controller.signal,
			approvedDownloads: new Map([
				["h1", { downloader: "fake", content_path: src1, save_path: downloads, name: "D1", size: 16 }],
				["h2", { downloader: "fake", content_path: src2, save_path: downloads, name: "D2", size: 16 }],
			]),
		});
		assert.equal(aborted.failed_downloads, 2);
		assert.deepEqual(aborted.downloads.map((d) => d.status), ["aborted", "aborted"]);
		assert.equal(aborted.data_deleted, false);
		assert.equal(aborted.restorable_ids.length, 2);
		assert.deepEqual(listRemoved(app, { only_restorable: true, limit: 1 }).length, 1);

		// Restore with simulated DB failure must sanitize error without leaking paths (M9).
		app.db.exec(`CREATE TRIGGER block_restore_msg BEFORE INSERT ON files
			BEGIN SELECT RAISE(ABORT, 'disk error at ${library}'); END;`);
		const errOutcome = restoreRemoved(app, [aborted.restorable_ids[0]!]).outcomes[0]!;
		app.db.exec("DROP TRIGGER block_restore_msg");
		assert.equal(errOutcome.status, "failed");
		assert.equal(errOutcome.error, "Could not restore the file.");
		assert.ok(!errOutcome.error?.includes(library));

		assert.deepEqual(restoreRemoved(app, aborted.restorable_ids).restored.length, 2);
		app.db.prepare("UPDATE downloads SET size = 999 WHERE hash = 'h1'").run();
		const changed = await removeFromLibrary(app, { title_id: "movie:1", level: "torrent" }, {
			approvedDownloads: new Map([
				["h1", { downloader: "fake", content_path: src1, save_path: downloads, name: "D1", size: 16 }],
				["h2", { downloader: "fake", content_path: src2, save_path: downloads, name: "D2", size: 999 }],
			]),
		});
		assert.equal(changed.downloads.find((d) => d.hash === "h1")?.status, "changed");
		assert.equal(changed.failed_downloads, 2);
	} finally {
		app.close();
	}
});

test("follow.list summary distinguishes paused from finished and omits pending check when paused", async () => {
	const { app } = tempApp();
	try {
		insertTitle(app, { id: "tv:1", kind: "tv", name: "Paused Show" });
		insertTitle(app, { id: "tv:2", kind: "tv", name: "Done Show" });
		app.db.prepare("INSERT INTO follows (id, title_id, instruction, active, created_at) VALUES ('p1', 'tv:1', 'grab', 0, ?), ('f1', 'tv:2', 'grab', 0, ?)").run(nowIso(), nowIso());
		app.db.prepare("INSERT INTO follow_episodes (follow_id, season, episode, air_date, state, next_check_at) VALUES ('p1', 1, 1, '2026-03-08', 'wanted', '2026-03-09T00:00:00Z'), ('f1', 1, 1, '2026-03-01', 'filed', NULL)").run();
		const out = await runOperation(app, "follow.list", { all: true }, owner);
		assert.match(out.text, /p1 \| Paused Show \| paused \|/);
		assert.doesNotMatch(out.text, /next S1E1 check/);
		assert.match(out.text, /f1 \| Done Show \| finished \|/);
	} finally {
		app.close();
	}
});

test("B2: empty episodes list returns no files and is rejected by library.remove and preview", async () => {
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:1", kind: "tv", name: "Show" });
		const folder = join(library, "Shows", "Show");
		const epPath = touch(join(folder, "Season 1", "Show S01E01.mkv"));
		registerFolder(app, "tv:1", folder, [{ path: epPath, kind: "video", episodes: [{ season: 1, episode: 1 }] }]);

		assert.deepEqual(removalFiles(app, { title_id: "tv:1", level: "entry", season: 1, episodes: [] }), []);
		assert.throws(() => libraryRemovalPreview(app, { title_id: "tv:1", level: "entry", season: 1, episodes: [] }), { code: "invalid_input" });
		await assert.rejects(runOperation(app, "library.remove", { title_id: "tv:1", level: "entry", season: 1, episodes: [] }, owner));
		assert.ok(existsSync(epPath));
	} finally {
		app.close();
	}
});

test("H1: libraryRemovalPreview flags dual-episode files and shared packs, and library.remove requires allow_expanded_scope", async () => {
	const { app, library, downloads } = tempApp();
	try {
		insertTitle(app, { id: "tv:1", kind: "tv", name: "Dual" });
		const folder = join(library, "Shows", "Dual");
		const src1 = touch(join(downloads, "Dual S01E01E02.mkv"), 24);
		const src2 = touch(join(downloads, "Dual S01E03.mkv"), 12);
		const dest1 = join(folder, "Season 1", "Dual S01E01E02.mkv");
		const dest2 = join(folder, "Season 1", "Dual S01E03.mkv");
		app.db.prepare("INSERT INTO downloads (hash, name, state, size, added_at, episodes_json) VALUES ('packhash', 'Dual S01 Pack', 'filed', 36, ?, ?)")
			.run(nowIso(), JSON.stringify([{ season: 1, episode: 1 }, { season: 1, episode: 2 }, { season: 1, episode: 3 }]));
		applyPlan(app, {
			title_id: "tv:1",
			download_hash: "packhash",
			items: [
				{ source: src1, dest: dest1, kind: "video", episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] },
				{ source: src2, dest: dest2, kind: "video", episodes: [{ season: 1, episode: 3 }] },
			],
		});

		const preview = (await runOperation(app, "library.remove.preview", { title_id: "tv:1", level: "data", season: 1, episodes: [1] }, owner)).output as ReturnType<typeof libraryRemovalPreview>;
		assert.equal(preview.expanded_scope, true);
		assert.deepEqual(preview.extra_episodes, [{ season: 1, episode: 2 }]);
		assert.equal(preview.downloads.length, 1);
		assert.equal(preview.downloads[0]!.shared_files, 1);
		assert.equal(preview.downloads[0]!.is_pack, true);
		assert.equal(preview.target_bytes, 24);
		assert.equal(preview.download_bytes, 36);
		assert.equal(preview.size_unknown, false);
		assert.ok(preview.expanded_reasons.length >= 2);

		await assert.rejects(runOperation(app, "library.remove", { title_id: "tv:1", level: "entry", season: 1, episodes: [1] }, owner), { code: "expanded_scope" });
		assert.ok(existsSync(dest1));

		await runOperation(app, "library.remove", { title_id: "tv:1", level: "entry", season: 1, episodes: [1], allow_expanded_scope: true }, owner);
		assert.ok(!existsSync(dest1));
		assert.ok(existsSync(dest2));
	} finally {
		app.close();
	}
});

test("H3: reconcileLibraryMoves restores interrupted staged renames and clears finished rows", () => {
	const { app, library } = tempApp();
	try {
		const original = join(library, "Movies", "Crash", "Crash.mkv");
		const staged = touch(join(library, "Movies", ".reelix-trash", "removed_crash"), 12);
		app.db.prepare(`
			INSERT INTO library_moves (id, kind, removed_id, file_id, title_id, source_path, staged_path, dest_path, is_disc, is_unlink, created_at)
			VALUES ('lm_1', 'remove', NULL, 1, 'movie:1', ?, ?, ?, 0, 0, ?)
		`).run(original, staged, staged, nowIso());

		const doneSource = touch(join(library, "Movies", "Done", "Done.mkv"), 12);
		const missingStaged = join(library, "Movies", ".reelix-trash", "removed_done");
		app.db.prepare(`
			INSERT INTO library_moves (id, kind, removed_id, file_id, title_id, source_path, staged_path, dest_path, is_disc, is_unlink, created_at)
			VALUES ('lm_2', 'remove', NULL, 2, 'movie:2', ?, ?, ?, 0, 0, ?)
		`).run(doneSource, missingStaged, missingStaged, nowIso());

		assert.equal(reconcileLibraryMoves(app), 2);
		assert.ok(existsSync(original));
		assert.ok(!existsSync(staged));
		assert.ok(existsSync(doneSource));
		assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM library_moves").get()?.n, 0);
	} finally {
		app.close();
	}
});

test("H5 & H6: organise preview is side-effect-free, auto-apply rejects problems, and reconcile checks real state", async () => {
	const { app, library, downloads } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", name: "Two Cuts", year: 2024 });
		const folder = join(downloads, "TwoCuts");
		touch(join(folder, "cut1.mkv"), 40);
		touch(join(folder, "cut2.mkv"), 40);
		const hash = "abcdef1234567890abcdef1234567890abcdef12";
		app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, content_path, added_at) VALUES (?, 'movie:1', 'Two Cuts', 'complete', ?, ?)")
			.run(hash, folder, nowIso());

		const preview = await runOperation(app, "organise", { mode: "plan", hash }, owner);
		assert.ok((preview.output as { problems: string[] }).problems.length > 0);
		assert.equal(app.db.prepare("SELECT state FROM downloads WHERE hash = ?").get(hash)?.state, "complete");

		await assert.rejects(runOperation(app, "organise", { mode: "apply", hash }, owner), { code: "plan_problems" });
		assert.equal(app.db.prepare("SELECT state FROM downloads WHERE hash = ?").get(hash)?.state, "complete");

		const organiseOp = app.operations.get("organise")!;
		assert.deepEqual(await organiseOp.reconcile!({ app, actor: "owner:web", requestId: "r1" }, { mode: "plan" }), { status: "succeeded" });
		assert.deepEqual(await organiseOp.reconcile!({ app, actor: "owner:web", requestId: "r2" }, { mode: "apply", hash }), { status: "unknown" });

		const itemSrc = touch(join(downloads, "single.mkv"), 20);
		const itemDest = join(library, "Movies", "Two Cuts (2024)", "Two Cuts (2024).mkv");
		assert.deepEqual(await organiseOp.reconcile!({ app, actor: "owner:web", requestId: "r3" }, { mode: "apply", items: [{ source: itemSrc, dest: itemDest, kind: "video" }] }), { status: "failed" });
		await runOperation(app, "organise", { mode: "apply", title_id: "movie:1", items: [{ source: itemSrc, dest: itemDest, kind: "video" }] }, owner);
		assert.deepEqual(await organiseOp.reconcile!({ app, actor: "owner:web", requestId: "r4" }, { mode: "apply", items: [{ source: itemSrc, dest: itemDest, kind: "video" }] }), { status: "succeeded" });
		app.db.prepare("UPDATE downloads SET state = 'filed' WHERE hash = ?").run(hash);
		assert.deepEqual(await organiseOp.reconcile!({ app, actor: "owner:web", requestId: "r5" }, { mode: "apply", hash }), { status: "succeeded" });

		const regOp = app.operations.get("library.register.apply")!;
		assert.deepEqual(await regOp.reconcile!({ app, actor: "owner:web", requestId: "r6" }, { id: "missing", all_confident: true }), { status: "unknown" });
		const scan = {
			id: "rg_test",
			created_at: nowIso(),
			rows: [{ n: 1, folder: join(library, "Movies", "Two Cuts (2024)"), name: "Two Cuts", title_id: "movie:1", confident: true, files: [{ path: itemDest, kind: "video" as const }], problems: [], status: "pending" as "pending" | "applied" }],
		};
		kvSet(app.db, "register:rg_test", JSON.stringify(scan));
		assert.deepEqual(await regOp.reconcile!({ app, actor: "owner:web", requestId: "r7" }, { id: "rg_test", all_confident: true }), { status: "unknown" });
		scan.rows[0]!.status = "applied";
		kvSet(app.db, "register:rg_test", JSON.stringify(scan));
		assert.deepEqual(await regOp.reconcile!({ app, actor: "owner:web", requestId: "r8" }, { id: "rg_test", all_confident: true }), { status: "succeeded" });
	} finally {
		app.close();
	}
});

test("M9: registerApply rejects stale scans when files were deleted or added before apply", () => {
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", name: "Stale" });
		const folder = join(library, "Movies", "Stale (2024)");
		const file = touch(join(folder, "Stale.mkv"), 50);
		kvSet(app.db, "register:rg_stale", JSON.stringify({
			id: "rg_stale",
			created_at: nowIso(),
			rows: [{ n: 1, folder, name: "Stale (2024)", title_id: "movie:1", how: "tag", confident: true, files: [{ path: file, kind: "video" }], problems: [], status: "pending" }],
		}));
		rmSync(file);
		const [deletedResult] = registerApply(app, "rg_stale", [1]);
		assert.equal(deletedResult!.status, "failed");
		assert.match(deletedResult!.error ?? "", /stale|missing/i);
		assert.equal(titleFiles(app, "movie:1").length, 0);

		touch(file, 50);
		touch(join(folder, "ExtraCut.mkv"), 50);
		kvSet(app.db, "register:rg_changed", JSON.stringify({
			id: "rg_changed",
			created_at: nowIso(),
			rows: [{ n: 1, folder, name: "Stale (2024)", title_id: "movie:1", how: "tag", confident: true, files: [{ path: file, kind: "video" }], problems: [], status: "pending" }],
		}));
		const [changedResult] = registerApply(app, "rg_changed", [1]);
		assert.equal(changedResult!.status, "failed");
		assert.match(changedResult!.error ?? "", /changed/i);
		assert.equal(titleFiles(app, "movie:1").length, 0);
	} finally {
		app.close();
	}
});

test("M10: recordApplied updates kind/version_label, preserves timestamps, and replaces episode mappings", () => {
	const { app, library, downloads } = tempApp();
	try {
		insertTitle(app, { id: "tv:1", kind: "tv", name: "Remap" });
		const src = touch(join(downloads, "ep.mkv"), 20);
		const dest = join(library, "Shows", "Remap", "Season 1", "ep.mkv");
		applyPlan(app, { title_id: "tv:1", items: [{ source: src, dest, kind: "video", version: "1080p", episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] }] });
		const old = daysAgo(10);
		app.db.prepare("UPDATE files SET created_at = ?, filed_at = ? WHERE dest = ?").run(old, old, dest);

		applyPlan(app, { title_id: "tv:1", items: [{ source: src, dest, kind: "extra", version: "2160p", episodes: [{ season: 1, episode: 3 }] }] });
		const [file] = titleFiles(app, "tv:1");
		assert.equal(file!.kind, "extra");
		assert.equal(file!.version_label, "2160p");
		assert.equal(file!.created_at, old);
		assert.equal(file!.filed_at, old);
		assert.deepEqual(file!.episodes.map((e) => ({ season: e.season, episode: e.episode })), [{ season: 1, episode: 3 }]);
	} finally {
		app.close();
	}
});

test("M11: applyPlan rejects empty disc folders and leaves zero partial links on disc conflict", () => {
	const { app, library, downloads } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", name: "EmptyDisc" });
		insertTitle(app, { id: "movie:2", kind: "movie", name: "ConflictDisc" });
		const emptySrc = join(downloads, "EmptyDisc");
		touch(join(emptySrc, ".DS_Store"), 4);
		const emptyDest = join(library, "Movies", "EmptyDisc");
		const [emptyRes] = applyPlan(app, { title_id: "movie:1", items: [{ source: emptySrc, dest: emptyDest, kind: "disc" }] });
		assert.equal(emptyRes!.status, "failed");
		assert.match(emptyRes!.error ?? "", /no files/i);

		const discSrc = join(downloads, "ConflictDisc");
		touch(join(discSrc, "BDMV", "a.bdmv"), 10);
		touch(join(discSrc, "BDMV", "z.m2ts"), 20);
		const discDest = join(library, "Movies", "ConflictDisc");
		touch(join(discDest, "BDMV", "z.m2ts"), 99);
		const [conflictRes] = applyPlan(app, { title_id: "movie:2", items: [{ source: discSrc, dest: discDest, kind: "disc" }] });
		assert.equal(conflictRes!.status, "conflict");
		assert.ok(!existsSync(join(discDest, "BDMV", "a.bdmv")));
	} finally {
		app.close();
	}
});

test("M12: legacy TV restore recovers episode numbers from path or refuses before moving trash", () => {
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:1", kind: "tv", name: "LegacyShow" });
		const trash = join(library, "Shows", ".reelix-trash");
		const recoverableTrash = touch(join(trash, "removed_rec"), 10);
		const recoverableDest = join(library, "Shows", "LegacyShow", "Season 2", "LegacyShow - 04.mkv");
		const unparseableTrash = touch(join(trash, "removed_bad"), 10);
		const unparseableDest = join(library, "Shows", "LegacyShow", "LegacyShow.mkv");
		const expires = daysAgo(-7);
		const ins = app.db.prepare("INSERT INTO removed (title_id, dest, kind, trash_path, removed_at, expires_at, episodes_json) VALUES ('tv:1', ?, 'video', ?, ?, ?, NULL) RETURNING id");
		const recId = Number(ins.get(recoverableDest, recoverableTrash, nowIso(), expires)!.id);
		const badId = Number(ins.get(unparseableDest, unparseableTrash, nowIso(), expires)!.id);

		const recRes = restoreRemoved(app, [recId]).outcomes[0]!;
		assert.equal(recRes.status, "restored");
		assert.deepEqual(titleFiles(app, "tv:1")[0]!.episodes.map((e) => ({ season: e.season, episode: e.episode })), [{ season: 2, episode: 4 }]);

		const badRes = restoreRemoved(app, [badId]).outcomes[0]!;
		assert.equal(badRes.status, "failed");
		assert.match(badRes.error ?? "", /legacy TV file/i);
		assert.ok(existsSync(unparseableTrash));
		assert.ok(!existsSync(unparseableDest));
	} finally {
		app.close();
	}
});

test("M24 & M25: playTarget finds episode #505, libraryOverview skips untracked scan when requested, and play links batch first episodes", async () => {
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:long", kind: "tv", name: "LongShow" });
		insertTitle(app, { id: "tv:short", kind: "tv", name: "ShortShow" });
		touch(join(library, "Movies", "UntrackedFolder", "movie.mkv"));
		const insFile = app.db.prepare("INSERT INTO files (title_id, dest, kind, linked, created_at, filed_at) VALUES (?, ?, 'video', 0, ?, ?) RETURNING id");
		const insEp = app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, ?, ?)");
		const now = nowIso();
		for (let ep = 1; ep <= 510; ep++) {
			const fid = Number(insFile.get("tv:long", join(library, "Shows", "LongShow", "Season 1", `E${ep}.mkv`), now, now)!.id);
			insEp.run(fid, 1, ep);
		}
		const shortFid = Number(insFile.get("tv:short", join(library, "Shows", "ShortShow", "Season 2", "S02E03.mkv"), now, now)!.id);
		insEp.run(shortFid, 2, 3);

		const target = await playTarget(app, "tv:long", { season: 1, episode: 505 });
		assert.equal(target.season, 1);
		assert.equal(target.episode, 505);
		assert.equal(target.note, undefined);
		assert.equal(target.episodes!.length, 500);
		assert.ok(target.episodes!.some((e) => e.season === 1 && e.episode === 505));

		const skipped = libraryOverview(app, { include_untracked: false });
		assert.deepEqual(skipped.untracked_folders, []);
		assert.equal(skipped.titles.find((t) => t.id === "tv:long")!.recent_episodes!.length, 10);
		assert.deepEqual(skipped.titles.find((t) => t.id === "tv:short")!.recent_episodes!.map((e) => [e.season, e.episode]), [[2, 3]]);

		const full = libraryOverview(app);
		assert.ok(full.untracked_folders.some((f) => f.endsWith("UntrackedFolder")));

		const links = await libraryPlayLinks(app);
		assert.equal(links.targets["tv:long"]!.season, 1);
		assert.equal(links.targets["tv:long"]!.episode, 1);
		assert.equal(links.targets["tv:short"]!.season, 2);
		assert.equal(links.targets["tv:short"]!.episode, 3);
	} finally {
		app.close();
	}
});

test("M26: listRemoved supports cursor pagination across bounded batches for only_restorable", () => {
	const { app, library, downloads } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", name: "Cursor" });
		const src = touch(join(downloads, "cursor.mkv"), 10);
		const ins = app.db.prepare("INSERT INTO removed (title_id, source, dest, removed_at) VALUES ('movie:1', ?, ?, ?) RETURNING id");
		const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
		const ids: number[] = [];
		for (let i = 0; i < 120; i++) {
			const at = new Date(baseMs + i * 1000).toISOString();
			const source = i % 2 === 0 ? src : join(downloads, `missing-${i}.mkv`);
			ids.push(Number(ins.get(source, join(library, "Movies", `${i}.mkv`), at)!.id));
		}
		const page1 = listRemoved(app, { only_restorable: true, limit: 25 });
		assert.equal(page1.length, 25);
		const last = page1[page1.length - 1]!;
		const page2 = listRemoved(app, { only_restorable: true, limit: 25, before_removed_at: last.removed_at, before_id: last.id });
		assert.equal(page2.length, 25);
		assert.equal(page1.some((r) => page2.some((p) => p.id === r.id)), false);
		const page3 = listRemoved(app, { only_restorable: true, limit: 25, before_removed_at: page2[24]!.removed_at, before_id: page2[24]!.id });
		assert.equal(page3.length, 10);
		assert.equal(ids.length, 120);
	} finally {
		app.close();
	}
});
