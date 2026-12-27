import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { getRequestListener } from "@hono/node-server";
import { chromium } from "playwright-core";
import { Reelix, addInbox, dismissInbox } from "@reelix/core";
import { AgentHost, REPO_ROOT, type UiEvent } from "../src/agent/host.ts";
import { hashPassword, makeSessionCookie } from "../src/auth.ts";
import { BrowserHandoffManager } from "../src/browser/handoff.ts";
import { BrowserService, type BrowserTab } from "../src/browser/service.ts";
import { BrowserStreamHub } from "../src/browser/stream.ts";
import { webApp } from "../src/http.ts";

function makeApp(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "reelix-server-hardening-"));
	const app = new Reelix(root);
	app.plugins = {} as never;
	app.setSecret("web.password_hash", hashPassword("hardening-password"));
	app.setSecret("web.session_secret", "hardening-session-secret");
	t.after(() => {
		app.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	return { app, root };
}

function makeFakeTab(id: string, handoffId?: string) {
	const page = Object.assign(new EventEmitter(), {
		isClosed: () => false,
		close: async () => undefined,
	});
	const slot = {
		key: handoffId ? `ephemeral:${handoffId}` : "system",
		context: Object.assign(new EventEmitter(), { close: async () => undefined }),
		generation: 1,
		proxyKey: "",
		stop: new AbortController(),
		closing: false,
		lastUsedAt: Date.now(),
		inFlightPin: 0,
		creatingPage: 0,
		tabs: new Set<BrowserTab>(),
		redactions: new Set<string>(),
	};
	const tab = {
		id,
		rootTabId: id,
		owner: handoffId ? { kind: "ephemeral", handoffId, attemptGen: 1 } : { kind: "owner" },
		page,
		slot,
		leasedAt: Date.now(),
		viewers: 0,
		holds: new Set(),
		actions: { tail: Promise.resolve() },
		stop: new AbortController(),
		viewportMode: "desktop",
		title: "",
	} as unknown as BrowserTab;
	slot.tabs.add(tab);
	return { tab, slot, page };
}

async function startWebServer(t: TestContext, deps: Parameters<typeof webApp>[0]) {
	const server = createServer(getRequestListener(webApp(deps).fetch));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const base = `http://127.0.0.1:${addr.port}`;
	deps.app.setConfig("web.public_url", base);
	const cookie = makeSessionCookie(deps.app, false).split(";")[0]!;
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	});
	return { base, cookie };
}

function parseSseBlock(block: string): { id?: string; event?: string; data?: string } {
	const out: { id?: string; event?: string; data?: string } = {};
	const dataLines: string[] = [];
	for (const line of block.split("\n")) {
		if (line.startsWith("id:")) out.id = line.slice(3).trim();
		else if (line.startsWith("event:")) out.event = line.slice(6).trim();
		else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
	}
	if (dataLines.length) out.data = dataLines.join("\n");
	return out;
}

async function readSseEvents(
	res: Response,
	stop: (events: { id?: string; event?: string; data?: string }[]) => boolean,
	controller: AbortController,
): Promise<{ id?: string; event?: string; data?: string }[]> {
	const reader = res.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const events: { id?: string; event?: string; data?: string }[] = [];
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let idx: number;
			while ((idx = buffer.indexOf("\n\n")) !== -1) {
				const raw = buffer.slice(0, idx).replace(/\r/g, "");
				buffer = buffer.slice(idx + 2);
				if (!raw.trim()) continue;
				events.push(parseSseBlock(raw));
				if (stop(events)) {
					controller.abort();
					return events;
				}
			}
		}
	} catch (error) {
		if (!controller.signal.aborted) throw error;
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return events;
}

// ---------------------------------------------------------------- H13: SSE gap & backlog streaming

