import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserAction } from "@reelix/plugin";
import { type Page, chromium } from "playwright-core";
import { act } from "../../../packages/server/src/browser/actions.ts";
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

test("browser upload refuses oversized, empty, or non-byte payloads", async () => {
	for (const bytes of [new Uint8Array(8 * 1024 * 1024 + 1), new Uint8Array(0), [1] as unknown as Uint8Array]) {
		await assert.rejects(act({} as Page, { ...upload, bytes }), /non-empty Uint8Array of at most 8 MB/);
	}
});

test("browser upload refuses an image type outside the allowlist", async () => {
	await assert.rejects(act({} as Page, { ...upload, mimeType: "image/svg+xml" }), /requires a JPEG, PNG, WebP, or GIF image/);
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
	for (const other of ["http://upload.example", "https://another.example", "https://upload.example:8443"]) {
		await assert.rejects(act(page, { ...upload, origin: other }), /Refused:.*original document/);
	}
	await act(page, { ...upload, filename: `fold/er\\pi'xel".gif` });
	assert.equal(await page.locator(upload.target.selector!).evaluate((el: HTMLInputElement) => el.files![0]!.name), "folderpixel.gif");
	await act(page, { ...upload, filename: "../" });
	assert.equal(await page.locator(upload.target.selector!).evaluate((el: HTMLInputElement) => el.files![0]!.name), "upload.jpg");
});
