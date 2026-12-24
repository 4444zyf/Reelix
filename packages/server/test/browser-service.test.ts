import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { type TestContext, test } from "node:test";
import { chromium } from "playwright-core";
import { addInbox, answerInbox, createApproval, dataPaths, describeConfig, dismissInbox, ensureDataDirs, listInbox, loadConfig, parseConfig, Reelix, ReelixError, runOperation } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { BrowserAuthorization, browserGrantToken, browserRequestProblem, type AccessTab } from "../src/browser/auth.ts";
import { findChromium } from "../src/browser/chromium.ts";
import { detectTmpfsRoot, launchEphemeral, sweepEphemeralRoots } from "../src/browser/ephemeral-launcher.ts";
import { migrateBrowserProfile, profilePaths } from "../src/browser/migration.ts";
import { browserProxy, LOOPBACK_BYPASS } from "../src/browser/proxy.ts";
import { BROWSER, BrowserService, type InternalBrowserGrant, publicBrowserGrant, resolveBrowserProvider } from "../src/browser/service.ts";

const chromiumPath = findChromium(process.env.REELIX_CHROMIUM);
const realBrowser = { skip: !chromiumPath && "no Chromium on this machine" };
const owner = { kind: "owner", sessionHash: "owner-session" } as const;
const plugin = { kind: "plugin", plugin: "test", profile: "tracker.test" } as const;
const errorCode = (code: string) => (error: unknown) => error instanceof ReelixError && error.code === code;

function directory(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "reelix-browser-service-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return root;
}

function fixture(t: TestContext) {
	const root = directory(t);
	const app = new Reelix(root);
	t.after(() => app.close());
	return app;
}

async function browserFixture(t: TestContext, grant?: (thread: string) => InternalBrowserGrant | undefined) {
	const root = mkdtempSync(join(tmpdir(), "reelix-browser-service-"));
	const app = new Reelix(root);
	app.plugins = {} as never;
	if (chromiumPath) app.setConfig("browser.chromium", chromiumPath);
	const browser = new BrowserService(app, grant);
	t.after(async () => {
		await browser.shutdownService();
		app.close();
		rmSync(root, { recursive: true, force: true });
	});
	await browser.start();
	return { browser, app };
}

async function site(t: TestContext, html = '<title>Local</title><input id="field">') {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		requests.push(req.url ?? "");
		res.writeHead(200, { "content-type": "text/html" }).end(html);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => { server.close(); });
	return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests };
}

function registerFixture(app: Reelix, id: string, calls: string[]) {
	const stop = new AbortController();
	const unregister = app.seams.register(BROWSER, {
		id, label: id, external: true,
		async open() { calls.push(id + ":open"); return { page: "same-provider-page-id" }; },
		async act(page) { calls.push(id + ":" + page); return { url: `https://${id}.test`, title: id }; },
		async close() { calls.push(id + ":close"); },
	}, { plugin: id, builtIn: true, order: 1, track: (run) => run(), isOpen: () => !stop.signal.aborted, signal: stop.signal, onFailure: () => {} });
	return { unregister, stop };
}

function browserConsumer(t: TestContext) {
	const dir = directory(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({
		name: "browser-consumer", version: "1.0.0", type: "module",
		reelix: { api: 0, id: "browser-consumer", runtime: "in-process", entry: "index.ts", requires: { seams: [BROWSER] },
			uses: { browser: true, inbox: true, operations: { open: "read", act: "read", close: "read", external: "read", ask: "write" } } },
	}));
	writeFileSync(join(dir, "index.ts"), `
		import { Type, definePlugin } from "@reelix/plugin";
		export default definePlugin({ async activate(ctx) {
			for (const [name, input, run] of [
				["open", Type.Object({}), () => ctx.browser.open("test")],
				["act", Type.Object({ page: Type.String() }), ({ page }) => ctx.browser.act(page, { do: "snapshot" })],
				["close", Type.Object({ page: Type.String() }), async ({ page }) => { await ctx.browser.close(page); return true; }],
				["external", Type.Object({}), () => ctx.browser.isExternal()],
				["ask", Type.Object({ page: Type.String() }), ({ page }) => ctx.inbox.add({ title: "Code?", ask: "text", holdBrowserPage: page })],
			]) await ctx.operation({ name, summary: name, effect: name === "ask" ? "write" : "read", input, run });
		} });
	`);
	return dir;
}

