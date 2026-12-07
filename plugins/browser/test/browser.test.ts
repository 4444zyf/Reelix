import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startPlugins } from "@reelix/plugin-testing";
import { findChromium } from "../src/chromium.ts";

const DIR = new URL("..", import.meta.url).pathname;

/** Chromium processes using this profile folder. */
const chromiumsOf = (profile: string) => execFileSync("ps", ["-eo", "args"], { encoding: "utf8" }).split("\n").filter((l) => l.includes(profile) && !l.startsWith("ps ")).length;

test("the browser: tools in a session, the live view's routes and stream, the tab released at session end, Chromium closed when the plugin stops", { skip: !findChromium() && "no Chromium on this machine" }, async () => {
	const page = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<title>Local page</title><h1>Hello from a test page</h1><a href='/next'>Next</a>"));
	await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(page.address() as any).port}/`;
	const t = await startPlugins([DIR], { settings: { browser: { chromium: findChromium() } } });
	const cwd = mkdtempSync(join(tmpdir(), "reelix-browser-cwd-"));
	const profile = join(t.app.paths.pluginData, "browser", "chromium-profile");
	try {
		assert.equal(t.info("browser").state, "active");
		const s = await t.piSession({ threadId: "t_chat", kind: "chat", cwd });
		assert.deepEqual(s.tools, ["browser_open", "browser_snapshot", "browser_click", "browser_type", "browser_key", "browser_mouse", "browser_wait", "browser_screenshot", "browser_download", "browser_upload", "browser_eval", "browser_tabs", "browser_wait_for_answer", "browser_close"]);
		const opened = await s.call("browser_open", { url });
		assert.match(opened.content[0]!.text!, /Title: Local page[\s\S]*\[1\] a "Next" -> \/next[\s\S]*Hello from a test page/);
		assert.match(s.notices[0]!, /Browser \(tab1\) at http:\/\/127\.0\.0\.1/);
		const shot = await s.call("browser_screenshot");
		assert.ok(existsSync(shot.details.path) && shot.details.path.startsWith(join(cwd, "screenshots")), "files land in the session's folder");
		assert.ok(existsSync(profile), "the profile is in the plugin's own folder");

		const tabs = await (await t.route("browser", "GET", "/tabs")).json();
		assert.deepEqual(tabs.map((x: any) => [x.id, x.owner, x.url]), [["tab1", "t_chat", url]]);
		// The live view: a stream of frames, never a page.
		const ctrl = new AbortController();
		const res = await t.route("browser", "GET", "/tab1/stream", undefined, ctrl.signal);
		assert.match(res.headers.get("content-type")!, /^text\/event-stream/);
		assert.equal(res.headers.get("x-content-type-options"), "nosniff");
		const reader = res.body!.getReader();
		let got = "";
		while (!/event: frame\ndata: /.test(got)) got += new TextDecoder().decode((await reader.read()).value);
		assert.match(got, /"url":"http:\/\/127\.0\.0\.1/);
		ctrl.abort();
		await reader.cancel().catch(() => {});
		const input = await (await t.route("browser", "POST", "/tab1/input", { type: "goto", url: `${url}next` })).json();
		assert.equal(input.url, `${url}next`);
		assert.equal((await t.route("browser", "GET", "/nope/stream")).status, 400, "an unknown tab is refused");
		assert.equal((await t.route("browser", "GET", "/missing")).status, 404);

		// The session ends: its tab goes.
		t.app.pluginEvents.emit("session.ended", { threadId: "t_chat", kind: "chat" });
		for (let i = 0; i < 50 && (await (await t.route("browser", "GET", "/tabs")).json()).length; i++) await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(await (await t.route("browser", "GET", "/tabs")).json(), []);
		assert.ok(chromiumsOf(profile) > 0, "Chromium still runs until it is idle");
		assert.equal(t.info("browser").failures, 0);
	} finally {
		await t.close();
		page.close();
	}
	for (let i = 0; i < 100 && chromiumsOf(profile) > 0; i++) await new Promise((r) => setTimeout(r, 50));
	assert.equal(chromiumsOf(profile), 0, "Chromium closed when the plugin stopped");
	rmSync(cwd, { recursive: true, force: true });
});

test("ordinary browsing uses the owner's CDP browser and leaves it running", { skip: !findChromium() && "no Chromium on this machine" }, async () => {
	const port = await new Promise<number>((r) => {
		const s = createNetServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as { port: number }).port;
			s.close(() => r(p));
		});
	});
	const data = mkdtempSync(join(tmpdir(), "reelix-owner-browser-"));
	const own = spawn(findChromium()!, ["--headless=new", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${data}`, "--no-first-run", "about:blank"], { stdio: "ignore", detached: true });
	const page = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<title>Owner's page</title>"));
	await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(page.address() as any).port}/`;
	for (let i = 0; i < 100; i++) {
		if (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)) break;
		await new Promise((r) => setTimeout(r, 100));
	}
	const t = await startPlugins([DIR], { settings: { browser: { chromium: "", headed: false, cdp: `http://127.0.0.1:${port}` } } });
	try {
		const p = t.app.seams.provider("reelix:browser@1", "browser")!;
		assert.equal(p.impl.external, true);
		assert.match(p.label, /^Browser \(yours\)/);
		const session = await t.piSession({ threadId: "cdp", kind: "chat", cwd: data });
		await session.call("browser_open", { url });
		const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { url: string }[];
		assert.ok(targets.some((tab) => tab.url === url), "the page is in the owner's browser");
		assert.ok(!existsSync(join(t.app.paths.pluginData, "browser", "chromium-profile")), "ordinary browsing uses CDP");

	} finally {
		await t.close();
		page.close();
	}
	try {
		const left = async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { url: string }[]).filter((x) => x.url.startsWith(url)).length;
		for (let i = 0; i < 50 && (await left()); i++) await new Promise((r) => setTimeout(r, 100));
		assert.equal(await left(), 0, "Reelix's pages closed");
		assert.equal(own.exitCode, null, "the owner's browser still runs");
	} finally {
		// Its helper processes too: they write to the profile until they end.
		const exited = once(own, "exit");
		process.kill(-own.pid!, "SIGTERM");
		await exited;
		rmSync(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});


