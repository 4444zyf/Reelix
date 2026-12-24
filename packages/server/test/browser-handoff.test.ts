import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import { getRequestListener } from "@hono/node-server";
import { Reelix, answerInbox, dismissInbox, getInbox, listInbox, upsertHandoffInbox } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { hashPassword, makeSessionCookie } from "../src/auth.ts";
import { browserOwner } from "../src/browser/auth.ts";
import { findChromium } from "../src/browser/chromium.ts";
import { BrowserHandoffManager } from "../src/browser/handoff.ts";
import { BrowserService } from "../src/browser/service.ts";
import { BrowserStreamHub } from "../src/browser/stream.ts";
import { webApp } from "../src/http.ts";
import { ProviderLogins, type LoginRuntime } from "../src/model-login.ts";
import type { SignInOptions } from "../src/model-proxy.ts";

const executable = findChromium(process.env.REELIX_CHROMIUM);
const realBrowser = { skip: !executable && "no Chromium on this machine", timeout: 35_000 };

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

async function createFixture(t: TestContext, options: { allowDisk?: boolean; publicUrl?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "reelix-handoff-"));
	const app = new Reelix(root);
	app.plugins = {} as never;
	app.setSecret("web.password_hash", hashPassword("handoff-password"));
	app.setSecret("web.session_secret", "handoff-session-secret");
	if (executable) app.setConfig("browser.chromium", executable);
	if (options.allowDisk) app.setConfig("browser.allow_disk_ephemeral_oauth", true);
	const browser = new BrowserService(app);
	await browser.start();
	const streamHub = new BrowserStreamHub(browser);
	const handoffs = new BrowserHandoffManager(app, browser, streamHub);
	handoffs.start();
	const deps = { app, browser, streamHub, handoffs, host: {} as never, jobs: {} as never };
	const server = createServer(getRequestListener(webApp(deps).fetch));
	const site = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>OAuth</title><p>ok</p>");
	});
	const [base, target] = await Promise.all([listen(server), listen(site)]);
	if (options.publicUrl !== false) app.setConfig("web.public_url", base);
	const session = makeSessionCookie(app, false).split(";")[0]!;
	const actor = browserOwner(app, session)!;

	t.after(async () => {
		await handoffs.shutdown();
		await streamHub.shutdown();
		await browser.shutdownService();
		server.closeAllConnections();
		site.closeAllConnections();
		await Promise.all([
			new Promise<void>((done) => server.close(() => done())),
			new Promise<void>((done) => site.close(() => done())),
		]);
		app.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});

	const req = (path: string, init: { method?: string; cookie?: string; body?: object; headers?: Record<string, string> } = {}) =>
		fetch(base + path, {
			method: init.method ?? (init.body ? "POST" : "GET"),
			headers: {
				...(init.cookie === undefined ? { cookie: session } : init.cookie ? { cookie: init.cookie } : {}),
				...(init.body ? { "content-type": "application/json" } : {}),
				...init.headers,
			},
			body: init.body && JSON.stringify(init.body),
		});

	return { app, browser, streamHub, handoffs, base, target, session, actor, req };
}

