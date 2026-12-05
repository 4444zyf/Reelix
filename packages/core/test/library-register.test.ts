import assert from "node:assert/strict";
import { lstatSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startPlugins } from "@reelix/plugin-testing";
import { startFakeJellyfin } from "../../../plugins/jellyfin/test/fake-jellyfin.ts";
import { libraryOverview } from "../src/library.ts";
import { registerFolder } from "../src/library-register.ts";
import { autoPlan } from "../src/organiser.ts";
import { runOperation } from "../src/registry.ts";
import { getTitle } from "../src/titles.ts";
import { startFakeTmdb } from "./fakes/tmdb.ts";
import { PLUGINS, tempApp, touch } from "./helpers.ts";

/** Registering existing library folders in place (docs/library-register.md, issue #12). */

async function world() {
	const t = tempApp();
	const tmdb = await startFakeTmdb();
	t.app.setConfig("tmdb.base_url", tmdb.url);
	t.app.setSecret("tmdb.api_key", tmdb.apiKey);
	t.app.setConfig("language", "en");
	const run = async (name: string, input: unknown) => (await runOperation(t.app, name, input, { actor: "owner:test" })).output as any;
	return { ...t, tmdb, run, close: async () => (t.app.close(), await tmdb.close()) };
}

/** Every entry under `dir`, with what would show a change: name, inode, size, times, links. */
function snapshot(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const e of readdirSync(d).sort()) {
			const p = join(d, e);
			const st = lstatSync(p);
			out.push(`${p} ${st.ino} ${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.nlink}`);
			if (st.isDirectory()) walk(p);
		}
	};
	walk(dir);
	return out;
}

const fileCount = (app: ReturnType<typeof tempApp>["app"]) => (app.db.prepare("SELECT COUNT(*) n FROM files").get() as { n: number }).n;

test("register: organised folders are registered in place, the disk unchanged; repeating adds nothing", async () => {
	const w = await world();
	try {
		const movies = join(w.library, "Movies");
		const shows = join(w.library, "Shows");
		// by its tag
		const sintel = join(movies, "Sintel (2010) [tmdbid-45745]");
		touch(join(sintel, "Sintel (2010) [tmdbid-45745] - 1080p.mkv"), 4096);
		touch(join(sintel, "Sintel (2010) [tmdbid-45745] - 1080p.zh.ass"));
		// by name and year; the sample is not a film
		const opp = join(movies, "Oppenheimer (2023)");
		touch(join(opp, "Oppenheimer.2023.2160p.WEB-DL.mkv"), 4096);
		touch(join(opp, "Sample", "sample.mkv"), 64);
		// by its .nfo
		const sev = join(shows, "Severance");
		touch(join(sev, "Season 01", "Severance S01E01.mkv"), 4096);
		touch(join(sev, "Season 01", "Severance S01E02.mkv"), 4096);
		writeFileSync(join(sev, "tvshow.nfo"), `<?xml version="1.0"?>\n<tvshow><title>Severance</title><uniqueid type="tmdb" default="true">95396</uniqueid></tvshow>\n`);
		const before = snapshot(w.media);

		const scan = await w.run("library.register.scan", { notify: false });
		const row = (folder: string) => scan.rows.find((r: any) => r.folder === folder);
		assert.equal(scan.rows.length, 3);
		assert.deepEqual([row(sintel).title_id, row(sintel).how, row(sintel).confident], ["movie:45745", "tag", true]);
		assert.deepEqual([row(opp).title_id, row(opp).how, row(opp).confident], ["movie:872585", "name_year", true]);
		assert.deepEqual([row(sev).title_id, row(sev).how, row(sev).confident], ["tv:95396", "nfo", true]);
		assert.deepEqual(row(opp).files.map((f: any) => f.path), [join(opp, "Oppenheimer.2023.2160p.WEB-DL.mkv")], "the sample is left out");
		assert.equal(row(sintel).files[0].version, "1080p");
		assert.deepEqual(row(sev).files.map((f: any) => f.episodes), [[{ season: 1, episode: 1 }], [{ season: 1, episode: 2 }]]);
		assert.equal(fileCount(w.app), 0, "nothing recorded before approval");

		const applied = await w.run("library.register.apply", { all_confident: true });
		assert.deepEqual(applied.map((r: any) => r.status), ["applied", "applied", "applied"]);
		assert.deepEqual(snapshot(w.media), before, "no file or folder was created, moved, renamed or touched");

		const lib = libraryOverview(w.app);
		assert.deepEqual(lib.untracked_folders, []);
		assert.equal(lib.titles.length, 3);
		assert.equal(getTitle(w.app, "tv:95396")!.library_folder, sev);
		assert.equal(getTitle(w.app, "movie:45745")!.library_folder, sintel);
		const n = fileCount(w.app);
		assert.equal(n, 4, "the three films' and episodes' videos; the subtitle stays unrecorded");

		// Repeating: the same rows again, the records again, and a new scan change nothing.
		assert.deepEqual(await w.run("library.register.apply", { rows: [1, 2, 3] }), [], "applied rows are skipped");
		for (const r of scan.rows) registerFolder(w.app, r.title_id, r.folder, r.files);
		assert.equal(fileCount(w.app), n, "no duplicate records");
		assert.equal((w.app.db.prepare("SELECT COUNT(*) n FROM file_episodes").get() as { n: number }).n, 2);
		assert.equal((await w.run("library.register.scan", { notify: false })).rows.length, 0, "registered folders are tracked");
		assert.deepEqual(snapshot(w.media), before);

		// New filing for a registered show goes into its folder, under the folder's own name.
		const dl = join(w.downloads, "Severance.S01E03.1080p.WEB-DL");
		touch(join(dl, "Severance.S01E03.1080p.WEB-DL.mkv"), 4096);
		const { plan, problems } = autoPlan(w.app, getTitle(w.app, "tv:95396")!, dl);
		assert.deepEqual(problems, []);
		assert.equal(plan.items[0]!.dest, join(sev, "Season 01", "Severance (2022) S01E03.mkv"));
	} finally {
		await w.close();
	}
});

