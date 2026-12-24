import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { getRequestListener } from "@hono/node-server";
import { Reelix } from "@reelix/core";
import type { CDPSession } from "playwright-core";
import { WebSocket, type RawData } from "ws";
import { hashPassword, makeSessionCookie } from "../src/auth.ts";
import { browserOwner } from "../src/browser/auth.ts";
import { findChromium } from "../src/browser/chromium.ts";
import { attachBrowserUpgrade } from "../src/browser/routes.ts";
import { BrowserService, type BrowserTab } from "../src/browser/service.ts";
import { BrowserStreamHub } from "../src/browser/stream.ts";
import { webApp } from "../src/http.ts";

const password = "browser-test-password";
const executable = findChromium(process.env.REELIX_CHROMIUM);
const realBrowser = { skip: !executable && "no Chromium on this machine", timeout: 35_000 };
const prefix = "/api/browser/tabs";

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "reelix-browser-stream-"));
	const app = new Reelix(root);
	app.plugins = {} as never;
	app.setSecret("web.password_hash", hashPassword(password));
	app.setSecret("web.session_secret", "browser-test-session");
	if (executable) app.setConfig("browser.chromium", executable);
	const browser = new BrowserService(app);
	await browser.start();
	const streamHub = new BrowserStreamHub(browser);
	const deps = { app, browser, streamHub, host: {} as never, jobs: {} as never };
	const server = createServer(getRequestListener(webApp(deps).fetch));
	const detach = attachBrowserUpgrade(server, deps);
	const site = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html" }).end(
			`<!doctype html><title>Local target</title><p id="copy">Copy this selection</p>
			<input id="input"><a href="/next">Next</a><a href="/popup" target="_blank" rel="opener">Popup</a>
			<a href="/anonymous" target="_blank" rel="noopener">Anonymous popup</a><p>${req.url}</p>`,
		);
	});
	t.after(async () => {
		detach();
		await streamHub.shutdown();
		await browser.shutdownService();
		server.closeAllConnections();
		site.closeAllConnections();
		await Promise.all([new Promise<void>((done) => server.close(() => done())), new Promise<void>((done) => site.close(() => done()))]);
		app.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	const [base, target] = await Promise.all([listen(server), listen(site)]);
	const session = makeSessionCookie(app, false).split(";")[0]!;
	const actor = browserOwner(app, session)!;
	function request(path: string, options: { cookie?: string; method?: string; body?: object; signal?: AbortSignal } = {}) {
		return fetch(base + path, {
			method: options.method ?? (options.body ? "POST" : "GET"),
			headers: { cookie: options.cookie ?? session, ...(options.body ? { "content-type": "application/json" } : {}) },
			body: options.body && JSON.stringify(options.body),
			signal: options.signal,
		});
	}
	async function open() {
		const res = await request(prefix + "/open", { body: { url: target } });
		assert.equal(res.status, 200);
		const { id } = await res.json() as { id: string };
		return browser.authorization.authorizeTabAccess(actor, id);
	}
	async function ephemeral(handoffId: string) {
		const tab = await browser.openEphemeral({ kind: "ephemeral", handoffId, attemptGen: 1 }, { proxy: null });
		await tab.page.goto(target + "/oauth?credential=hidden#secret-fragment");
		const grant = browser.authorization.issueViewGrant(actor, { handoffId, attemptGen: 1, rootTabId: tab.id }, 60, false).split(";")[0]!;
		return { tab, cookie: session + "; " + grant };
	}
	return { app, browser, streamHub, base, target, session, actor, request, open, ephemeral };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Message = { type?: string; [key: string]: unknown };

async function eventually<T>(read: () => T | undefined | Promise<T | undefined>, message: string): Promise<T> {
	for (let i = 0; i < 250; i++) {
		const value = await read();
		if (value !== undefined) return value;
		await delay(20);
	}
	throw new Error(message);
}

function socket(
	f: Fixture, tab: BrowserTab, viewerId: string,
	headers: Record<string, string> = { Origin: f.base, Cookie: f.session }, connGen = 1,
) {
	const url = f.base.replace(/^http/, "ws") + `${prefix}/${tab.id}/ws?viewerId=${viewerId}&connGen=${connGen}`;
	const ws = new WebSocket(url, { headers });
	const frames: Buffer[] = [];
	const controls: Message[] = [];
	const closed = new Promise<void>((resolve) => ws.on("close", resolve));
	// Expected rejections are surfaced through unexpected-response below.
	ws.on("error", () => undefined);
	ws.on("message", (message: RawData, binary) => {
		assert.ok(Buffer.isBuffer(message));
		if (binary) frames.push(message);
		else controls.push(JSON.parse(message.toString()));
	});
	const status = new Promise<number>((resolve, reject) => {
		ws.on("open", () => resolve(101));
		ws.on("unexpected-response", (_request, response) => {
			response.resume();
			resolve(response.statusCode!);
			ws.terminate();
		});
		ws.on("error", reject);
	});
	let inputSeq = 0;
	return {
		ws, status, frames, controls, closed,
		nextFrame: (index = 0) => eventually(() => frames[index], "WebSocket frame did not arrive"),
		control: (type: string, predicate: (control: Message) => boolean = () => true) =>
			eventually(() => controls.find((control) => control.type === type && predicate(control)), `Missing WebSocket ${type}`),
		send: (message: Message) => ws.send(JSON.stringify({ viewerId, connGen, inputSeq: ++inputSeq, ...message })),
	};
}

async function sse(f: Fixture, tab: BrowserTab, viewerId: string, cookie?: string, connGen = 1) {
	const response = await f.request(`${prefix}/${tab.id}/stream?viewerId=${viewerId}&connGen=${connGen}`, { cookie, signal: AbortSignal.timeout(20_000) });
	assert.equal(response.status, 200);
	assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
	const reader = response.body!.getReader();
	const messages: { event: string; data: Message }[] = [];
	const closed = (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buffer += decoder.decode(chunk.value, { stream: true });
				let end: number;
				while ((end = buffer.indexOf("\n\n")) >= 0) {
					const [event, data] = buffer.slice(0, end).split("\n");
					if (event?.startsWith("event: ") && data?.startsWith("data: ")) {
						messages.push({ event: event.slice(7), data: JSON.parse(data.slice(6)) });
					}
					buffer = buffer.slice(end + 2);
				}
			}
		} catch (error) {
			if (error instanceof DOMException && error.name === "TimeoutError") throw error;
			// Revocation aborts the response instead of flushing any queued frames.
		}
	})();
	void closed.catch(() => undefined);
	return {
		closed, stop: () => reader.cancel(), messages,
		event: (event: string, predicate: (message: Message) => boolean = () => true) =>
			eventually(() => messages.find((m) => m.event === event && predicate(m.data))?.data, `Missing SSE ${event}`),
		post: (inputSeq: number, body: Message) => f.request(`${prefix}/${tab.id}/${body.type === "ack" ? "ack" : "input"}`,
			{ cookie, body: { viewerId, connGen, inputSeq, ...body } }),
	};
}

