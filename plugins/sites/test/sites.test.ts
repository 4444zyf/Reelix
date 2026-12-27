import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { type InboxItem, Reelix, addInbox, answerInbox, createApproval, saveConfig, kvSet, listInbox, runOperation, searchReleases } from "@reelix/core";
import type { SiteResult } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import { buildTools } from "@reelix/server/agent/tools.ts";
import { findChromium } from "../../browser/src/chromium.ts";
import { parseSize, parseStats } from "../src/stats.ts";
import { sleep } from "../src/plugin.ts";
import { totp } from "../src/totp.ts";
import { FAKE_TORRENT, NEXUS_TITLE, fakeMTeam, fakeNexusPHP } from "./fake-sites.ts";

const SITES = new URL("..", import.meta.url).pathname;
const BROWSER = new URL("../../browser", import.meta.url).pathname;
const chromium = findChromium();
const noChromium = !chromium && "no Chromium on this machine";
const SEED = "JBSWY3DPEHPK3PXP";
const WAIT = { waitMs: 120_000 };

test("a TOTP code as an authenticator app makes it (RFC 6238's SHA-1 vector)", () => {
	// The RFC's secret "12345678901234567890" in base32; at 59 s its eight digits are 94287082.
	assert.equal(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000), "287082");
	assert.equal(totp("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 59_000), "287082", "spaces and lower case are fine");
	assert.throws(() => totp("not base32!"), /base32/);
});

test("the figures of a NexusPHP user bar, M-Team's header and an English bar", () => {
	assert.deepEqual(parseStats("欢迎回来, me [退出] 等级: 精英用户\n分享率: 2.512 上传量: 1.250 TB 下载量: 509.55 GB 当前做种: 42 H&R: 3 魔力值 [使用]: 12,345.6 收件箱 (2)"), {
		uploaded: parseSize("1.250 TB"),
		downloaded: parseSize("509.55 GB"),
		ratio: 2.512,
		bonus: 12345.6,
		seeding: 42,
		hnr: 3,
		userClass: "精英用户",
		messages: 2,
	});
	assert.deepEqual(parseStats("me 上傳量：3.21 TB 下載量：1.07 TB 分享率：3.000 魔力值：98,765.4"), { uploaded: parseSize("3.21 TB"), downloaded: parseSize("1.07 TB"), ratio: 3, bonus: 98765.4 });
	assert.deepEqual(parseStats("Ratio: Inf. Uploaded: 10 GiB Downloaded: 0 B Bonus Points: 77 You have 5 new messages. You have been warned"), { uploaded: 10 * 1024 ** 3, downloaded: 0, bonus: 77, messages: 5, warned: true });
	assert.equal(parseSize("1,024 MB"), 1024 ** 3);
	// BTSchool's bar: the arrows of "当前活动" are pictures, so the text is "15 1".
	assert.deepEqual(parseStats("魔力值 [使用]: 726,742.5 邀请 [发送]: 3+0\n分享率： 2.529   H&R:0/0 上传量： 2.489 TB 下载量： 0.984 TB 当前活动： 15 1  可连接：是 连接数：无限制\n 6 (1 新)  0"), {
		uploaded: parseSize("2.489 TB"),
		downloaded: parseSize("0.984 TB"),
		ratio: 2.529,
		bonus: 726742.5,
		seeding: 15,
		downloading: 1,
		hnr: 0,
	});
});

/** Start the browser and the plugin with one site and its login. */
async function start(sites: Record<string, unknown>[], secrets: Record<string, string>, agent?: NonNullable<Parameters<typeof startPlugins>[1]>["agent"]) {
	return startPlugins([BROWSER, SITES], {
		builtIn: [SITES],
		browser: { chromium, headed: false, cdp: "" }, settings: { sites: { sites: sites.map((s) => ({ engine: "auto", visit: true, checkin: true, inactive_days: 0, ...s })) } },
		secrets,
		agent,
	});
}
const login = (n: number, user: string, pass: string, seed?: string) => ({ [`plugins.sites.sites.${n}.username`]: user, [`plugins.sites.sites.${n}.password`]: pass, ...(seed ? { [`plugins.sites.sites.${n}.totp`]: seed } : {}) });
const pluginItems = (app: Parameters<typeof listInbox>[0]) => listInbox(app, { status: "all" }).filter((i) => i.source === "plugin:sites");

/** Answer the plugin's open question as the owner, once it is asked. */
async function answerWhenAsked(app: Parameters<typeof listInbox>[0], answer: (q: InboxItem) => string | Promise<string>): Promise<InboxItem> {
	for (let i = 0; i < 600; i++) {
		const q = listInbox(app).find((x) => x.kind === "question" && x.source === "plugin:sites");
		if (q) {
			answerInbox(app, q.id, await answer(q), "owner:web");
			return q;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	assert.fail("no question was asked");
}

test("a NexusPHP site: detected, signed in once, checked in, figures read; the session kept; signing in again when it expired", { skip: noChromium }, async () => {
	const site = await fakeNexusPHP({ username: "me", password: "hunter2" });
	const t = await start([{ url: site.url }], login(0, "me", "hunter2"));
	try {
		assert.equal(t.info("sites").state, "active", t.info("sites").error);
		const origin = site.url;
		const first = await t.runJob("sites.visit", { origin }, WAIT);
		assert.equal(first.state, "succeeded", first.summary ?? "");
		assert.match(first.summary!, /signed in, checked in, ratio 2\.512/);
		assert.equal(site.logins, 1);
		assert.equal(site.checkins, 1);
		const s = t.kv("sites", `site:${origin}`);
		assert.equal(s.engine, "nexusphp");
		assert.equal(s.stats.ratio, 2.512);
		assert.equal(s.stats.seeding, 42);
		assert.ok(s.lastLogin && s.lastCheckin && s.nextVisit);
		const hours = (Date.parse(s.nextVisit) - Date.now()) / 3_600_000;
		assert.ok(hours > 19.9 && hours < 28.1, `the next visit in 20 to 28 hours, not ${hours}`);

		const second = await t.runJob("sites.visit", { origin }, WAIT);
		assert.equal(second.state, "succeeded", second.summary ?? "");
		assert.equal(site.logins, 1, "the saved session: no second sign-in");

		site.expire();
		await t.runJob("sites.visit", { origin }, WAIT);
		assert.equal(site.logins, 2, "signed in again when the session expired");
		assert.ok(site.posts.every((p) => p.username === "me"), "the username went only to the site");
		assert.equal(pluginItems(t.app).length, 0, "visits that worked stay silent");

		const status = await runOperation(t.app, "sites.status", {}, { actor: "owner:web" });
		assert.match(status.text, /127\.0\.0\.1:\d+ \(nexusphp\): up 1\.25 TB, down 509\.5 GB, ratio 2\.512, bonus 12345\.6, H&R 0; last visit/);
		assert.doesNotMatch(JSON.stringify(status.output), /hunter2/);
		const { sites: [account] } = status.output as { sites: { history: { ratio: number; visited: boolean; checkedIn: boolean }[] }[] };
		assert.equal(account?.history.length, 1, "repeated visits replace the record for the same day");
		assert.deepEqual({ ratio: account?.history[0]?.ratio, visited: account?.history[0]?.visited, checkedIn: account?.history[0]?.checkedIn }, { ratio: 2.512, visited: true, checkedIn: true });
	} finally {
		await t.close();
		await site.close();
	}
});

test("a check-in that is a front-page link (as on BTSchool): followed once, and seen as done the next time", { skip: noChromium }, async () => {
	const site = await fakeNexusPHP({ username: "me", password: "pw", noAttendance: true, checkinLink: true });
	const t = await start([{ url: site.url }], login(0, "me", "pw"));
	try {
		const r = await t.runJob("sites.visit", { origin: site.url }, WAIT);
		assert.match(r.summary!, /signed in, checked in/);
		assert.equal(site.checkins, 1);
		const again = await t.runJob("sites.visit", { origin: site.url }, WAIT);
		assert.match(again.summary!, /signed in, checked in/);
		assert.equal(site.checkins, 1, "checked in once a day");
		assert.equal(t.kv("sites", `site:${site.url}`).noCheckin, undefined);
	} finally {
		await t.close();
		await site.close();
	}
});

test("a captcha and a 2FA code are asked of the owner, urgently, with the picture; only the owner may answer", { skip: noChromium }, async () => {
	const site = await fakeNexusPHP({ username: "me", password: "pw", captcha: "K7Q2", totpSecret: SEED });
	const t = await start([{ url: site.url, checkin: false }], login(0, "me", "pw"));
	try {
		const visit = t.runJob("sites.visit", { origin: site.url }, WAIT);
		const captcha = await answerWhenAsked(t.app, async (q) => {
			const status = await runOperation(t.app, "sites.status", {}, { actor: "owner:web" });
			assert.equal((status.output as { sites: { question: boolean }[] }).sites[0]?.question, true);
			assert.equal(q.payload.urgent, true);
			assert.ok(q.image_path && existsSync(q.image_path), "the captcha's picture");
			assert.throws(() => answerInbox(t.app, q.id, "XXXX", "agent:t_1"), /owner/, "the assistant cannot answer it");
			return "K7Q2";
		});
		assert.match(captcha.title, /type the characters in the picture/);
		const code = await answerWhenAsked(t.app, () => totp(SEED));
		assert.match(code.title, /your 2FA code/);
		const r = await visit;
		assert.equal(r.state, "succeeded", r.summary ?? "");
		assert.equal(site.logins, 1);
		assert.equal(site.checkins, 0, "check-in switched off");
	} finally {
		await t.close();
		await site.close();
	}
});

test("M-Team, with the 2FA secret: the code is made by Reelix, nothing is asked; no check-in there", { skip: noChromium }, async () => {
	const site = await fakeMTeam({ username: "me", password: "pw", totpSecret: SEED });
	const t = await start([{ url: site.url, engine: "auto" }], login(0, "me", "pw", SEED));
	try {
		const r = await t.runJob("sites.visit", { origin: site.url }, WAIT);
		assert.equal(r.state, "succeeded", r.summary ?? "");
		const s = t.kv("sites", `site:${site.url}`);
		assert.equal(s.engine, "mteam");
		assert.equal(s.stats.ratio, 3);
		assert.equal(s.stats.bonus, 98765.4);
		assert.equal(site.logins, 1);
		assert.equal(pluginItems(t.app).length, 0, "no question");
	} finally {
		await t.close();
		await site.close();
	}
});

test("a wrong password: an urgent notice and a Doctor failure; the assistant is not called for it", { skip: noChromium }, async () => {
	const site = await fakeNexusPHP({ username: "me", password: "right" });
	let turns = 0;
	const t = await start([{ url: site.url }], login(0, "me", "wrong"), () => (turns++, { state: "done", text: "FAILED" }));
	try {
		const r = await t.runJob("sites.visit", { origin: site.url }, WAIT);
		assert.equal(r.state, "failed");
		assert.equal(turns, 0);
		const notice = pluginItems(t.app).find((i) => /could not sign in/.test(i.title));
		assert.ok(notice, "a notice");
		assert.equal(notice.payload.urgent, true);
		assert.match(notice.body, /refused the username, the password or the code/);
		const check = await runOperation(t.app, "plugin.check", { plugin: "sites" }, { actor: "owner:web" });
		assert.match(JSON.stringify(check.output), /"failed"/);
	} finally {
		await t.close();
		await site.close();
	}
});

test("steps that do not fit: the assistant signs in, in the site's profile, typing the secrets it was given, only on the site", { skip: noChromium }, async () => {
	const site = await fakeNexusPHP({ username: "me", password: "s3cret", strangeForm: true });
	const elsewhere = await fakeNexusPHP({ username: "x", password: "y" });
	const prompts: string[] = [];
	let refused = "";
	const t = await start([{ url: site.url, checkin: false }], login(0, "me", "s3cret"), async (prompt, turn) => {
		const { assistedRunId } = t.kv("sites", `site:${site.url}`);
		const question = addInbox(t.app, { kind: "question", title: "Verification code", job_run_id: assistedRunId });
		const status = async () => (await runOperation(t.app, "sites.status", {}, { actor: "owner:web" })).output as { sites: { question: boolean }[] };
		assert.equal((await status()).sites[0]?.question, true);
		answerInbox(t.app, question.id, "test answer", "owner:web");
		assert.equal((await status()).sites[0]?.question, false);
		prompts.push(prompt);
		assert.ok(turn.browser, "the turn was handed a browser");
		assert.equal("secret" in turn.browser, false);
		assert.deepEqual(turn.browser.secrets, ["sites.0.username", "sites.0.password"]);
		const s = await t.piSession({ threadId: turn.threadId, kind: "job", browser: turn.browser });
		assert.match(((await s.call("browser_type", {}).catch((e: Error) => e)) as Error).message, /Give text, or secret/);
		// Not on the site: refused.
		await s.call("browser_open", { url: `${elsewhere.url}/login.php` });
		refused = ((await s.call("browser_type", { selector: "input[name=password]", secret: "sites.0.password" }).catch((e: Error) => e)) as Error).message;
		const opened = await s.call("browser_open", { url: `${site.url}/login.php` });
		assert.doesNotMatch(opened.content[0]!.text!, /s3cret/);
		await s.call("browser_type", { selector: "input[name=uid]", secret: "sites.0.username" });
		const typed = await s.call("browser_type", { selector: "input[name=secret]", secret: "sites.0.password" });
		assert.equal(typed.content[0]!.text, "Typed the secret sites.0.password.");
		await s.call("browser_click", { selector: "input[type=submit]" });
		return { state: "done", text: "Signed in.\nSIGNED_IN" };
	});
	try {
		const r = await t.runJob("sites.visit", { origin: site.url }, WAIT);
		assert.equal(r.state, "succeeded", r.summary ?? "");
		assert.match(refused, /Refused:.*original document/);
		assert.equal(elsewhere.posts.length, 0);
		assert.match(prompts[0]!, /never download anything/);
		assert.doesNotMatch(prompts[0]!, /s3cret/, "the prompt names the secrets, never their values");
		assert.equal(site.logins, 1, "signed in by the assistant; the plugin's own page sees the same session");
		assert.ok(pluginItems(t.app).some((i) => /the assistant signed in/.test(i.title)), "a notice says so");
		assert.equal(t.kv("sites", `site:${site.url}`).stats.ratio, 2.512);
	} finally {
		await t.close();
		await site.close();
		await elsewhere.close();
	}
});

test("the round: due sites are queued for a visit, and an urgent notice when the inactivity limit is close", async () => {
	const t = await startPlugins([SITES], {
		builtIn: [SITES],
		settings: { sites: { sites: [{ url: "https://a.example", engine: "nexusphp", visit: true, checkin: false, inactive_days: 45 }, { url: "https://b.example", engine: "nexusphp", visit: false, checkin: false, inactive_days: 0 }] } },
		secrets: { ...login(0, "me", "pw"), ...login(1, "me", "pw") },
	});
	try {
		// Sites can start with the platform browser and no agent browser tools.
		assert.equal(t.info("sites").state, "active");
	} finally {
		await t.close();
	}
	// A stand-in browser that opens nothing: the visits the round queues end at once.
	const app = new Reelix(mkdtempSync(join(tmpdir(), "reelix-sites-round-")));
	app.setConfig("browser.provider", "stand-in");
	app.seams.register("reelix:browser@1", { id: "stand-in", label: "Stand-in", external: false, open: async () => Promise.reject(new Error("no pages here")), act: async () => Promise.reject(new Error("no pages here")), close: async () => undefined }, { plugin: "test", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined });
	const u = await startPlugins([SITES], {
		app,
		builtIn: [SITES],
		settings: { sites: { sites: [{ url: "https://a.example", engine: "nexusphp", visit: true, checkin: false, inactive_days: 45 }, { url: "https://b.example", engine: "nexusphp", visit: false, checkin: false, inactive_days: 0 }] } },
		secrets: { ...login(0, "me", "pw"), ...login(1, "me", "pw") },
	});
	try {
		kvSet(u.app.db, "plugin:sites:site:https://a.example", JSON.stringify({ lastOk: new Date(Date.now() - 40 * 86_400_000).toISOString(), nextVisit: new Date(Date.now() + 3_600_000).toISOString() }));
		const r = await u.runJob("sites.round");
		assert.equal(r.summary, "no site due");
		const warn = pluginItems(u.app).find((i) => /days? before the inactivity limit/.test(i.title));
		assert.ok(warn, "a warning");
		assert.match(warn.title, /a\.example: 5 days before/);
		assert.equal(warn.payload.urgent, true);
		kvSet(u.app.db, "plugin:sites:site:https://a.example", JSON.stringify({ lastOk: new Date().toISOString(), nextVisit: new Date(Date.now() - 1000).toISOString() }));
		assert.equal((await u.runJob("sites.round")).summary, "visiting a.example", "b.example is not switched on");
		const queued = u.app.db.prepare("SELECT payload_json FROM job_runs WHERE kind = 'sites.visit'").all() as { payload_json: string }[];
		assert.equal(queued.length, 1);
		assert.match(queued[0]!.payload_json, /a\.example/);
		const visit = await runOperation(u.app, "sites.visit", { site: "b.example" }, { actor: "owner:web" });
		assert.match(visit.text, /Visiting b\.example now/);
		await assert.rejects(runOperation(u.app, "sites.visit", { site: "c.example" }, { actor: "owner:web" }), /No site "c\.example"/);
	} finally {
		await u.close();
		app.close();
	}
});

test("visit_all queues enabled visits in order and the screen badge counts only sites that need attention", async (test) => {
	test.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T12:00:00Z") });
	const root = mkdtempSync(join(tmpdir(), "reelix-sites-screen-"));
	const dir = join(root, "sites");
	cpSync(join(SITES, "src"), join(dir, "src"), { recursive: true });
	cpSync(join(SITES, "settings.schema.json"), join(dir, "settings.schema.json"));
	const pkg = JSON.parse(readFileSync(join(SITES, "package.json"), "utf8"));
	pkg.reelix.uses.operations.visit_all = "write";
	pkg.reelix.screen = { entry: "index.html", title: "Tracker accounts" };
	writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
	writeFileSync(join(dir, "index.html"), "<p>Tracker accounts</p>");
	const app = new Reelix(join(root, "data"));
	let opened!: () => void;
	let release!: () => void;
	const firstOpened = new Promise<void>((resolve) => { opened = resolve; });
	const firstRelease = new Promise<void>((resolve) => { release = resolve; });
	const visited: string[] = [];
	app.setConfig("browser.provider", "test");
	app.seams.register("reelix:browser@1", {
		id: "test", label: "Test", external: false,
		async open({ profile }) {
			visited.push(profile);
			if (profile === "login.example") {
				opened();
				await firstRelease;
			}
			throw new Error("no page in this fixture");
		},
		async act() { throw new Error("no page in this fixture"); },
		async close() {},
	}, { plugin: "test", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined });

	const hosts = ["login.example", "stats.example", "inactive.example", "messages.example", "warned.example", "hnr.example"];
	const today = new Date().toISOString();
	const save = (host: string, state: Record<string, unknown>) => kvSet(app.db, `plugin:sites:site:https://${host}`, JSON.stringify(state));
	save("login.example", { problem: { code: "credentials", at: today } });
	const history = [{ day: "2026-11-10", ratio: 0.46 }, { day: "2026-11-11", ratio: 0.45 }];
	save("stats.example", { stats: { ratio: 0.45, warned: true, hnr: 2 }, history: [{ day: "2026-11-09", ratio: 0.5 }, ...history] });
	save("inactive.example", { lastOk: new Date(Date.now() - 40 * 86_400_000).toISOString() });
	save("messages.example", { problem: { code: "checkin", at: today }, stats: { messages: 7, hnr: 4 } });
	save("warned.example", { stats: { warned: true } });
	save("hnr.example", { stats: { hnr: 1 }, newHnr: true });

	const t = await startPlugins([dir], {
		app,
		settings: { sites: { sites: hosts.map((host, n) => ({ url: `https://${host}`, engine: "nexusphp", visit: n < 2, checkin: n === 3, inactive_days: n === 2 ? 45 : 0 })) } },
		secrets: Object.assign({}, ...hosts.map((_, n) => login(n, "me", "pw"))),
	});
	try {
		assert.equal(t.info("sites").state, "active", t.info("sites").error);
		assert.equal(t.info("sites").screen?.badge, 5);
		const status = await runOperation(app, "sites.status", {}, { actor: "owner:web" });
		const { sites } = status.output as { sites: { site: string; history: unknown; needsOwner: boolean }[] };
		assert.deepEqual(sites.find((site) => site.site === "stats.example")?.history, history);
		assert.deepEqual(sites.filter((site) => site.needsOwner).map((site) => site.site), hosts.filter((host) => host !== "messages.example"));
		const badges: (number | undefined)[] = [];
		app.events.on("event", (event) => {
			if (event.type === "plugin-screen" && event.change === "badge") badges.push(t.info("sites").screen?.badge);
		});
		const result = await runOperation(app, "sites.visit_all", {}, { actor: "owner:web" });
		assert.deepEqual(result.output, { queued: hosts.slice(0, 2) });
		await t.jobs.tick();
		await Promise.race([firstOpened, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("first visit did not start")), 1000).unref())]);
		assert.deepEqual(visited, ["login.example"], "the second visit waits for the first");
		release();
		for (let i = 0; badges.length < 2 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(visited, hosts.slice(0, 2));
		assert.deepEqual(badges, [4, 4]);
	} finally {
		release();
		await t.close();
		app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

for (const runtime of ["in-process", "process"] as const) {
	test(`tracker settings and secret prompts in the ${runtime} runtime`, async () => {
		const t = await start([{ url: "https://first.example", visit: false }, { url: "https://second.example", visit: false }], {
			...login(0, "first-user", "first-pass", SEED),
			...login(1, "second-user", "second-pass", SEED),
			"tmdb.api_key": "other-plugin-key",
		});
		const { app, manager } = t;
		const actor = "agent:tracker-test";
		const changes: string[] = [];
		app.events.on("event", (event) => {
			if (event.type === "plugin-screen" && event.plugin === "sites" && event.change === "changed") changes.push(t.info("sites").state);
		});
		const askKeys: string[] = [];
		let approve = false;
		const tools = buildTools({
			app, actor, threadId: "tracker-test", kind: "chat", emit: () => {},
			notify: async () => { throw new Error("Unexpected Inbox approval"); },
			mayApprove: () => true,
			ask: async (q) => {
				if (q.kind === "secret") {
					askKeys.push(q.secret_key!);
					return { value: "", by: "owner:web" };
				}
				assert.match(q.question, /first\.example/);
				return { value: q.options![approve ? 0 : 1]!, by: "owner:web" };
			},
		});
		const call = (name: string, id: string, input: unknown) => tools.find((tool) => tool.name === "reelix")!.execute(id, { command: name, input }, undefined, undefined, {} as never);
		const activeAgain = async (before: unknown) => {
			for (let i = 0; i < 500; i++) {
				const op = app.operations.get("sites.status");
				if (op && op !== before && t.info("sites").state === "active") return;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.fail(t.info("sites").error ?? "Tracker accounts did not restart");
		};
		try {
			if (runtime === "process") {
				const result = await manager.setRuntime("sites", runtime);
				assert.equal(result.state, "active", result.next);
			}
			assert.equal(t.info("sites").runtime, runtime);
			changes.length = 0;
			const oldStatus = app.operations.get("sites.status");
			const added = await call("sites.add", "add", { url: "https://third.example" });
			assert.equal(app.operations.get("sites.status"), oldStatus, "the response, including its renderer, precedes restart");
			const keys = ["username", "password", "totp"].map((field) => `plugins.sites.sites@${encodeURIComponent("https://third.example")}.${field}`);
			for (const key of keys) {
				assert.match(added.content.find((part) => part.type === "text")!.text, new RegExp(key.replaceAll(".", "\\.")));
				await tools.find((tool) => tool.name === "ask")!.execute("secret", { kind: "secret", question: "Tracker login", secret_key: key }, undefined, undefined, {} as never);
			}
			await assert.rejects(
				tools.find((tool) => tool.name === "ask")!.execute("numeric", { kind: "secret", question: "Tracker login", secret_key: "plugins.sites.sites.2.password" }, undefined, undefined, {} as never),
				/not a secret you can ask for/,
			);
			assert.deepEqual(askKeys, keys);
			await activeAgain(oldStatus);
			const status = await runOperation(app, "sites.status", {}, { actor });
			assert.match(status.text, /third\.example.*No login yet.*Search off/);
			assert.equal(t.info("sites").screen?.badge, 1);
			assert.notEqual(app.operations.get("sites.add")?.tool, "sites_add");

			await assert.rejects(call("sites.change", "bad-url", { site: "second.example", url: "https://elsewhere.example" }), /address is fixed/i);
			await assert.rejects(call("sites.change", "bad-days", { site: "second.example", inactive_days: -1 }), /inactive_days/);
			const beforeChange = app.operations.get("sites.status");
			await call("sites.change", "change", { site: "second.example", engine: "mteam", visit: false, checkin: true, search: true, inactive_days: 30 });
			assert.deepEqual((app.config.plugins.sites as { sites: unknown[] }).sites[1], { url: "https://second.example", engine: "mteam", visit: false, checkin: true, search: true, inactive_days: 30 });
			assert.equal(app.secrets["plugins.sites.sites.1.password"], "second-pass");
			await activeAgain(beforeChange);

			const saved = `site:https://first.example`;
			kvSet(app.db, `plugin:sites:${saved}`, JSON.stringify({ stats: { ratio: 3 } }));
			const profile = join(app.paths.pluginData, "browser", "profiles", "sites", "first.example");
			mkdirSync(profile, { recursive: true });
			writeFileSync(join(profile, "marker"), "");
			await assert.rejects(runOperation(app, "sites.remove", { site: "first.example" }, { actor }), /approval/);
			const declined = await call("sites.remove", "declined", { site: "first.example" });
			assert.match(declined.content.find((part) => part.type === "text")!.text, /declined/i);
			assert.ok(existsSync(profile));
			approve = true;
			const beforeRemove = app.operations.get("sites.status");
			await call("sites.remove", "remove", { site: "first.example" });
			assert.equal(existsSync(profile), false);
			assert.equal(t.kv("sites", saved), undefined);
			assert.equal(app.secrets["plugins.sites.sites.0.username"], "second-user");
			assert.equal(app.secrets["plugins.sites.sites.0.password"], "second-pass");
			assert.equal(app.secrets["plugins.sites.sites.0.totp"], SEED);
			assert.equal(app.secrets["plugins.sites.sites.1.password"], undefined);
			assert.equal(app.secrets["tmdb.api_key"], "other-plugin-key");
			await activeAgain(beforeRemove);
			assert.deepEqual(changes, ["active", "active", "active"]);
			assert.deepEqual(app.db.prepare("SELECT op, actor FROM actions WHERE status = 'succeeded' AND op LIKE 'sites.%' ORDER BY id").all().map((r) => [r.op, r.actor]), [
				["sites.add", actor], ["sites.change", actor], ["sites.remove", actor],
			]);
		} finally {
			await t.close();
		}
	});
}

test("tracker searches can select one origin when HTTP and HTTPS accounts share a host", async () => {
	const origins = ["http://tracker.example", "https://tracker.example"];
	const t = await start(origins.map((url) => ({ url, engine: "nexusphp", visit: false, checkin: false, search: true })), {});
	try {
		const provider = t.app.seams.provider("reelix:indexer@1", "sites");
		assert.ok(provider);
		const sites = await provider.call("sites", []);
		assert.ok(Array.isArray(sites));
		assert.deepEqual(sites.map((site) => site.name), ["tracker.example", "tracker.example"]);
		for (const [i, site] of sites.entries()) {
			const outcomes: SiteResult[] = (await provider.call("search", [{ queries: ["Sintel"], sites: [site.id] }])).sites;
			assert.equal(outcomes.length, 1, `searching ${origins[i]} should only query that account`);
			assert.equal(site.id, origins[i]);
			assert.equal(outcomes[0]?.site, site.id);
			const result = await searchReleases(t.app, { query: "Sintel", indexers: [site.id] });
			assert.deepEqual(result.indexers.map(({ indexer, name }) => [indexer, name]), [[site.id, site.name]]);
		}
	} finally {
		await t.close();
	}
});

test("tracker search and torrent bytes share the visit login, with site filtering, pacing and Jackett deduplication", { skip: noChromium }, async () => {
	const nexus = await fakeNexusPHP({ username: "me", password: "nexus-password" });
	const t = await start([
		{ url: nexus.url, visit: false, checkin: false, search: true },
		{ url: "https://disabled.example", visit: false, checkin: false },
	], login(0, "me", "nexus-password"));
	const host = new URL(nexus.url).host;
	const q = { queries: ["Sintel", "another name"] };
	const stateKey = (site: typeof nexus) => `plugin:sites:search:${site.url}`;
	const setSearch = (site: typeof nexus, values: Record<string, unknown>) => {
		const state = t.kv("sites", `search:${site.url}`);
		kvSet(t.app.db, stateKey(site), JSON.stringify({ ...state, ...values }));
	};
	try {
		const visited = await t.runJob("sites.visit", { origin: nexus.url }, WAIT);
		assert.equal(visited.state, "succeeded", visited.summary ?? "");
		const provider = t.app.seams.provider("reelix:indexer@1", "sites")!;
		assert.deepEqual(await provider.call("sites", []), [{ id: nexus.url, name: host, private: true }]);
		const found = await provider.call("search", [q]);
		assert.deepEqual(found.sites.map((site) => [site.site, site.ok, site.count]), [[nexus.url, true, 1]], JSON.stringify({ sites: found.sites, queries: nexus.searches }));
		assert.equal(found.hits.length, 1);
		const [a] = found.hits;
		const { ref, ...nexusHit } = a!;
		assert.ok(ref);
		assert.deepEqual(nexusHit, {
			site: nexus.url, title: NEXUS_TITLE, trackerTorrent: { origin: nexus.url, id: "71" },
			size: 1.5 * 1024 ** 3,
			seeders: 123, peers: 7, publishedAt: "2026-12-05T12:15:00.000Z",
			downloadFactor: 0, uploadFactor: 2, attrs: { subtitle: "A short film", sizeApprox: true, hnr: true }, hasMagnet: false,
		});
		assert.deepEqual(nexus.searches, ["Sintel"]);
		const ms = await provider.call("search", [{ ...q, sites: [nexus.url] }]);
		assert.equal(ms.sites.length, 1);
		assert.equal(ms.sites[0]?.outcome?.outcome, "rate_limited");
		assert.equal(nexus.searches.length, 1);
		for (const hit of found.hits) {
			const fetched = await provider.call("fetch", [hit.ref]);
			assert.ok("torrent" in fetched, JSON.stringify(fetched));
			assert.deepEqual(fetched.torrent, new Uint8Array(FAKE_TORRENT));
			assert.doesNotMatch(hit.ref, /passkey|download\.php/);
		}

		setSearch(nexus, { count: 200, day: new Date().toISOString().slice(0, 10), nextSearch: Date.now() - 1000 });
		const daily = (await provider.call("search", [{ ...q, sites: [nexus.url] }])).sites[0]?.outcome;
		assert.deepEqual(daily, { outcome: "rate_limited", until: new Date(Date.parse(new Date().toISOString().slice(0, 10)) + 86_400_000).toISOString() });

		const status = await runOperation(t.app, "sites.status", {}, { actor: "owner:web" });
		assert.equal((status.output as { sites: { search: boolean }[] }).sites[1]?.search, false);

		setSearch(nexus, { count: 2, nextSearch: Date.now() - 1000 });
		const doctor = t.app.checks.get("sites_search")!;
		const first = await doctor.run({ quick: true });
		setSearch(nexus, { nextSearch: Date.now() - 1000 });
		const second = await doctor.run({ quick: true });
		assert.ok(first && second);
		assert.deepEqual(nexus.searches, ["Sintel", "test"]);

		setSearch(nexus, { nextSearch: Date.now() - 1000 });
		let distinct = false;
		t.app.seams.register("reelix:indexer@1", {
			id: "fake-jackett", label: "Fake Jackett", kinds: ["movie"],
			async sites() { return [{ id: "duplicate", name: "Duplicate" }]; },
			async search() {
				const duplicate = {
					ref: "private-url", title: NEXUS_TITLE, site: "duplicate", size: 1.5 * 1024 ** 3, seeders: 1,
					infoHash: "a".repeat(40), hasMagnet: false, trackerTorrent: { origin: nexus.url, id: "71" },
				};
				const hits = distinct ? [duplicate, {
					...duplicate, ref: "private-url-2", infoHash: "b".repeat(40), seeders: 2,
					trackerTorrent: { origin: nexus.url, id: "72" },
				}] : [duplicate];
				return { hits, sites: [{ site: "duplicate", ok: true, count: hits.length, ms: 0 }] };
			},
			async fetch() { return { torrent: new Uint8Array(FAKE_TORRENT) }; },
		}, { plugin: "fake-jackett", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined });
		const merged = await searchReleases(t.app, { query: "Sintel" });
		assert.equal(merged.releases.length, 1);
		assert.equal(merged.releases[0]?.seeders, 123);
		assert.doesNotMatch(JSON.stringify(merged), /private-url|outside-the-model|download\.php|passkey/);
		assert.equal(nexus.logins, 1);
		distinct = true;
		setSearch(nexus, { nextSearch: Date.now() - 1000 });
		const withDistinctTorrent = await searchReleases(t.app, { query: "Sintel" });
		assert.deepEqual(withDistinctTorrent.releases.map((release) => release.seeders), [123, 2]);

		const savedProfile = join(t.app.paths.browser, "profiles", "plugins", "sites", createHash("sha256").update(nexus.url).digest("hex"));
		assert.ok(existsSync(savedProfile));
		await runOperation(t.app, "sites.remove", { site: nexus.url }, { actor: "owner:web" });
		assert.equal(existsSync(savedProfile), false);
		assert.equal(t.kv("sites", `site:${nexus.url}`), undefined);
		assert.equal(t.kv("sites", `search:${nexus.url}`), undefined);

	} finally {
		await t.close();
		await nexus.close();
	}
});

test("a removed tracker and its numbered credentials recover together after interrupted persistence", async () => {
	const t = await start([{ url: "https://one.example" }, { url: "https://two.example" }], { ...login(0, "first-user", "first-pass"), ...login(1, "second-user", "second-pass") });
	const { app } = t;
	try {
		const profile = join(app.paths.pluginData, "browser", "profiles", "sites", "one.example");
		mkdirSync(profile, { recursive: true });
		kvSet(app.db, "plugin:sites:site:https://one.example", JSON.stringify({ stats: { ratio: 3 } }));
		const blocked = app.paths.secrets + ".tmp";
		mkdirSync(blocked);
		try {
			await assert.rejects(runOperation(app, "sites.remove", { site: "one.example" }, { actor: "owner:web", requestId: "interrupted-removal" }), /settings write was interrupted/);
			assert.equal(app.db.prepare("SELECT status FROM actions WHERE request_id = ?").get("interrupted-removal")?.status, "unknown");
			assert.equal(app.getConfig("plugins.sites.sites.0.url"), "https://one.example");
			assert.equal(app.secrets["plugins.sites.sites.0.password"], "first-pass");
			assert.ok(existsSync(app.paths.settingsRecovery));
		} finally {
			rmSync(blocked, { recursive: true });
		}
		const recovered = new Reelix(app.paths.root);
		try {
			assert.equal(recovered.getConfig("plugins.sites.sites.0.url"), "https://two.example");
			assert.equal(recovered.secrets["plugins.sites.sites.0.password"], "second-pass");
			assert.equal(recovered.secrets["plugins.sites.sites.1.password"], undefined);
			assert.equal(existsSync(app.paths.settingsRecovery), false);
			const restarted = await startPlugins([BROWSER, SITES], { app: recovered, builtIn: [SITES] });
			try {
				assert.equal(existsSync(profile), false);
				assert.equal(restarted.kv("sites", "site:https://one.example"), undefined);
			} finally {
				await restarted.close();
			}
		} finally {
			recovered.close();
		}
	} finally {
		await t.close();
	}
});

test("generic tracker config writes and Settings clear logins when their origin changes", async () => {
	const t = await start([{ url: "https://one.example" }, { url: "https://two.example" }], { ...login(0, "first-user", "first-pass"), ...login(1, "second-user", "second-pass") });
	const { app } = t;
	try {
		const actor = "owner:web";
		await runOperation(app, "config.set", { path: "plugins.sites.sites.0.url", value: "https://other.example" }, { actor });
		assert.equal(app.secrets["plugins.sites.sites.0.password"], undefined);
		assert.equal(app.secrets["plugins.sites.sites.1.password"], "second-pass");
		await runOperation(app, "config.set", { path: "plugins.sites.sites", value: [{ url: "https://two.example" }] }, { actor });
		assert.equal(app.secrets["plugins.sites.sites.0.password"], undefined);
		assert.equal(app.secrets["plugins.sites.sites.1.password"], undefined);
		app.setSecrets(login(0, "owner-user", "owner-pass"));
		await t.manager.configure("sites", { sites: [{ url: "https://owner.example" }] }, {}, { sites: [0] }, t.manager.settings("sites", "en").revision);
		assert.equal(app.getConfig("plugins.sites.sites.0.url"), "https://owner.example");
		assert.equal(app.secrets["plugins.sites.sites.0.password"], undefined);
	} finally {
		await t.close();
	}
});

test("tracker IDs support explicit ports and exact hosts win over www aliases", async () => {
	const t = await start([{ url: "https://www.one.example" }, { url: "https://one.example" }, { url: "https://two.example:8443" }], {});
	try {
		const actor = "owner:web";
		const { output } = await runOperation(t.app, "sites.status", {}, { actor });
		const { sites } = output as { sites: { id: string; site: string }[] };
		const port = sites.find((site) => site.site === "two.example:8443")!;
		assert.match(port.id, /^[A-Za-z0-9._~-]{1,200}$/);
		assert.deepEqual((await runOperation(t.app, "sites.visit", { site: port.id }, { actor })).output, { site: port.site, queued: true });
		assert.deepEqual((await runOperation(t.app, "sites.visit", { site: "one.example" }, { actor })).output, { site: "one.example", queued: true });
	} finally {
		await t.close();
	}
});

test("tracker visit history records outcomes without figures and filters old days", async () => {
	const t = await start([{ url: "https://one.example" }], {});
	try {
		const old = { day: new Date(Date.now() - 31 * 86_400_000).toISOString().slice(0, 10), ratio: 1 };
		kvSet(t.app.db, "plugin:sites:site:https://one.example", JSON.stringify({ history: [old] }));
		const result = await t.runJob("sites.visit", { origin: "https://one.example" }, WAIT);
		assert.equal(result.state, "failed");
		const status = await runOperation(t.app, "sites.status", {}, { actor: "owner:web" });
		const { sites } = status.output as { sites: { history: unknown[]; question: boolean }[] };
		assert.deepEqual(sites[0]?.history, [{ day: new Date().toISOString().slice(0, 10), visited: true, checkedIn: false, problem: "no_login" }]);
		assert.equal(sites[0]?.question, false);
	} finally {
		await t.close();
	}
});

test("M-Team waits for the submitted query and distinguishes confirmed empty results from stale rows", { skip: noChromium }, async () => {
	const site = await fakeMTeam({ username: "me", password: "mteam-password", searchMode: "spa" });
	const t = await start([{ url: site.url, engine: "mteam", visit: false, checkin: false, search: true }], login(0, "me", "mteam-password"));
	try {
		const visited = await t.runJob("sites.visit", { origin: site.url }, WAIT);
		assert.equal(visited.state, "succeeded", visited.summary ?? "");
		const provider = t.app.seams.provider("reelix:indexer@1", "sites")!;
		const query = async (name: string) => {
			const key = `search:${site.url}`;
			const before = t.kv("sites", key);
			kvSet(t.app.db, `plugin:sites:${key}`, JSON.stringify({ ...before, nextSearch: 0 }));
			return provider.call("search", [{ queries: [name] }]);
		};
		const found = await query("Sintel");
		assert.deepEqual(found.hits.map(({ title, downloadFactor }) => [title, downloadFactor]), [["Sintel.2010.2160p.WEB", 0.5]]);
		const fetched = await provider.call("fetch", [found.hits[0]!.ref]);
		assert.ok("torrent" in fetched);
		assert.deepEqual(fetched.torrent, new Uint8Array(FAKE_TORRENT));
		const navigated = await query("Sintel navigation");
		assert.equal(navigated.sites[0]?.ok, true, JSON.stringify({ results: navigated.sites, submitted: site.searches }));
		assert.equal(navigated.hits.length, 1);
		assert.equal(t.info("browser").failures, 0, "navigation during a read is an expected browser outcome");
		const empty = await query("empty");
		assert.equal(empty.sites[0]?.ok, true);
		assert.deepEqual(empty.hits, []);
		const timeout = await query("timeout");
		assert.equal(timeout.sites[0]?.ok, false);
		assert.match(JSON.stringify(timeout.sites[0]?.outcome), /timed out/);
		assert.deepEqual(timeout.hits, []);
		site.expire();
		assert.deepEqual((await query("Sintel")).sites[0]?.outcome, { outcome: "needs_auth" });
		assert.deepEqual(await provider.call("fetch", [found.hits[0]!.ref]), { outcome: "needs_auth" });
	} finally {
		await t.close();
		await site.close();
	}
});

test("Settings, generic writes, and chat reject new duplicate tracker origins", async () => {
	const t = await start([{ url: "https://one.example" }], login(0, "first-user", "first-pass"));
	const rows = [{ url: "https://one.example" }, { url: "https://one.example/" }];
	try {
		const actor = "owner:web";
		assert.equal((await t.manager.configure("sites", { sites: rows }, {}, { sites: [0, null] }, t.manager.settings("sites", "en").revision)).result, "failed");
		await assert.rejects(runOperation(t.app, "config.set", { path: "plugins.sites.sites", value: rows }, { actor }), { code: "duplicate_tracker" });
		await assert.rejects(runOperation(t.app, "sites.add", { url: rows[1]!.url }, { actor }), { code: "already_exists" });
		assert.equal(t.app.getConfig("plugins.sites.sites.1"), undefined);
		assert.equal(t.app.secrets["plugins.sites.sites.0.password"], "first-pass");
	} finally {
		await t.close();
	}
});

test("duplicate rows in existing YAML are repaired by saving the list without one, preserving the kept row's login", async () => {
	const root = mkdtempSync(join(tmpdir(), "reelix-sites-duplicates-"));
	const app = new Reelix(root);
	const second = { url: "https://one.example/" };
	try {
		saveConfig(app.paths, { ...app.config, plugins: { sites: { sites: [{ url: "https://one.example" }, second] } } });
		app.reload();
		app.setSecrets({ ...login(0, "first-user", "first-pass"), ...login(1, "second-user", "second-pass") });
		const t = await startPlugins([BROWSER, SITES], { app, builtIn: [SITES] });
		try {
			const actor = "owner:web";
			const { output } = await runOperation(app, "sites.status", {}, { actor });
			const status = (output as { sites: { id: string; n: number; problem: { code: string } }[] }).sites;
			assert.equal(new Set(status.map(({ id }) => id)).size, 2);
			// Each row says where it is in the list: the page's own form removes the extra one by that (docs/plugin-pages.md §2.7).
			assert.deepEqual(status.map(({ n }) => n), [0, 1]);
			assert.deepEqual(status.map(({ problem }) => problem.code), ["duplicate", "duplicate"]);
			for (const site of ["https://one.example", "1", status[1]!.id]) {
				await assert.rejects(runOperation(app, "sites.remove", { site }, { actor }), { code: "ambiguous_site" });
			}
			assert.equal((await t.manager.configure("sites", { sites: [second] }, {}, { sites: [1] }, t.manager.settings("sites", "en").revision)).result, "applied");
			assert.equal(app.secrets["plugins.sites.sites.0.password"], "second-pass");
			assert.equal(app.secrets["plugins.sites.sites.1.password"], undefined);
		} finally {
			await t.close();
		}
	} finally {
		app.close();
		rmSync(root, { force: true, recursive: true });
	}
});

test("approving a tracker removal does not authorize a different row at commit", async () => {
	const t = await start([{ url: "https://one.example", visit: false }, { url: "https://two.example", visit: false }], login(0, "first-user", "first-pass"));
	try {
		const { app } = t;
		const actor = "agent:tracker-test";
		const operation = "sites.remove";
		const input = { site: "https://one.example" };
		const { target } = (await app.operations.get(operation)?.preview?.({ app, actor, requestId: "preview" }, input))!;
		createApproval(app, { operation, input, target, requestedBy: actor, approvedBy: "owner:web", expiresAt: new Date(Date.now() + 60_000).toISOString() });
		app.events.on("event", (event) => {
			if (event.type !== "action" || event.action?.op !== operation || event.action.status !== "pending") return;
			app.setConfig("plugins.sites.sites.0.visit", true);
		});
		await assert.rejects(runOperation(app, operation, input, { actor }), { code: "settings_changed" });
		assert.equal(app.getConfig("plugins.sites.sites.0.url"), "https://one.example");
		assert.equal(app.secrets["plugins.sites.sites.0.password"], "first-pass");
	} finally {
		await t.close();
	}
});

test("unshared legacy profiles are cleaned up on activation and removal", async () => {
	const root = mkdtempSync(join(tmpdir(), "reelix-sites-profiles-"));
	const app = new Reelix(root);
	const folder = join(app.paths.pluginData, "browser", "profiles", "sites");
	const portLegacy = join(folder, "port.example_8443");
	const shared = join(folder, "shared.example");
	mkdirSync(portLegacy, { recursive: true });
	mkdirSync(shared, { recursive: true });
	try {
		const t = await startPlugins([BROWSER, SITES], {
			app, builtIn: [SITES],
			settings: { sites: { sites: [{ url: "https://port.example:8443" }, { url: "http://shared.example" }, { url: "https://shared.example" }] } },
		});
		try {
			assert.equal(existsSync(portLegacy), false, "activation cleans the old port-based profile");
			assert.ok(existsSync(shared), "the HTTPS site still uses this profile");
			mkdirSync(portLegacy);
			await runOperation(app, "sites.remove", { site: "https://port.example:8443" }, { actor: "owner:web" });
			assert.equal(existsSync(portLegacy), false, "explicit removal also cleans the old profile");
			assert.ok(existsSync(shared));
		} finally {
			await t.close();
		}
	} finally {
		app.close();
		rmSync(root, { force: true, recursive: true });
	}
});

test("a visit rejected during another tracker's removal clears its queue status and refreshes the screen", async () => {
	const root = mkdtempSync(join(tmpdir(), "reelix-sites-visit-during-removal-"));
	const app = new Reelix(root);
	const removing = "https://removed.example";
	const visiting = "https://remaining.example";
	const actor = "owner:web";
	let signalCleanupStarted!: () => void;
	let finishCleanup!: () => void;
	const cleanupStarted = new Promise<void>((resolve) => { signalCleanupStarted = resolve; });
	const cleanupReleased = new Promise<void>((resolve) => { finishCleanup = resolve; });
	app.setConfig("browser.provider", "test");
	app.seams.register("reelix:browser@1", {
		id: "test", label: "Test", external: false,
		async open() { throw new Error("No page expected"); },
		async act() { throw new Error("No page expected"); },
		async close() {},
		async removeProfile() {
			signalCleanupStarted();
			await cleanupReleased;
		},
	}, { plugin: "test", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined });
	const t = await startPlugins([SITES], { app, builtIn: [SITES], settings: { sites: { sites: [{ url: removing }, { url: visiting }] } } });
	const removal = runOperation(app, "sites.remove", { site: removing }, { actor });
	try {
		await Promise.race([cleanupStarted, removal.then(() => assert.fail("removal finished before cleanup started"))]);
		const visit = await runOperation(app, "sites.visit", { site: visiting }, { actor });
		assert.deepEqual(visit.output, { site: "remaining.example", queued: true });
		const status = async () => {
			const result = await runOperation(app, "sites.status", {}, { actor });
			return (result.output as { sites: { site: string; queued: boolean }[] }).sites.find((site) => site.site === "remaining.example");
		};
		assert.equal((await status())?.queued, true);
		const screenChanged = new Promise<void>((resolve) => {
			app.events.on("event", (event) => {
				if (event.type === "plugin-screen" && event.plugin === "sites" && event.change === "changed") resolve();
			});
		});
		const visitFinished = new Promise<string>((resolve) => {
			app.events.on("event", (event) => {
				if (event.type === "job" && event.kind === "sites.visit" && event.state !== "queued" && event.state !== "running") resolve(event.state);
			});
		});
		await t.jobs.tick();
		const [state] = await Promise.race([Promise.all([visitFinished, screenChanged]), new Promise<never>((_, reject) => {
			setTimeout(() => reject(new Error("visit did not finish and refresh the screen during cleanup")), 2000).unref();
		})]);
		assert.equal(state, "failed");
		assert.equal((await status())?.queued, false);
	} finally {
		finishCleanup();
		try {
			await removal;
		} finally {
			await t.close();
			app.close();
			rmSync(root, { recursive: true, force: true });
		}
	}
});

test("removal succeeds after settings commit and retries failed profile and figures cleanup on activation", async (context) => {
	const root = mkdtempSync(join(tmpdir(), "reelix-sites-cleanup-"));
	const app = new Reelix(root);
	const url = "https://removed.example";
	let failing = true;
	const calls: string[] = [];
	app.setConfig("browser.provider", "test");
	const release = app.seams.register("reelix:browser@1", {
		id: "test", label: "Test", external: false,
		async open() { throw new Error("No page expected"); },
		async act() { throw new Error("No page expected"); },
		async close() {},
		async removeProfile({ profile }) {
			calls.push(profile);
			assert.equal(app.getConfig("plugins.sites.sites.0"), undefined);
			if (failing) throw new Error("Profile is busy");
		},
	}, { plugin: "test", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined });
	context.after(() => { release(); app.close(); rmSync(root, { recursive: true, force: true }); });
	const t = await startPlugins([SITES], { app, builtIn: [SITES], settings: { sites: { sites: [{ url }] } } });
	try {
		kvSet(app.db, `plugin:sites:site:${url}`, JSON.stringify({ stats: { ratio: 3 } }));
		kvSet(app.db, `plugin:sites:search:${url}`, JSON.stringify({ count: 2 }));
		const result = await runOperation(app, "sites.remove", { site: url }, { actor: "owner:web", requestId: "cleanup-removal" });
		assert.deepEqual(result.output, { removed: "removed.example" });
		assert.equal(app.db.prepare("SELECT status FROM actions WHERE request_id = ?").get("cleanup-removal")?.status, "succeeded");
		await nextTurn(); // The settings restart is queued after the response.
		await t.manager.disable("sites");
		assert.deepEqual(calls, ["removed.example", "removed.example"]);
		assert.equal(pluginItems(app).filter((item) => item.title.includes("cleanup")).length, 1);
		failing = false;
		await t.manager.enable("sites");
		assert.deepEqual(calls, ["removed.example", "removed.example", "removed.example"]);
		assert.equal(t.kv("sites", `site:${url}`), undefined);
		assert.equal(t.kv("sites", `search:${url}`), undefined);
		await t.manager.disable("sites");
		await t.manager.enable("sites");
		assert.equal(calls.length, 3, "completed cleanup is not retried");
	} finally {
		await t.close();
	}
});

test("sleep removes its abort listener when the timer completes normally and resolves immediately on abort", async () => {
	const ac = new AbortController();
	for (let i = 0; i < 5; i++) {
		await sleep(1, ac.signal);
	}
	assert.equal(getEventListeners(ac.signal, "abort").length, 0);

	const abortNow = new AbortController();
	const pending = sleep(60_000, abortNow.signal);
	assert.equal(getEventListeners(abortNow.signal, "abort").length, 1);
	abortNow.abort();
	await pending;
	assert.equal(getEventListeners(abortNow.signal, "abort").length, 0);
});
