import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fetchTitle, kvGet, kvSet } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { startFakeTmdb } from "../../../packages/core/test/fakes/tmdb.ts";
import { insertTitle, tempApp } from "../../../packages/core/test/helpers.ts";

const PLUGIN = join(import.meta.dirname, "..");

const until = async (what: string, ok: () => boolean) => {
	for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
	assert.ok(ok(), `timed out waiting for ${what}`);
};

test("metadata-refresh does not persist locale when the TMDB key is missing", async () => {
	const w = tempApp();
	w.app.setConfig("language", "zh");
	const t = await startPlugins([PLUGIN], { app: w.app });
	try {
		assert.equal(kvGet(w.app.db, "plugin:metadata-refresh:locale"), undefined, "missing key with no titles");
		insertTitle(w.app, { id: "movie:1", kind: "movie", tmdb_id: 1, name: "One" });
		w.app.setConfig("language", "ru");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(kvGet(w.app.db, "plugin:metadata-refresh:locale"), undefined, "missing key with titles");
	} finally {
		await t.close();
		w.app.close();
	}
});

test("metadata-refresh keeps partial progress without committing locale on failures, and commits only on clean success", async () => {
	const w = tempApp();
	const tmdb = await startFakeTmdb();
	w.app.setConfig("tmdb.base_url", tmdb.url);
	w.app.setSecret("tmdb.api_key", tmdb.apiKey);
	w.app.setConfig("language", "en");
	await fetchTitle(w.app, "movie", 45745);
	insertTitle(w.app, { id: "movie:999999", kind: "movie", tmdb_id: 999999, name: "Gone" });
	kvSet(w.app.db, "plugin:metadata-refresh:locale", '"en-US"');

	const t = await startPlugins([PLUGIN], { app: w.app });
	const runs = () => w.app.db.prepare("SELECT id, state, summary FROM job_runs WHERE kind = 'metadata-refresh.refresh' ORDER BY rowid").all() as { id: string; state: string; summary: string }[];
	try {
		// Partial failure: movie:45745 updates, movie:999999 fails -> locale stays uncommitted.
		w.app.setConfig("language", "zh");
		await until("partial refresh job", () => runs().length === 1);
		await t.jobs.tick();
		await until("partial refresh job done", () => runs()[0]!.state === "succeeded");
		assert.equal((w.app.db.prepare("SELECT name FROM titles WHERE id = 'movie:45745'").get() as { name: string }).name, "辛特尔");
		assert.equal(kvGet(w.app.db, "plugin:metadata-refresh:locale"), '"en-US"', "locale not persisted when any title failed");

		// Total failure: only the broken title remains -> job fails and locale stays uncommitted.
		w.app.db.prepare("DELETE FROM titles WHERE id = 'movie:45745'").run();
		w.app.setConfig("language", "fr");
		await until("total failure job", () => runs().length === 2);
		await t.jobs.tick();
		await until("total failure job done", () => runs()[1]!.state === "failed");
		assert.equal(kvGet(w.app.db, "plugin:metadata-refresh:locale"), '"en-US"', "locale not persisted on total failure");

		// Clean success: remove the broken title, add a valid one, switch to a new locale -> locale commits.
		w.app.db.prepare("DELETE FROM titles WHERE id = 'movie:999999'").run();
		await fetchTitle(w.app, "movie", 45745);
		w.app.setConfig("language", "ru");
		await until("clean refresh job", () => runs().length === 3);
		await t.jobs.tick();
		await until("clean refresh job done", () => runs()[2]!.state === "succeeded");
		assert.equal(kvGet(w.app.db, "plugin:metadata-refresh:locale"), '"ru-RU"');
	} finally {
		await t.close();
		await tmdb.close();
		w.app.close();
	}
});
