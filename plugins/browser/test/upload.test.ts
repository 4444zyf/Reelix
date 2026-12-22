import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserAction } from "@reelix/plugin";
import { type Locator, type Page, chromium } from "playwright-core";
import { act } from "../src/actions.ts";
import { findChromium } from "../src/chromium.ts";

const origin = "https://upload.example";
const url = `${origin}/form`;
const upload: Extract<BrowserAction, { do: "upload" }> = {
	do: "upload",
	target: { selector: 'input[type="file"]' },
	bytes: new Uint8Array(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")),
	filename: "pixel.gif",
	mimeType: "image/gif",
	origin,
};

function stubPage(pageUrl: string, setInputFiles: Locator["setInputFiles"] = () => assert.fail("invalid input reached the file locator")): Page {
	return {
		url: () => pageUrl,
		title: async () => "Upload form",
		locator: (selector: string) => {
			assert.equal(selector, upload.target.selector);
			return { first: () => ({ setInputFiles }) };
		},
	} as unknown as Page;
}

test("browser upload refuses a different or opaque origin", async () => {
	for (const other of ["http://upload.example/form", "https://another.example/form", "https://upload.example:8443/form"]) {
		await assert.rejects(act(stubPage(other), upload), /Refused:.*may only be uploaded on https:\/\/upload\.example/);
	}
	await assert.rejects(act(stubPage("data:text/html,form"), { ...upload, origin: "file:///tmp/form.html" }), /Refused:/);
});

test("browser upload refuses oversized, empty, or non-byte payloads", async () => {
	for (const bytes of [new Uint8Array(8 * 1024 * 1024 + 1), new Uint8Array(0), [1] as unknown as Uint8Array]) {
		await assert.rejects(act(stubPage(url), { ...upload, bytes }), /non-empty Uint8Array of at most 8 MB/);
	}
});

test("browser upload refuses an image type outside the allowlist", async () => {
	await assert.rejects(act(stubPage(url), { ...upload, mimeType: "image/svg+xml" }), /requires a JPEG, PNG, WebP, or GIF image/);
});

test("browser upload sanitizes names, uses a fallback, and passes bytes with a timeout", async () => {
	const calls: Parameters<Locator["setInputFiles"]>[] = [];
	const page = stubPage(url, async (...args) => { calls.push(args); });
	assert.deepEqual(await act(page, { ...upload, filename: `fold/er\\pi'xel"\r\n\u0000\u0085.gif` }), { url, title: "Upload form" });
	await act(page, { ...upload, filename: ` /\\'"\t ` });
	assert.deepEqual(calls, [
		[{ name: "folderpixel.gif", mimeType: "image/gif", buffer: Buffer.from(upload.bytes) }, { timeout: 15_000 }],
		[{ name: "upload.jpg", mimeType: "image/gif", buffer: Buffer.from(upload.bytes) }, { timeout: 15_000 }],
	]);
});

const executablePath = findChromium(process.env.REELIX_CHROMIUM);
test("browser upload puts an in-memory image into a real Chromium file input", { skip: !executablePath && "no Chromium on this machine" }, async (t) => {
	const browser = await chromium.launch({ executablePath });
	t.after(() => browser.close());
	const page = await browser.newPage();
	await page.route(url, (route) => route.fulfill({ contentType: "text/html", body: '<title>Upload form</title><input type="file">' }));
	await page.goto(url);
	assert.deepEqual(await act(page, upload), { url, title: "Upload form" });
	const file = await page.locator(upload.target.selector!).evaluate(async (el: HTMLInputElement) => {
		const file = el.files![0]!;
		return { name: file.name, type: file.type, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) };
	});
	assert.deepEqual(file, { name: "pixel.gif", type: "image/gif", bytes: [...upload.bytes] });
});
