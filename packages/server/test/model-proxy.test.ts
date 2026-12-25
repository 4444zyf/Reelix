import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer, request } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type LoginView, ProviderLogins, providerOperations } from "../src/model-login.ts";
import { runOperation } from "@reelix/core";
import { tempApp } from "../../core/test/helpers.ts";
import { AgentHost, REPO_ROOT } from "../src/agent/host.ts";
import { modelPaths, proxyModelRefresh, proxyModelRequests, signIn } from "../src/model-proxy.ts";

/** A small HTTP proxy that counts what it carried (absolute-form requests and CONNECT tunnels). */
async function countingProxy(): Promise<{ url: string; carried: number; close(): void }> {
	const state = { carried: 0 };
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		state.carried++;
		const target = new URL(req.url!);
		req.pipe(request(target, { method: req.method, headers: req.headers }, (up) => (res.writeHead(up.statusCode!, up.headers), up.pipe(res))));
	});
	server.on("connect", (req: IncomingMessage, socket) => {
		state.carried++;
		const [host, port] = req.url!.split(":");
		const up = connect(Number(port), host!, () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			up.pipe(socket).pipe(up);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		get carried() {
			return state.carried;
		},
		close: () => server.close(),
	};
}

test("model requests go through their provider's proxy (docs/models.md, Through a proxy)", async () => {
	const { app } = tempApp();
	const target = createServer((_req, res) => res.end("hello"));
	await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
	const targetUrl = `http://127.0.0.1:${(target.address() as { port: number }).port}/v1`;
	const proxy = await countingProxy();

	// A runtime that, like pi's providers, fetches with the fetch it was given (or the global one).
	const calls: { provider: string; proxied: boolean }[] = [];
	const runtime = {
		async stream(model: { provider: string }, _context: unknown, options?: { fetch?: typeof fetch }) {
			calls.push({ provider: model.provider, proxied: !!options?.fetch });
			return (await (options?.fetch ?? fetch)(targetUrl)).text();
		},
		streamSimple(model: { provider: string }, context: unknown, options?: { fetch?: typeof fetch }) {
			return this.stream(model, context, options);
		},
	};
	proxyModelRequests(app, runtime);

	const set = (path: string, value: unknown) => runOperation(app, "config.set", { path, value }, { actor: "owner:cli" });
	await set("proxy.default", proxy.url);
	await set("proxy.models", { openai: "default" });

	assert.equal(await runtime.streamSimple({ provider: "openai" }, {}), "hello");
	assert.equal(proxy.carried, 1, "the provider set to the proxy above goes through it");
	assert.equal(await runtime.stream({ provider: "qwen" }, {}), "hello");
	assert.equal(proxy.carried, 1, "a provider not listed connects directly");

	// Its own address; the setting is read on each request, without a restart.
	await set("proxy.models", { openai: "none-such" }).then(
		() => assert.fail("an address that is not one is refused"),
		(e: any) => assert.equal(e.code, "bad_value"),
	);
	await set("proxy.default", "");
	await set("proxy.models", { qwen: proxy.url });
	await runtime.stream({ provider: "qwen" }, {});
	assert.equal(proxy.carried, 2);
	await runtime.stream({ provider: "openai" }, {});
	assert.equal(proxy.carried, 2, "a provider taken off the list is direct again");

	// A caller's own fetch is left alone.
	await runtime.stream({ provider: "qwen" }, {}, { fetch });
	assert.equal(proxy.carried, 2);
	assert.deepEqual(calls.at(-1), { provider: "qwen", proxied: true });

	proxy.close();
	target.close();
	app.close();
});

/**
 * Gemini and Vertex, end to end through the real runtime. pi's Google adapters used to refuse a
 * fetch of our own ("Custom fetch is not supported by the Google Generative AI adapter"), so a
 * proxy set for those two broke every request to them instead of being carried; they take one from
 * 1.8.0 on. The request is made here the way a real one is, by the `ModelRuntime` of
 * pi-coding-agent, which uses the pi-ai its own dependency pins: a pi-ai of another version beside
 * it would be a second copy that our proxy never reaches, and this test would fail.
 */
test("a Gemini request goes through the provider's proxy, through the runtime that makes the real ones", async (t) => {
	const { app, root } = tempApp();
	t.after(() => app.close());
	const asked: string[] = [];
	// A Gemini endpoint that answers one SSE chunk.
	const gemini = createServer((req, res) => {
		asked.push(req.url!);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Done." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })}\n\n`);
	});
	await new Promise<void>((r) => gemini.listen(0, "127.0.0.1", r));
	t.after(() => (gemini.closeAllConnections(), gemini.close()));
	const baseUrl = `http://127.0.0.1:${(gemini.address() as { port: number }).port}/v1beta`;
	const proxy = await countingProxy();
	t.after(() => proxy.close());

	const piDir = join(root, "pi");
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { gem: { baseUrl, api: "google-generative-ai", apiKey: "local", models: [{ id: "g" }] } } }));
	app.setConfig("models.roles", { chat: ["gem/g"], background: [], glossary: [], translate: [], review: [] });
	await runOperation(app, "config.set", { path: "proxy.models", value: { gem: proxy.url } }, { actor: "owner:cli" });
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	await host.init();
	t.after(() => host.dispose());

	const answer = await host.router.complete("chat", "Be brief.", "Say hello.", { scope: "chat" });
	assert.equal(answer.text, "Done.");
	assert.deepEqual(answer.skipped, [], "it answered the first time, so the adapter took our fetch");
	assert.equal(proxy.carried, 1, "the request was carried by the proxy, not sent directly");
	assert.equal(asked.length, 1);
});