test("organise without a hash: the destination is the title's folder, so only the original folder stays untracked", async () => {
	const w = await world();
	try {
		// The library lives under the download folder, so a library folder can be filed from (the reported case).
		w.app.setConfig("downloads", w.media);
		const old = join(w.library, "Movies", "Sintel (2010)");
		touch(join(old, "Sintel.2010.1080p.BluRay.mkv"), 4096);
		await w.run("title.find", { id: "movie:45745" });
		assert.deepEqual(libraryOverview(w.app).untracked_folders, [old]);

		const out = await w.run("organise", { mode: "apply", title_id: "movie:45745", path: old });
		assert.ok(out.ok, JSON.stringify(out.results));
		assert.equal(out.folder_conflict, undefined);
		const filed = join(w.library, "Movies", "Sintel (2010) [tmdbid-45745]");
		assert.equal(getTitle(w.app, "movie:45745")!.library_folder, filed);
		assert.deepEqual(libraryOverview(w.app).untracked_folders, [old], "the new folder is tracked; only the original is not");

		// The original folder is now a duplicate: registering it is a conflict, and nothing is recorded.
		const scan = await w.run("library.register.scan", { notify: false });
		assert.equal(scan.rows.length, 1);
		assert.equal(scan.rows[0].title_id, "movie:45745");
		assert.match(scan.rows[0].conflict, /already recorded at .*\[tmdbid-45745\]/);
		assert.equal(scan.rows[0].confident, false);
		const files = fileCount(w.app);
		const applied = await w.run("library.register.apply", { rows: [1] });
		assert.equal(applied[0].status, "failed");
		assert.equal(fileCount(w.app), files);
		assert.equal(getTitle(w.app, "movie:45745")!.library_folder, filed);
	} finally {
		await w.close();
	}
});

