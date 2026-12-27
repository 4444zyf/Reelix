import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { kvSet } from "../src/db.ts";
import { MARK } from "../src/downloader.ts";
import {
	fileDownload,
	getDownload,
	listDownloads,
	planDownload,
	reconcileAdd,
	unfiledCompleteDownloads,
	watchTick,
	type WatchState,
} from "../src/downloads.ts";
import { applyPlan, autoPlan } from "../src/organiser.ts";
import { searchReleases } from "../src/releases.ts";
import { videosOf } from "../src/subtitles/pipeline.ts";
import {
	TranslationPaused,
	cancelTranslation,
	createTranslation,
	getTranslation,
	runTranslation,
	type ChunkTranslator,
	type ModelCall,
} from "../src/subtitles/translate.ts";
import { getTitle } from "../src/titles.ts";
import { parseTorrent } from "../src/torrent.ts";
import { startFakeJackett } from "../../../plugins/jackett/test/fake-jackett.ts";
import { startFakeQb } from "../../../plugins/qbittorrent/test/fake-qbittorrent.ts";
import { makeTorrent } from "./fakes/bencode.ts";
import { insertTitle, tempApp, touch, withPlugins } from "./helpers.ts";

process.chdir(tmpdir());

const MB = 1_000_000;
const MOVIE = "Sintel.2010.1080p.BluRay.x264-GRP";
const SRT = `1\n00:00:00,000 --> 00:00:02,000\nHello world.\n\n2\n00:00:03,000 --> 00:00:05,000\nGoodbye world.\n`;

async function world() {
	const t = tempApp();
	const qb = await startFakeQb({ downloadsDir: t.downloads, password: "pw" });
	const jackett = await startFakeJackett({
		apiKey: "jk",
		indexers: [
			{
				id: "a",
				name: "A",
				results: [
					{
						title: MOVIE,
						size: 100 * MB,
						seeders: 25,
						torrent: makeTorrent(MOVIE, [
							{ path: [MOVIE, "movie.mkv"], length: 90 * MB },
							{ path: [MOVIE, "sample.mkv"], length: 10 * MB },
						]),
						category: [2040],
					},
				],
			},
		],
	});
	const { app } = t;
	app.setConfig("plugins.qbittorrent.url", qb.url);
	app.setSecret("plugins.qbittorrent.password", "pw");
	app.setConfig("plugins.jackett.servers", [{ url: jackett.url }]);
	app.setSecret("plugins.jackett.servers.0.api_key", "jk");
	const stopPlugins = await withPlugins(app, ["jackett", "qbittorrent"]);
	app.setConfig("path_maps.downloaders.qbittorrent", [{ theirs: qb.theirsRoot, ours: t.downloads }]);
	return {
		...t,
		qb,
		close: async () => {
			await stopPlugins();
			app.close();
			await Promise.all([qb.close(), jackett.close()]);
		},
	};
}

test("H5: planDownload and fileDownload(apply:false) are side-effect-free; fileDownload skips removed/filed rows", async () => {
	const w = await world();
	try {
		insertTitle(w.app, { id: "movie:45745", kind: "movie", tmdb_id: 45745, name: "Sintel", folder_name: "Sintel", year: 2010 });
		const bytes = makeTorrent(MOVIE, [{ path: [`${MOVIE}.mkv`], length: 100 * MB }]);
		const hash = w.qb.addOutside(bytes);
		w.qb.complete(hash);

		// Put the download folder under a subdir so the transfer is outsideDownloads.
		const nested = join(w.downloads, "media");
		mkdirSync(nested);
		w.app.setConfig("downloads", nested);

		w.app.db
			.prepare("INSERT INTO downloads (hash, title_id, name, state, content_path, added_at, downloader) VALUES (?, 'movie:45745', ?, 'complete', NULL, datetime('now'), 'qbittorrent')")
			.run(hash, MOVIE);

		const planned = await planDownload(w.app, hash);
		assert.equal(planned.problems.length, 1);
		assert.equal(planned.plan.items.length, 0);
		assert.equal(planned.contentPath, join(w.downloads, MOVIE));

		const rowAfterPlan = getDownload(w.app, hash)!;
		assert.equal(rowAfterPlan.state, "complete", "planDownload must not change state to needs_agent");
		assert.equal(rowAfterPlan.content_path, null, "planDownload must not write content_path");

		const dryRun = await fileDownload(w.app, hash, { apply: false });
		assert.equal(dryRun.filed, false);
		assert.equal(dryRun.problems.length, 1);
		const rowAfterDry = getDownload(w.app, hash)!;
		assert.equal(rowAfterDry.state, "complete", "fileDownload(apply:false) must not change state");
		assert.equal(rowAfterDry.content_path, null, "fileDownload(apply:false) must not write content_path");

		// Removed and filed rows are skipped on apply.
		w.app.db.prepare("UPDATE downloads SET state = 'removed' WHERE hash = ?").run(hash);
		const removedRes = await fileDownload(w.app, hash);
		assert.equal(removedRes.filed, false);
		assert.equal(getDownload(w.app, hash)!.state, "removed");

		w.app.db.prepare("UPDATE downloads SET state = 'filed' WHERE hash = ?").run(hash);
		const filedRes = await fileDownload(w.app, hash);
		assert.equal(filedRes.filed, true);
		assert.equal(getDownload(w.app, hash)!.state, "filed");
	} finally {
		await w.close();
	}
});