function frameHeader(frame: Buffer, previous = 0) {
	assert.ok(frame.length > 10);
	assert.equal(frame[0], 0x01);
	assert.equal(frame[1], 1);
	assert.ok(frame.readUInt16LE(2) > 0);
	assert.ok(frame.readUInt16LE(4) > 0);
	const seq = frame.readUInt32LE(6);
	assert.ok(seq > previous);
	return seq;
}

test("real WebSocket upgrade rejects cross-site, frame, and unauthenticated requests and streams JPEG frames", realBrowser, async (t) => {
	const f = await fixture(t);
	const tab = await f.open();
	for (const [i, [headers, status]] of [
		[{ Cookie: f.session }, 403],
		[{ Origin: "https://foreign.test", Cookie: f.session }, 403],
		[{ Origin: f.base, Cookie: f.session, "Sec-Fetch-Dest": "iframe" }, 403],
		[{ Origin: f.base }, 401],
	].entries()) {
		assert.equal(await socket(f, tab, `rejected-${i}`, headers as Record<string, string>).status, status);
	}
	const first = socket(f, tab, "first");
	assert.equal(await first.status, 101);
	const frame = await first.nextFrame();
	const seq = frameHeader(frame);
	assert.deepEqual([...frame.subarray(10, 12)], [0xff, 0xd8]);
	assert.equal(frame.readUInt16LE(2), 1280);
	assert.equal(frame.readUInt16LE(4), 860);
	const meta = await first.control("meta");
	assert.equal(meta.tabId, tab.id);
	first.send({ type: "ack", frameSeq: seq });
	await tab.page.locator("body").evaluate((element) => { element.style.background = "red"; });
	frameHeader(await first.nextFrame(1), seq);
	assert.equal((await f.request("/api/browser/status")).status, 200);
});

