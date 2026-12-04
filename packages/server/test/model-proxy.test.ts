import assert from "node:assert/strict";
import { type IncomingMessage, type ServerResponse, createServer, request } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { runOperation } from "@reelix/core";
import { tempApp } from "../../core/test/helpers.ts";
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
