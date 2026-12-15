/**
 * The one piece of code the site runs at Cloudflare (website/README.md, "The film's function").
 * Cloudflare Pages answers a request for part of a file with the whole file, and Safari plays a film only from the
 * parts it asks for. This answers such a request with that part. `_routes.json` sends it the film and nothing else.
 */

/** Bytes taken from the film at a time: few, large reads, because the free plan allows 10 ms of processor time. */
const STEP = 1 << 20;

/**
 * The first and last byte a Range header asks for, in a file of `size` bytes: `null` when it asks for bytes the
 * file does not have, `undefined` when it is not one plain range (the whole file is then a correct answer).
 */
function part(range, size) {
	const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
	if (!m || (!m[1] && !m[2])) return undefined;
	if (!m[1]) return Number(m[2]) ? [Math.max(0, size - Number(m[2])), size - 1] : null;
	const start = Number(m[1]);
	if (m[2] && Number(m[2]) < start) return undefined;
	if (start >= size) return null;
	return [start, m[2] ? Math.min(Number(m[2]), size - 1) : size - 1];
}

/** Exactly `bytes` bytes from the film, read into `buffer`. */
async function take(reader, buffer, bytes) {
	const { value } = await reader.readAtLeast(bytes, new Uint8Array(buffer, 0, bytes));
	if (!value || value.byteLength < bytes) throw new Error("The film ended before the part asked for.");
	return value;
}

/** Passes `skip` bytes of the film by, sends the next `length`, and stops reading. */
async function send(film, to, skip, length) {
	const reader = film.getReader({ mode: "byob" });
	const writer = to.getWriter();
	try {
		let buffer = new ArrayBuffer(Math.min(STEP, skip));
		for (let left = skip; left > 0; left -= Math.min(STEP, left)) buffer = (await take(reader, buffer, Math.min(STEP, left))).buffer;
		for (let left = length; left > 0; left -= Math.min(STEP, left)) await writer.write(await take(reader, new ArrayBuffer(Math.min(STEP, left)), Math.min(STEP, left)));
		await writer.close();
	} catch (error) {
		await writer.abort(error).catch(() => {});
	} finally {
		await reader.cancel().catch(() => {});
	}
}

export default {
	async fetch(request, env, ctx) {
		const asked = new Headers(request.headers);
		const range = request.method === "GET" ? asked.get("range") : null;
		const ifRange = asked.get("if-range");
		asked.delete("range");
		asked.delete("if-range");
		const film = await env.ASSETS.fetch(new Request(request, { headers: asked }));
		// Anything but the file itself goes back as Pages answered it.
		if (film.status !== 200 || film.headers.has("content-encoding")) return film;

		const headers = new Headers(film.headers);
		headers.set("accept-ranges", "bytes");
		if (!range || (ifRange && ifRange !== film.headers.get("etag"))) return new Response(film.body, { status: 200, headers });

		// Where Pages does not say how large the film is (Cloudflare's runtime on a developer's machine does not),
		// the film is read whole to learn it, and the part is cut from that.
		const held = film.headers.has("content-length") ? undefined : await film.arrayBuffer();
		const size = held ? held.byteLength : Number(film.headers.get("content-length"));
		const bytes = part(range, size);
		if (bytes === undefined) return new Response(held ?? film.body, { status: 200, headers });
		if (bytes === null) {
			if (!held) await film.body.cancel();
			return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
		}

		const [start, end] = bytes;
		const length = end - start + 1;
		headers.set("content-range", `bytes ${start}-${end}/${size}`);
		headers.set("content-length", String(length));
		if (held) return new Response(new Uint8Array(held, start, length), { status: 206, headers });
		// The whole file needs no reading here: Cloudflare passes it through.
		if (length === size) return new Response(film.body, { status: 206, headers });
		const { readable, writable } = new FixedLengthStream(length);
		ctx.waitUntil(send(film.body, writable, start, length));
		return new Response(readable, { status: 206, headers });
	},
};