test("browser settings require owner approval for dotted and whole-object config.set", async (t) => {
	const app = fixture(t);
	const actor = "agent:config-test";
	const inputs = [{ path: "browser.cdp", value: "wss://user:private-password@cdp.example/devtools" }, { path: "browser", value: { provider: "another", cdp: "http://private-user@host:9222" } }];
	for (const [index, input] of inputs.entries()) {
		await assert.rejects(runOperation(app, "config.set", input, { actor }), errorCode("owner_only"));
		createApproval(app, { operation: "config.set", input, requestedBy: actor, approvedBy: "owner:web", expiresAt: new Date(Date.now() + 60_000).toISOString() });
		const changed = await runOperation(app, "config.set", input, { actor, requestId: `browser-config-${index}` });
		assert.equal(app.config.browser.cdp, typeof input.value === "string" ? input.value : input.value.cdp);
		assert.doesNotMatch(JSON.stringify(changed), /private-password|private-user/);
		await assert.rejects(runOperation(app, "config.set", input, { actor }), errorCode("owner_only"));
	}
	const read = await runOperation(app, "config.get", { path: "browser.cdp" }, { actor: "owner:web" });
	const all = await runOperation(app, "config.show", {}, { actor: "owner:web" });
	assert.doesNotMatch(JSON.stringify({ read, all, ledger: app.db.prepare("SELECT input_json, output_json FROM actions").all() }), /private-password|private-user/);
	assert.doesNotMatch(describeConfig(app), /private-user/);
	assert.doesNotMatch(app.redact(app.config.browser.cdp), /private-user/);
});

test("browser configuration validates URLs and integer limits and normalizes the public origin", () => {
	assert.equal(parseConfig({ web: { public_url: "HTTPS://App.Example:443/" } }).web.public_url, "https://app.example");
	for (const public_url of ["", "file:///tmp", "https://user:pass@host", "https://host/x/..", "https://host/?x", "https://host/#", "https://host\\bad"]) {
		assert.throws(() => parseConfig({ web: { public_url } }), /\/web\/public_url/);
	}
	for (const cdp of ["http://host:9222", "https://host/cdp", "wss://user:password@host/path", "ws://host", ""]) {
		assert.equal(parseConfig({ browser: { cdp } }).browser.cdp, cdp);
	}
	assert.throws(() => parseConfig({ browser: { cdp: "ftp://user:password@host" } }), (error: Error) => /\/browser\/cdp/.test(error.message) && !error.message.includes("password"));
	assert.throws(() => parseConfig({ browser: { idle_minutes: 241, max_contexts: 0 } }), /idle_minutes.*max_contexts/);
	assert.throws(() => parseConfig({ browser: { idle_minutes: 1.5 } }), /idle_minutes/);
	assert.equal(findChromium(process.execPath + "-missing"), undefined);
});

test("raw YAML migration respects explicit false and empty values and leaves both legacy directories", (t) => {
	const paths = dataPaths(directory(t));
	mkdirSync(join(paths.pluginData, "browser"), { recursive: true });
	mkdirSync(join(paths.root, "browser-profile"));
	ensureDataDirs(paths);
	assert.equal(statSync(paths.browser).mode & 0o777, 0o700);
	assert.ok(existsSync(join(paths.root, "browser-profile")));
	writeFileSync(paths.config, `browser:
  headed: false
  cdp: ""
plugins:
  browser:
    chromium: /local/chrome
    headed: true
    cdp: ws://legacy:9222
`);
	const { config } = loadConfig(paths, () => {});
	assert.equal(config.browser.headed, false);
	assert.equal(config.browser.cdp, "");
	assert.equal(config.browser.chromium, "/local/chrome");
	assert.doesNotMatch(readFileSync(paths.config, "utf8"), /legacy/);
	assert.deepEqual(loadConfig(paths, () => {}).config.browser, config.browser);
});