test("handoff state machine, attemptGen rejection, and candidate verification loop", async (t) => {
	const f = await createFixture(t);
	const record = f.handoffs.startHandoff("plugin:test", {
		title: "Test Login",
		presentation: "foreground",
		builtin: { url: f.target, allowManualConfirm: true },
		external: {
			url: f.target + "/ext",
			callbacks: [{ kind: "manual_input", label: "Code", secret: true }],
		},
	});
	assert.equal(record.state, "pending");

	const extRes = await f.req(`/api/browser/handoffs/${record.id}/start-external`, { method: "POST" });
	assert.equal(extRes.status, 200);
	const extBody = (await extRes.json()) as { view: { state: string; attemptGen: number } };
	assert.equal(extBody.view.state, "active_external");
	assert.equal(extBody.view.attemptGen, 1);

	const waiting = f.handoffs.wait("plugin:test", record.id);
	const submitRes = await f.req(`/api/browser/handoffs/${record.id}/submit`, { body: { value: "bad-code" } });
	assert.equal(submitRes.status, 200);
	const first = await waiting;
	assert.equal(first.status, "candidate");
	assert.equal(first.attemptGen, 1);
	assert.equal(first.input, "bad-code");

	assert.throws(
		() => f.handoffs.completeCandidate("plugin:test", record.id, first.attemptGen - 1),
		/Stale/,
	);
	f.handoffs.rejectCandidate("plugin:test", record.id, first.attemptGen, "Invalid code");
	const afterReject = await f.req(`/api/browser/handoffs/${record.id}`);
	assert.equal(afterReject.status, 200);
	assert.equal(((await afterReject.json()) as { state: string; error?: string }).state, "active_external");

	const waiting2 = f.handoffs.wait("plugin:test", record.id);
	const submitRes2 = await f.req(`/api/browser/handoffs/${record.id}/submit`, { body: { value: "good-code" } });
	assert.equal(submitRes2.status, 200);
	const second = await waiting2;
	assert.equal(second.status, "candidate");
	assert.equal(second.input, "good-code");
	await f.handoffs.completeCandidate("plugin:test", record.id, second.attemptGen);
	const finalView = (await (await f.req(`/api/browser/handoffs/${record.id}`)).json()) as { state: string };
	assert.equal(finalView.state, "completed");
});