test("H7: reconcileAdd finishes an unrecorded transfer from structured JSON intent and leaves adopted transfers alone", async () => {
	const w = await world();
	try {
		insertTitle(w.app, { id: "movie:45745", kind: "movie", tmdb_id: 45745, name: "Sintel", folder_name: "Sintel", year: 2010 });
		const bytes = makeTorrent(MOVIE, [
			{ path: [MOVIE, "movie.mkv"], length: 90 * MB },
			{ path: [MOVIE, "sample.mkv"], length: 10 * MB },
		]);
		const hash = parseTorrent(bytes).infoHash;
		const dl = w.app.seams.providers("reelix:downloader@1")[0]!;
		await dl.call("add", [{ torrent: bytes }, { paused: true, mark: MARK, folder: w.qb.theirsRoot }]);

		const reqId = "req-h7-1";
		kvSet(
			w.app.db,
			`req:${reqId}`,
			JSON.stringify({
				hash,
				phase: "added",
				downloader: "qbittorrent",
				title_id: "movie:45745",
				name: MOVIE,
				episodes: [{ season: 1, episode: 1 }],
				handle: null,
				reason: "crash recovery",
				size: 100 * MB,
				skip_files: [1],
				only_files: [],
				adopted: false,
			}),
		);

		const res = await reconcileAdd(w.app, reqId);
		assert.equal(res?.status, "succeeded");
		const row = getDownload(w.app, hash);
		assert.ok(row, "download row recorded");
		assert.equal(row.title_id, "movie:45745");
		assert.equal(row.reason, "crash recovery");
		assert.equal(w.qb.torrents.get(hash)!.stopped, false, "transfer started");
		const files = await dl.call("files", [hash]);
		assert.equal(files[1]!.wanted, false, "skipped file deselected");
		const savedIntent = JSON.parse((w.app.db.prepare("SELECT v FROM kv WHERE k = ?").get(`req:${reqId}`) as { v: string }).v);
		assert.equal(savedIntent.phase, "recorded");

		// Legacy plain-hash string still works.
		kvSet(w.app.db, "req:legacy-1", hash);
		const legacyRes = await reconcileAdd(w.app, "legacy-1");
		assert.equal(legacyRes?.status, "succeeded");

		// Adopted transfer stays stopped and keeps its file selection.
		const bytes2 = makeTorrent("Adopted.2020.1080p", [
			{ path: ["Adopted.2020.1080p", "main.mkv"], length: 80 * MB },
			{ path: ["Adopted.2020.1080p", "extra.mkv"], length: 20 * MB },
		]);
		const hash2 = parseTorrent(bytes2).infoHash;
		await dl.call("add", [{ torrent: bytes2 }, { paused: true, mark: MARK, folder: w.qb.theirsRoot }]);
		kvSet(
			w.app.db,
			"req:adopted-1",
			JSON.stringify({
				hash: hash2,
				phase: "added",
				downloader: "qbittorrent",
				title_id: "movie:45745",
				name: "Adopted.2020.1080p",
				episodes: [],
				handle: null,
				reason: "adopted",
				size: 100 * MB,
				skip_files: [1],
				only_files: [],
				adopted: true,
			}),
		);
		const adoptedRes = await reconcileAdd(w.app, "adopted-1");
		assert.equal(adoptedRes?.status, "succeeded");
		assert.equal(w.qb.torrents.get(hash2)!.stopped, true, "adopted transfer must not be started");
		const files2 = await dl.call("files", [hash2]);
		assert.equal(files2[1]!.wanted, true, "adopted transfer selection must not change");
	} finally {
		await w.close();
	}
});