test("browser proxy service is offered with agent browser tools disabled", async (t) => {
	const running = await startPlugins([resolve("plugins/browser")]);
	t.after(running.close);
	await running.manager.disable("browser");
	assert.equal(running.info("browser").state, "disabled");
	const result = await runOperation(running.app, "proxy.services", {}, { actor: "owner:web" });
	assert.ok((result.output as { id: string }[]).some(({ id }) => id === "browser"));
	assert.equal(resolveBrowserProvider(running.app).impl.external, false);
});

test("browser proxy honors priority, explicit direct choices and credential support", () => {
	const config = parseConfig({ proxy: { default: "https://default:8080", per_service: { test: "socks://plugin:1234", browser: "http://u%40name:p%2Fword@browser:7890" }, models: { oauth: "none" } } });
	assert.equal(browserProxy(config, { model: "oauth", plugin: "test" }), undefined);
	assert.deepEqual(browserProxy(config, { plugin: "test" }), { server: "socks5://plugin:1234" });
	assert.deepEqual(browserProxy(config, { bypass: LOOPBACK_BYPASS }), { server: "http://browser:7890", username: "u@name", password: "p/word", bypass: LOOPBACK_BYPASS });
	config.proxy.per_service.test = "none";
	assert.equal(browserProxy(config, { plugin: "test" }), undefined);
	config.proxy.models.oauth = "default";
	assert.deepEqual(browserProxy(config, { model: "oauth", plugin: "test" }), { server: "https://default:8080" });
	for (const scheme of ["socks", "socks5", "socks4"]) {
		config.proxy.per_service.browser = `${scheme}://user:password@proxy:8080`;
		assert.throws(() => browserProxy(config), errorCode("unsupported_proxy"));
	}
	config.proxy.per_service.browser = "none";
	config.proxy.use_for.push("browser");
	assert.equal(browserProxy(config), undefined);
	delete config.proxy.per_service.browser;
	assert.deepEqual(browserProxy(config), { server: "https://default:8080" });
	// Omitted model providers stay direct instead of falling through to the browser service proxy.
	assert.equal(browserProxy(config, { model: "openai" }), undefined);
	// Plugin entries in proxy.use_for use proxy.default unless overridden by explicit "none".
	config.proxy.per_service.browser = "http://browser:7890";
	config.proxy.use_for.push("sites");
	assert.deepEqual(browserProxy(config, { plugin: "sites" }), { server: "https://default:8080" });
	config.proxy.per_service.sites = "none";
	assert.equal(browserProxy(config, { plugin: "sites" }), undefined);
});

