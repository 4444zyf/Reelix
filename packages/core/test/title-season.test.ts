import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchTitle } from "../src/titles.ts";
import { titleSeason } from "../src/seasons.ts";
import { startFakeTmdb } from "./fakes/tmdb.ts";
import { tempApp } from "./helpers.ts";

test("title.season: episodes from TMDB, cached in the database, the last copy when TMDB is gone (docs/title-page.md)", async () => {
	const { app } = tempApp();
	const tmdb = await startFakeTmdb();
	app.setConfig("tmdb.base_url", tmdb.url);
	app.setSecret("tmdb.api_key", tmdb.apiKey);
	try {
		const t = await fetchTitle(app, "tv", 95396);
		assert.ok(t.seasons.find((s) => s.season_number === 2)?.name, "the title keeps each season's name");

		const s = await titleSeason(app, t, 2);
		assert.equal(s.season, 2);
		assert.equal(s.episodes.length, 10);
		assert.deepEqual(Object.keys(s.episodes[0]!).sort(), ["air_date", "episode", "name", "overview", "runtime", "still_path"]);
		assert.match(s.episodes[0]!.overview ?? "", /episode 1/);

		const asked = () => tmdb.requests.filter((r) => r.startsWith("/tv/95396/season/2")).length;
		await titleSeason(app, t, 2);
		assert.equal(asked(), 1, "a fresh copy is not asked for again");

		// A copy past its time is asked for again; when TMDB cannot answer, the old copy stands in.
		app.db.prepare("UPDATE tmdb_seasons SET fetched_at = '2000-01-01T00:00:00.000Z'").run();
		await tmdb.close();
		const stale = await titleSeason(app, t, 2);
		assert.equal(stale.episodes.length, 10);

		await assert.rejects(titleSeason(app, t, 7), "a season never fetched has no copy to fall back on");
		await assert.rejects(titleSeason(app, { ...t, tmdb_id: null }, 1), /not linked to TMDB/);
	} finally {
		app.close();
		await tmdb.close().catch(() => {});
	}
});

test("title.season: an answer without episodes never replaces the kept copy, and a broken kept copy is not used", async () => {
	const { app } = tempApp();
	const tmdb = await startFakeTmdb();
	app.setConfig("tmdb.base_url", tmdb.url);
	app.setSecret("tmdb.api_key", tmdb.apiKey);
	try {
		const t = await fetchTitle(app, "tv", 95396);
		await titleSeason(app, t, 1);
		const tm = app.tmdb() as unknown as { season: (id: number, s: number) => Promise<unknown> };
		const real = tm.season.bind(tm);
		tm.season = async () => ({ success: false, status_message: "odd" });
		app.db.prepare("UPDATE tmdb_seasons SET fetched_at = '2000-01-01T00:00:00.000Z'").run();
		assert.equal((await titleSeason(app, t, 1)).episodes.length, 9, "the old copy stands in");
		assert.equal((JSON.parse((app.db.prepare("SELECT json FROM tmdb_seasons").get() as { json: string }).json) as { episodes: unknown[] }).episodes.length, 9, "and is still the one kept");

		app.db.prepare("UPDATE tmdb_seasons SET json = '{}'").run();
		tm.season = real;
		assert.equal((await titleSeason(app, t, 1)).episodes.length, 9, "a broken kept copy is a miss: TMDB is asked again");
	} finally {
		app.close();
		await tmdb.close();
	}
});