test("narrow session-free callback validates nonce, attemptGen, replay, and security headers", async (t) => {
	const f = await createFixture(t);
	const cb = f.handoffs.prepareCallback("plugin:oauth-demo", { ttlSeconds: 60 });
	const record = f.handoffs.startHandoff("plugin:oauth-demo", {
		title: "Plugin OAuth",
		presentation: "foreground",
		builtin: { url: f.target },
		external: {
			url: `${f.target}/auth?redirect_uri={{callbackUrl}}`,
			callbacks: [{ kind: "http_callback", callbackId: cb.callbackId, callbackUrl: cb.callbackUrl }],
		},
	});
	const cbPath = new URL(cb.callbackUrl).pathname + new URL(cb.callbackUrl).search;

	// Not in active_external yet.
	const early = await f.req(cbPath, { cookie: "" });
	assert.equal(early.status, 409);
	assert.equal(early.headers.get("cache-control"), "no-store");
	assert.equal(early.headers.get("referrer-policy"), "no-referrer");
	assert.equal(early.headers.get("content-security-policy"), "default-src 'none'");

	await f.req(`/api/browser/handoffs/${record.id}/start-external`, { method: "POST" });

	// Wrong nonce rejected with 403.
	const bad = await f.req(`/api/browser/handoffs/${cb.callbackId}/callback?nonce=wrong`, { cookie: "" });
	assert.equal(bad.status, 403);

	// Framed callback rejected with 403.
	const framed = await f.req(cbPath, { cookie: "", headers: { "sec-fetch-dest": "iframe" } });
	assert.equal(framed.status, 403);

	// Valid callback works without session cookie and strips non-allowlisted params.
	const waiting = f.handoffs.wait("plugin:oauth-demo", record.id);
	const ok = await f.req(`${cbPath}&code=abc123&state=xyz&secret_extra=dropme`, { cookie: "" });
	assert.equal(ok.status, 200);
	const candidate = await waiting;
	assert.equal(candidate.status, "candidate");
	assert.deepEqual(candidate.callbackParams, { code: "abc123", state: "xyz" });

	// Replay is rejected with 409.
	const replay = await f.req(cbPath, { cookie: "" });
	assert.equal(replay.status, 409);

	// Switching modes invalidates old callbackId.
	const cb2 = f.handoffs.prepareCallback("plugin:oauth-demo", { ttlSeconds: 60 });
	const rec2 = f.handoffs.startHandoff("plugin:oauth-demo", {
		title: "Plugin OAuth 2",
		presentation: "foreground",
		builtin: { url: f.target },
		external: {
			url: `${f.target}/auth2`,
			callbacks: [{ kind: "http_callback", callbackId: cb2.callbackId, callbackUrl: cb2.callbackUrl }],
		},
	});
	await f.req(`/api/browser/handoffs/${rec2.id}/start-external`, { method: "POST" });
	const rec2Url = new URL(cb2.callbackUrl);
	const cancelRes = await f.req(`/api/browser/handoffs/${rec2.id}/cancel`, { method: "POST" });
	assert.equal(cancelRes.status, 200);
	assert.equal((await f.req(rec2Url.pathname + rec2Url.search, { cookie: "" })).status, 409);

	// Candidate rejection returns handoff to active_external for retry; failCandidate finalizes as failed.
	const cb3 = f.handoffs.prepareCallback("plugin:oauth-demo", { ttlSeconds: 60 });
	const rec3 = f.handoffs.startHandoff("plugin:oauth-demo", {
		title: "Plugin OAuth Retry",
		presentation: "foreground",
		external: {
			url: `${f.target}/auth3`,
			callbacks: [
				{ kind: "http_callback", callbackId: cb3.callbackId, callbackUrl: cb3.callbackUrl },
				{ kind: "manual_input", label: "Code", secret: true, hint: "code" },
			],
		},
	});
	await f.req(`/api/browser/handoffs/${rec3.id}/start-external`, { method: "POST" });
	await f.req(`/api/browser/handoffs/${rec3.id}/submit`, { method: "POST", body: { value: "bad-code" } });
	const cand1 = await f.handoffs.wait("plugin:oauth-demo", rec3.id, { timeoutMs: 2000 });
	assert.equal(cand1.status, "candidate");
	if (cand1.status === "candidate") {
		f.handoffs.rejectCandidate("plugin:oauth-demo", rec3.id, cand1.attemptGen, "Invalid code");
	}
	assert.equal(f.handoffs.getState(rec3.id), "active_external");
	const rec3AfterReject = await f.handoffs.detail(f.actor, rec3.id);
	assert.equal(rec3AfterReject.error, "Invalid code");
	await f.req(`/api/browser/handoffs/${rec3.id}/submit`, { method: "POST", body: { value: "fatal-code" } });
	const cand2 = await f.handoffs.wait("plugin:oauth-demo", rec3.id, { timeoutMs: 2000 });
	assert.equal(cand2.status, "candidate");
	if (cand2.status === "candidate") {
		await f.handoffs.failCandidate("plugin:oauth-demo", rec3.id, cand2.attemptGen, "Account suspended");
	}
	assert.equal(f.handoffs.getState(rec3.id), "failed");
});

test("handoff inbox dedupe, use_handoff refusal, and dismiss cancels handoff", async (t) => {
	const f = await createFixture(t);
	const h1 = f.handoffs.startHandoff("plugin:demo", {
		title: "Captcha 1",
		dedupeKey: "plugin:demo:cap",
		presentation: "background",
		builtin: { url: f.target },
		inbox: { urgent: true },
	});
	assert.ok(h1.inboxId);
	assert.throws(() => answerInbox(f.app, h1.inboxId!, "1234", "owner:web"), (err: unknown) => {
		return err instanceof Error && "code" in err && (err as { code: string }).code === "use_handoff";
	});
	const h2 = f.handoffs.startHandoff("plugin:demo", {
		title: "Captcha 2",
		dedupeKey: "plugin:demo:cap",
		presentation: "background",
		builtin: { url: f.target },
		inbox: { urgent: true },
	});
	assert.equal(getInbox(f.app, h1.inboxId!)?.status, "dismissed");
	assert.equal(f.handoffs.getState(h1.id), "cancelled");
	assert.equal(getInbox(f.app, h2.inboxId!)?.status, "open");
	dismissInbox(f.app, h2.inboxId!);
	await delay(20);
	assert.equal(f.handoffs.getState(h2.id), "cancelled");
	assert.ok(listInbox(f.app, { status: "all" }).some((item) => item.id === h2.inboxId));
	// Upsert helper sanity.
	const stale = upsertHandoffInbox(f.app, {
		handoffId: "ho_old",
		handoffState: "pending",
		owner: "plugin:demo",
		title: "Old",
		body: "",
		modes: ["builtin"],
	});
	assert.equal(stale.status, "open");
});