test("one CDP session, instant cached and captured frames, separate CDP credit, bounded slow viewers and idle detach", realBrowser, async (t) => {
	const f = await fixture(t);
	const tab = await f.open();
	const cdp = new EventEmitter();
	const calls: { method: string; params?: Record<string, unknown> }[] = [];
	const payload = Buffer.from("test image").toString("base64");
	let sessions = 0;
	Object.assign(cdp, {
		send: async (method: string, params?: Record<string, unknown>) => {
			calls.push({ method, params });
			if (method === "Page.captureScreenshot") return { data: payload };
			if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
			return {};
		},
		detach: async () => { calls.push({ method: "detach" }); },
	});
	t.mock.method(tab.page.context(), "newCDPSession", async () => {
		sessions++;
		return cdp as unknown as CDPSession;
	});
	const fast = socket(f, tab, "fast");
	assert.equal(await fast.status, 101);
	const first = frameHeader(await fast.nextFrame());
	assert.equal(calls.filter(({ method }) => method === "Page.captureScreenshot").length, 1);
	const slow = socket(f, tab, "slow");
	assert.equal(await slow.status, 101);
	assert.equal(frameHeader(await slow.nextFrame()), first);
	assert.equal(sessions, 1);
	assert.deepEqual(calls.find(({ method }) => method === "Page.startScreencast")?.params,
		{ format: "jpeg", quality: 70, everyNthFrame: 1 });
	const slowViewer = [...f.streamHub["viewers"].values()].find((viewer) => viewer.connection.viewerId === "slow")!;
	t.mock.method(slowViewer.transport, "bufferedAmount", () => 513 * 1024);
	slow.send({ type: "ack", frameSeq: first });
	fast.send({ type: "ack", frameSeq: first });
	await eventually(() => slowViewer.inFlightFrameSeq === undefined ? true : undefined, "Slow viewer did not release frame credit");
	cdp.emit("Page.screencastFrame", { sessionId: 11, data: payload, metadata: {} });
	const second = frameHeader(await fast.nextFrame(1), first);
	cdp.emit("Page.screencastFrame", { sessionId: 12, data: payload, metadata: {} });
	cdp.emit("Page.screencastFrame", { sessionId: 13, data: payload, metadata: {} });
	assert.equal(fast.frames.length, 2);
	assert.equal(slow.frames.length, 1);
	fast.send({ type: "ack", frameSeq: second });
	assert.equal(frameHeader(await fast.nextFrame(2), second), second + 2);
	assert.deepEqual(calls.filter(({ method }) => method === "Page.screencastFrameAck").map(({ params }) => params?.sessionId), [11, 12, 13]);
	fast.ws.close();
	slow.ws.close();
	await Promise.all([fast.closed, slow.closed]);
	assert.ok(!calls.some(({ method }) => method === "detach"));
	await delay(5100);
	assert.deepEqual(calls.slice(-2).map(({ method }) => method), ["Page.stopScreencast", "detach"]);
});