test("H8, M4, M8 (watcher): watchTick guards concurrent removal, transitions stalled->downloading on progress, and resets gone follows", async () => {
	const w = await world();
	try {
		insertTitle(w.app, { id: "tv:100", kind: "tv", tmdb_id: 100, name: "Show", folder_name: "Show", year: 2024 });
		w.app.db.prepare("INSERT INTO follows (id, title_id, instruction, created_at) VALUES ('f_w', 'tv:100', 'test', datetime('now'))").run();
		w.app.db.prepare("INSERT INTO follow_episodes (follow_id, season, episode, state, download_hash) VALUES ('f_w', 1, 1, 'grabbed', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')").run();

		const hashRemoved = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
		const hashGone = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const bytesStalled = makeTorrent("Stalled.Show.S01E02", [{ path: ["Stalled.Show.S01E02.mkv"], length: 50 * MB }]);
		const hashStalled = parseTorrent(bytesStalled).infoHash;
		const dl = w.app.seams.providers("reelix:downloader@1")[0]!;
		await dl.call("add", [{ torrent: bytesStalled }, { paused: false, mark: MARK, folder: w.qb.theirsRoot }]);
		w.qb.torrents.get(hashStalled)!.progress = 0.5;
		w.qb.torrents.get(hashStalled)!.stopped = false;

		w.app.db
			.prepare("INSERT INTO downloads (hash, title_id, name, state, progress, last_progress_at, added_at, downloader) VALUES (?, 'tv:100', 'Gone', 'downloading', 0.1, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 'qbittorrent')")
			.run(hashGone);
		w.app.db
			.prepare("INSERT INTO downloads (hash, title_id, name, state, progress, last_progress_at, added_at, downloader) VALUES (?, 'tv:100', 'Removed', 'downloading', 0.1, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 'qbittorrent')")
			.run(hashRemoved);
		w.app.db
			.prepare("INSERT INTO downloads (hash, title_id, name, state, progress, last_progress_at, added_at, downloader) VALUES (?, 'tv:100', 'Stalled', 'stalled', 0.2, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 'qbittorrent')")
			.run(hashStalled);

		// Simulate hashRemoved being removed concurrently while watchTick awaits the downloader.
		const origCall = dl.call.bind(dl);
		let raced = false;
		dl.call = (async (method: string, args: unknown[], opts?: unknown) => {
			const res = await origCall(method as any, args as any, opts as any);
			if (!raced && (method === "changes" || method === "list")) {
				raced = true;
				w.app.db.prepare("UPDATE downloads SET state = 'removed' WHERE hash = ?").run(hashRemoved);
			}
			return res;
		}) as typeof dl.call;

		const emitted: any[] = [];
		w.app.events.on("event", (ev) => emitted.push(ev));
		const state: WatchState = { known: new Map() };
		const events = await watchTick(w.app, state);

		// H8: concurrently removed download is NOT resurrected to gone or stalled.
		assert.equal(getDownload(w.app, hashRemoved)!.state, "removed");
		assert.ok(!events.some((e) => "hash" in e && e.hash === hashRemoved));
		assert.ok(!emitted.some((e) => e.type === "download" && e.hash === hashRemoved));

		// M8: gone download transitions and resets follow_episodes to wanted.
		assert.equal(getDownload(w.app, hashGone)!.state, "gone");
		assert.ok(events.some((e) => e.kind === "removed_outside" && e.hash === hashGone));
		const ep = w.app.db.prepare("SELECT state, download_hash FROM follow_episodes WHERE follow_id = 'f_w' AND season = 1 AND episode = 1").get() as { state: string; download_hash: string | null };
		assert.equal(ep.state, "wanted");
		assert.equal(ep.download_hash, null);

		// M4: stalled download that progressed moves to downloading, emits downloading, and is NOT marked stalled.
		const stalledRow = getDownload(w.app, hashStalled)!;
		assert.equal(stalledRow.state, "downloading");
		assert.equal(stalledRow.progress, 0.5);
		assert.ok(emitted.some((e) => e.type === "download" && e.hash === hashStalled && e.state === "downloading" && e.progress === 0.5));
		assert.ok(!events.some((e) => e.kind === "stalled" && e.hash === hashStalled));
	} finally {
		await w.close();
	}
});