test("Google AI Ultra is registered in pi's runtime and google-interactions requests go through the provider's proxy", async (t) => {
	const { app, root } = tempApp();
	t.after(() => app.close());
	const seen: { url: string; auth?: string }[] = [];
	const server = createServer((req, res) => {
		seen.push({ url: req.url!, auth: req.headers.authorization });
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({ event_type: "step.start", index: 0, step: { type: "model_output" } })}\n\n`);
		res.write(`data: ${JSON.stringify({ event_type: "step.delta", index: 0, delta: { type: "text", text: "Done." } })}\n\n`);
		res.write(`data: ${JSON.stringify({ event_type: "step.stop", index: 0 })}\n\n`);
		res.write(`data: ${JSON.stringify({ event_type: "interaction.completed", interaction: { id: "i1", status: "completed", usage: { total_input_tokens: 3, total_output_tokens: 2, total_tokens: 5 } } })}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => (server.closeAllConnections(), server.close()));
	const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1beta`;
	const proxy = await countingProxy();
	t.after(() => proxy.close());

	const piDir = join(root, "pi");
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({
		providers: {
			ultra: {
				baseUrl,
				api: "google-interactions",
				apiKey: "local",
				headers: { Authorization: "Bearer local" },
				models: [{ id: "gemini-4-hydrogen" }],
			},
		},
	}));
	app.setConfig("models.roles", { chat: ["ultra/gemini-4-hydrogen"], background: [], glossary: [], translate: [], review: [] });
	await runOperation(app, "config.set", { path: "proxy.models", value: { ultra: proxy.url } }, { actor: "owner:cli" });
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	await host.init();
	t.after(() => host.dispose());

	const builtin = host.runtime!.getProviders().find((p) => p.id === "google-ai-ultra");
	assert.ok(builtin?.auth.oauth, "pi's runtime exposes google-ai-ultra with OAuth");
	assert.deepEqual(
		builtin.getModels().map((m) => m.id).sort(),
		["gemini-3.5-flash-lite", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"],
	);

	const answer = await host.router.complete("chat", "Be brief.", "Say hello.", { scope: "chat" });
	assert.equal(answer.text, "Done.");
	assert.deepEqual(answer.skipped, []);
	assert.equal(proxy.carried, 1, "the google-interactions request went through the proxy");
	assert.deepEqual(seen, [{ url: "/v1beta/interactions:createPerUserQuota", auth: "Bearer local" }]);
});

async function waitForLogin(logins: ProviderLogins, id: string, status: LoginView["status"]) {
	for (let i = 0; i < 600; i++) {
		const view = logins.state(id);
		if (view.status === status) return view;
		if (view.status === "failed") assert.fail(view.error);
		await delay(25);
	}
	assert.fail(`Sign-in did not reach ${status}`);
}

test("pi device login, locked OAuth renewal and a catalogue update use the saved provider connection", async (t) => {
	const { app, root } = tempApp();
	t.after(() => app.close());
	const proxy = await countingProxy();
	t.after(() => proxy.close());
	const requests: string[] = [];
	let tokens = 0;
	const gateway = createServer((req, res) => {
		requests.push(req.url!);
		res.setHeader("content-type", "application/json");
		if (req.url === "/v1/oauth/device") {
			res.end(JSON.stringify({ device_code: "device", user_code: "local-code", verification_uri: baseUrl, expires_in: 600 }));
		} else if (req.url === "/v1/oauth/token") {
			tokens++;
			res.end(JSON.stringify({ access_token: "local-access", refresh_token: "local-refresh", expires_in: tokens === 1 ? 90 : 3600 }));
		} else if (req.url === "/v1/config") {
			res.end(JSON.stringify({ baseUrl, models: [{ id: "fresh", name: "Fresh", input: ["text"], cost: {}, contextWindow: 8192, maxTokens: 512, reasoning: false }] }));
		} else res.writeHead(404).end();
	});
	await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
	t.after(() => (gateway.closeAllConnections(), gateway.close()));
	const baseUrl = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
	const paths = modelPaths(app, root);
	writeFileSync(paths.modelsPath, JSON.stringify({ providers: { local: { baseUrl, oauth: "radius" } } }));
	const runtime = await ModelRuntime.create(paths);
	proxyModelRefresh(app, paths, runtime);
	const connections: (string | undefined)[] = [];
	const logins = new ProviderLogins(() => runtime, (provider, type, ui) => {
		connections.push(app.config.proxy.models[provider]);
		return signIn(app, paths, runtime, provider, type, ui);
	});
	for (const o of providerOperations(logins)) app.operations.add(o);
	const login = async (proxy: string | null) => (await runOperation(app, "model.login", { provider: "local", type: "oauth", proxy }, { actor: "owner:web" })).output as LoginView;
	assert.ok(logins.providers().some((p) => p.id === "local" && !p.configured));
	await assert.rejects(login("default"), { code: "bad_value" });
	await assert.rejects(login("invalid"), { code: "bad_value" });
	assert.deepEqual(connections, []);
	app.setConfig("proxy.default", proxy.url);
	app.setConfig("proxy.models", { other: "default" });
	// Lower-case environment settings take precedence in Node. Neither they nor bypasses should leak into the child.
	const env = { http_proxy: proxy.url, https_proxy: proxy.url, NO_PROXY: "*", NODE_USE_ENV_PROXY: "1" };
	for (const [name, value] of Object.entries(env)) {
		const original = process.env[name];
		t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
		process.env[name] = value;
	}
	async function connect(choice: string | null) {
		const { id } = await login(choice);
		assert.equal(connections.at(-1), choice ?? undefined);
		const { question } = await waitForLogin(logins, id, "asking");
		assert.equal(question?.type, "select");
		logins.answer(id, question!.id, "device-code");
		let sawDeviceCode = false;
		const done = await (async () => {
			for (let i = 0; i < 1500; i++) {
				const state = logins.state(id);
				if (state.events.some((event) => event.type === "device_code")) sawDeviceCode = true;
				if (state.status === "done") return state;
				if (state.status === "failed" || state.status === "cancelled") throw new Error(state.error ?? state.status);
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error("timed out waiting for login completion");
		})();
		assert.ok(sawDeviceCode);
		assert.deepEqual(done.events, []);
		assert.ok(runtime.isUsingOAuth("local"), "the parent sees the child's stored sign-in");
		await runOperation(app, "model.login_state", { id }, { actor: "owner:web" });
		const ledger = app.db.prepare("SELECT input_json, output_json FROM actions WHERE op LIKE 'model.login%'").all();
		assert.ok(!JSON.stringify(ledger).includes("local-code"));
	}
	await connect("default");
	assert.ok(runtime.getModel("local", "fresh"), "the sign-in fetched the models only the provider's service lists");
	assert.deepEqual(requests, ["/v1/oauth/device", "/v1/oauth/token", "/v1/config"]);
	assert.ok(proxy.carried > 0);
	const loginCount = proxy.carried;
	app.setConfig("proxy.models", { ...app.config.proxy.models, local: proxy.url });
	await Promise.all([runtime.getAuth("local"), runtime.getAuth("local")]);
	assert.equal(tokens, 2, "concurrent calls only renew once");
	assert.ok(proxy.carried > loginCount, "token renewal went through the proxy");
	const refreshCount = proxy.carried;
	const result = await runtime.refresh({ providers: ["local"], allowNetwork: true, force: true });
	assert.equal(result.errors.size, 0);
	assert.ok(runtime.getModel("local", "fresh"));
	assert.ok(proxy.carried > refreshCount, "catalogue refresh went through the proxy");
	const beforeDirect = proxy.carried;
	delete process.env.NO_PROXY;
	await connect(null);
	assert.equal(tokens, 3);
	assert.deepEqual(app.config.proxy.models, { other: "default" });
	assert.equal(proxy.carried, beforeDirect, "Direct cleared the setting and ignored the inherited proxy");
	assert.equal(process.env.http_proxy, proxy.url);
});

test("a child sign-in is cancelled by the owner or after 15 idle minutes, without another login", async (t) => {
	const { app, root } = tempApp();
	t.after(() => app.close());
	const paths = modelPaths(app, root);
	const runtime = await ModelRuntime.create(paths);
	const logins = new ProviderLogins(() => runtime, (provider, type, ui) => signIn(app, paths, runtime, provider, type, ui));
	const first = logins.start("openai", "api_key");
	await waitForLogin(logins, first.id, "asking");
	logins.cancel(first.id);
	assert.equal(logins.state(first.id).status, "cancelled");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const second = logins.start("openai", "api_key");
	const { question } = await waitForLogin(logins, second.id, "asking");
	t.mock.timers.tick(15 * 60_000 - 1);
	assert.equal(logins.state(second.id).status, "asking");
	t.mock.timers.tick(1);
	assert.equal(logins.state(second.id).status, "cancelled");
	assert.throws(() => logins.answer(second.id, question!.id, "late"), /no longer open/);
	assert.equal((await runtime.listCredentials()).length, 0);
});

test("a repeated sign-in request answers with the sign-in as it is now, which the ledger does not keep", async (t) => {
	const { app, root } = tempApp();
	t.after(() => app.close());
	const paths = modelPaths(app, root);
	const runtime = await ModelRuntime.create(paths);
	const logins = new ProviderLogins(() => runtime, (provider, type, ui) => signIn(app, paths, runtime, provider, type, ui));
	for (const o of providerOperations(logins)) app.operations.add(o);
	const start = () => runOperation(app, "model.login", { provider: "openai", type: "api_key" }, { actor: "owner:web", requestId: "web_same" });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const first = (await start()).output as LoginView;
	const asking = await waitForLogin(logins, first.id, "asking");
	const again = await start();
	assert.equal(again.repeated, true);
	assert.deepEqual(again.output, asking, "the same sign-in, with its events and its open question");
	const kept = app.db.prepare("SELECT output_json FROM actions WHERE request_id = 'web_same'").get() as { output_json: string };
	assert.deepEqual(Object.keys(JSON.parse(kept.output_json)).sort(), ["id", "provider", "status", "type"]);
	logins.cancel(first.id);
	t.mock.timers.tick(15 * 60_000);
	await assert.rejects(start(), { code: "not_found" });
});

test("a cancelled catalogue update still keeps the token its child was renewing", async (t) => {
	const { app, root } = tempApp();
	t.after(() => app.close());
	let renewing: (() => void) | undefined;
	const gateway = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/v1/oauth/device") res.end(JSON.stringify({ device_code: "device", user_code: "local-code", verification_uri: baseUrl, expires_in: 600 }));
		else if (req.url === "/v1/oauth/token") {
			if (!renewing) return void res.end(JSON.stringify({ access_token: "first-access", refresh_token: "first-refresh", expires_in: 0 }));
			// The provider has renewed the token and will take the old one no more; its answer is three seconds away.
			renewing();
			setTimeout(() => res.end(JSON.stringify({ access_token: "second-access", refresh_token: "second-refresh", expires_in: 3600 })), 3000);
		} else if (req.url === "/v1/config") res.end(JSON.stringify({ baseUrl, models: [{ id: "fresh", name: "Fresh", input: ["text"], cost: {}, contextWindow: 8192, maxTokens: 512, reasoning: false }] }));
		else res.writeHead(404).end();
	});
	await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
	t.after(() => (gateway.closeAllConnections(), gateway.close()));
	const baseUrl = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
	const paths = modelPaths(app, root);
	writeFileSync(paths.modelsPath, JSON.stringify({ providers: { local: { baseUrl, oauth: "radius" } } }));
	const runtime = await ModelRuntime.create(paths);
	proxyModelRefresh(app, paths, runtime);
	const logins = new ProviderLogins(() => runtime, (provider, type, ui) => signIn(app, paths, runtime, provider, type, ui));
	const { id } = logins.start("local", "oauth");
	const { question } = await waitForLogin(logins, id, "asking");
	logins.answer(id, question!.id, "device-code");
	await waitForLogin(logins, id, "done");

	const stop = new AbortController();
	const asked = new Promise<void>((resolve) => (renewing = resolve));
	const update = runtime.refresh({ providers: ["local"], allowNetwork: true, force: true, signal: stop.signal });
	await Promise.race([asked, delay(15_000).then(() => assert.fail("the catalogue update renewed no token"))]);
	stop.abort();
	assert.equal((await update).aborted, true);
	for (let i = 0; i < 400 && !readFileSync(paths.authPath, "utf8").includes("second-refresh"); i++) await delay(25);
	assert.ok(readFileSync(paths.authPath, "utf8").includes("second-refresh"), "the renewed token was written");
	for (let i = 0; i < 200 && existsSync(`${paths.authPath}.lock`); i++) await delay(25);
	assert.ok(!existsSync(`${paths.authPath}.lock`), "and the credential lock released");
});
