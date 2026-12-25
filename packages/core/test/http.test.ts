import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { test } from "node:test";
import { PROXY_CONNECT_TIMEOUT_MS, http, proxiedFetch } from "../src/http.ts";
import { ReelixError } from "../src/util.ts";

/** Minimal RFC 1928 no-auth SOCKS5 proxy for testing `proxiedFetch`. */
async function startSocks5Proxy(): Promise<{ url: string; connections: () => number; close: () => Promise<void> }> {
	const sockets = new Set<Socket>();
	let count = 0;
	const server = createServer((client) => {
		sockets.add(client);
		client.on("close", () => sockets.delete(client));
		client.on("error", () => {});
		let step: "greeting" | "request" | "tunnel" = "greeting";
		let buf = Buffer.alloc(0);
		client.on("data", (chunk) => {
			if (step === "tunnel") return;
			buf = Buffer.concat([buf, chunk]);
			if (step === "greeting") {
				if (buf.length < 2) return;
				const nmethods = buf[1]!;
				if (buf.length < 2 + nmethods) return;
				buf = buf.subarray(2 + nmethods);
				step = "request";
				client.write(Buffer.from([0x05, 0x00]));
			}
			if (step === "request") {
				if (buf.length < 4) return;
				const atyp = buf[3]!;
				let host = "";
				let pos = 4;
				if (atyp === 0x01) {
					if (buf.length < pos + 4 + 2) return;
					host = `${buf[pos]}.${buf[pos + 1]}.${buf[pos + 2]}.${buf[pos + 3]}`;
					pos += 4;
				} else if (atyp === 0x03) {
					if (buf.length < pos + 1) return;
					const len = buf[pos]!;
					if (buf.length < pos + 1 + len + 2) return;
					host = buf.subarray(pos + 1, pos + 1 + len).toString("utf8");
					pos += 1 + len;
				} else {
					client.destroy();
					return;
				}
				const port = buf.readUInt16BE(pos);
				const rest = buf.subarray(pos + 2);
				step = "tunnel";
				count++;
				const upstream = connect(port, host, () => {
					client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
					if (rest.length) upstream.write(rest);
					client.pipe(upstream).pipe(client);
				});
				sockets.add(upstream);
				upstream.on("close", () => sockets.delete(upstream));
				upstream.on("error", () => client.destroy());
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `socks5://127.0.0.1:${port}`,
		connections: () => count,
		close: async () => {
			for (const s of sockets) s.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

test("proxy dispatchers allow 30s to connect and proxiedFetch carries requests over SOCKS5", async (t) => {
	assert.equal(PROXY_CONNECT_TIMEOUT_MS, 30_000);
	const target = createHttpServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("via-socks5");
	});
	await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
	const socks = await startSocks5Proxy();
	t.after(async () => {
		target.closeAllConnections();
		await new Promise<void>((resolve) => target.close(() => resolve()));
		await socks.close();
	});
	const targetPort = (target.address() as AddressInfo).port;
	const res = await proxiedFetch(socks.url)(`http://127.0.0.1:${targetPort}/ping`);
	assert.equal(res.status, 200);
	assert.equal(await res.text(), "via-socks5");
	assert.equal(socks.connections(), 1);
});

test("http() still enforces timeoutMs promptly against a stalled SOCKS5 proxy", async (t) => {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		for (const s of sockets) s.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const { port } = server.address() as AddressInfo;
	const start = Date.now();
	await assert.rejects(
		http("http://127.0.0.1:18080/", { proxy: `socks5://127.0.0.1:${port}`, timeoutMs: 150 }),
		(err: unknown) => err instanceof ReelixError && err.code === "network_timeout",
	);
	assert.ok(Date.now() - start < 2_000, "timeoutMs must abort stalled proxy handshakes quickly");
});