test("authorization enforces tab ownership, generation and ephemeral view-grant bindings", () => {
	const generation = {};
	const tabs = new Map<string, AccessTab>([
		["root", { id: "root", rootTabId: "root", owner: { kind: "ephemeral", handoffId: "handoff", attemptGen: 2 } }],
		["popup", { id: "popup", rootTabId: "root", owner: { kind: "ephemeral", handoffId: "handoff", attemptGen: 2 } }],
		["old", { id: "old", rootTabId: "root", owner: { kind: "ephemeral", handoffId: "handoff", attemptGen: 1 } }],
		["other-root", { id: "other-root", rootTabId: "other-root", owner: { kind: "ephemeral", handoffId: "handoff", attemptGen: 2 } }],
		["plugin", { id: "plugin", rootTabId: "plugin", owner: { ...plugin, generation } }],
		["agent", { id: "agent", rootTabId: "agent", owner: { kind: "agent", threadId: "one" } }],
		["owner", { id: "owner", rootTabId: "owner", owner: { kind: "owner" } }],
	]);
	const auth = new BrowserAuthorization((id) => tabs.get(id));
	const binding = { handoffId: "handoff", rootTabId: "root", attemptGen: 2 };
	const cookie = auth.issueViewGrant(owner, binding, 60, true);
	assert.match(cookie, /^reelix_browser_grant=[^;]+; HttpOnly; SameSite=Strict; Path=\/api\/browser; Max-Age=60; Secure$/);
	const token = browserGrantToken(cookie);
	assert.equal(auth.authorizeTabAccess(owner, "popup", token).id, "popup");
	assert.equal(auth.listVisible(tabs.get("root")!, owner), false);
	assert.equal(auth.listVisible(tabs.get("plugin")!, owner), false);
	assert.equal(auth.listVisible(tabs.get("plugin")!, { ...owner, diagnostic: true }), true);
	assert.throws(() => auth.authorizeTabAccess(owner, "root"), errorCode("not_found"));
	assert.throws(() => auth.authorizeTabAccess({ ...owner, sessionHash: "other" }, "root", token), errorCode("not_found"));
	for (const id of ["old", "other-root"]) assert.throws(() => auth.authorizeTabAccess(owner, id, token), errorCode("not_found"));
	assert.throws(() => auth.authorizeTabAccess({ kind: "plugin", plugin: "test", generation }, "root", token), errorCode("not_found"));
	assert.throws(() => auth.authorizeTabAccess({ kind: "agent", threadId: "one", profile: plugin }, "root", token), errorCode("not_found"));
	assert.throws(() => auth.authorizeTabAccess({ kind: "agent", threadId: "one" }, "owner"), errorCode("not_found"));
	assert.throws(() => auth.authorizeTabAccess({ kind: "agent", threadId: "two" }, "agent"), errorCode("not_found"));
	assert.throws(() => auth.authorizeTabAccess({ kind: "plugin", plugin: "test", generation: {} }, "plugin"), errorCode("not_found"));
	assert.equal(auth.authorizeTabAccess({ kind: "plugin", plugin: "test", generation }, "plugin").id, "plugin");
	assert.equal(auth.authorizeTabAccess({ kind: "agent", threadId: "one", profile: plugin }, "plugin").id, "plugin");
	const second = browserGrantToken(auth.issueViewGrant(owner, binding, 60, false));
	assert.throws(() => auth.authorizeTabAccess(owner, "root", token), errorCode("not_found"));
	// Two concurrent ephemeral handoffs under the same owner session remain isolated and do not clobber each other.
	tabs.set("root-two", { id: "root-two", rootTabId: "root-two", owner: { kind: "ephemeral", handoffId: "handoff-two", attemptGen: 1 } });
	const secondHandoffToken = browserGrantToken(auth.issueViewGrant(owner, { handoffId: "handoff-two", rootTabId: "root-two", attemptGen: 1 }, 60, false));
	assert.equal(auth.authorizeTabAccess(owner, "root", second).id, "root");
	assert.equal(auth.authorizeTabAccess(owner, "root-two", secondHandoffToken).id, "root-two");
	assert.throws(() => auth.authorizeTabAccess(owner, "root-two", second), errorCode("not_found"));
	auth.revokeSession(owner.sessionHash);
	assert.throws(() => auth.authorizeTabAccess(owner, "root", second), errorCode("not_found"));
	assert.throws(() => auth.authorizeTabAccess(owner, "root-two", secondHandoffToken), errorCode("not_found"));
	const headers: Record<string, string> = { host: "internal" };
	const check = () => browserRequestProblem({ config: parseConfig({ web: { public_url: "https://public.example" } }) }, (k) => headers[k], "GET", true);
	assert.match(check()!, /cross-site/);
	headers.origin = "https://public.example";
	assert.equal(check(), undefined);
	headers["sec-fetch-dest"] = "iframe";
	assert.match(check()!, /frame/);
});

test("ephemeral Chromium uses the verified tmpfs for its profile and artifacts and cleans up on crash", realBrowser, async (t) => {
	const root = await detectTmpfsRoot();
	if (!root) return t.skip("no verified tmpfs");
	const stop = new AbortController();
	const launcher = await launchEphemeral({ executablePath: chromiumPath!, allowDisk: false, signal: stop.signal });
	t.after(launcher.close);
	assert.equal(await detectTmpfsRoot([launcher.root]), launcher.root);
	assert.equal(statSync(launcher.root).mode & 0o777, 0o700);
	assert.ok(existsSync(join(launcher.root, "artifacts")));
	const cdp = await launcher.browser.newBrowserCDPSession();
	const args = execFileSync("ps", ["-eo", "args"], { encoding: "utf8" }).split("\n")
		.find((line) => line.includes(`--user-data-dir=${launcher.root}/`) && line.includes("--remote-debugging-pipe"));
	assert.ok(args, "Chromium's user data directory is inside the attempt root");
	for (const flag of ["--disable-crash-reporter", "--no-crash-upload", "--disk-cache-size=1", "--media-cache-size=1"]) assert.ok(args.includes(flag));
	await cdp.send("Browser.crash").catch(() => undefined);
	await launcher.close();
	assert.equal(existsSync(launcher.root), false);
});

