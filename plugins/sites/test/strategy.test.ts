import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { json, kvGet, kvSet, listInbox, runOperation, strategyStatus } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { makeSessionCookie } from "@reelix/server/auth.ts";
import { webApp } from "@reelix/server/http.ts";
import { findChromium } from "../../browser/src/chromium.ts";
import { startFakeQb } from "../../qbittorrent/test/fake-qbittorrent.ts";
import { tempApp } from "../../../packages/core/test/helpers.ts";
import { parseStats } from "../src/stats.ts";
import { type StrategyState, VERIFIED_SITES, sizeUpTo, cardProblem, goalReached, parseCard, parseDetails, parsePicks, parseSeedHours, siteTime, tripOf } from "../src/strategy.ts";
import { type FakeStrategy, fakeNexusPHP } from "./fake-sites.ts";

const SITES = new URL("..", import.meta.url).pathname;
const BROWSER = new URL("../../browser", import.meta.url).pathname;
const QB = new URL("../../qbittorrent", import.meta.url).pathname;
const chromium = findChromium();
const noChromium = !chromium && "no Chromium on this machine";
const GB = 1024 ** 3;
const HOUR = 3_600_000;
const WAIT = { waitMs: 120_000 };
/** A time as the site writes it, without a zone: read as UTC+14, the earliest it can be. */
const siteClock = (msFromNow: number) => new Date(Date.now() + msFromNow + 14 * HOUR).toISOString().slice(0, 19).replace("T", " ");

/**
 * The plugin as Reelix ships it, in a folder of its own with one difference: its entry constructs it with the fake site
 * on the verified list. That is the only way onto the list: it is an argument of `sitesPlugin`, given in code where the
 * plugin is constructed, and the shipped entry gives the fixed list.
 */
function sitesWith(origin: string): string {
	const dir = mkdtempSync(join(tmpdir(), "reelix-sites-"));
	for (const part of ["package.json", "settings.schema.json", "locales", "screen"]) cpSync(join(SITES, part), join(dir, part), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(SITES, "package.json"), "utf8")), reelix: { ...JSON.parse(readFileSync(join(SITES, "package.json"), "utf8")).reelix, entry: "./index.ts" } }));
	writeFileSync(join(dir, "index.ts"), `import { sitesPlugin } from ${JSON.stringify(join(SITES, "src/plugin.ts"))};\nexport default sitesPlugin(new Map([[${JSON.stringify(origin)}, "nexusphp"]]));\n`);
	return dir;
}

// ---------------------------------------------------------------- reading, without a browser

test("a site's time without a zone is read as the earliest instant it can be; with one, as written", () => {
	assert.equal(siteTime("2026-12-10 12:00:00"), Date.parse("2026-12-10T12:00:00+14:00"));
	assert.equal(siteTime("2026-12-10 12:00"), Date.parse("2026-12-10T12:00:00+14:00"));
	assert.equal(siteTime("2026-12-10T12:00:00+08:00"), Date.parse("2026-12-10T04:00:00Z"));
	assert.equal(siteTime("2天3时"), undefined);
	assert.equal(siteTime(undefined), undefined);
});

test("a torrent's page: free only with a zero download factor and an end read with certainty", () => {
	const page = (marks: string, promo = "剩余时间：2天", titles = ["2026-12-20 12:00:00"], hnr = "") => parseDetails({ text: "大小：1.50 GB 做种者: 12 下载者: 30 H&R: 0", marks, promo, titles, hnr });
	const free = page("pro_free Free");
	assert.equal(free.free, true);
	assert.equal(free.until, new Date(Date.parse("2026-12-20T12:00:00+14:00")).toISOString());
	assert.equal(free.size, Math.ceil(1.505 * GB), "the most \"1.50 GB\" can be");
	assert.deepEqual([free.seeders, free.leechers, free.hnr], [12, 30, false], "the user bar's H&R figure is not the torrent's mark");
	assert.equal(page("pro_twoupfree 2X Free").free, true);
	assert.equal(page("pro_50pctdown 50%").free, false, "50% is not free");
	assert.equal(page("pro_30pctdown 30%").free, false);
	assert.equal(page("pro_twoup 2X").free, false, "2× upload alone is not free");
	assert.equal(page("pro_free free pro_50pctdown").free, false, "a page that says both is not read with certainty");
	assert.equal(page("pro_free Free", "免费", []).until, undefined, "an untimed promotion has no end");
	assert.equal(page("pro_free Free", undefined, undefined, "hitandrun H&R").hnr, true, "an H&R mark anywhere on the page counts");
	assert.equal(page("", "Free.Film.2024 全站免费", ["2099-01-01 00:00:00"]).free, false, "a name or a sentence that says free is no promotion mark");
	assert.deepEqual([...VERIFIED_SITES.keys()], ["https://pt.btschool.club"], "the shipped list: nothing a setting or the environment adds to");
});