test("HTTP fallback streams frames, orders inputs across acknowledgements, copies on request, and closes", realBrowser, async (t) => {
	const f = await fixture(t);
	const tab = await f.open();
	const view = await sse(f, tab, "fallback");
	const observer = await sse(f, tab, "observer");
	assert.equal((await view.event("meta")).tabId, tab.id);
	const first = await view.event("frame");
	assert.equal(first.format, "jpeg");
	assert.ok(Buffer.from(String(first.data), "base64").length > 10);
	await tab.page.locator("#input").focus();
	assert.equal((await view.post(3, { type: "ack", frameSeq: first.frameSeq })).status, 200);
	assert.equal((await view.post(1, { type: "text", text: "A" })).status, 200);
	assert.equal((await view.post(2, { type: "text", text: "B" })).status, 200);
	assert.equal((await view.post(2, { type: "text", text: "ignored" })).status, 409);
	assert.equal(await tab.page.locator("#input").inputValue(), "AB");
	await view.event("frame", ({ frameSeq }) => Number(frameSeq) > Number(first.frameSeq));
	await tab.page.locator("#copy").evaluate((element) => {
		const range = document.createRange();
		range.selectNodeContents(element);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
	});
	assert.ok(!view.messages.some(({ event }) => event === "clipboard"));
	assert.equal((await view.post(4, { type: "copy" })).status, 200);
	assert.equal((await view.event("clipboard")).text, "Copy this selection");
	assert.ok(!observer.messages.some(({ event }) => event === "clipboard"));
	for (const [i, url] of ["javascript:alert(1)", "file:///tmp/no"].entries()) {
		assert.equal((await view.post(5 + i, { type: "nav", action: "goto", url })).status, 400);
	}
	const replacement = await sse(f, tab, "fallback", undefined, 2);
	await view.closed;
	assert.equal((await view.post(7, { type: "text", text: "stale" })).status, 409);
	assert.equal((await f.request(`${prefix}/${tab.id}`, { method: "DELETE" })).status, 200);
	assert.equal((await replacement.event("closed")).tabId, tab.id);
	assert.equal((await observer.event("closed")).tabId, tab.id);
	assert.equal((await f.request(`${prefix}/${tab.id}/meta`)).status, 404);
});

test("ephemeral grants guard all transports and list only the redacted popup tree", realBrowser, async (t) => {
	const f = await fixture(t);
	await f.open();
	const { tab, cookie } = await f.ephemeral("oauth");
	const other = await f.ephemeral("other");
	const path = `${prefix}/${tab.id}`;
	for (const rejected of [f.session, f.session + "; reelix_browser_grant=" + "x".repeat(43), other.cookie]) {
		assert.equal(await socket(f, tab, "missing-grant", { Origin: f.base, Cookie: rejected }).status, 404);
		assert.equal((await f.request(path + "/stream?viewerId=denied&connGen=1", { cookie: rejected })).status, 404);
		assert.equal((await f.request(path + "/meta", { cookie: rejected })).status, 404);
		assert.equal((await f.request(path + "/input", { cookie: rejected, body: { type: "copy" } })).status, 404);
		assert.equal((await f.request(path + "/ack", { cookie: rejected, body: { type: "ack" } })).status, 404);
	}
	const legacy = `/api/plugins/browser/${tab.id}`;
	assert.equal((await f.request(legacy + "/stream", { cookie })).status, 400);
	assert.equal((await f.request(legacy + "/input", { cookie, body: { type: "click", x: 0, y: 0 } })).status, 400);
	const listed = await (await f.request(prefix, { cookie })).json() as { id: string }[];
	assert.ok(!listed.some(({ id }) => id === tab.id || id === other.tab.id));
	assert.equal((await f.request(path, { cookie, method: "DELETE" })).status, 404);
	assert.equal((await f.request(path + "/meta", { cookie: "" })).status, 401);
	const view = socket(f, tab, "granted", { Origin: f.base, Cookie: cookie });
	assert.equal(await view.status, 101);
	const meta = await view.control("meta");
	assert.equal(meta.redacted, true);
	assert.equal(meta.handoffId, "oauth");
	assert.equal(meta.url, f.target + "/oauth");
	assert.deepEqual((meta.tabs as { id: string; url: string }[]).map(({ id, url }) => ({ id, url })), [{ id: tab.id, url: f.target + "/oauth" }]);
	assert.doesNotMatch(JSON.stringify(meta), /credential|secret-fragment/);
	assert.equal((await f.request(path + "/meta", { cookie })).status, 200);
	const fallback = await sse(f, tab, "granted-sse", cookie);
	await fallback.event("frame");
	assert.equal((await fallback.post(1, { type: "copy" })).status, 200);
	assert.equal((await fallback.event("clipboard")).text, "");
});