test("ephemeral launcher denies disk fallback by default, cleans failed starts and sweeps owned orphan roots", async (t) => {
	const signal = new AbortController().signal;
	await assert.rejects(launchEphemeral({ executablePath: process.execPath, allowDisk: false, signal, candidates: [] }), errorCode("no_tmpfs"));
	const root = directory(t);
	const executable = join(root, "fake-chromium");
	const observed = join(root, "observed");
	writeFileSync(executable, `#!/bin/sh\nprintf '%s' "$TMPDIR" > "${observed}"\nexit 1\n`, { mode: 0o700 });
	await assert.rejects(launchEphemeral({ executablePath: executable, allowDisk: true, signal, candidates: [] }), errorCode("no_browser"));
	const used = readFileSync(observed, "utf8");
	assert.match(used, /reelix-ephemeral-/);
	assert.equal(existsSync(used), false);
	const orphan = join(root, "reelix-ephemeral-orphan");
	const live = join(root, `reelix-ephemeral-${process.pid}-other`);
	for (const path of [orphan, live]) mkdirSync(path, { mode: 0o700 });
	await sweepEphemeralRoots([root]);
	assert.equal(existsSync(orphan), false);
	assert.equal(existsSync(live), true);
});

test("missing selected providers fail and opaque handles keep their original registration across switches", async (t) => {
	const app = fixture(t);
	const calls: string[] = [];
	const one = registerFixture(app, "first", calls);
	registerFixture(app, "second", calls);
	app.setConfig("browser.provider", "first");
	const running = await startPlugins([browserConsumer(t)], { app });
	t.after(running.close);
	const call = async (op: string, input = {}) => (await runOperation(app, `browser-consumer.${op}`, input, { actor: "owner:web" })).output;
	assert.equal(await call("external"), true);
	const first = await call("open") as { page: string };
	app.setConfig("browser.provider", "second");
	const second = await call("open") as { page: string };
	assert.notEqual(first.page, second.page);
	assert.match(first.page, /^page_/);
	assert.equal((await call("act", first) as { title: string }).title, "first");
	assert.equal((await call("act", second) as { title: string }).title, "second");
	app.setConfig("browser.provider", "unavailable");
	await assert.rejects(call("open"), /unavailable/);
	await call("close", second);
	one.unregister();
	registerFixture(app, "first", calls);
	await assert.rejects(call("act", first), /provider that opened this page has stopped/);
	assert.deepEqual(calls, ["first:open", "second:open", "first:same-provider-page-id", "second:same-provider-page-id", "second:close"]);
});

test("context capacity is reserved before launch and both pin types protect against idle and LRU", realBrowser, async (t) => {
	const { browser, app } = await browserFixture(t);
	app.setConfig("browser.max_contexts", 1);
	app.setConfig("browser.idle_minutes", 1);
	const provider = resolveBrowserProvider(app);
	const a = { plugin: "test", profile: "one" };
	const b = { plugin: "test", profile: "two" };
	const [first, racing] = await Promise.allSettled([provider.call("open", [a]), provider.call("open", [b])]);
	assert.equal(first.status, "fulfilled");
	assert.equal(racing.status, "rejected");
	assert.ok(errorCode("busy")(racing.reason));
	const tab = browser.builtinTabForPlugin(a.plugin, first.value.page);
	const question = addInbox(app, { kind: "question", title: "CAPTCHA", payload: { forPlugin: a.plugin } });
	browser.holdInbox(tab, question.id);
	await browser.evictIdle(tab.leasedAt + 61_000);
	assert.equal(tab.page.isClosed(), false);
	await assert.rejects(provider.call("open", [b]), errorCode("busy"));
	answerInbox(app, question.id, "1234", "owner:web");
	assert.equal(tab.holds.size, 0);

	let resume!: () => void;
	const pinned = browser.withTab(tab, () => new Promise<void>((done) => { resume = done; }));
	await delay(0);
	await browser.evictIdle(tab.leasedAt + 61_000);
	await assert.rejects(provider.call("open", [b]), errorCode("busy"));
	resume();
	await pinned;
	assert.equal(tab.page.isClosed(), false);
	const second = await provider.call("open", [b]);
	assert.equal(tab.page.isClosed(), true, "the unpinned least-recently-used slot is evicted");
	const next = browser.builtinTabForPlugin(b.plugin, second.page);
	browser.renew(next);
	await browser.evictIdle(next.leasedAt + 59_000);
	assert.equal(next.page.isClosed(), false);
	await browser.evictIdle(next.leasedAt + 61_000);
	assert.equal(next.page.isClosed(), true);
});

