/**
 * The one piece of code the site runs at Cloudflare (website/README.md, "The film's function").
 * Cloudflare Pages answers a request for part of a file with the whole file, and Safari plays a film only from the
 * parts it asks for. This answers such a request with that part. `_routes.json` sends it the film and nothing else.
 */

/** Bytes taken from the film at a time: few, large reads, because the free plan allows 10 ms of processor time. */
const STEP = 1 << 20;

/** The film's size by its ETag, where Pages does not say it (see `measure`). One entry per film published. */
const sizes = new Map();

/**
 * The first and last byte a Range header asks for, in a file of `size` bytes: `null` when it asks for bytes the
 * file does not have, `undefined` when it is not one plain range (the whole file is then a correct answer).
 */
function part(range, size) {
	const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
	if (!m || (!m[1] && !m[2])) return undefined;
	if (!m[1]) return Number(m[2]) ? [Math.max(0, size - Number(m[2])), size - 1] : null;
	const start = Number(m[1]);
	if (m[2] && Number(m[2]) < start) return undefined;
	if (start >= size) return null;
	return [start, m[2] ? Math.min(Number(m[2]), size - 1) : size - 1];
}

/**
 * Whether the copy a browser holds (If-Range) is still this film, so that a part of it is of use: by the film's
 * exact ETag, never a weak one, or by its exact date (RFC 9110, 13.1.5).
 */
function current(ifRange, film) {
	if (!ifRange) return true;
	if (ifRange.startsWith('"')) return ifRange === film.get("etag");
	return !ifRange.startsWith("W/") && ifRange === film.get("last-modified");
}

/** Up to `bytes` bytes of the film, read into `buffer`: fewer only where the film ends. */
async function take(reader, buffer, bytes) {
	const { value } = await reader.readAtLeast(bytes, new Uint8Array(buffer, 0, bytes));
	return value ?? new Uint8Array(0);
}

/**
 * The film's size, by reading it through and keeping nothing. Only where Pages does not say the size (Cloudflare's
 * runtime on a developer's machine does not), and once per film: `sizes` remembers it.
 */
async function measure(film) {
	const reader = film.getReader({ mode: "byob" });
	let size = 0;
	for (let got = new Uint8Array(STEP); ; ) {
		got = await take(reader, got.buffer, STEP);
		size += got.byteLength;
		if (got.byteLength < STEP) return size;
	}
}

/** Passes `skip` bytes of the film by, sends the next `length`, and stops reading. */
async function send(film, to, skip, length) {
	const reader = film.getReader({ mode: "byob" });
	const writer = to.getWriter();
	// A viewer who has left wants no more of it: stop reading the film, wherever in it this is.
	writer.closed.catch(() => reader.cancel().catch(() => {}));
	// A viewer who has left wants no more of it: stop reading the film, wherever in it this is.
	const exactly = async (buffer, bytes) => {
		const got = await take(reader, buffer, bytes);
		if (got.byteLength < bytes) throw new Error("The film ended before the part asked for.");
		return got;
	};
	try {
		let buffer = new ArrayBuffer(Math.min(STEP, skip));
		for (let left = skip; left > 0; left -= Math.min(STEP, left)) buffer = (await exactly(buffer, Math.min(STEP, left))).buffer;
		for (let left = length; left > 0; left -= Math.min(STEP, left)) await writer.write(await exactly(new ArrayBuffer(Math.min(STEP, left)), Math.min(STEP, left)));
		await writer.close();
	} catch (error) {
		await writer.abort(error).catch(() => {});
	} finally {
		await reader.cancel().catch(() => {});
	}
}

export default {
	async fetch(request, env) {
		const asked = new Headers(request.headers);
		const range = request.method === "GET" ? asked.get("range") : null;
		const ifRange = asked.get("if-range");
		asked.delete("range");
		asked.delete("if-range");
		const whole = () => env.ASSETS.fetch(new Request(request, { headers: asked }));
		let film = await whole();
		// Anything but the file itself goes back as Pages answered it.
		if (film.status !== 200 || film.headers.has("content-encoding")) return film;

		const headers = new Headers(film.headers);
		headers.set("accept-ranges", "bytes");
		if (!range || !current(ifRange, film.headers)) return new Response(film.body, { status: 200, headers });

		const etag = film.headers.get("etag");
		const said = film.headers.has("content-length");
		let size = said ? Number(film.headers.get("content-length")) : sizes.get(etag);
		if (size === undefined) {
			size = await measure(film.body);
			film = await whole();
			// Published anew in between: the new film, whole, is a correct answer.
			if (film.status !== 200 || film.headers.get("etag") !== etag) return film;
			if (etag) sizes.set(etag, size);
		}
		const bytes = part(range, size);
		if (bytes === undefined) return new Response(film.body, { status: 200, headers });
		if (bytes === null) {
			await film.body.cancel();
			return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
		}

		const [start, end] = bytes;
		const length = end - start + 1;
		headers.set("content-range", `bytes ${start}-${end}/${size}`);
		headers.set("content-length", String(length));
		// The whole file, sent by Pages with its size, needs no reading here: Cloudflare passes it through.
		if (length === size && said) return new Response(film.body, { status: 206, headers });
		// Not held open with waitUntil: when the viewer leaves, Cloudflare ends the request and this reading with it.
		const { readable, writable } = new FixedLengthStream(length);
		void send(film.body, writable, start, length);
		return new Response(readable, { status: 206, headers });
	},
};