for (const endpoint of ["logout", "password"] as const) {
	test(`${endpoint} disconnects WebSocket and SSE and zeroes ephemeral frames`, realBrowser, async (t) => {
		const f = await fixture(t);
		const { tab, cookie } = await f.ephemeral("to-revoke");
		const live = socket(f, tab, "revoked-ws", { Origin: f.base, Cookie: cookie });
		assert.equal(await live.status, 101);
		await live.nextFrame();
		const fallback = await sse(f, tab, "revoked-sse", cookie);
		await fallback.event("frame");
		const state = f.streamHub["streams"].get(tab.id)!;
		const frame = state.latestFrame!.data;
		assert.ok(frame.some((byte) => byte !== 0));
		const response = await f.request(`/api/${endpoint}`, {
			cookie, method: "POST", body: endpoint === "password" ? { current: password, password: password + "2" } : undefined,
		});
		assert.equal(response.status, 200);
		assert.ok(response.headers.getSetCookie().some((entry) => /reelix_browser_grant=.*Max-Age=0/.test(entry)));
		assert.equal(state.latestFrame, undefined);
		assert.ok(frame.every((byte) => byte === 0));
		await Promise.race([Promise.all([live.closed, fallback.closed]), delay(2000).then(() => assert.fail("Revoked stream remained open"))]);
		assert.equal((await f.request(`${prefix}/${tab.id}/meta`, { cookie })).status, endpoint === "logout" ? 404 : 401);
	});
}

test("popups retain their opener, broadcast navigation and close, and attribute a noopener page in an exclusive context", realBrowser, async (t) => {
	const f = await fixture(t);
	const tab = await f.open();
	const root = socket(f, tab, "root");
	assert.equal(await root.status, 101);
	await root.control("meta");
	const popupPage = tab.page.waitForEvent("popup");
	await tab.page.locator('a[href="/popup"]').click();
	const popup = await popupPage;
	const popupId = await eventually(() => f.browser.list(f.actor).find((entry) => entry.openerTabId === tab.id)?.id, "Popup was not adopted");
	const popupTab = f.browser.authorization.authorizeTabAccess(f.actor, popupId);
	assert.equal(popupTab.page, popup);
	assert.equal(popupTab.isPopup, true);
	const child = socket(f, popupTab, "child");
	assert.equal(await child.status, 101);
	assert.equal((await child.control("meta")).openerTabId, tab.id);
	await popup.goto(f.target + "/next");
	await root.control("meta", (message) => (message.tabs as { id: string; url: string }[]).some(({ id, url }) => id === popupId && url.endsWith("/next")));
	const beforeClose = root.controls.length;
	await popup.close();
	assert.equal((await child.control("closed")).tabId, popupId);
	await eventually(() => root.controls.slice(beforeClose).find((m) => m.type === "meta" && (m.tabs as { id: string }[]).length === 1), "Root did not receive popup removal meta");
	const contextPage = tab.page.context().waitForEvent("page");
	await tab.page.locator('a[href="/anonymous"]').click();
	const anonymous = await contextPage;
	assert.equal(await anonymous.evaluate(() => window.opener), null);
	const anonymousTab = await eventually(() => f.browser.list(f.actor).find((entry) => entry.url.endsWith("/anonymous")), "Noopener popup was not adopted");
	assert.equal(anonymousTab.openerTabId, tab.id);
	assert.equal(anonymousTab.isPopup, true);
	const orphanPage = await tab.page.context().newPage();
	await orphanPage.goto(f.target + "/orphan");
	assert.equal((await orphanPage.opener()) === null, true);
	const orphan = await eventually(() => f.browser.list(f.actor).find((entry) => entry.url.endsWith("/orphan")), "Orphan page was not adopted");
	assert.equal(orphan.openerTabId, tab.id);
	assert.equal(orphan.isPopup, true);
});

