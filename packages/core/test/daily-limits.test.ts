import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Reelix } from "../src/app.ts";
import { pluginModelState } from "../src/plugins.ts";
import { capText, overCap, recordSpend, upgradeDailyLimits } from "../src/spend.ts";

test("a daily cap of 0 is no cap; each positive cap is checked on its own (#23)", () => {
	assert.equal(overCap(1_000, 0), false, "0: unlimited");
	assert.equal(overCap(0, 0), false, "0 is not reached at the start of the day");
	assert.equal(overCap(0.99, 1), false);
	assert.equal(overCap(1, 1), true);

	const app = new Reelix(mkdtempSync(join(tmpdir(), "reelix-limits-")));
	try {
		assert.deepEqual([app.config.limits.background_daily_usd, app.config.limits.background_daily_tokens, app.config.limits.plugin_daily_usd, app.config.limits.suggestions_daily_usd], [0, 0, 0, 0], "unlimited by default");
		recordSpend(app, "plugin:p", { cost: { total: 3 }, totalTokens: 10 });
		assert.equal(pluginModelState(app, "p", { roles: [], unmetered: false }).reached, false, "a plugin with the default budget is not stopped");
		app.setConfig("limits.plugin_daily_usd", 2);
		assert.equal(pluginModelState(app, "p", { roles: [], unmetered: false }).reached, true, "a positive budget still stops it");
		app.setConfig("limits.background_daily_tokens", 5000);
		assert.equal(capText(app), "5,000 tokens", "only the caps that are set are named");
	} finally {
		app.close();
	}
});

test("upgrade: limits at the old defaults become unlimited, chosen ones stay, an owner's 0 is explained once (#23)", () => {
	const root = mkdtempSync(join(tmpdir(), "reelix-limits-old-"));
	// What an older version saved: every limit written out, two at the old defaults, one chosen, one set to 0.
	writeFileSync(join(root, "config.yaml"), "limits:\n  background_daily_usd: 1\n  background_daily_tokens: 5000000\n  plugin_daily_usd: 0.25\n  suggestions_daily_usd: 0\n");
	const app = new Reelix(root);
	try {
		upgradeDailyLimits(app, ["plugin model-translator"]);
		const l = app.config.limits;
		assert.deepEqual([l.background_daily_usd, l.background_daily_tokens, l.plugin_daily_usd, l.suggestions_daily_usd], [0, 5_000_000, 0, 0]);
		const notices = app.db.prepare("SELECT body FROM inbox WHERE kind = 'notice'").all() as { body: string }[];
		assert.equal(notices.length, 1);
		assert.match(notices[0]!.body, /suggestions_daily_usd, plugin model-translator/, "the owner's zeros are explained");
		assert.match(notices[0]!.body, /background_daily_usd \(1\), plugin_daily_usd \(0\.25\)/, "and the limits that changed are named, to set again");
		assert.doesNotMatch(notices[0]!.body, /background_daily_tokens/, "a limit the owner chose is neither changed nor named");

		app.setConfig("limits.background_daily_usd", 1);
		upgradeDailyLimits(app, []);
		assert.equal(app.config.limits.background_daily_usd, 1, "runs once: a later $1 is the owner's choice");
		assert.equal((app.db.prepare("SELECT COUNT(*) AS n FROM inbox").get() as { n: number }).n, 1);
	} finally {
		app.close();
	}

	// A saved file without limits in it has no zeros of the owner's: what is not written is not theirs.
	const bare = mkdtempSync(join(tmpdir(), "reelix-limits-bare-"));
	writeFileSync(join(bare, "config.yaml"), "language: en\n");
	const quiet = new Reelix(bare);
	try {
		upgradeDailyLimits(quiet, []);
		assert.equal((quiet.db.prepare("SELECT COUNT(*) AS n FROM inbox").get() as { n: number }).n, 0);
	} finally {
		quiet.close();
	}

	// A new data folder has nothing to carry over and nothing to explain.
	const fresh = new Reelix(mkdtempSync(join(tmpdir(), "reelix-limits-new-")));
	try {
		upgradeDailyLimits(fresh, []);
		assert.equal((fresh.db.prepare("SELECT COUNT(*) AS n FROM inbox").get() as { n: number }).n, 0);
	} finally {
		fresh.close();
	}
});