test("the site's seeding record, the rule card, the model's picks", () => {
	assert.equal(sizeUpTo("1.00 GB"), Math.ceil(1.005 * GB));
	assert.equal(sizeUpTo("700 MB"), Math.ceil(700.5 * 1024 ** 2));
	assert.equal(parseSeedHours("3天04:30:00"), 76.5);
	assert.equal(parseSeedHours("52:15:00"), 52.25);
	assert.equal(parseSeedHours("2d 1:00:00"), 49);
	assert.equal(parseSeedHours("12.5 h"), 12.5);
	assert.equal(parseSeedHours("1.00 GB"), undefined);

	const card = parseCard('Here: {"min_seed_hours": 72, "within_days": 14, "applies": "all", "fits": true, "automation": "not_stated", "note": "", "quotes": {"min_seed_hours": "种子完成后须做种 72 小时", "evil": "x"}}');
	assert.deepEqual(card, { min_seed_hours: 72, within_days: 14, applies: "all", fits: true, automation: "not_stated", note: "", quotes: { min_seed_hours: "种子完成后须做种 72 小时" } });
	assert.equal(parseCard('{"min_seed_hours": 72, "fits": true}')!.fits, false, "fits needs both numbers");
	assert.equal(parseCard('{"automation": "maybe"}')!.automation, "not_stated");
	assert.equal(parseCard("no card"), undefined);

	const picks = parsePicks('{"picks": [{"id": "201", "why": "Many leechers."}, {"id": "999", "why": "not offered"}, {"id": "201", "why": "twice"}, {"id": "204"}], "gain_gb": {"low": 2, "high": 6}}', new Set(["201", "204"]));
	assert.deepEqual(picks.picks, [{ id: "201", why: "Many leechers." }], "only offered ids, once, with a reason");
	assert.deepEqual(picks.gain, { low: 2 * GB, high: 6 * GB });
	assert.equal(parsePicks('{"picks": [], "gain_gb": {"low": 5, "high": 1}}', new Set()).gain, undefined);
});

test("the goal, the tripwire and the card's state", () => {
	assert.equal(goalReached({ kind: "ratio", target: 1.5, set_at: "" }, { ratio: 1.5 }), true);
	assert.equal(goalReached({ kind: "ratio", target: 1.5, set_at: "" }, { ratio: 1.49 }), false);
	assert.equal(goalReached({ kind: "upload", target: 10, from: 100 * GB, set_at: "" }, { uploaded: 110 * GB }), true);
	assert.equal(goalReached({ kind: "upload", target: 10, from: 100 * GB, set_at: "" }, { uploaded: 109 * GB }), false);
	const base = { downloaded: 500 * GB, hnr: 0, at: "" };
	assert.deepEqual(tripOf(base, { downloaded: 500 * GB + 1, hnr: 0 }), { kind: "downloaded", before: 500 * GB, after: 500 * GB + 1 }, "any growth");
	assert.equal(tripOf(base, { downloaded: 500 * GB, hnr: 0 }), undefined);
	assert.deepEqual(tripOf(base, { downloaded: 500 * GB, hnr: 1 }), { kind: "hnr", before: 0, after: 1 });
	assert.deepEqual(tripOf(base, { warned: true }), { kind: "warned" });
	const now = Date.now();
	const card = { min_seed_hours: 72, within_days: 14, applies: "all" as const, fits: true, automation: "not_stated" as const, note: "", quotes: {}, version: 1, confirmed_at: new Date(now).toISOString() };
	assert.equal(cardProblem({}, now), "no_card");
	assert.equal(cardProblem({ card }, now), undefined);
	assert.equal(cardProblem({ card: { ...card, fits: false } }, now), "not_fits");
	assert.equal(cardProblem({ card: { ...card, automation: "forbidden" } }, now), "forbidden");
	assert.equal(cardProblem({ card, stale: true }, now), "stale");
	assert.equal(cardProblem({ card: { ...card, confirmed_at: new Date(now - 91 * 24 * HOUR).toISOString() } }, now), "old");
	assert.equal(parseStats("当前活动： 15 1").downloading, 1, "the site's own count of downloads");
});

