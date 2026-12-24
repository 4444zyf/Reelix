import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { findChromium } from "../../../plugins/browser/src/chromium.ts";

const base = process.env.REELIX_URL ?? "http://localhost:7979";
const out = process.env.SHOTS ?? "/tmp/uishots";
const target = createServer((req, res) => {
	res.writeHead(200, { "content-type": "text/html" }).end(req.url === "/clicked"
		? "<h1>Clicked</h1>"
		: '<a href="/clicked" style="position: fixed; inset: 0; display: grid; place-items: center; background: #fff">Open the next page</a>');
});
await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
const address = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
try {
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	await page.goto(base);
	const password = page.locator('input[type="password"]').first();
	const value = process.env.REELIX_PASSWORD ?? "testpass123";
	await password.fill(value);
	const repeat = page.locator('input[type="password"]').nth(1);
	if (await repeat.isVisible()) await repeat.fill(value);
	await password.press("Enter");
	await password.waitFor({ state: "hidden" });
	const opened = await page.evaluate(async (url) => {
		const response = await fetch("/api/browser/tabs/open", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) });
		return { status: response.status, body: await response.json() };
	}, address);
	assert.equal(opened.status, 200);
	assert.ok(opened.body.id);
	await page.goto(base + "/browser?tab=" + encodeURIComponent(opened.body.id));
	const canvas = page.locator("canvas").first();
	await canvas.waitFor({ state: "visible" });
	await page.waitForFunction(() => {
		const canvas = document.querySelector("canvas");
		const pixel = canvas?.getContext("2d")?.getImageData(30, 30, 1, 1).data;
		return canvas?.width === 1280 && canvas.height === 860 && pixel?.[0] === 255 && pixel[3] === 255;
	});
	const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
	assert.equal(await noOverflow(), true, "desktop horizontal overflow");
	await page.screenshot({ path: join(out, "live1.png") });
	await canvas.click();
	await page.waitForFunction(async ({ id, expected }) => {
		const tabs = await fetch("/api/browser/tabs").then((response) => response.json()) as { id: string; url: string }[];
		return tabs.some((tab) => tab.id === id && tab.url === expected);
	}, { id: opened.body.id, expected: address + "/clicked" });
	await page.screenshot({ path: join(out, "live2.png") });
	await page.setViewportSize({ width: 360, height: 800 });
	await page.waitForFunction(() => innerWidth === 360 && document.documentElement.scrollWidth <= innerWidth);
	assert.equal(await noOverflow(), true, "mobile horizontal overflow");
	console.log("Platform browser rendered a live canvas, relayed a click, and fit 1440px and 360px viewports.");
} finally {
	await browser.close();
	target.close();
}