test("plugin Inbox questions hold owned pages until dismissal and reject forged handles", realBrowser, async (t) => {
	const running = await startPlugins([browserConsumer(t)], { browser: { chromium: chromiumPath, max_contexts: 1, idle_minutes: 1 } });
	t.after(running.close);
	const { app, browser } = running;
	const call = async (op: string, input = {}) => (await runOperation(app, `browser-consumer.${op}`, input, { actor: "owner:web" })).output;
	const opened = await call("open") as { page: string };
	assert.equal(await call("external"), false);
	await assert.rejects(call("ask", { page: "tab1" }), /not open for this plugin/);
	await call("ask", opened);
	assert.equal(listInbox(app).length, 1);
	const provider = resolveBrowserProvider(app);
	await browser.evictIdle(Date.now() + 61_000);
	await assert.rejects(provider.call("open", [plugin]), errorCode("busy"));
	dismissInbox(app, listInbox(app)[0]!.id);
	await provider.call("open", [plugin]);
	await assert.rejects(call("act", opened), /no such tab/);
});

test("the built-in service rebuilds only the changed proxy profile and rejects an unusable Chromium path", realBrowser, async (t) => {
	const { browser, app } = await browserFixture(t);
	const local = await site(t);
	const provider = resolveBrowserProvider(app);
	const first = await provider.call("open", [plugin]);
	await provider.call("act", [first.page, { do: "goto", url: local.url }]);
	const previous = browser.builtinTabForPlugin(plugin.plugin, first.page);
	await previous.page.evaluate(() => { document.cookie = "rebuild=kept"; });
	const system = await browser.openOwner(local.url);
	app.setConfig("proxy.per_service.test", "http://127.0.0.1:9");
	const second = await provider.call("open", [plugin]);
	const current = browser.builtinTabForPlugin(plugin.plugin, second.page);
	assert.equal(previous.page.isClosed(), true);
	assert.notEqual(current.page.context(), previous.page.context());
	assert.equal((await current.page.context().cookies(local.url))[0]?.value, "kept");
	assert.equal(browser.authorization.authorizeTabAccess(owner, system.id).page.isClosed(), false);
	app.setConfig("browser.chromium", "/no-such-browser-executable");
	await assert.rejects(provider.call("open", [{ ...plugin, profile: "later" }]), errorCode("no_browser"));
});

test("removeProfile cannot race a pending storage snapshot or leave legacy directories", realBrowser, async (t) => {
	const { browser, app } = await browserFixture(t);
	const provider = resolveBrowserProvider(app);
	const { folder, legacy } = profilePaths(app.paths, plugin);
	assert.equal(folder, join(app.paths.browser, "profiles", "plugins", plugin.plugin, plugin.profile));
	assert.notEqual(folder, profilePaths(app.paths, { kind: "system" }).folder);
	const { page } = await provider.call("open", [plugin]);
	const local = await site(t);
	await provider.call("act", [page, { do: "goto", url: local.url }]);
	const tab = browser.builtinTabForPlugin(plugin.plugin, page);
	assert.equal(statSync(folder).mode & 0o777, 0o700);
	for (const source of [...legacy, ...legacy.map((dir) => dir + ".migrated")]) mkdirSync(source, { recursive: true });
	const context = tab.page.context();
	const save = context.storageState.bind(context);
	let started!: () => void;
	let resume!: () => void;
	const saving = new Promise<void>((done) => { started = done; });
	const release = new Promise<void>((done) => { resume = done; });
	context.storageState = async (options) => {
		started();
		await release;
		return save(options);
	};
	const closing = provider.call("close", [page]);
	await saving;
	const deleting = provider.call("removeProfile", [plugin]);
	resume();
	await Promise.all([closing, deleting]);
	for (const path of [folder, ...legacy, ...legacy.map((dir) => dir + ".migrated")]) assert.equal(existsSync(path), false);
	const fresh = await provider.call("open", [plugin]);
	await provider.call("close", [fresh.page]);
	assert.equal(statSync(join(folder, "storageState.json")).mode & 0o777, 0o600);
});

