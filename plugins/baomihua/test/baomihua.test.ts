import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkPluginFolder, startPlugins } from "@reelix/plugin-testing";
import { forgetPlayIndex, playTarget, runOperation } from "@reelix/core";
import { startFakeJellyfin } from "../../jellyfin/test/fake-jellyfin.ts";
import { startFakeTmdb } from "../../../packages/core/test/fakes/tmdb.ts";
import { tempApp } from "../../../packages/core/test/helpers.ts";
import { buildPlayArgs, isSafeToken, parseSearchOutput, parseSourcesOutput, posixQuote, validateCliPath, validateSshTarget } from "../src/bmh.ts";

const PLUGIN_DIR = resolve(import.meta.dirname, "..");
const JELLYFIN_DIR = resolve(import.meta.dirname, "../../jellyfin");

function makeFakeBmh(dir: string) {
	const logPath = join(dir, "bmh.jsonl");
	const scriptPath = join(dir, "fake-bmh");
	const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");
if (process.env.FAKE_BMH_FAIL === "1") {
	process.stderr.write("CLI disabled in settings\\n");
	process.exit(2);
}
if (args[0] === "list-filter-sources") {
	process.stdout.write(JSON.stringify([{ credentials_id: "src-jf-1", name: "Home Jellyfin", type: "jellyfin" }]) + "\\n");
} else if (args[0] === "search") {
	process.stdout.write(JSON.stringify({ items: [{ id: "item-1", title: args[2] ?? "" }] }) + "\\n");
} else if (args[0] === "play") {
	process.stdout.write("ok\\n");
} else {
	process.stderr.write("unknown command\\n");
	process.exit(1);
}
`;
	writeFileSync(scriptPath, script, "utf8");
	chmodSync(scriptPath, 0o755);
	const calls = () => {
		try {
			return readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l) as string[]);
		} catch {
			return [];
		}
	};
	return { scriptPath, logPath, calls };
}

test("baomihua helpers: argument building, SSH validation, quoting and output parsing", () => {
	assert.equal(validateCliPath(""), "CLI path is required.");
	assert.equal(validateCliPath("/usr/bin/bmh\nwhoami"), "CLI path must not contain control characters.");
	assert.equal(validateCliPath("/Applications/网易爆米花.app/Contents/MacOS/bmh"), undefined);

	assert.equal(validateSshTarget(""), undefined);
	assert.equal(validateSshTarget("yfz@mac.local"), undefined);
	assert.equal(validateSshTarget("my-mac"), undefined);
	assert.ok(validateSshTarget("-oProxyCommand=id"));
	assert.ok(validateSshTarget("user@host; rm -rf /"));
	assert.ok(validateSshTarget("user host"));

	assert.equal(isSafeToken("--bad"), false);
	assert.equal(isSafeToken("has space"), false);
	assert.equal(isSafeToken("src-1"), true);
	assert.equal(posixQuote("/tmp/it's here"), "'/tmp/it'\\''s here'");

	assert.deepEqual(buildPlayArgs({ ids: { tmdb: 45745 }, kind: "movie", series: false }), ["play", "--tmdb-id", "45745", "--media-type", "2"]);
	assert.deepEqual(buildPlayArgs({ ids: { tmdb: 95396 }, kind: "show", series: true, season: 1, episode: 2 }), ["play", "--tmdb-id", "95396", "--media-type", "3", "--season", "1", "--episode", "2"]);
	assert.deepEqual(
		buildPlayArgs(
			{ ids: { tmdb: 95396 }, kind: "show", series: true, season: 1, episode: 2, server: { serverId: "s", userId: "u", itemId: "ep2", showItemId: "show95396" } },
			{ credentialsId: "cred-jf" },
		),
		["play", "--credentials-id", "cred-jf", "--item-id", "show95396", "--media-type", "3", "--season", "1", "--episode", "2"],
	);
	assert.deepEqual(
		buildPlayArgs(
			{ ids: { tmdb: 45745 }, kind: "movie", series: false, server: { serverId: "s", userId: "u", itemId: "m45745" } },
			{ credentialsId: "--bad" },
		),
		["play", "--tmdb-id", "45745", "--media-type", "2"],
		"unsafe credentials_id falls back to TMDB",
	);
	assert.equal(buildPlayArgs({ ids: {}, kind: "movie", series: false }), null);

	assert.deepEqual(parseSourcesOutput(JSON.stringify([{ credentials_id: "c1", name: "NAS", type: "jellyfin" }])).sources, [{ id: "c1", name: "NAS", type: "jellyfin" }]);
	assert.deepEqual(parseSourcesOutput("plain text").sources, []);
	assert.equal(parseSearchOutput(JSON.stringify({ data: { items: [{ id: 1 }] } })).results.length, 1);
});

test("baomihua plugin passes checkPluginFolder with zero errors or warnings", async () => {
	const r = await checkPluginFolder(PLUGIN_DIR);
	assert.deepEqual([r.errors, r.warnings], [[], []]);
});

test("baomihua plugin: check, sources, search, playTarget action entry, and title.play_on (TMDB and credentials_id)", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "reelix-bmh-"));
	const fake = makeFakeBmh(tmp);
	const tmdb = await startFakeTmdb();
	const jf = await startFakeJellyfin({
		apiKey: "jf-secret-key",
		users: [{ name: "owner", admin: true }],
		library: [
			{ type: "Movie", name: "Sintel", year: 2010, tmdb: 45745 },
			{ type: "Series", name: "Severance", year: 2022, tmdb: 95396, episodes: [[1, 1], [1, 2]] },
		],
		next: [{ user: "owner", tmdb: 95396, season: 1, episode: 2 }],
	});
	const { app } = tempApp();
	app.setConfig("tmdb.base_url", tmdb.url);
	app.setSecret("tmdb.api_key", tmdb.apiKey);
	app.setConfig("language", "en");
	app.setSecret("plugins.jellyfin.api_key", jf.apiKey);
	let t = await startPlugins([PLUGIN_DIR, JELLYFIN_DIR], { app, settings: { baomihua: { cli_path: fake.scriptPath } } });
	try {
		forgetPlayIndex();
		await t.manager.configure("jellyfin", { url: jf.url, public_url: "https://jf.example.com" });

		// Health check passes with fake bmh
		const okCheck = (await runOperation(app, "plugin.check", { plugin: "baomihua" }, { actor: "owner:web" })).output as any[];
		assert.equal(okCheck[0].state, "passed");

		// Sources & search operations
		const sources = (await runOperation(app, "baomihua.sources", {}, { actor: "owner:web" })).output as any;
		assert.deepEqual(sources.sources, [{ id: "src-jf-1", name: "Home Jellyfin", type: "jellyfin" }]);
		const search = (await runOperation(app, "baomihua.search", { keyword: "Sintel" }, { actor: "owner:web" })).output as any;
		assert.equal(search.results.length, 1);

		// Populate library titles
		const movieRow = app.db.prepare("INSERT OR IGNORE INTO titles (id, kind, tmdb_id, media_class, name, original_name, folder_name, year, library_folder, updated_at) VALUES ('movie:45745', 'movie', 45745, 'movie', 'Sintel', 'Sintel', 'Sintel', 2010, '/l/Sintel', datetime('now'))");
		movieRow.run();
		app.db.prepare("INSERT OR IGNORE INTO titles (id, kind, tmdb_id, media_class, name, original_name, folder_name, year, library_folder, updated_at) VALUES ('tv:95396', 'tv', 95396, 'show', 'Severance', 'Severance', 'Severance', 2022, '/l/Severance', datetime('now'))").run();
		for (const ep of [1, 2]) {
			const f = app.db.prepare("INSERT INTO files (title_id, dest, kind, created_at) VALUES ('tv:95396', ?, 'video', 'now')").run(`/l/Severance/${ep}.mkv`);
			app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, 1, ?)").run(f.lastInsertRowid, ep);
		}

		const target = await playTarget(app, "movie:45745");
		assert.deepEqual(
			target.links.find((l) => l.app === "baomihua"),
			{ app: "baomihua", label: "NetEase Popcorn (baomihua)", url: "", autoplay: true, mode: "action" },
		);

		// TMDB playback mode
		const playMovie = (await runOperation(app, "title.play_on", { id: "movie:45745", app: "baomihua" }, { actor: "owner:web" })).output as any;
		assert.equal(playMovie.ok, true);
		assert.deepEqual(fake.calls().at(-1), ["play", "--tmdb-id", "45745", "--media-type", "2"]);

		const playEp = (await runOperation(app, "title.play_on", { id: "tv:95396", app: "baomihua", season: 1, episode: 2 }, { actor: "owner:web" })).output as any;
		assert.equal(playEp.season, 1);
		assert.equal(playEp.episode, 2);
		assert.deepEqual(fake.calls().at(-1), ["play", "--tmdb-id", "95396", "--media-type", "3", "--season", "1", "--episode", "2"]);

		// Switch to credentials_id mode (must use show item ID for TV)
		await t.manager.configure("baomihua", { cli_path: fake.scriptPath, credentials_id: "src-jf-1" });
		await runOperation(app, "title.play_on", { id: "movie:45745", app: "baomihua" }, { actor: "owner:web" });
		assert.deepEqual(fake.calls().at(-1), ["play", "--credentials-id", "src-jf-1", "--item-id", "m45745", "--media-type", "2"]);
		await runOperation(app, "title.play_on", { id: "tv:95396", app: "baomihua", season: 1, episode: 2 }, { actor: "owner:web" });
		assert.deepEqual(fake.calls().at(-1), ["play", "--credentials-id", "src-jf-1", "--item-id", "s95396", "--media-type", "3", "--season", "1", "--episode", "2"]);

		// Failure surfaces cleanly
		process.env.FAKE_BMH_FAIL = "1";
		try {
			const badCheck = (await runOperation(app, "plugin.check", { plugin: "baomihua" }, { actor: "owner:web" })).output as any[];
			assert.equal(badCheck[0].state, "failed");
			await assert.rejects(runOperation(app, "title.play_on", { id: "movie:45745", app: "baomihua" }, { actor: "owner:web" }), /CLI disabled in settings/);
		} finally {
			delete process.env.FAKE_BMH_FAIL;
		}

		// Missing executable fails check cleanly
		await t.manager.configure("baomihua", { cli_path: join(tmp, "does-not-exist-bmh") });
		const missingCheck = (await runOperation(app, "plugin.check", { plugin: "baomihua" }, { actor: "owner:web" })).output as any[];
		assert.equal(missingCheck[0].state, "failed");
	} finally {
		await t.close();
		app.close();
		await tmdb.close();
		await jf.close();
		rmSync(tmp, { recursive: true, force: true });
	}
});
