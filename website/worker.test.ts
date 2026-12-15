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
const ETAG = '"film-1"';

/**
 * Pages, as it answers today: the whole file whatever is asked, or "not changed". `sized` is whether it says how
 * large the film is: the live site does, Cloudflare's runtime on a developer's machine does not.
 */
let asked: Request[] = [];
let sized = true;
const ASSETS = {
	async fetch(request: Request): Promise<Response> {
		asked.push(request);
		if (!request.url.endsWith("/assets/video/reelix-intro.mp4")) return new Response("Not found", { status: 404 });
		if (request.headers.get("if-none-match") === ETAG) return new Response(null, { status: 304, headers: { etag: ETAG } });
		const headers = { "content-type": "video/mp4", etag: ETAG };
		if (request.method === "HEAD") return new Response(null, { headers });
		if (sized) return new Response(FILM, { headers: { ...headers, "content-length": String(FILM.length) } });
		return new Response(new Blob([FILM]).stream(), { headers });
	},
};
/** Each test runs both ways. */
const bothWays = (name: string, run: () => Promise<void>) =>
	test(name, async () => {
		for (sized of [true, false]) await run();
	});

async function get(headers: Record<string, string> = {}, init: { method?: string; path?: string } = {}): Promise<{ response: Response; body: Buffer }> {
	asked = [];
	const waiting: Promise<unknown>[] = [];
	const request = new Request(`https://getreelix.pages.dev${init.path ?? "/assets/video/reelix-intro.mp4"}`, { method: init.method ?? "GET", headers });
	const response: Response = await worker.fetch(request, { ASSETS }, { waitUntil: (p: Promise<unknown>) => waiting.push(p) });
	const body = Buffer.from(await response.arrayBuffer());
	await Promise.all(waiting);
	return { response, body };
}

bothWays("film function: a part of the film is answered with that part", async () => {
	const size = FILM.length;
	const cases: [string, number, number][] = [
		["bytes=0-1", 0, 1],
		["bytes=100-199", 100, 199],
		["bytes=1048570-1048590", 1_048_570, 1_048_590],
		["bytes=1200000-", 1_200_000, size - 1],
		["bytes=-500", size - 500, size - 1],
		["bytes=2499999-9999999", size - 1, size - 1],
		["bytes=-9999999", 0, size - 1],
		["bytes=0-", 0, size - 1],
	];
	for (const [range, start, end] of cases) {
		const { response, body } = await get({ range });
		assert.equal(response.status, 206, `${range}, sized ${sized}`);
		assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${size}`, range);
		assert.equal(response.headers.get("content-length"), String(end - start + 1), range);
		assert.equal(response.headers.get("content-type"), "video/mp4", range);
		assert.equal(response.headers.get("etag"), ETAG, range);
		assert.ok(body.equals(FILM.subarray(start, end + 1)), `${range}: the bytes are the film's ${start} to ${end}`);
		assert.equal(asked[0]!.headers.get("range"), null, `${range}: Pages is asked for the whole file`);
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

bothWays("film function: If-Range gives the part only while the film is the one the browser has", async () => {
	const same = await get({ range: "bytes=10-19", "if-range": ETAG });
	assert.equal(same.response.status, 206);
	assert.ok(same.body.equals(FILM.subarray(10, 20)));
	const changed = await get({ range: "bytes=10-19", "if-range": '"film-0"' });
	assert.equal(changed.response.status, 200);
	assert.ok(changed.body.equals(FILM));
});

bothWays("film function: everything else goes back as Pages answered it", async () => {
	const head = await get({ range: "bytes=0-1" }, { method: "HEAD" });
	assert.equal(head.response.status, 200);
	assert.equal(head.response.headers.get("accept-ranges"), "bytes");
	assert.equal(head.body.length, 0);
	const unchanged = await get({ range: "bytes=0-1", "if-none-match": ETAG });
	assert.equal(unchanged.response.status, 304);
	const missing = await get({ range: "bytes=0-1" }, { path: "/assets/video/other.mp4" });
	assert.equal(missing.response.status, 404);
	assert.equal(missing.body.toString(), "Not found");
});