test("offline migration restores cookies, localStorage and IndexedDB from an isolated copy", realBrowser, async (t) => {
	const { browser, app } = await browserFixture(t);
	const local = await site(t);
	const { folder, legacy } = profilePaths(app.paths, { kind: "system" });
	mkdirSync(legacy[0]!, { recursive: true });
	const original = legacy[1]!;
	const old = await chromium.launchPersistentContext(original, { executablePath: chromiumPath });
	try {
		await old.addCookies([{ name: "old", value: "cookie", url: local.url, httpOnly: true, expires: Date.now() / 1000 + 3600 }]);
		const page = await old.newPage();
		await page.goto(local.url);
		await page.evaluate(() => {
			localStorage.setItem("saved", "local");
			return new Promise<void>((done, reject) => {
				const request = indexedDB.open("migration", 1);
				request.onupgradeneeded = () => request.result.createObjectStore("contents").put("record", "key");
				request.onsuccess = () => { request.result.close(); done(); };
				request.onerror = () => reject(request.error);
			});
		});
	} finally {
		await old.close();
	}
	const migrated = await browser.openOwner(local.url);
	const tab = browser.authorization.authorizeTabAccess(owner, migrated.id);
	assert.deepEqual(await tab.page.context().cookies(local.url).then((items) => items.map((cookie) => [cookie.name, cookie.value, cookie.httpOnly])), [["old", "cookie", true]]);
	assert.equal(await tab.page.evaluate(() => localStorage.getItem("saved")), "local");
	assert.equal(await tab.page.evaluate(() => new Promise((done) => {
		const db = indexedDB.open("migration");
		db.onsuccess = () => {
			const read = db.result.transaction("contents").objectStore("contents").get("key");
			read.onsuccess = () => { db.result.close(); done(read.result); };
		};
	})), "record");
	assert.equal(JSON.parse(readFileSync(join(folder, "migration.json"), "utf8")).status, "completed");
	assert.equal(existsSync(original), false);
	assert.ok(existsSync(original + ".migrated"));
	assert.ok(existsSync(legacy[0] + ".migrated"));
	assert.equal(local.requests.filter((path) => path === "/").length, 2, "the migration did not navigate to the live server");
});

test("partial and failed migration retain source and only verified state can become the target", realBrowser, async (t) => {
	const root = directory(t);
	const browser = await chromium.launch({ executablePath: chromiumPath });
	t.after(() => browser.close());
	for (const status of ["partial", "failed"] as const) {
		const source = join(root, `source-${status}`);
		const target = join(root, `target-${status}`);
		const metadata = join(source, "Default", "IndexedDB", "unsupported_0.indexeddb.leveldb");
		mkdirSync(metadata, { recursive: true });
		const marker = join(metadata, "marker");
		writeFileSync(marker, "original");
		const result = await migrateBrowserProfile({
			folder: target, legacy: [source], executablePath: chromiumPath!, signal: new AbortController().signal,
			newContext: (options) => {
				assert.equal(options.offline, true);
				assert.equal(options.serviceWorkers, "block");
				assert.ok(options.storageState);
				if (status === "failed") throw new Error("restore rejected");
				return browser.newContext(options);
			},
			warn: () => {},
		});
		assert.equal(result, status);
		assert.equal(readFileSync(marker, "utf8"), "original");
		assert.equal(existsSync(source + ".migrated"), false);
		assert.equal(existsSync(join(target, "storageState.json")), status === "partial");
	}
});

