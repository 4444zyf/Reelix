import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type InboxItem, Reelix, answerInbox, kvSet, listInbox, runOperation } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { findChromium } from "../../browser/src/chromium.ts";
import { parseSize, parseStats } from "../src/stats.ts";
import { totp } from "../src/totp.ts";
import { fakeMTeam, fakeNexusPHP } from "./fake-sites.ts";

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
		hnr: 0,
	});
});

/** Start the browser and the plugin with one site and its login. */
async function start(sites: Record<string, unknown>[], secrets: Record<string, string>, agent?: NonNullable<Parameters<typeof startPlugins>[1]>["agent"]) {
	return startPlugins([BROWSER, SITES], {
		settings: { browser: { chromium, headed: false, cdp: "" }, sites: { sites: sites.map((s) => ({ engine: "auto", visit: true, checkin: true, inactive_days: 0, ...s })) } },
		secrets,
		agent,
	});
}
const login = (n: number, user: string, pass: string, seed?: string) => ({ [`plugins.sites.sites.${n}.username`]: user, [`plugins.sites.sites.${n}.password`]: pass, ...(seed ? { [`plugins.sites.sites.${n}.totp`]: seed } : {}) });
const pluginItems = (app: Parameters<typeof listInbox>[0]) => listInbox(app, { status: "all" }).filter((i) => i.source === "plugin:sites");

/** Answer the plugin's open question as the owner, once it is asked. */
async function answerWhenAsked(app: Parameters<typeof listInbox>[0], answer: (q: InboxItem) => string): Promise<InboxItem> {
	for (let i = 0; i < 600; i++) {
		const q = listInbox(app).find((x) => x.kind === "question" && x.source === "plugin:sites");
		if (q) {
			answerInbox(app, q.id, answer(q), "owner:web");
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
		const captcha = await answerWhenAsked(t.app, (q) => {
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
		prompts.push(prompt);
		assert.ok(turn.browser, "the turn was handed a browser");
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
		assert.match(refused, /Refused: the page is on http:\/\/127\.0\.0\.1:\d+, and this value may only be typed on/);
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
		settings: { sites: { sites: [{ url: "https://a.example", engine: "nexusphp", visit: true, checkin: false, inactive_days: 45 }, { url: "https://b.example", engine: "nexusphp", visit: false, checkin: false, inactive_days: 0 }] } },
		secrets: { ...login(0, "me", "pw"), ...login(1, "me", "pw") },
	});
	try {
		// Without a browser plugin it waits for one: what it needs is said, not hidden.
		assert.equal(t.info("sites").state, "waiting");
	} finally {
		await t.close();
	}
	// A stand-in browser that opens nothing: the visits the round queues end at once.
	const app = new Reelix(mkdtempSync(join(tmpdir(), "reelix-sites-round-")));
	app.seams.register("reelix:browser@1", { id: "stand-in", label: "Stand-in", external: false, open: async () => Promise.reject(new Error("no pages here")), act: async () => Promise.reject(new Error("no pages here")), close: async () => undefined }, { plugin: "test", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined });
	const u = await startPlugins([SITES], {
		app,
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