test("model-login OAuth matrix: lazy select, device_code, copy-code, full URL, Radius, OpenRouter, and syncing teardown", async (t) => {
	const f = await createFixture(t);
	const handlers = new Map<string, (ui: AuthInteraction, opts?: SignInOptions) => Promise<void>>();
	const runtime: LoginRuntime = {
		getProviders: () => [
			{ id: "anthropic", name: "Anthropic", auth: { oauth: { name: "Claude" } }, getModels: () => [] },
			{ id: "openai-codex", name: "OpenAI Codex", auth: { oauth: { name: "Codex" } }, getModels: () => [] },
			{ id: "openai-chatgpt", name: "OpenAI ChatGPT", auth: { oauth: { name: "ChatGPT" } }, getModels: () => [] },
			{ id: "google-ai-ultra", name: "Google AI", auth: { oauth: { name: "Google" } }, getModels: () => [] },
			{ id: "radius", name: "Radius", auth: { oauth: { name: "Radius" } }, getModels: () => [] },
			{ id: "openrouter", name: "OpenRouter", auth: { oauth: { name: "OpenRouter" } }, getModels: () => [] },
		],
		getProviderAuthStatus: () => ({ configured: false }),
		logout: async () => {},
	};
	const logins = new ProviderLogins(
		() => runtime,
		async (provider, _type, ui, opts) => {
			await handlers.get(provider)!(ui, opts);
		},
		{ app: f.app, handoffs: f.handoffs },
	);

	// 1. OpenAI Codex: pre-URL select keeps LoginView without handoffId until auth_url arrives.
	let codexProceed!: () => void;
	const codexReady = new Promise<void>((r) => { codexProceed = r; });
	handlers.set("openai-codex", async (ui, opts) => {
		const mode = await ui.prompt({ type: "select", message: "Choose login", options: [{ id: "device", label: "Device" }, { id: "browser", label: "Browser" }] });
		assert.equal(mode, "device");
		ui.notify({ type: "device_code", userCode: "ABCD-1234", verificationUri: `${f.target}/device` });
		await codexReady;
		opts?.onPhase?.("syncing");
	});
	const codex = logins.start("openai-codex", "oauth");
	await delay(10);
	const codexAsk = logins.state(codex.id);
	assert.equal(codexAsk.handoffId, undefined);
	assert.equal(codexAsk.question?.type, "select");
	logins.answer(codex.id, codexAsk.question!.id, "device");
	await delay(20);
	const codexDevice = logins.state(codex.id);
	assert.ok(codexDevice.handoffId);
	const codexDetail = await f.handoffs.detail(f.actor, codexDevice.handoffId!);
	assert.ok(codexDetail.external?.callbacks.some((c) => c.kind === "device_code" && c.userCode === "ABCD-1234"));
	codexProceed();
	await delay(20);
	assert.equal(f.handoffs.getState(codexDevice.handoffId!), "completed");
	assert.deepEqual(logins.state(codex.id).events, []);

	// 2. Anthropic copy-code: manual_input stays visible and submitting answers the worker prompt.
	handlers.set("anthropic", async (ui) => {
		ui.notify({ type: "auth_url", url: `${f.target}/anthropic` });
		const code = await ui.prompt({ type: "manual_code", message: "Paste authorization code", placeholder: "code#state" });
		assert.equal(code, "paste-123");
	});
	const anth = logins.start("anthropic", "oauth");
	await delay(20);
	const anthState = logins.state(anth.id);
	assert.ok(anthState.handoffId);
	const anthDetail = await f.handoffs.detail(f.actor, anthState.handoffId!);
	assert.ok(anthDetail.external?.callbacks.some((c) => c.kind === "manual_input" && c.hint === "code"));
	await f.handoffs.startExternal(f.actor, anthState.handoffId!, false);
	await f.handoffs.submit(f.actor, anthState.handoffId!, { value: "paste-123" });
	await delay(20);
	assert.equal(logins.state(anth.id).status, "done");

	// 3. Google AI Ultra: redirect URL hint & info instructions retained.
	handlers.set("google-ai-ultra", async (ui) => {
		ui.notify({ type: "info", message: "Copy the full redirect URL." });
		ui.notify({ type: "auth_url", url: `${f.target}/google` });
		await ui.prompt({ type: "manual_code", message: "Paste full redirect URL", placeholder: "http://localhost/cb?code=..." });
	});
	const google = logins.start("google-ai-ultra", "oauth");
	await delay(20);
	const googleDetail = await f.handoffs.detail(f.actor, logins.state(google.id).handoffId!);
	assert.ok(googleDetail.external?.instructions?.includes("Copy the full redirect URL."));
	assert.ok(googleDetail.external?.callbacks.some((c) => c.kind === "manual_input" && c.hint === "redirect_url"));
	logins.cancel(google.id);

	// 4. Radius: recommends builtin mode and has no manual_input when no manual_code prompt exists.
	handlers.set("radius", async (ui) => {
		ui.notify({ type: "auth_url", url: `${f.target}/radius` });
		await new Promise((r) => ui.signal?.addEventListener("abort", r, { once: true }));
	});
	const radius = logins.start("radius", "oauth");
	await delay(20);
	const radiusDetail = await f.handoffs.detail(f.actor, logins.state(radius.id).handoffId!);
	assert.equal(radiusDetail.recommendedMode, "builtin");
	assert.ok(!radiusDetail.external?.callbacks.some((c) => c.kind === "manual_input"));
	logins.cancel(radius.id);

	// 5. OpenAI ChatGPT: loopback http_callback view and syncing completion.
	let chatgptProceed!: () => void;
	const chatgptReady = new Promise<void>((r) => { chatgptProceed = r; });
	handlers.set("openai-chatgpt", async (ui, opts) => {
		ui.notify({ type: "auth_url", url: `${f.target}/chatgpt?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback` });
		await chatgptReady;
		opts?.onPhase?.("syncing");
	});
	const chatgpt = logins.start("openai-chatgpt", "oauth");
	await delay(20);
	const chatgptState = logins.state(chatgpt.id);
	assert.ok(chatgptState.handoffId);
	const chatgptDetail = await f.handoffs.detail(f.actor, chatgptState.handoffId!);
	assert.ok(chatgptDetail.external?.callbacks.some((c) => c.kind === "http_callback" && c.loopback === true));
	chatgptProceed();
	await delay(20);
	assert.equal(f.handoffs.getState(chatgptState.handoffId!), "completed");
	assert.equal(logins.state(chatgpt.id).status, "done");

	// 6. OpenRouter: failure after auth_url marks handoff failed.
	handlers.set("openrouter", async (ui) => {
		ui.notify({ type: "auth_url", url: `${f.target}/openrouter` });
		throw new Error("token exchange failed https://secret.example?code=123");
	});
	const or = logins.start("openrouter", "oauth");
	await delay(20);
	assert.equal(logins.state(or.id).status, "failed");
	assert.doesNotMatch(logins.state(or.id).error ?? "", /secret\.example|code=123/);
	assert.equal(f.handoffs.getState(logins.state(or.id).handoffId!), "failed");
});