test("H13: host.subscribe detects gaps after trimming and reports currentSeq", (t) => {
	const { app, root } = makeApp(t);
	const host = new AgentHost(app, { piDir: join(root, "pi"), binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	t.after(() => host.dispose());

	const rt = {
		id: "t_gap",
		kind: "chat",
		actor: "agent:t_gap",
		seq: 100,
		running: false,
		listeners: new Set<(e: UiEvent) => void>(),
		events: Array.from({ length: 10 }, (_, i) => ({ type: "notice", seq: 91 + i, threadId: "t_gap", text: `e${91 + i}` } as UiEvent)),
		lastActivityAt: Date.now(),
	};
	host.threads.set(rt.id, rt as any);

	const trimmedGap = host.subscribe(rt.id, 50, () => {});
	assert.equal(trimmedGap.gap, true);
	assert.equal(trimmedGap.currentSeq, 100);
	assert.deepEqual(trimmedGap.backlog, []);
	trimmedGap.unsubscribe();

	const boundary = host.subscribe(rt.id, 90, () => {});
	assert.equal(boundary.gap, false);
	assert.equal(boundary.currentSeq, 100);
	assert.equal(boundary.backlog.length, 10);
	assert.equal(boundary.backlog[0]!.seq, 91);
	boundary.unsubscribe();

	const aheadGap = host.subscribe(rt.id, 101, () => {});
	assert.equal(aheadGap.gap, true);
	assert.equal(aheadGap.currentSeq, 100);
	aheadGap.unsubscribe();

	rt.events = [];
	const emptyGap = host.subscribe(rt.id, 99, () => {});
	assert.equal(emptyGap.gap, true);
	assert.equal(emptyGap.currentSeq, 100);
	emptyGap.unsubscribe();

	const atTip = host.subscribe(rt.id, 100, () => {});
	assert.equal(atTip.gap, false);
	assert.equal(atTip.backlog.length, 0);
	atTip.unsubscribe();

	clearTimeout((rt as any).idleTimer);
	clearTimeout((rt as any).trimTimer);
});

test("H13: /api/threads/:id/events emits snapshot_required on gap and streams >500 backlog events without overflowing", async (t) => {
	const { app, root } = makeApp(t);
	const host = new AgentHost(app, { piDir: join(root, "pi"), binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	t.after(() => host.dispose());

	const thread = host.createThread("SSE Test", "chat");
	const rt = {
		id: thread.id,
		kind: "chat",
		actor: `agent:${thread.id}`,
		seq: 650,
		running: false,
		listeners: new Set<(e: UiEvent) => void>(),
		events: Array.from({ length: 650 }, (_, i) => ({ type: "notice", seq: i + 1, threadId: thread.id, text: `msg-${i + 1}` } as UiEvent)),
		lastActivityAt: Date.now(),
	};
	host.threads.set(thread.id, rt as any);
	const origLoad = host.load.bind(host);
	host.load = async (id: string) => (id === thread.id ? (rt as any) : origLoad(id));

	const { base, cookie } = await startWebServer(t, { app, host, jobs: {} as never });

	// 1. Stream 650 backlog events (> SSE_MAX_QUEUE=500) cleanly without overflow.
	const ctrl1 = new AbortController();
	const res1 = await fetch(`${base}/api/threads/${thread.id}/events?after=0`, { headers: { cookie }, signal: ctrl1.signal });
	assert.equal(res1.status, 200);
	const backlogEvents = await readSseEvents(res1, (evs) => evs.length >= 650, ctrl1);
	assert.equal(backlogEvents.length, 650);
	assert.equal(backlogEvents[0]!.event, "ui");
	assert.equal(backlogEvents[0]!.id, "1");
	assert.equal(backlogEvents[649]!.id, "650");
	assert.ok(backlogEvents.every((e) => e.event === "ui"));

	// 2. After trimming, reconnecting with an older cursor receives snapshot_required and unsubscribes.
	rt.events = rt.events.slice(-50); // seq 601..650
	const ctrl2 = new AbortController();
	const res2 = await fetch(`${base}/api/threads/${thread.id}/events?after=100`, { headers: { cookie }, signal: ctrl2.signal });
	assert.equal(res2.status, 200);
	const gapEvents = await readSseEvents(res2, (evs) => evs.length >= 1, ctrl2);
	assert.equal(gapEvents[0]!.event, "snapshot_required");
	assert.deepEqual(JSON.parse(gapEvents[0]!.data!), { seq: 650, reason: "gap" });
	assert.equal(rt.listeners.size, 0);

	clearTimeout((rt as any).idleTimer);
	clearTimeout((rt as any).trimTimer);
});

// ---------------------------------------------------------------- M13: idle thread eviction

test("M13: opening a 7th thread while 6 threads are active/subscribed does not evict the 7th thread", (t) => {
	const { app, root } = makeApp(t);
	const host = new AgentHost(app, { piDir: join(root, "pi"), binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	t.after(() => host.dispose());

	for (let i = 1; i <= 6; i++) {
		const active = {
			id: `active_${i}`,
			kind: "chat",
			actor: `agent:active_${i}`,
			running: i <= 3,
			listeners: i > 3 ? new Set([() => {}]) : new Set(),
			pendingAsk: undefined,
			lastActivityAt: i,
			events: [],
			seq: 0,
			session: { dispose() {} },
		};
		host.threads.set(active.id, active as any);
	}

	const seventh = {
		id: "thread_7",
		kind: "chat",
		actor: "agent:thread_7",
		running: false,
		listeners: new Set(),
		pendingAsk: undefined,
		lastActivityAt: Date.now(),
		events: [],
		seq: 0,
		session: { dispose() {} },
	};
	host.threads.set(seventh.id, seventh as any);
	(host as any).evictIdleThreads(seventh.id);

	assert.equal(host.threads.size, 7);
	assert.ok(host.threads.has("thread_7"));

	// Verify 7 other idle threads evict only the oldest idle thread, never active/subscribed or protected.
	for (let i = 1; i <= 7; i++) {
		host.threads.set(`idle_${i}`, {
			id: `idle_${i}`,
			kind: "chat",
			actor: `agent:idle_${i}`,
			running: false,
			listeners: new Set(),
			pendingAsk: undefined,
			lastActivityAt: 100 + i,
			events: [],
			seq: 0,
			session: { dispose() {} },
		} as any);
	}
	(host as any).evictIdleThreads(seventh.id);
	assert.equal(host.threads.has("thread_7"), true);
	assert.equal(host.threads.has("idle_1"), false);
	for (let i = 2; i <= 7; i++) assert.equal(host.threads.has(`idle_${i}`), true);
	for (let i = 1; i <= 6; i++) assert.equal(host.threads.has(`active_${i}`), true);
});

// ---------------------------------------------------------------- M14: singleflight sharedBrowser

test("M14: concurrent sharedBrowser() calls launch Chromium only once", async (t) => {
	const { app } = makeApp(t);
	app.setConfig("browser.chromium", process.execPath);
	const browser = new BrowserService(app);
	t.after(() => browser.shutdownService());

	let launches = 0;
	const fakeBrowser = Object.assign(new EventEmitter(), {
		close: async () => undefined,
	});
	const origLaunch = chromium.launch;
	chromium.launch = (async () => {
		launches++;
		await delay(20);
		return fakeBrowser as any;
	}) as typeof chromium.launch;
	t.after(() => {
		chromium.launch = origLaunch;
	});

	const p1 = (browser as any).sharedBrowser();
	const p2 = (browser as any).sharedBrowser();
	const [b1, b2] = await Promise.all([p1, p2]);
	assert.equal(launches, 1);
	assert.equal(b1, fakeBrowser);
	assert.equal(b2, fakeBrowser);

	// Closing clears closingLocal so a later sharedBrowser() call does not hang.
	await (browser as any).closeLocalIfIdle();
	assert.equal((browser as any).closingLocal, undefined);
	const b3 = await (browser as any).sharedBrowser();
	assert.equal(launches, 2);
	assert.equal(b3, fakeBrowser);
});

// ---------------------------------------------------------------- M15: ephemeral attempt tokens

test("M15: closeEphemeral with stale token does not close or revoke a newer ephemeral session", async (t) => {
	const { app } = makeApp(t);
	const browser = new BrowserService(app);
	t.after(() => browser.shutdownService());

	const handoffId = "ho_token_test";
	const staleToken = Symbol("stale");
	const currentToken = Symbol("current");
	let closed = 0;
	const { tab, slot } = makeFakeTab("tab_ephem", handoffId);
	(tab.owner as any).attemptGen = 2;
	(slot as any).ephemeralToken = currentToken;
	(slot as any).ephemeral = { browser: {}, root: "/tmp/unused", close: async () => { closed++; } };
	(browser as any).tabs.set(tab.id, tab);
	(browser as any).slots.set(slot.key, slot);

	const cookie = browser.authorization.issueViewGrant(
		{ kind: "owner", sessionHash: "sess1" },
		{ handoffId, attemptGen: 2, rootTabId: tab.id },
		60,
		false,
	);
	const grantToken = /reelix_browser_grant=([^;]+)/.exec(cookie)?.[1];

	await browser.closeEphemeral(handoffId, staleToken);
	assert.equal(closed, 0);
	assert.ok((browser as any).slots.has(slot.key));
	assert.equal(browser.authorization.authorizeTabAccess({ kind: "owner", sessionHash: "sess1" }, tab.id, grantToken).id, tab.id);

	await browser.closeEphemeral(handoffId, currentToken);
	assert.equal(closed, 1);
	assert.equal((browser as any).slots.has(slot.key), false);
	assert.throws(() => browser.authorization.authorizeTabAccess({ kind: "owner", sessionHash: "sess1" }, tab.id, grantToken));
});

test("M15: concurrent startBuiltin calls serialize and superseded attempt closes only with its own token", async (t) => {
	const { app } = makeApp(t);
	app.setConfig("browser.allow_disk_ephemeral_oauth", true);
	const browser = new BrowserService(app);
	const streamHub = new BrowserStreamHub(browser);
	const handoffs = new BrowserHandoffManager(app, browser, streamHub);
	handoffs.start();
	t.after(async () => {
		await handoffs.shutdown();
		await streamHub.shutdown();
		await browser.shutdownService();
	});

	const closedCalls: { id: string; token: unknown }[] = [];
	const token1 = Symbol("ephem1");
	const token2 = Symbol("ephem2");
	const { tab: fakeTab1 } = makeFakeTab("tab_1", "placeholder");
	const { tab: fakeTab2 } = makeFakeTab("tab_2", "placeholder");
	(fakeTab1.slot as any).ephemeralToken = token1;
	(fakeTab2.slot as any).ephemeralToken = token2;
	let openCalls = 0;
	let releaseOpen!: () => void;
	const openGate = new Promise<void>((r) => { releaseOpen = r; });

	(browser as any).openEphemeral = async (owner: any) => {
		const n = ++openCalls;
		const tab = n === 1 ? fakeTab1 : fakeTab2;
		(tab.owner as any) = owner;
		(tab.slot as any).key = `ephemeral:${owner.handoffId}`;
		if (n === 1) await openGate;
		return tab;
	};
	(browser as any).closeEphemeral = async (id: string, token?: symbol | number) => {
		closedCalls.push({ id, token });
	};
	(browser as any).withTab = async () => undefined;

	const actor = { kind: "owner", sessionHash: "sess-handoff" } as const;
	const h = handoffs.startHandoff("reelix:model-login", {
		title: "Concurrent Builtin",
		presentation: "foreground",
		builtin: { url: "https://example.com/login", ephemeral: true },
		external: { url: "https://example.com/ext", callbacks: [{ kind: "manual_input", label: "Code" }] },
	});

	const p1 = handoffs.startBuiltin(actor, h.id, false);
	const p2 = handoffs.startBuiltin(actor, h.id, false);
	await delay(15);
	assert.equal(openCalls, 1);

	// Supersede p1 via startExternal before openEphemeral resolves.
	await handoffs.startExternal(actor, h.id, false);
	releaseOpen();
	await assert.rejects(p1, /another attempt/i);
	assert.equal(closedCalls.length, 1);
	assert.equal(closedCalls[0]!.id, h.id);
	assert.equal(closedCalls[0]!.token, token1);
	// p2 waited for p1 to finish and then ran cleanly with the handoff still open (attempt #2).
	const r2 = await p2;
	assert.equal(r2.view.state, "active_builtin");
	assert.equal(r2.tabId, "tab_2");
	assert.equal(openCalls, 2);
});

// ---------------------------------------------------------------- M16: unified hold cleanup

test("M16: holdInbox cleans up tab.holds, inboxHolds, and abort listeners on expiry, abort, tab close, and settlement", async (t) => {
	const { app } = makeApp(t);
	const browser = new BrowserService(app);
	t.after(() => browser.shutdownService());

	const setup = () => {
		const item = addInbox(app, { kind: "question", title: "Hold?", body: "Check", source: "system" });
		const { tab } = makeFakeTab(`tab_${item.id}`);
		(browser as any).tabs.set(tab.id, tab);
		const controller = new AbortController();
		let removedAbort = 0;
		const origRemove = controller.signal.removeEventListener.bind(controller.signal);
		controller.signal.removeEventListener = ((type: string, listener: any, options?: any) => {
			if (type === "abort") removedAbort++;
			return origRemove(type, listener, options);
		}) as typeof controller.signal.removeEventListener;
		return { item, tab, controller, getRemoved: () => removedAbort };
	};

	// 1. Expiry
	const exp = setup();
	browser.holdInbox(exp.tab, exp.item.id, 30, exp.controller.signal);
	assert.equal(exp.tab.holds.size, 1);
	assert.equal((browser as any).inboxHolds.has(exp.item.id), true);
	await delay(60);
	assert.equal(exp.tab.holds.size, 0);
	assert.equal((browser as any).inboxHolds.has(exp.item.id), false);
	assert.equal(exp.getRemoved(), 1);

	// 2. Abort signal
	const ab = setup();
	browser.holdInbox(ab.tab, ab.item.id, 60_000, ab.controller.signal);
	ab.controller.abort();
	assert.equal(ab.tab.holds.size, 0);
	assert.equal((browser as any).inboxHolds.has(ab.item.id), false);
	assert.equal(ab.getRemoved(), 1);

	// 3. Tab close / forgetTab
	const cl = setup();
	browser.holdInbox(cl.tab, cl.item.id, 60_000, cl.controller.signal);
	(browser as any).forgetTab(cl.tab);
	assert.equal(cl.tab.holds.size, 0);
	assert.equal((browser as any).inboxHolds.has(cl.item.id), false);
	assert.equal(cl.getRemoved(), 1);

	// 4. Inbox settlement event
	await browser.start();
	const st = setup();
	browser.holdInbox(st.tab, st.item.id, 60_000, st.controller.signal);
	dismissInbox(app, st.item.id);
	assert.equal(st.tab.holds.size, 0);
	assert.equal((browser as any).inboxHolds.has(st.item.id), false);
	assert.equal(st.getRemoved(), 1);
});

// ---------------------------------------------------------------- M22, M23, M25: HTTP endpoints

test("M22: /api/inbox/open-ids, pagination via before/limit, and /api/inbox/:id", async (t) => {
	const { app } = makeApp(t);
	const { base, cookie } = await startWebServer(t, { app, host: {} as never, jobs: {} as never });

	const createdIds: string[] = [];
	for (let i = 0; i < 105; i++) {
		const item = addInbox(app, { kind: "notice", title: `Notice ${i}`, source: "system" });
		app.db.prepare("UPDATE inbox SET created_at = ? WHERE id = ?").run(`2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`, item.id);
		createdIds.push(item.id);
	}
	const dismissed = addInbox(app, { kind: "notice", title: "Dismissed", source: "system" });
	dismissInbox(app, dismissed.id);

	const openRes = await fetch(`${base}/api/inbox/open-ids`, { headers: { cookie } });
	assert.equal(openRes.status, 200);
	const openBody = (await openRes.json()) as { ids: string[] };
	assert.equal(openBody.ids.length, 105);
	assert.equal(openBody.ids.includes(dismissed.id), false);

	const p1Res = await fetch(`${base}/api/inbox?limit=50`, { headers: { cookie } });
	assert.equal(p1Res.status, 200);
	const p1 = (await p1Res.json()) as { id: string; created_at: string }[];
	assert.equal(p1.length, 50);

	const last1 = p1[p1.length - 1]!;
	const p2Res = await fetch(`${base}/api/inbox?limit=50&before=${encodeURIComponent(`${last1.created_at}|${last1.id}`)}`, { headers: { cookie } });
	assert.equal(p2Res.status, 200);
	const p2 = (await p2Res.json()) as { id: string; created_at: string }[];
	assert.equal(p2.length, 50);

	const last2 = p2[p2.length - 1]!;
	const p3Res = await fetch(`${base}/api/inbox?limit=50&before=${encodeURIComponent(`${last2.created_at}|${last2.id}`)}`, { headers: { cookie } });
	assert.equal(p3Res.status, 200);
	const p3 = (await p3Res.json()) as { id: string; created_at: string }[];
	assert.equal(p3.length, 5);

	const seen = new Set([...p1, ...p2, ...p3].map((x) => x.id));
	assert.equal(seen.size, 105);

	const oneRes = await fetch(`${base}/api/inbox/${encodeURIComponent(createdIds[0]!)}`, { headers: { cookie } });
	assert.equal(oneRes.status, 200);
	assert.equal(((await oneRes.json()) as { id: string }).id, createdIds[0]);

	const missingRes = await fetch(`${base}/api/inbox/inb_does_not_exist`, { headers: { cookie } });
	assert.equal(missingRes.status, 404);

	const badCursorRes = await fetch(`${base}/api/inbox?before=badcursor`, { headers: { cookie } });
	assert.equal(badCursorRes.status, 400);
});

test("M23: /api/downloads?active_only=1 returns an older active transfer past 200 filed rows", async (t) => {
	const { app } = makeApp(t);
	const { base, cookie } = await startWebServer(t, { app, host: {} as never, jobs: {} as never });

	app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES (?, ?, ?, ?)").run(
		"aaaa1111",
		"Old Active Movie",
		"downloading",
		"2025-01-01T00:00:00.000Z",
	);
	const insertFiled = app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES (?, ?, ?, ?)");
	for (let i = 0; i < 205; i++) {
		insertFiled.run(
			`f${String(i).padStart(7, "0")}`,
			`Filed ${i}`,
			"filed",
			new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
		);
	}

	const res = await fetch(`${base}/api/downloads?active_only=1`, { headers: { cookie } });
	assert.equal(res.status, 200);
	const rows = (await res.json()) as { hash: string; state: string }[];
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.hash, "aaaa1111");
	assert.equal(rows[0]!.state, "downloading");

	const pagedRes = await fetch(`${base}/api/downloads?all=1&limit=10&offset=5`, { headers: { cookie } });
	assert.equal(pagedRes.status, 200);
	const paged = (await pagedRes.json()) as { hash: string }[];
	assert.equal(paged.length, 10);
});

test("M25: /api/library?untracked=0 returns untracked_folders: []", async (t) => {
	const { app, root } = makeApp(t);
	const moviesDir = join(root, "movies");
	const untracked = join(moviesDir, "Untracked Movie (2024)");
	mkdirSync(untracked, { recursive: true });
	app.setConfig("library.movies", [{ path: moviesDir }]);

	const { base, cookie } = await startWebServer(t, { app, host: {} as never, jobs: {} as never });

	const fullRes = await fetch(`${base}/api/library`, { headers: { cookie } });
	assert.equal(fullRes.status, 200);
	const full = (await fullRes.json()) as { untracked_folders: string[] };
	assert.deepEqual(full.untracked_folders, [untracked]);

	const skippedRes = await fetch(`${base}/api/library?untracked=0`, { headers: { cookie } });
	assert.equal(skippedRes.status, 200);
	const skipped = (await skippedRes.json()) as { untracked_folders: string[] };
	assert.deepEqual(skipped.untracked_folders, []);
});
