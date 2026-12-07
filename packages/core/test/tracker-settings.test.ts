import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Reelix } from "../src/app.ts";
import { loadSecrets, recoverSettings, saveConfig, saveSecrets, saveSettingsAndSecrets } from "../src/config.ts";
import { listInbox } from "../src/inbox.ts";
import { tempApp } from "./helpers.ts";

const key = (n: number) => `plugins.sites.sites.${n}.password`;

test("hand edits cannot give a new address a saved login, on reload or startup", () => {
	const { app, root } = tempApp();
	try {
		app.setConfig("plugins.sites.sites", [{ url: "https://first.example" }, { url: "https://second.example" }]);
		app.setSecrets({ [key(0)]: "first-password", [key(1)]: "second-password" });
		saveConfig(app.paths, { ...app.config, plugins: { sites: { sites: [{ url: "https://first.example/" }, { url: "https://changed.example" }] } } });
		app.reload();
		assert.equal(app.secrets[key(0)], "first-password");
		assert.equal(app.secrets[key(1)], undefined);
		assert.match(listInbox(app)[0]?.title ?? "", /login must be entered again/i);
		app.applyPluginSettings("sites", { sites: [{ url: "https://kept.example" }] }, { [key(0)]: "first-password" });

		const restarted = new Reelix(app.paths.root);
		try {
			assert.equal(restarted.secrets[key(0)], "first-password");
			saveConfig(restarted.paths, { ...restarted.config, plugins: { sites: { sites: [{ url: "http://kept.example" }] } } });
		} finally {
			restarted.close();
		}
		const edited = new Reelix(app.paths.root);
		try {
			assert.equal(edited.secrets[key(0)], undefined);
			assert.equal(edited.getConfig("plugins.sites.sites.0.url"), "http://kept.example");
		} finally {
			edited.close();
		}
	} finally {
		app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("an unbound legacy tracker login is bound once and only dropped if its origin changes", () => {
	const { app, root } = tempApp();
	try {
		app.setConfig("plugins.sites.sites", [{ url: "https://tracker.example" }]);
		saveSecrets(app.paths, { [key(0)]: "legacy-password" });
		app.reload();
		assert.equal(app.secrets[key(0)], "legacy-password");
		assert.equal(loadSecrets(app.paths)[`tracker_origins.${key(0)}`], "https://tracker.example");
		assert.deepEqual(listInbox(app), []);
		saveConfig(app.paths, { ...app.config, plugins: { sites: { sites: [{ url: "https://replacement.example" }] } } });
		app.reload();
		assert.equal(app.secrets[key(0)], undefined);
		assert.match(listInbox(app)[0]?.title ?? "", /login must be entered again/i);
	} finally {
		app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("the recovery journal uses an exclusive private temp file and hides malformed content", () => {
	const { app, root } = tempApp();
	const temp = app.paths.settingsRecovery + ".tmp";
	try {
		const other = join(root, "untouched");
		writeFileSync(other, "untouched");
		symlinkSync(other, temp);
		assert.throws(() => saveSettingsAndSecrets(app.paths, app.config, {}), { code: "EEXIST" });
		assert.equal(readFileSync(other, "utf8"), "untouched");
		recoverSettings(app.paths);
		assert.equal(existsSync(temp), false);

		const blocked = app.paths.secrets + ".tmp";
		symlinkSync("/dev/null/invalid-path", blocked);
		assert.throws(() => saveSettingsAndSecrets(app.paths, app.config, {}));
		assert.equal(statSync(app.paths.settingsRecovery).mode & 0o777, 0o600);
		rmSync(blocked);
		for (const malformed of [
			'{"secrets":{"value":"password-that-must-not-appear"}',
			JSON.stringify({ config: {}, secrets: { "password-that-must-not-appear.__proto__": "private" } }),
		]) {
			writeFileSync(app.paths.settingsRecovery, malformed);
			assert.throws(() => recoverSettings(app.paths), (error) =>
				error instanceof Error && error.message === "The settings recovery file is invalid." && error.cause === undefined);
		}
	} finally {
		app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a failed recovery journal rename allows the next save without a restart", () => {
	const { app, root } = tempApp();
	try {
		mkdirSync(app.paths.settingsRecovery);
		assert.throws(() => saveSettingsAndSecrets(app.paths, app.config, {}), { code: "EISDIR" });
		rmSync(app.paths.settingsRecovery, { recursive: true });
		saveSettingsAndSecrets(app.paths, app.config, { "plugins.jackett.servers.0.api_key": "test-key" });
		assert.equal(loadSecrets(app.paths)["plugins.jackett.servers.0.api_key"], "test-key");
	} finally {
		app.close();
		rmSync(root, { recursive: true, force: true });
	}
});
