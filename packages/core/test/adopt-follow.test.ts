import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { followTick } from "../src/follows.ts";
import { runOperation } from "../src/registry.ts";
import { makeTorrent } from "./fakes/bencode.ts";
import { startFakeJackett } from "../../../plugins/jackett/test/fake-jackett.ts";
import { startFakeQb } from "../../../plugins/qbittorrent/test/fake-qbittorrent.ts";
import { startFakeTmdb } from "./fakes/tmdb.ts";
import { tempApp, withPlugins } from "./helpers.ts";

process.chdir(tmpdir()); // never run a binary from .tools/

const GB = 1_000_000_000;
const SINTEL = "Sintel.2010.1080p.BluRay.x264-GRP";
const E1 = "Severance.S01E01.1080p.WEB-DL.x265-GRP";
const E2 = "Severance.S01E02.720p.HDTV.x264-OTHER";

async function world() {
	const t = tempApp();
	const qb = await startFakeQb({ downloadsDir: t.downloads, password: "pw" });
	const tmdb = await startFakeTmdb();
	const jackett = await startFakeJackett({
		apiKey: "jk",
		indexers: [
			{
				id: "a",
				name: "A",
				results: [
					{ title: E1, size: 1.5 * GB, seeders: 30, torrent: makeTorrent(E1, [{ path: [`${E1}.mkv`], length: 1.5 * GB }]), category: [5040] },
					{ title: E2, size: 0.8 * GB, seeders: 10, torrent: makeTorrent(E2, [{ path: [`${E2}.mkv`], length: 0.8 * GB }]), category: [5040] },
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
	app.setConfig("tmdb.base_url", tmdb.url);
	app.setSecret("tmdb.api_key", tmdb.apiKey);
	app.setConfig("path_maps.downloaders.qbittorrent", [{ theirs: qb.theirsRoot, ours: t.downloads }]);
	const run = (name: string, input: unknown) => runOperation(app, name, input, { actor: "owner:test" });
	return { ...t, qb, run, close: async () => (await stopPlugins(), app.close(), await Promise.all([qb.close(), tmdb.close(), jackett.close()])) };
}

test("adopt: an existing finished torrent is identified, planned, and filed only after approval", async () => {
	const w = await world();
	try {
	const bytes = makeTorrent(SINTEL, [{ path: [`${SINTEL}.mkv`], length: 1.2 * GB }]);
	const hash = w.qb.addOutside(bytes); // added by hand, untagged
	w.qb.complete(hash);

	const scan = (await w.run("adopt.scan", { notify: false })).output as any;
	assert.equal(scan.rows.length, 1);
	const row = scan.rows[0];
	assert.equal(row.title_id, "movie:45745");
	assert.ok(row.confident, JSON.stringify(row.problems));
	const dest = row.plan.items[0].dest as string;
	assert.ok(!existsSync(dest), "nothing linked before approval");

	const applied = (await w.run("adopt.apply", { all_confident: true })).output as any[];
	assert.equal(applied[0].status, "applied");
	assert.equal(statSync(dest).nlink, 2, "a hard link");
	assert.ok([...(w.qb.torrents.get(hash)!.tags as Iterable<string>)].includes("reelix-filed"));
	// a second scan no longer offers it
	assert.equal(((await w.run("adopt.scan", { notify: false })).output as any).rows.length, 0);
	} finally {
		await w.close();
	}
});

test("adopt: an existing torrent outside the download folder is not planned; both places are named (#24)", async () => {
	const w = await world();
	try {
		const nested = join(w.downloads, "影视");
		mkdirSync(nested);
		w.app.setConfig("downloads", nested);
		const hash = w.qb.addOutside(makeTorrent(SINTEL, [{ path: [`${SINTEL}.mkv`], length: 1.2 * GB }])); // in qBittorrent's default, the parent
		w.qb.complete(hash);
		const [row] = ((await w.run("adopt.scan", { notify: false })).output as any).rows;
		assert.equal(row.confident, false);
		assert.equal(row.plan, undefined, "nothing planned from there");
		assert.deepEqual(row.problems, [`The files are at ${join(w.downloads, SINTEL)}, outside the download folder ${nested} (/downloads/影视 in qBittorrent (qbittorrent)); qBittorrent (qbittorrent) has them in /downloads. Move the transfer into the download folder in qBittorrent (qbittorrent) first.`]);
		assert.equal(w.qb.torrents.get(hash)!.savePath, "/downloads", "left where it is");
	} finally {
		await w.close();
	}
});

test("follow: due episodes are searched by code; quick-accept takes a match, others go to the agent", async () => {
	const w = await world();
	await w.run("title.find", { id: "tv:95396" });
	const f = (await w.run("follow.add", { title_id: "tv:95396", season: 1, instruction: "Weekly 1080p WEB-DL", quick_accept: "1080p, WEB-DL" })).output as any;
	const list = (await w.run("follow.list", {})).output as any[];
	assert.match(list[0].summary, /wanted 9/);
	// what the Following page shows: the show, and every episode with its state
	assert.equal(list[0].title.id, "tv:95396");
	assert.equal(list[0].episodes.length, 9);
	assert.deepEqual(Object.keys(list[0].episodes[0]).sort(), ["air_date", "episode", "misses", "next_check_at", "season", "state"]);

	const out = ((await w.run("follow.check", {})).output as any).due as any[];
	const e1 = out.find((o) => o.episode === 1);
	const e2 = out.find((o) => o.episode === 2);
	const e3 = out.find((o) => o.episode === 3);
	assert.equal(e1.result, "grabbed", "E01 matches '1080p, WEB-DL'");
	assert.equal(e2.result, "needs_agent", "E02 exists only as 720p HDTV: the agent decides");
	assert.equal(e3.result, "nothing");
	const d = (await w.run("download.status", {})).output as any[];
	assert.equal(d.length, 1);
	assert.match(d[0].reason, /quick-accept/);

	// a miss widens the next check; nothing is searched again before then
	const again = ((await w.run("follow.check", {})).output as any).due as any[];
	assert.ok(!again.some((o) => o.episode === 1 || o.episode === 3), "grabbed and missed episodes not due again");
	await w.run("follow.remove", { id: f.id });
	await w.close();
});

test("H12: pausing, deleting, or changing quick_accept during search prevents grabbing", async () => {
	const modes: ("pause" | "delete" | "change_quick_accept")[] = ["pause", "delete", "change_quick_accept"];
	for (const mode of modes) {
		const w = await world();
		try {
			await w.run("title.find", { id: "tv:95396" });
			const f = (await w.run("follow.add", { title_id: "tv:95396", season: 1, instruction: "Weekly 1080p WEB-DL", quick_accept: "1080p, WEB-DL" })).output as any;
			// Only E01 due.
			w.app.db.prepare("UPDATE follow_episodes SET next_check_at = '2099-01-01T00:00:00.000Z' WHERE follow_id = ? AND episode != 1").run(f.id);

			const provider = w.app.seams.providers("reelix:indexer@1")[0]!;
			const origCall = provider.call.bind(provider);
			let mutated = false;
			provider.call = (async (method: string, args: unknown[], opts?: unknown) => {
				const res = await origCall(method as any, args as any, opts as any);
				if (method === "search" && !mutated) {
					mutated = true;
					if (mode === "pause") await w.run("follow.set", { id: f.id, active: false });
					if (mode === "delete") await w.run("follow.remove", { id: f.id });
					if (mode === "change_quick_accept") await w.run("follow.set", { id: f.id, quick_accept: "720p, HDTV" });
				}
				return res;
			}) as typeof provider.call;

			const due = await followTick(w.app);
			assert.equal(due.length, 0, `${mode}: should not grab or emit outcome`);
			const downloads = w.app.db.prepare("SELECT * FROM downloads").all();
			assert.equal(downloads.length, 0, `${mode}: should not add download`);
			if (mode === "change_quick_accept") {
				const ep = w.app.db.prepare("SELECT state, next_check_at FROM follow_episodes WHERE follow_id = ? AND season = 1 AND episode = 1").get(f.id) as { state: string; next_check_at: string };
				assert.equal(ep.state, "wanted");
				assert.ok(Date.parse(ep.next_check_at) <= Date.now() + 5000, "re-queued promptly for the new quick_accept");
			}
		} finally {
			await w.close();
		}
	}
});

test("M6: definitive download.add failure increments attempt_gen so retry gets a fresh requestId", async () => {
	const w = await world();
	try {
		await w.run("title.find", { id: "tv:95396" });
		const f = (await w.run("follow.add", { title_id: "tv:95396", season: 1, instruction: "Weekly 1080p WEB-DL", quick_accept: "1080p, WEB-DL" })).output as any;
		w.app.db.prepare("UPDATE follow_episodes SET next_check_at = '2099-01-01T00:00:00.000Z' WHERE follow_id = ? AND episode != 1").run(f.id);

		// First: search failure must NOT increment attempt_gen.
		const indexer = w.app.seams.providers("reelix:indexer@1")[0]!;
		const origIndexerCall = indexer.call.bind(indexer);
		let failSearch = true;
		indexer.call = (async (method: string, args: unknown[], opts?: unknown) => {
			if (failSearch && method === "search") throw new Error("indexer down");
			return origIndexerCall(method as any, args as any, opts as any);
		}) as typeof indexer.call;
		const searchErr = await followTick(w.app);
		assert.equal(searchErr[0]?.result, "error");
		const afterSearchFail = w.app.db.prepare("SELECT attempt_gen FROM follow_episodes WHERE follow_id = ? AND season = 1 AND episode = 1").get(f.id) as { attempt_gen: number };
		assert.equal(afterSearchFail.attempt_gen, 0, "search failure must not increment attempt_gen");

		// Second: definitive download.add failure (no_space) MUST increment attempt_gen.
		failSearch = false;
		w.app.db.prepare("UPDATE follow_episodes SET next_check_at = '2000-01-01T00:00:00.000Z' WHERE follow_id = ? AND season = 1 AND episode = 1").run(f.id);
		const dl = w.app.seams.providers("reelix:downloader@1")[0]!;
		const origDlCall = dl.call.bind(dl);
		let failAdd = true;
		dl.call = (async (method: string, args: unknown[], opts?: unknown) => {
			if (failAdd && method === "add") {
				return { outcome: "unavailable", message: "disk full" };
			}
			return origDlCall(method as any, args as any, opts as any);
		}) as typeof dl.call;

		const addErr = await followTick(w.app);
		assert.equal(addErr[0]?.result, "error");
		const afterAddFail = w.app.db.prepare("SELECT attempt_gen, state FROM follow_episodes WHERE follow_id = ? AND season = 1 AND episode = 1").get(f.id) as { attempt_gen: number; state: string };
		assert.equal(afterAddFail.state, "wanted");
		assert.equal(afterAddFail.attempt_gen, 1, "definitive add failure increments attempt_gen");

		// Third: retry succeeds with the new requestId (not stuck on repeated_failure).
		failAdd = false;
		w.app.db.prepare("UPDATE follow_episodes SET next_check_at = '2000-01-01T00:00:00.000Z' WHERE follow_id = ? AND season = 1 AND episode = 1").run(f.id);
		const retry = await followTick(w.app);
		assert.equal(retry[0]?.result, "grabbed");
		const grabbed = w.app.db.prepare("SELECT state, download_hash FROM follow_episodes WHERE follow_id = ? AND season = 1 AND episode = 1").get(f.id) as { state: string; download_hash: string | null };
		assert.equal(grabbed.state, "grabbed");
		assert.ok(grabbed.download_hash);
	} finally {
		await w.close();
	}
});

test("M7: follow.add cleans up follows and follow_episodes when refreshFollow fails", async () => {
	const w = await world();
	try {
		await w.run("title.find", { id: "tv:95396" });
		w.app.setConfig("tmdb.base_url", "http://127.0.0.1:1");
		await assert.rejects(() => w.run("follow.add", { title_id: "tv:95396", season: 1, instruction: "Weekly" }));
		assert.equal((w.app.db.prepare("SELECT COUNT(*) n FROM follows").get() as { n: number }).n, 0);
		assert.equal((w.app.db.prepare("SELECT COUNT(*) n FROM follow_episodes").get() as { n: number }).n, 0);
	} finally {
		await w.close();
	}
});

test("M8: followTick resets grabbed episodes whose download is gone, not removed", async () => {
	const w = await world();
	try {
		await w.run("title.find", { id: "tv:95396" });
		const f = (await w.run("follow.add", { title_id: "tv:95396", season: 1, instruction: "Weekly" })).output as any;
		w.app.db.prepare("UPDATE follow_episodes SET next_check_at = '2099-01-01T00:00:00.000Z' WHERE follow_id = ?").run(f.id);
		w.app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, added_at, downloader) VALUES ('gonehash', 'tv:95396', 'E1', 'gone', datetime('now'), 'qbittorrent')").run();
		w.app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, added_at, downloader) VALUES ('rmhash', 'tv:95396', 'E2', 'removed', datetime('now'), 'qbittorrent')").run();
		w.app.db.prepare("UPDATE follow_episodes SET state = 'grabbed', download_hash = 'gonehash' WHERE follow_id = ? AND season = 1 AND episode = 1").run(f.id);
		w.app.db.prepare("UPDATE follow_episodes SET state = 'grabbed', download_hash = 'rmhash' WHERE follow_id = ? AND season = 1 AND episode = 2").run(f.id);

		const due = await followTick(w.app);
		const e1 = w.app.db.prepare("SELECT state, download_hash FROM follow_episodes WHERE follow_id = ? AND season = 1 AND episode = 1").get(f.id) as { state: string; download_hash: string | null };
		const e2 = w.app.db.prepare("SELECT state, download_hash FROM follow_episodes WHERE follow_id = ? AND season = 1 AND episode = 2").get(f.id) as { state: string; download_hash: string | null };
		assert.equal(e1.state, "wanted");
		assert.equal(e1.download_hash, null);
		assert.ok(due.some((o) => o.follow === f.id && o.season === 1 && o.episode === 1), "reset episode is picked up in the same followTick");
		assert.equal(e2.state, "grabbed");
		assert.equal(e2.download_hash, "rmhash");
	} finally {
		await w.close();
	}
});