// ---------------------------------------------------------------- the whole way, against the fake site and the fake qBittorrent

test("a verified site, through the web app's own routes: goal, rule card, the owner's switch, a plan, its approval, every check again before the start, one torrent started in its folder, and the tripwire", { skip: noChromium }, async () => {
	const strategy: FakeStrategy = {
		torrents: {
			"201": { name: "Free.Film.2024.1080p", gb: 1, promo: "free", until: siteClock(72 * HOUR), seeders: 3, leechers: 40 },
			"202": { name: "Half.Film.2024.1080p", gb: 1, promo: "half", until: siteClock(72 * HOUR), seeders: 3, leechers: 40 },
			"203": { name: "Untimed.Film.2024.1080p", gb: 1, promo: "free", seeders: 2, leechers: 50 },
			"204": { name: "Hnr.Film.2024.1080p", gb: 2, promo: "twoupfree", until: siteClock(48 * HOUR), hnr: true, seeders: 1, leechers: 20 },
			// Free in the list, a regular torrent on its own page: only the page-wide legend there speaks of free, with a time.
			"205": { name: "Regular.Film.2024.1080p", gb: 1, promo: "none", listPromo: "free", seeders: 1, leechers: 90 },
		},
		rules: "种子完成后须在 14 天内做种至少 72 小时。未完成的下载不计。",
		account: { downloaded: 500 * GB, downloading: 0, hnr: 0 },
		seeding: {},
		hits: [],
	};
	const site = await fakeNexusPHP({ username: "me", password: "hunter2", strategy });
	const w = tempApp();
	const folder = join(w.media, "strategy");
	const qb = await startFakeQb({ downloadsDir: w.downloads, password: "pw" });
	w.app.setConfig("media_root", w.media);
	w.app.setConfig("path_maps", { downloaders: { qbittorrent: [{ theirs: "/downloads", ours: w.downloads }, { theirs: "/strategy", ours: folder }] }, media_servers: {} });
	w.app.setConfig("strategy", { folder, budget_gb: 5, keep_free_gb: 0.001, max_torrents: 3, upload_kib: 64 });
	const plugin = sitesWith(site.url);
	const t = await startPlugins([BROWSER, plugin, QB], {
		app: w.app,
		builtIn: [plugin],
		browser: { chromium, headed: false, cdp: "" }, settings: { sites: { sites: [{ url: site.url, engine: "auto", visit: true, checkin: false, inactive_days: 0 }] }, qbittorrent: { url: qb.url } },
		secrets: { "plugins.sites.sites.0.username": "me", "plugins.sites.sites.0.password": "hunter2", "plugins.qbittorrent.password": "pw" },
		model: [
			{ user: "Rules and FAQ", text: '{"min_seed_hours": 72, "within_days": 14, "applies": "all", "fits": true, "automation": "not_stated", "note": "", "quotes": {"min_seed_hours": "种子完成后须在 14 天内做种至少 72 小时。"}}' },
			{ user: "Candidates", text: '{"picks": [{"id": "201", "why": "Forty leechers, three seeders."}, {"id": "203", "why": "Fifty leechers."}, {"id": "204", "why": "Few seeders."}, {"id": "205", "why": "Ninety leechers."}], "gain_gb": {"low": 1, "high": 4}}' },
		],
	});
	const host = new URL(site.url).host;
	const agent = { actor: "agent:t1" };
	const status = () => strategyStatus(w.app);
	// The web app's own routes, signed in as the owner: what Settings → Services → Improving accounts posts to, and what
	// the plugin's page posts to.
	w.app.setSecret("web.password_hash", "x");
	const cookie = makeSessionCookie(w.app, false).split(";")[0]!;
	const api = webApp({ app: w.app, host: {} as never, jobs: {} as never, routes: t.manager.routes });
	const post = async (path: string, body: unknown) => {
		const r = await api.request(`http://reelix.local${path}`, { method: "POST", body: JSON.stringify(body), headers: { host: "reelix.local", origin: "http://reelix.local", cookie, "content-type": "application/json" } });
		return { status: r.status, body: (await r.json()) as { output?: any; error?: string; code?: string } };
	};
	const owner = (operation: string, input: unknown) => post(`/api/op/${operation}`, input);
	const page = (operation: string, input: unknown) => post("/api/plugin-screens/sites/run", { operation, input });
	const done = async (r: ReturnType<typeof owner>) => {
		const x = await r;
		assert.equal(x.status, 200, x.body.error);
		return x.body.output;
	};
	const card = { site: host, min_seed_hours: 72, within_days: 14, applies: "all", fits: true, automation: "not_stated" };
	const state = () => json<StrategyState>(kvGet(w.app.db, `plugin:sites:strategy:${site.url}`), {});
	const setState = (change: Partial<StrategyState>) => kvSet(w.app.db, `plugin:sites:strategy:${site.url}`, JSON.stringify({ ...state(), ...change }));
	try {
		assert.equal(t.info("sites").state, "active", t.info("sites").error);
		const visit = await t.runJob("sites.visit", { origin: site.url }, WAIT);
		assert.equal(visit.state, "succeeded", visit.summary ?? "");

		// The plugin's page runs as the plugin: it cannot set a goal, confirm a card or switch the strategy on.
		for (const [operation, input] of [["goal", { site: host, kind: "ratio", target: 3 }], ["rules_confirm", card], ["strategy", { site: host, on: true }]] as const) {
			const r = await page(operation, input);
			assert.equal(r.body.code, "owner_only", `${operation} from the page`);
		}
		assert.equal(state().goal, undefined);

		// The owner's controls, in the web app: the goal, the card, the switch.
		await done(owner("sites.goal", { site: host, kind: "ratio", target: 3 }));
		assert.equal(state().goal?.target, 3);
		assert.match((await owner("sites.strategy", { site: host, on: true })).body.error ?? "", /rule card is not confirmed|Confirm the rule card/);
		// The assistant may set a goal and draft the card; it cannot confirm it or switch the site on.
		await runOperation(w.app, "sites.goal", { site: host, kind: "ratio", target: 3 }, agent);
		await assert.rejects(runOperation(w.app, "sites.strategy", { site: host, on: true }, agent), /owner only/);
		await done(owner("sites.rules_draft", { site: host }));
		await assert.rejects(runOperation(w.app, "sites.rules_confirm", card, agent), /owner only/);
		await done(owner("sites.rules_confirm", card));
		assert.equal(state().draft, undefined, "the draft is used up by the confirmation");
		await done(owner("sites.strategy", { site: host, on: true }));
		assert.equal(status().sites[0]!.enabled, true);

		// A plan: free and timed only, each pick read again on its own page, and only that torrent's own promotion counts.
		const planned = await t.runJob("sites.strategy", { origin: site.url, plan: true }, WAIT);
		assert.match(planned.summary ?? "", /a plan of 2 torrents/, planned.summary ?? "");
		const plan = status().plans.find((p) => p.kind === "seed")!;
		assert.deepEqual(plan.steps.map((s) => s.torrent_id), ["201", "204"], "the half-price one never offered; the untimed one and the regular one under a page-wide free legend dropped at their pages");
		assert.ok(strategy.hits.includes("/details.php?id=205"), "its page was read");
		assert.equal(plan.steps[1]!.hnr, true);
		assert.ok(strategy.hits.some((h) => h.startsWith("/torrents.php?spstate=2")));
		assert.ok(listInbox(w.app).some((i) => i.payload?.strategyPlan === plan.id));
		assert.equal((await page("stop", { pause_seeding: true })).status, 200);
		assert.equal(status().stopped?.why !== undefined, true, "the page's Stop works");
		await done(owner("strategy.resume", {}));
		// The stop withdrew the plan; the owner asks for another (the day's limit lifted for the test).
		w.app.db.prepare("UPDATE strategy_plans SET created_at = '2000-01-01T00:00:00.000Z'").run();
		await t.runJob("sites.strategy", { origin: site.url, plan: true }, WAIT);
		const second = status().plans.find((p) => p.kind === "seed" && p.state === "open")!;
		await done(owner("strategy.decide", { id: second.id, approve: true, steps: [1, 2] }));

		// Before an approved step is used, everything it was planned under is checked again. The account downloading
		// something else: the step waits.
		strategy.account.downloading = 1;
		const waited = await t.runJob("sites.strategy", { origin: site.url }, WAIT);
		assert.match(waited.summary ?? "", /account downloading something/, waited.summary ?? "");
		assert.equal(qb.torrents.size, 0);
		assert.equal(status().plans.find((p) => p.id === second.id)!.steps[0]!.state, "approved", "it keeps its approval");
		strategy.account.downloading = 0;
		// The card made stale by a redraft that differs: the step is refused and used up.
		setState({ stale: true });
		const stale = await t.runJob("sites.strategy", { origin: site.url }, WAIT);
		assert.match(stale.summary ?? "", /rule card changed/, stale.summary ?? "");
		assert.equal(qb.torrents.size, 0);
		setState({ stale: undefined });

		// The job uses the next approved step: the account and the page read again, then core adds and starts it.
		const took = await t.runJob("sites.strategy", { origin: site.url }, WAIT);
		assert.match(took.summary ?? "", /Hnr\.Film\.2024\.1080p started/, took.summary ?? "");
		const held = status().torrents[0]!;
		const live = qb.torrents.get(held.hash)!;
		assert.deepEqual([...live.tags], ["reelix-strategy"]);
		assert.equal(live.savePath, "/strategy");
		assert.equal(live.stopped, false);
		assert.equal(live.upLimit, 64 * 1024, "the cap read back before the start");
		assert.ok(!w.app.db.prepare("SELECT 1 FROM downloads").get(), "never one of the owner's downloads");
		assert.match((await owner("download.pause", { hash: held.hash })).body.error ?? "", /belongs to the tracker strategy/);

		// The tripwire: the account's downloaded figure grew; checked an hour after the start.
		// The smallest growth the page can show: two decimals of a GB.
		strategy.account.downloaded += 0.02 * GB;
		setState({ tripCheckAt: new Date(Date.now() - 1000).toISOString() });
		await t.runJob("sites.strategy", { origin: site.url }, WAIT);
		const after = status();
		assert.equal(after.sites[0]!.enabled, false);
		assert.equal(after.sites[0]!.tripped?.kind, "downloaded");
		assert.equal(qb.torrents.get(held.hash)!.stopped, true, "its downloading torrent stopped");
		assert.ok(listInbox(w.app).some((i) => /switched off/.test(i.title) && i.payload?.urgent));
		const shown = (await done(owner("sites.status", {}))) as { sites: { needsOwner: boolean; strategy: { tripped: unknown } }[] };
		assert.equal(shown.sites[0]!.needsOwner, true, "a tripped site needs the owner");
	} finally {
		await t.close();
		w.app.close();
		await qb.close();
		await site.close();
		rmSync(w.root, { recursive: true, force: true });
		rmSync(plugin, { recursive: true, force: true });
	}
});

test("a site not on the verified list gets no strategy", { skip: noChromium }, async () => {
	const site = await fakeNexusPHP({ username: "me", password: "pw" });
	const t = await startPlugins([BROWSER, SITES], { builtIn: [SITES], browser: { chromium, headed: false, cdp: "" }, settings: { sites: { sites: [{ url: site.url, engine: "nexusphp", visit: true, checkin: false, inactive_days: 0 }] } } });
	try {
		const host = new URL(site.url).host;
		await assert.rejects(runOperation(t.app, "sites.goal", { site: host, kind: "ratio", target: 2 }, { actor: "agent:t1" }), /not on Reelix's list/);
		await assert.rejects(runOperation(t.app, "sites.plan", { site: host }, { actor: "owner:web" }), /not on Reelix's list/);
		await assert.rejects(runOperation(t.app, "sites.strategy", { site: host, on: true }, { actor: "owner:web" }), /not on Reelix's list/);
		const out = (await runOperation(t.app, "sites.status", {}, { actor: "owner:web" })).output as { sites: { strategy: { verified: boolean } }[] };
		assert.equal(out.sites[0]!.strategy.verified, false);
	} finally {
		await t.close();
		await site.close();
	}
});

