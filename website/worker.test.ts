import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: plain JavaScript, uploaded to Cloudflare as it is.
import worker from "./src/_worker.js";

/** The film's function (website/README.md, "The film's function"), run here on a stand-in for Cloudflare. */

// Two things Cloudflare's runtime has and Node does not: a read of at least so many bytes, and a stream of a fixed length.
Object.assign(ReadableStreamBYOBReader.prototype, {
	readAtLeast(this: { read(view: Uint8Array, options: { min: number }): Promise<unknown> }, min: number, view: Uint8Array) {
		return this.read(view, { min });
	},
});
Object.assign(globalThis, {
	FixedLengthStream: class extends TransformStream<Uint8Array, Uint8Array> {
		constructor(length: number) {
			let seen = 0;
			super({
				transform(chunk, controller) {
					seen += chunk.byteLength;
					controller.enqueue(chunk);
				},
				flush() {
					if (seen !== length) throw new Error(`${seen} bytes written, ${length} promised`);
				},
			});
		}
	},
});

/** A film of 2.5 MB whose every byte depends on where it is, so a part taken from the wrong place shows. */
const FILM = Buffer.alloc(2_500_000);
for (let i = 0; i < FILM.length; i++) FILM[i] = (i * 31 + (i >> 8)) & 0xff;
const MODIFIED = "Mon, 14 Dec 2026 10:00:00 GMT";

/**
 * Pages, as it answers today: the whole file whatever is asked, or "not changed". `sized` is whether it says how
 * large the film is: the live site does, Cloudflare's runtime on a developer's machine does not. `read` counts the
 * bytes taken from the film, which comes 64 KB at a time.
 */
const pages = { sized: true, etag: '"film-1"', asked: [] as Request[], read: 0 };
const ASSETS = {
	async fetch(request: Request): Promise<Response> {
		pages.asked.push(request);
		if (!request.url.endsWith("/assets/video/reelix-intro.mp4")) return new Response("Not found", { status: 404 });
		if (request.headers.get("if-none-match") === pages.etag) return new Response(null, { status: 304, headers: { etag: pages.etag } });
		const headers: Record<string, string> = { "content-type": "video/mp4", etag: pages.etag, "last-modified": MODIFIED };
		if (request.method === "HEAD") return new Response(null, { headers });
		if (pages.sized) headers["content-length"] = String(FILM.length);
		let at = 0;
		const film = new ReadableStream({
			type: "bytes",
			async pull(controller) {
				await new Promise((next) => setImmediate(next));
				const chunk = FILM.subarray(at, at + 65_536);
				at += chunk.length;
				pages.read += chunk.length;
				if (chunk.length) controller.enqueue(new Uint8Array(chunk));
				if (at < FILM.length) return;
				controller.close();
				// A read still waiting for more is told there is none.
				controller.byobRequest?.respond(0);
			},
		});
		return new Response(film, { headers });
	},
};
/** Each test runs both ways, each time on a film newly published, which is what the function remembers a size by. */
let published = 1;
const bothWays = (name: string, run: () => Promise<void>) =>
	test(name, async () => {
		for (const sized of [true, false]) {
			Object.assign(pages, { sized, etag: `"film-${++published}"` });
			await run();
		}
	});

async function ask(headers: Record<string, string> = {}, init: { method?: string; path?: string } = {}): Promise<Response> {
	pages.asked = [];
	pages.read = 0;
	const request = new Request(`https://getreelix.pages.dev${init.path ?? "/assets/video/reelix-intro.mp4"}`, { method: init.method ?? "GET", headers });
	return worker.fetch(request, { ASSETS });
}
async function get(headers: Record<string, string> = {}, init: { method?: string; path?: string } = {}): Promise<{ response: Response; body: Buffer }> {
	const response = await ask(headers, init);
	return { response, body: Buffer.from(await response.arrayBuffer()) };
}

bothWays("film function: a part of the film is answered with that part", async () => {
	const size = FILM.length;
	const cases: [string, number, number][] = [
		["bytes=0-1", 0, 1],
		["Bytes=100-199", 100, 199],
		["bytes=1048570-1048590", 1_048_570, 1_048_590],
		["bytes=1200000-", 1_200_000, size - 1],
		["bytes=-500", size - 500, size - 1],
		["bytes=2499999-9999999", size - 1, size - 1],
		["bytes=-9999999", 0, size - 1],
		["bytes=0-", 0, size - 1],
	];
	for (const [range, start, end] of cases) {
		const { response, body } = await get({ range });
		assert.equal(response.status, 206, `${range}, sized ${pages.sized}`);
		assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${size}`, range);
		assert.equal(response.headers.get("content-length"), String(end - start + 1), range);
		assert.equal(response.headers.get("content-type"), "video/mp4", range);
		assert.equal(response.headers.get("etag"), pages.etag, range);
		assert.ok(body.equals(FILM.subarray(start, end + 1)), `${range}: the bytes are the film's ${start} to ${end}`);
		assert.ok(pages.asked.every((r) => r.headers.get("range") === null), `${range}: Pages is asked for the whole file`);
	}
});

