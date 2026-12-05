import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer, request } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { runOperation } from "@reelix/core";
import { tempApp } from "../../core/test/helpers.ts";
import { AgentHost, REPO_ROOT } from "../src/agent/host.ts";
import { proxyModelRequests } from "../src/model-proxy.ts";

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