test("conflicts are reported before any record changes: a title in another folder, the same title twice, a change after the scan", async () => {
	const w = await world();
	try {
		const movies = join(w.library, "Movies");
		// Oppenheimer is already recorded elsewhere.
		await w.run("title.find", { id: "movie:872585" });
		const elsewhere = join(movies, "Oppenheimer (2023) [tmdbid-872585]");
		w.app.db.prepare("UPDATE titles SET library_folder = ? WHERE id = ?").run(elsewhere, "movie:872585");
		touch(join(elsewhere, "Oppenheimer (2023) [tmdbid-872585].mkv"), 4096);
		touch(join(movies, "Oppenheimer (2023)", "Oppenheimer.2023.mkv"), 4096);
		// Sintel twice.
		touch(join(movies, "Sintel (2010)", "Sintel.2010.mkv"), 4096);
		touch(join(movies, "Sintel {tmdb-45745}", "Sintel.mkv"), 4096);
		// Severance, confident at the scan.
		const sev = join(w.library, "Shows", "Severance (2022) [imdbid-tt11280740]");
		touch(join(sev, "Season 01", "Severance S01E01.mkv"), 4096);

		const scan = await w.run("library.register.scan", { notify: false });
		const row = (name: string) => scan.rows.find((r: any) => r.name === name);
		assert.match(row("Oppenheimer (2023)").conflict, /already recorded at/);
		assert.match(row("Sintel (2010)").conflict, /same title/);
		assert.match(row("Sintel {tmdb-45745}").conflict, /same title/);
		assert.equal(row("Severance (2022) [imdbid-tt11280740]").title_id, "tv:95396");
		assert.ok(row("Severance (2022) [imdbid-tt11280740]").confident);
		assert.deepEqual(scan.rows.filter((r: any) => r.confident).map((r: any) => r.name), ["Severance (2022) [imdbid-tt11280740]"]);

		// After the scan, Severance gets a folder of its own: the approved row is refused, nothing written.
		const sevOld = join(w.library, "Shows", "Severance old");
		w.app.db.prepare("UPDATE titles SET library_folder = ? WHERE id = ?").run(sevOld, "tv:95396");
		const applied = await w.run("library.register.apply", { rows: scan.rows.map((r: any) => r.n) });
		assert.ok(applied.every((r: any) => r.status === "failed"), JSON.stringify(applied.map((r: any) => [r.name, r.status])));
		assert.equal(fileCount(w.app), 0);
		assert.equal(getTitle(w.app, "movie:872585")!.library_folder, elsewhere);

		// Filing by hand without a hash into another folder keeps the recorded one and says so.
		w.app.setConfig("downloads", w.media);
		const dest = join(w.library, "Shows", "Severance (2022) [tmdbid-95396]", "Season 01", "Severance (2022) S01E01.mkv");
		const items = [{ source: join(sev, "Season 01", "Severance S01E01.mkv"), dest, kind: "video", episodes: [{ season: 1, episode: 1 }] }];
		const out = await w.run("organise", { mode: "apply", title_id: "tv:95396", items });
		assert.ok(out.ok, JSON.stringify(out.results));
		assert.match(out.folder_conflict, /already recorded at .*Severance old/);
		assert.equal(getTitle(w.app, "tv:95396")!.library_folder, sevOld);
	} finally {
		await w.close();
	}
});

test("register: the media server's ids and paths identify a folder whose name says nothing", async () => {
	const w = await world();
	const jf = await startFakeJellyfin({ library: [{ type: "Movie", name: "Sintel", year: 2010, tmdb: 45745, path: "/jf/movies/my film/sintel_final.mkv" }] });
	const t = await startPlugins([join(PLUGINS, "jellyfin")], { app: w.app, settings: { jellyfin: { url: jf.url } }, secrets: { "plugins.jellyfin.api_key": jf.apiKey } });
	try {
		w.app.setConfig("path_maps.media_servers.jellyfin", [{ theirs: "/jf/movies", ours: join(w.library, "Movies") }]);
		const folder = join(w.library, "Movies", "my film");
		touch(join(folder, "sintel_final.mkv"), 4096);
		const scan = await w.run("library.register.scan", { notify: false });
		assert.deepEqual([scan.rows[0].title_id, scan.rows[0].how, scan.rows[0].confident], ["movie:45745", "media_server", true]);
		assert.equal(scan.note, undefined);
	} finally {
		await t.close();
		await jf.close();
		await w.close();
	}
});

test("register: with no confident row the Inbox plan offers only a review, not an approval of nothing (#25)", async () => {
	const w = await world();
	try {
		touch(join(w.library, "Movies", "zzqx nothing known", "zzqx.mkv"), 4096);
		const scan = await w.run("library.register.scan", {});
		assert.ok(scan.rows.length > 0 && scan.rows.every((r: any) => !r.confident));
		const plan = w.app.db.prepare("SELECT options_json FROM inbox WHERE json_extract(payload_json, '$.registerScan') = ?").get(scan.id) as { options_json: string };
		assert.deepEqual(JSON.parse(plan.options_json), ["Review in chat"]);
	} finally {
		await w.close();
	}
});