test("named secret input is document-bound and the current turn is looked up dynamically", realBrowser, async (t) => {
	const local = await site(t);
	const other = await site(t);
	const secretValue = "secret-browser-value";
	let grant: InternalBrowserGrant | undefined = {
		...plugin, secrets: ["login"], secret: () => ({ value: secretValue, origin: local.url }),
	};
	assert.deepEqual(publicBrowserGrant(grant), { plugin: plugin.plugin, profile: plugin.profile, secrets: ["login"] });
	const { browser } = await browserFixture(t, () => grant);
	const agent = browser.agentCapability("agent", new AbortController().signal);
	const tab = await agent.tabFor();
	await agent.goto(tab.id, local.url);
	const page = browser.authorization.authorizeTabAccess(owner, tab.id).page;
	await agent.typeSecret(tab.id, { selector: "#field" }, "login");
	assert.equal(await page.locator("#field").inputValue(), secretValue);
	assert.doesNotMatch(await agent.eval(tab.id, "document.querySelector('#field').value"), new RegExp(secretValue));
	await page.locator("#field").fill("");
	const injection = assert.rejects(agent.typeSecret(tab.id, { selector: "#later" }, "login"), /Refused:.*original document/);
	let ownerRan = false;
	const userInput = browser.withTab(browser.authorization.authorizeTabAccess(owner, tab.id), async () => {
		ownerRan = true;
	});
	await delay(50);
	assert.equal(ownerRan, false, "owner input waits behind the exclusive action");
	await page.goto(other.url);
	await Promise.all([injection, userInput]);
	assert.equal(ownerRan, true);
	await page.locator("#field").fill("owner input");
	assert.equal(await page.locator("#field").inputValue(), "owner input");
	await assert.rejects(agent.typeSecret(tab.id, { selector: "#field" }, "login"), /Refused:/);
	grant = undefined;
	await assert.rejects(agent.typeSecret(tab.id, { selector: "#field" }, "login"), errorCode("not_found"));
});

test("agent file tools refuse working-folder symlinks that resolve elsewhere", realBrowser, async (t) => {
	const { browser } = await browserFixture(t);
	const local = await site(t, '<title>Upload</title><input type="file" id="upload">');
	const cwd = directory(t);
	const outside = directory(t);
	const file = join(outside, "secret.txt");
	writeFileSync(file, "outside");
	symlinkSync(file, join(cwd, "outside.txt"));
	symlinkSync(outside, join(cwd, "screenshots"));
	const agent = browser.agentCapability("agent", new AbortController().signal);
	const tab = await agent.tabFor();
	await agent.goto(tab.id, local.url);
	await assert.rejects(agent.uploadFromCwd(tab.id, { selector: "#upload" }, "outside.txt", cwd), errorCode("refused"));
	await assert.rejects(agent.screenshotToCwd(tab.id, cwd, {}), errorCode("refused"));
	writeFileSync(join(cwd, "valid.txt"), "inside");
	assert.equal(await agent.uploadFromCwd(tab.id, { selector: "#upload" }, "valid.txt", cwd), join(cwd, "valid.txt"));
});

test("disabling browser tools releases agent tabs while owner and plugin tabs remain available", realBrowser, async (t) => {
	const local = await site(t);
	const running = await startPlugins([resolve("plugins/browser"), resolve("plugins/sites")], { builtIn: [resolve("plugins/sites")], browser: { chromium: chromiumPath } });
	t.after(running.close);
	const session = await running.piSession({ threadId: "test-agent", kind: "chat" });
	await session.call("browser_open", { url: local.url });
	const ownerTab = await running.browser.openOwner(local.url);
	const provider = resolveBrowserProvider(running.app);
	const tracker = await provider.call("open", [{ plugin: "sites", profile: "sample" }]);
	await running.manager.disable("browser");
	assert.equal(running.info("sites").state, "active");
	assert.deepEqual(running.browser.list(owner).map((tab) => tab.id), [ownerTab.id]);
	assert.equal((await provider.call("act", [tracker.page, { do: "goto", url: local.url }])).title, "Local");
	assert.deepEqual((await running.piSession({ threadId: "new-agent", kind: "chat" })).tools, []);
});