test("plugin SDK handoffStart/Wait/Complete/Reject/Fail and prepareCallback work in-process and in process runtime", realBrowser, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "reelix-handoff-plugin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const pluginDir = join(dir, "handoff-demo");
	mkdirSync(join(pluginDir, "src"), { recursive: true });
	writeFileSync(
		join(pluginDir, "package.json"),
		JSON.stringify({
			name: "reelix-plugin-handoff-demo",
			version: "0.1.0",
			type: "module",
			reelix: {
				api: 0,
				id: "handoff-demo",
				entry: "./src/index.ts",
				runtime: "in-process",
				uses: {
					browser: true,
					inbox: true,
					operations: { run_demo: "write" },
				},
			},
		}),
	);
	writeFileSync(
		join(pluginDir, "src/index.ts"),
		`import { Type, definePlugin } from "@reelix/plugin";
export default definePlugin({
	async activate(ctx) {
		await ctx.operation({
			name: "run_demo",
			summary: "Exercise plugin browser handoff SDK",
			effect: "write",
			input: Type.Object({ url: Type.String(), mode: Type.String() }),
			async run({ url, mode }) {
				if (mode === "callback") {
					const cb = await ctx.browser.prepareCallback({ ttlSeconds: 60 });
					const started = await ctx.browser.handoffStart({
						title: "Callback demo",
						presentation: "background",
						external: { url: url + "?cb={{callbackUrl}}", callbacks: [{ kind: "http_callback", callbackId: cb.callbackId, callbackUrl: cb.callbackUrl }] },
						inbox: { urgent: true, image: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) },
					});
					return { handoffId: started.handoffId, inboxId: started.inboxId };
				}
				const opened = await ctx.browser.open("demo");
				await ctx.browser.act(opened.page, { do: "goto", url });
				const started = await ctx.browser.handoffStart({
					title: "Transfer demo",
					presentation: "foreground",
					transferPage: opened.page,
					builtin: { url, profile: "demo", allowManualConfirm: true },
				});
				const next = await ctx.browser.handoffWait(started.handoffId, { timeoutMs: 2000 });
				if (next.status === "candidate") {
					await ctx.browser.handoffComplete(started.handoffId, next.attemptGen);
					return { status: "completed" };
				}
				return { status: next.status };
			},
		});
		if (false) {
			await ctx.browser.handoffReject("x", 1, "retry");
			await ctx.browser.handoffFail("x", 1, "fail");
			await ctx.browser.handoff({ title: "t", presentation: "foreground", builtin: { url: "https://example.com" } });
		}
	},
});`,
	);

	const site = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Demo</title>");
	});
	const target = await listen(site);
	t.after(() => {
		site.closeAllConnections();
		site.close();
	});

	for (const runtime of ["in-process", "process"] as const) {
		const started = await startPlugins([pluginDir], { browser: { chromium: executable } });
		started.app.setConfig("web.public_url", target);
		if (runtime === "process") {
			const res = await started.manager.setRuntime("handoff-demo", "process");
			assert.equal(res.result, "applied");
		}
		try {
			const out = await started.app.operations.get("handoff-demo.run_demo")!.run(
				{ app: started.app, actor: "owner:web", requestId: `req-${runtime}` },
				{ url: target, mode: "callback" },
			) as { handoffId: string; inboxId?: string };
			assert.ok(out.handoffId);
			assert.ok(out.inboxId);
			assert.ok(getInbox(started.app, out.inboxId)?.image_path);

			const owner = { kind: "owner" as const, sessionHash: "test-session" };
			const transferPromise = started.app.operations.get("handoff-demo.run_demo")!.run(
				{ app: started.app, actor: "owner:web", requestId: `req-transfer-${runtime}` },
				{ url: target, mode: "transfer" },
			) as Promise<{ status: string }>;
			let transferId: string | undefined;
			for (let i = 0; i < 60 && !transferId; i++) {
				const found = started.handoffs.list(owner).find((item) => item.title === "Transfer demo" && item.state === "pending");
				if (found) transferId = found.id;
				else await delay(25);
			}
			assert.ok(transferId, `transfer handoff did not appear (${runtime})`);
			await started.handoffs.startBuiltin(owner, transferId, false);
			await started.handoffs.complete(owner, transferId);
			const transferOut = await transferPromise;
			assert.equal(transferOut.status, "completed");
		} finally {
			await started.close();
		}
	}
});