test("viewport emulates touch in the same context, locks agent tabs, and enforces viewer and message quotas", realBrowser, async (t) => {
	const f = await fixture(t);
	const tab = await f.open();
	const context = tab.page.context();
	const commands: { method: string; params: unknown }[] = [];
	const attach = context.newCDPSession.bind(context);
	t.mock.method(context, "newCDPSession", async (page: BrowserTab["page"]) => {
		const cdp = await attach(page);
		const send = cdp.send.bind(cdp);
		t.mock.method(cdp, "send", (method: string, params: unknown) => {
			commands.push({ method, params });
			return Reflect.apply(send, cdp, [method, params]);
		});
		return cdp;
	});
	const view = await sse(f, tab, "viewport");
	const frame = await view.event("frame");
	assert.equal((await view.post(1, { type: "ack", frameSeq: frame.frameSeq })).status, 200);
	await tab.page.locator("#input").fill("preserved");
	assert.equal((await view.post(2, { type: "viewport", mode: "mobile" })).status, 200);
	await view.event("meta", (message) => (message.viewport as { mode: string }).mode === "mobile");
	assert.deepEqual(tab.page.viewportSize(), { width: 412, height: 820 });
	assert.equal(await tab.page.evaluate(() => navigator.maxTouchPoints), 1);
	assert.equal((await view.post(3, { type: "viewport", mode: "desktop" })).status, 200);
	assert.deepEqual(tab.page.viewportSize(), { width: 1280, height: 860 });
	assert.equal(await tab.page.evaluate(() => navigator.maxTouchPoints), 0);
	assert.equal(tab.page.context(), context);
	assert.equal(await tab.page.locator("#input").inputValue(), "preserved");
	assert.deepEqual(commands.filter(({ method }) => method === "Emulation.setTouchEmulationEnabled").map(({ params }) => params),
		[{ enabled: true }, { enabled: false }]);
	assert.ok(commands.some(({ method, params }) => method === "Page.startScreencast" && (params as { quality: number }).quality === 65));

	const agent = f.browser.agentCapability("agent-view", new AbortController().signal);
	const agentTab = f.browser.authorization.authorizeTabAccess(f.actor, (await agent.tabFor()).id);
	const locked = await sse(f, agentTab, "locked");
	assert.equal(((await locked.event("meta")).viewport as { locked: boolean }).locked, true);
	assert.equal((await locked.post(1, { type: "viewport", mode: "mobile" })).status, 403);
	assert.equal((await locked.post(2, { type: "tab", action: "new" })).status, 403);
	for (let i = 0; i < 3; i++) assert.equal(await socket(f, tab, `extra-${i}`).status, 101);
	assert.equal(await socket(f, tab, "fifth").status, 429);
	assert.equal((await f.request(`${prefix}/${tab.id}/stream?viewerId=sse-fifth&connGen=1`)).status, 429);
	const flood = socket(f, agentTab, "rate-limited");
	assert.equal(await flood.status, 101);
	for (let i = 0; i < 121; i++) flood.send({ type: "unknown" });
	await flood.control("error", ({ message }) => /Too many/.test(String(message)));
	await flood.closed;
});