test("M3: unfiledCompleteDownloads skips downloads with active file_download jobs", () => {
	const t = tempApp();
	try {
		t.app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES ('h1', 'A', 'complete', datetime('now'))").run();
		t.app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES ('h2', 'B', 'complete', datetime('now'))").run();
		t.app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES ('h3', 'C', 'complete', datetime('now'))").run();
		t.app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES ('h4', 'D', 'downloading', datetime('now'))").run();
		t.app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, created_at) VALUES ('j1', 'file_download', ?, 'queued', datetime('now'))").run(JSON.stringify({ dedupe: "file:h2" }));
		t.app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, created_at) VALUES ('j2', 'file_download', ?, 'failed', datetime('now'))").run(JSON.stringify({ dedupe: "file:h3" }));

		assert.deepEqual(unfiledCompleteDownloads(t.app).sort(), ["h1", "h3"]);
	} finally {
		t.app.close();
	}
});

test("M5: re-adding a removed or gone hash via reconcileAdd resets progress and paths", async () => {
	const w = await world();
	try {
		insertTitle(w.app, { id: "movie:45745", kind: "movie", tmdb_id: 45745, name: "Sintel", folder_name: "Sintel", year: 2010 });
		const bytes = makeTorrent(MOVIE, [{ path: [`${MOVIE}.mkv`], length: 100 * MB }]);
		const hash = parseTorrent(bytes).infoHash;
		const dl = w.app.seams.providers("reelix:downloader@1")[0]!;
		await dl.call("add", [{ torrent: bytes }, { paused: true, mark: MARK, folder: w.qb.theirsRoot }]);

		w.app.db
			.prepare(
				`INSERT INTO downloads (hash, title_id, name, state, progress, added_at, last_progress_at, completed_at, filed_at, content_path, save_path, note, downloader)
				 VALUES (?, 'movie:45745', ?, 'removed', 1, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '/old/content', '/old/save', 'old note', 'qbittorrent')`,
			)
			.run(hash, MOVIE);
		kvSet(
			w.app.db,
			"req:readd-1",
			JSON.stringify({
				hash,
				phase: "added",
				downloader: "qbittorrent",
				title_id: "movie:45745",
				name: MOVIE,
				episodes: [],
				handle: null,
				reason: "retry",
				size: 100 * MB,
				skip_files: [],
				only_files: [],
				adopted: false,
			}),
		);
		await reconcileAdd(w.app, "readd-1");
		const row = getDownload(w.app, hash)!;
		assert.equal(row.state, "downloading");
		assert.equal(row.progress, 0);
		assert.equal(row.completed_at, null);
		assert.equal(row.filed_at, null);
		assert.equal(row.content_path, null);
		assert.equal(row.save_path, null);
		assert.equal(row.note, null);
		assert.notEqual(row.added_at, "2020-01-01T00:00:00.000Z");
	} finally {
		await w.close();
	}
});