test("plugin profiles use persistent local Chromium even when CDP is configured", { skip: !findChromium() && "no Chromium on this machine" }, async () => {
	let cdpRequests = 0;
	const endpoint = createServer((_req, res) => {
		cdpRequests++;
		res.writeHead(503).end();
	});
	const tracker = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html", ...(req.url === "/login" ? { "set-cookie": "test_session=1; Path=/" } : {}) }).end("<a download href='/download'>Download</a>");
	});
	for (const server of [endpoint, tracker]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = (server: typeof endpoint) => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const t = await startPlugins([DIR], { settings: { browser: { chromium: findChromium(), cdp: address(endpoint) } } });
	try {
		const provider = t.app.seams.provider("reelix:browser@1", "browser")!;
		const profile = { plugin: "sites", profile: "tracker.example" };
		const first = await provider.call("open", [profile]);
		await provider.call("act", [first.page, { do: "goto", url: address(tracker) + "/login" }]);
		await provider.call("close", [first.page]);
		const next = await provider.call("open", [profile]);
		await provider.call("act", [next.page, { do: "goto", url: address(tracker) }]);
		assert.equal((await provider.call("act", [next.page, { do: "eval", expression: "document.cookie" }])).value, "test_session=1");
		await provider.call("removeProfile", [profile]);
		assert.equal(existsSync(join(t.app.paths.pluginData, "browser", "profiles", "sites", "tracker.example")), false);
		assert.equal(cdpRequests, 0);
	} finally {
		await t.close();
		endpoint.close();
		tracker.close();
	}
});