bothWays("film function: a part the film does not have is refused, with the film's size", async () => {
	for (const range of [`bytes=${FILM.length}-`, "bytes=9999999-10000000", "bytes=-0"]) {
		const { response, body } = await get({ range });
		assert.equal(response.status, 416, range);
		assert.equal(response.headers.get("content-range"), `bytes */${FILM.length}`, range);
		assert.equal(body.length, 0, range);
	}
});

bothWays("film function: without one plain range, the whole film, said to take ranges", async () => {
	for (const headers of [{}, { range: "bytes=0-1,5-9" }, { range: "bytes=9-2" }, { range: "seconds=1-2" }, { range: "bytes=-" }] as Record<string, string>[]) {
		const { response, body } = await get(headers);
		assert.equal(response.status, 200, JSON.stringify(headers));
		assert.equal(response.headers.get("accept-ranges"), "bytes");
		assert.equal(response.headers.get("content-range"), null);
		assert.ok(body.equals(FILM), JSON.stringify(headers));
	}
});

bothWays("film function: If-Range gives the part only while the film is exactly the one the browser has", async () => {
	for (const ifRange of [pages.etag, MODIFIED]) {
		const same = await get({ range: "bytes=10-19", "if-range": ifRange });
		assert.equal(same.response.status, 206, ifRange);
		assert.ok(same.body.equals(FILM.subarray(10, 20)), ifRange);
	}
	for (const ifRange of ['"film-0"', `W/${pages.etag}`, "Sun, 13 Dec 2026 10:00:00 GMT"]) {
		const other = await get({ range: "bytes=10-19", "if-range": ifRange });
		assert.equal(other.response.status, 200, ifRange);
		assert.ok(other.body.equals(FILM), ifRange);
	}
	// A film Pages marks as "about the same" (a weak ETag) is not known to be the same byte for byte.
	const strong = pages.etag;
	pages.etag = `W/${strong}`;
	const weak = await get({ range: "bytes=10-19", "if-range": pages.etag });
	assert.equal(weak.response.status, 200);
	pages.etag = strong;
});

bothWays("film function: everything else goes back as Pages answered it", async () => {
	const head = await get({ range: "bytes=0-1" }, { method: "HEAD" });
	assert.equal(head.response.status, 200);
	assert.equal(head.response.headers.get("accept-ranges"), "bytes");
	assert.equal(head.body.length, 0);
	const unchanged = await get({ range: "bytes=0-1", "if-none-match": pages.etag });
	assert.equal(unchanged.response.status, 304);
	const missing = await get({ range: "bytes=0-1" }, { path: "/assets/video/other.mp4" });
	assert.equal(missing.response.status, 404);
	assert.equal(missing.body.toString(), "Not found");
});

test("film function: where Pages says the size, only the part asked for and what lies before it is read", async () => {
	Object.assign(pages, { sized: true, etag: `"film-${++published}"` });
	await get({ range: "bytes=0-1" });
	assert.ok(pages.read <= 2 * 65_536, `${pages.read} bytes read for two`);
	assert.equal(pages.asked.length, 1);
});

test("film function: where Pages does not say the size, the film is read through once to learn it, and kept nowhere", async () => {
	Object.assign(pages, { sized: false, etag: `"film-${++published}"` });
	await get({ range: "bytes=0-1" });
	assert.equal(pages.asked.length, 2, "once to measure, once to answer");
	assert.ok(pages.read >= FILM.length);
	await get({ range: "bytes=-100" });
	assert.equal(pages.asked.length, 1, "the size is remembered");
	// A film published since has another ETag, and is measured for itself.
	pages.etag = `"film-${++published}"`;
	await get({ range: "bytes=0-1" });
	assert.equal(pages.asked.length, 2);
});

test("film function: a viewer who leaves stops the reading", async () => {
	Object.assign(pages, { sized: true, etag: `"film-${++published}"` });
	const response = await ask({ range: "bytes=2400000-2400001" });
	assert.equal(response.status, 206);
	await response.body!.cancel();
	// Long enough to read the whole film, were the reading not stopped.
	await new Promise((later) => setTimeout(later, 300));
	assert.ok(pages.read < 2_000_000, `${pages.read} bytes were read after the viewer left; the part starts at 2,400,000`);
});