test("M17: cancelled translation never writes a subtitle file or flips from cancelled to paused/failed", async () => {
	const t = tempApp();
	try {
		insertTitle(t.app, { id: "movie:45745", kind: "movie", tmdb_id: 45745, name: "Sintel", folder_name: "Sintel", year: 2010 });
		const f = `${t.downloads}/${MOVIE}/${MOVIE}.mkv`;
		touch(f, 1000);
		applyPlan(t.app, autoPlan(t.app, getTitle(t.app, "movie:45745")!, `${t.downloads}/${MOVIE}`).plan);
		const video = videosOf(t.app, "movie:45745")[0]!.path;
		writeFileSync(video.replace(/\.mkv$/, ".en.srt"), SRT);

		// Case 1: cancelled during review right before placeTranslation -> no AI file written.
		const created1 = await createTranslation(t.app, { title_id: "movie:45745", target: "French", code: "fr" });
		const call1: ModelCall = async (role) => {
			if (role === "glossary") return { model: "fake", text: '{"tone":"plain","entries":[]}' };
			cancelTranslation(t.app, created1.id);
			return { model: "fake", text: '{"fixes":[]}' };
		};
		const tr1: ChunkTranslator = async (job) => ({
			lines: job.lines.map((l) => ({ n: l.n, text: `FR:${l.text}` })),
			model: "fake",
		});
		await runTranslation(t.app, created1.id, call1, tr1);
		assert.equal(getTranslation(t.app, created1.id)!.state, "cancelled");
		assert.equal(existsSync(video.replace(/\.mkv$/, ".AI.fr.ass")), false, "must not place file after cancel");
		assert.equal(existsSync(video.replace(/\.mkv$/, ".AI.fr.default.ass")), false, "must not place default file after cancel");

		// Case 2: cancelled before TranslationPaused is thrown -> remains cancelled (never paused).
		const created2 = await createTranslation(t.app, { title_id: "movie:45745", target: "German", code: "de" });
		const call2: ModelCall = async () => ({ model: "fake", text: '{"tone":"plain","entries":[]}' });
		const tr2: ChunkTranslator = async () => {
			cancelTranslation(t.app, created2.id);
			throw new TranslationPaused("quota");
		};
		await assert.rejects(() => runTranslation(t.app, created2.id, call2, tr2), TranslationPaused);
		assert.equal(getTranslation(t.app, created2.id)!.state, "cancelled");

		// Case 3: cancelled before fatal error is thrown -> remains cancelled (never failed).
		const created3 = await createTranslation(t.app, { title_id: "movie:45745", target: "Spanish", code: "es" });
		const call3: ModelCall = async () => {
			cancelTranslation(t.app, created3.id);
			throw new Error("boom");
		};
		await assert.rejects(() => runTranslation(t.app, created3.id, call3, tr1));
		assert.equal(getTranslation(t.app, created3.id)!.state, "cancelled");
	} finally {
		t.app.close();
	}
});

test("M23: listDownloads active_only finds older active transfer past 200 newer filed rows", async () => {
	const t = tempApp();
	try {
		t.app.db
			.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES ('active-old', 'Active', 'downloading', '2020-01-01T00:00:00.000Z')")
			.run();
		const ins = t.app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES (?, ?, 'filed', ?)");
		for (let i = 0; i < 205; i++) {
			ins.run(`filed-${i}`, `Filed ${i}`, `2025-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`);
		}
		const activeOnly = await listDownloads(t.app, { active_only: true });
		assert.deepEqual(activeOnly.map((d) => d.hash), ["active-old"]);

		const defaultList = await listDownloads(t.app);
		assert.equal(defaultList.length, 200);
		assert.equal(defaultList[0]!.hash, "active-old", "active rows come first even when older");
	} finally {
		t.app.close();
	}
});

test("M27/M28: saveHandle populates indexed provider/ref columns and updates last_used_at on reuse", async () => {
	const w = await world();
	try {
		await searchReleases(w.app, { query: "Sintel", indexers: ["a"] });
		const rows = w.app.db.prepare("SELECT id, provider, ref, created_at, last_used_at FROM handles").all() as {
			id: string;
			provider: string | null;
			ref: string | null;
			created_at: string;
			last_used_at: string | null;
		}[];
		assert.equal(rows.length, 1);
		assert.equal(rows[0]!.provider, "jackett");
		assert.ok(rows[0]!.ref && rows[0]!.ref.length > 0);
		assert.ok(rows[0]!.last_used_at);

		// Backdate last_used_at, then search again to trigger handle reuse.
		w.app.db.prepare("UPDATE handles SET last_used_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(rows[0]!.id);
		await searchReleases(w.app, { query: "Sintel", indexers: ["a"] });
		const reused = w.app.db.prepare("SELECT id, provider, ref, last_used_at FROM handles").all() as {
			id: string;
			provider: string | null;
			ref: string | null;
			last_used_at: string | null;
		}[];
		assert.equal(reused.length, 1);
		assert.equal(reused[0]!.id, rows[0]!.id, "handle reused via indexed provider+ref");
		assert.notEqual(reused[0]!.last_used_at, "2020-01-01T00:00:00.000Z", "last_used_at updated on reuse");
	} finally {
		await w.close();
	}
});
