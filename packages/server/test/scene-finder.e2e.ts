/**
 * Scene Finder chat-only behavior in a real browser, with a disposable Reelix server.
 *
 *   npm run web:build
 *   REELIX_FFMPEG=/path/to/ffmpeg node packages/server/test/scene-finder.e2e.ts
 *
 * Requires Chromium (see findChromium) and Playwright WebKit.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { findBinary } from "@reelix/core";
import { type Browser, type Page, chromium, webkit } from "playwright-core";
import { findChromium } from "../../../plugins/browser/src/chromium.ts";
import { insertTitle, tempApp } from "../../core/test/helpers.ts";
import { hashPassword } from "../src/auth.ts";

const repo = resolve(import.meta.dirname, "../../..");
const webDir = join(repo, "packages/web/dist");
const password = "scene-finder-e2e-password";
const plugin = "scene-finder";
const screenPath = "/plugins/" + plugin;
const screenApiPath = "/api/plugin-screens/" + plugin;
const title = { id: "tv:2002", kind: "tv", tmdb_id: 2002, name: "Scene Finder Test Show", year: 2020, media_class: "anime" } as const;
const episode = 3;
const checkTimeout = 15_000;
const subtitleName = "Scene [1080p].srt";
const chatMessagesPath = /^\/api\/threads\/[^/]+\/messages$/;

let passed = 0;
let failed = 0;
class FailedCheck extends Error {}
async function check(name: string, run: () => Promise<void> | void) {
	try {
		await run();
		console.log(`PASS ${name}`);
		passed++;
	} catch (error) {
		const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
		console.log(`FAIL ${name} — ${detail}`);
		failed++;
		throw new FailedCheck(name);
	}
}

async function until<T>(name: string, read: () => T | undefined, timeout = checkTimeout): Promise<T> {
	const deadline = Date.now() + timeout;
	do {
		const value = read();
		if (value !== undefined) return value;
		await delay(50);
	} while (Date.now() < deadline);
	throw new Error(`Timed out waiting for ${name}`);
}

function fixtureImage(ffmpeg: string, path: string, filter: string) {
	execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", filter,
		"-frames:v", "1", "-threads", "1", "-update", "1", path], { timeout: checkTimeout });
}

function seed(root: string, ffmpeg: string) {
	const { app, library } = tempApp({ base: root });
	try {
		app.setConfig("web.host", "127.0.0.1");
		app.setConfig("language", "en");
		app.setSecret("web.password_hash", hashPassword(password));
		app.setConfig("plugins.scene-finder", {
			external_search: false, enable_trace_moe: true, enable_animetrace: true, online_subtitle_lookup: false,
		});
		insertTitle(app, title);
		const video = join(library, "Anime", title.name, `${title.name} S01E03.mp4`);
		mkdirSync(dirname(video), { recursive: true });
		execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=5",
			"-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", video], { timeout: checkTimeout });
		const file = app.db.prepare("INSERT INTO files (title_id, dest, kind, linked, created_at) VALUES (?, ?, 'video', 0, datetime('now'))").run(title.id, video);
		app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, 1, ?)").run(file.lastInsertRowid, episode);
		return app.paths.root;
	} finally {
		app.close();
	}
}

function startReelix(data: string, ffmpeg: string) {
	const child = spawn(process.execPath, ["--disable-sigusr1", join(repo, "packages/server/src/main.ts")], {
		cwd: repo, stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, REELIX_DATA: data, REELIX_PI_DIR: join(data, "pi"), REELIX_PORT: "0",
			REELIX_WEB_DIR: webDir, REELIX_FFMPEG: ffmpeg },
	});
	let output = "";
	let spawnError: Error | undefined;
	child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
	child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
	child.on("error", (error) => { spawnError = error; });
	const closed = new Promise<void>((done) => { child.once("close", () => done()); });
	return {
		async ready() {
			try {
				return await until("the Reelix HTTP listener", () => {
					if (spawnError) throw spawnError;
					if (child.exitCode !== null || child.signalCode !== null) throw new Error("Reelix exited during startup");
					return /Reelix is listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
				}, 30_000);
			} catch (error) {
				throw new Error(`${String(error)}\n${output.slice(-3000)}`);
			}
		},
		async close() {
			child.kill("SIGTERM");
			const stop = setTimeout(() => child.kill("SIGKILL"), 5000);
			try { await closed; } finally { clearTimeout(stop); }
		},
	};
}

async function assertTheme(page: Page, scheme: "light" | "dark", theme: string) {
	await page.emulateMedia({ colorScheme: scheme });
	await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, theme);
	const bg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--bg").trim());
	assert.ok(bg, `Host --bg token missing for ${theme}`);
	return bg;
}

async function assertNoOverflow(page: Page) {
	const host = await page.evaluate(() => ({
		viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
	}));
	assert.equal(host.viewport, 360);
	assert.ok(host.content <= host.viewport, `Host overflows: ${host.content}px in ${host.viewport}px`);
}

async function runScenario(
	label: string, width: number, height: number, launch: () => Promise<Browser>, root: string, ffmpeg: string, image: string,
) {
	const step = (name: string, run: () => Promise<void> | void) => check(`${label} ${name}`, run);
	let reelix: ReturnType<typeof startReelix> | undefined;
	let browser: Browser | undefined;
	try {
		const data = seed(root, ffmpeg);
		reelix = startReelix(data, ffmpeg);
		const baseURL = await reelix.ready();
		browser = await launch();
		const page = await browser.newPage({ baseURL, viewport: { width, height }, colorScheme: "dark" });
		page.setDefaultTimeout(checkTimeout);
		await page.addInitScript(() => {
			if (window.top === window) localStorage.setItem("reelix.theme", "auto");
		});

		const errors: string[] = [];
		const submittedMessages: string[] = [];
		let expectingMissingScreen = false;
		page.on("console", (message) => {
			if (message.type() !== "error") return;
			if (expectingMissingScreen && message.location().url.includes(screenApiPath) && /404|Not Found/i.test(message.text())) return;
			errors.push(message.text());
		});
		page.on("pageerror", (error) => errors.push(error.message));
		page.on("request", (request) => {
			if (request.method() === "POST" && chatMessagesPath.test(new URL(request.url()).pathname)) submittedMessages.push(request.url());
		});

		try {
			await step("signs in and confirms Scene finder has no navigation entry", async () => {
				await page.goto("/");
				const field = page.locator('input[type="password"]').first();
				await field.fill(password);
				await field.press("Enter");
				const main = page.getByRole("navigation", { name: "Main navigation" });
				await main.waitFor();
				const name = { name: "Scene finder", exact: true };
				assert.equal(await main.getByRole("link", name).count(), 0);
				if (width === 360) {
					await main.getByRole("button", { name: "More" }).click();
					const menu = page.getByRole("menu");
					await menu.waitFor();
					assert.equal(await menu.getByRole("menuitem", name).count(), 0);
					await page.keyboard.press("Escape");
				} else {
					const pluginsNav = page.getByRole("navigation", { name: "Plugins", exact: true });
					if (await pluginsNav.count()) assert.equal(await pluginsNav.getByRole("link", name).count(), 0);
				}
				assert.ok((await page.context().cookies()).some((cookie) => cookie.httpOnly), "No signed-in session cookie");
			});
			await step("returns 404 for /plugins/scene-finder and stays active in Settings → Plugins", async () => {
				expectingMissingScreen = true;
				try {
					const [response] = await Promise.all([
						page.waitForResponse((r) => new URL(r.url()).pathname === screenApiPath && r.request().method() === "GET"),
						page.goto(screenPath),
					]);
					assert.equal(response.status(), 404);
					await page.getByRole("link", { name: "Open Settings → Plugins", exact: true }).waitFor();
					assert.equal(await page.locator('iframe[data-testid="plugin-screen"]').count(), 0);
					if (width === 360) await assertNoOverflow(page);
				} finally {
					expectingMissingScreen = false;
				}
				await page.getByRole("link", { name: "Open Settings → Plugins", exact: true }).click();
				await page.waitForURL("/settings/plugins");
				const card = page.locator("#plugin-scene-finder");
				await card.waitFor();
				assert.match(await card.innerText(), /Scene finder/i);
			});
			await step("sends a JPEG and subtitle in Chat, checks themes, and restores both after reload", async () => {
				await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Chat", exact: true }).click();
				await page.waitForURL("/chat");
				const marquee = await assertTheme(page, "dark", "marquee");
				if (width === 360) await assertNoOverflow(page);
				const paper = await assertTheme(page, "light", "paper");
				assert.notEqual(paper, marquee);
				if (width === 360) await assertNoOverflow(page);
				const composer = page.getByRole("textbox", { name: "Message to Reelix" });
				const [chooser] = await Promise.all([
					page.waitForEvent("filechooser"),
					page.getByRole("button", { name: "Attach files", exact: true }).click(),
				]);
				await chooser.setFiles([image, join(root, subtitleName)]);
				const preview = page.getByRole("img", { name: basename(image), exact: true });
				await preview.waitFor();
				assert.ok(await preview.evaluate((element: HTMLImageElement) => element.decode().then(() => element.naturalWidth > 0)));
				await page.getByText(subtitleName, { exact: true }).waitFor();
				assert.equal(await composer.inputValue(), "");
				if (width === 360) await assertNoOverflow(page);

				const [response] = await Promise.all([
					page.waitForResponse((r) => r.request().method() === "POST" && chatMessagesPath.test(new URL(r.url()).pathname)),
					page.getByRole("button", { name: "Send", exact: true }).click(),
				]);
				assert.ok(response.ok(), await response.text());
				// The fixture has no vision model. The server saves the media note without an LLM run.
				assert.deepEqual(await response.json(), {});
				const threadPath = new URL(response.url()).pathname.replace(/\/messages$/, "");
				await page.waitForURL(threadPath.replace(/^\/api\/threads/, "/chat"));
				const bubble = page.getByRole("log").locator(".user-msg").filter({ hasText: subtitleName });
				const assertMessage = async (reloaded: boolean) => {
					await bubble.getByText(subtitleName, { exact: true }).waitFor();
					// The sent message can still be showing its local image preview until the page reloads.
					const thumbnail = bubble.locator(reloaded ? 'img[src^="' + threadPath + '/attachments/"]' : "img");
					await thumbnail.waitFor();
					assert.ok(await thumbnail.evaluate((element: HTMLImageElement) => element.decode().then(() => element.naturalWidth > 0)));
					assert.doesNotMatch(await bubble.innerText(), /I dropped a file|\/data\/workspace\//);
					await page.getByRole("heading", { name: "New chat", exact: true }).waitFor();
					if (width === 360) await assertNoOverflow(page);
				};
				await assertMessage(false);
				await page.reload();
				await assertMessage(true);
				assert.deepEqual(submittedMessages, [response.url()]);
			});
		} finally {
			await step("keeps the page free of console and page errors", () => assert.deepEqual(errors, []));
		}
	} catch (error) {
		if (!(error instanceof FailedCheck)) {
			await step("runs the browser scenario", () => { throw error; }).catch(() => undefined);
		}
	} finally {
		const cleanup = await Promise.allSettled([browser?.close(), reelix?.close()]);
		for (const result of cleanup) {
			if (result.status === "rejected") await step("cleans up the browser and server", () => { throw result.reason; }).catch(() => undefined);
		}
	}
}

const root = mkdtempSync(join(tmpdir(), "reelix-scene-finder-e2e-"));
try {
	const ffmpeg = findBinary("ffmpeg");
	const image = join(root, "scene.jpg");
	await check("builds local image fixtures", () => {
		assert.ok(existsSync(join(webDir, "index.html")), "Build packages/web/dist with npm run web:build first");
		assert.ok(ffmpeg, "Set REELIX_FFMPEG to an FFmpeg executable");
		fixtureImage(ffmpeg, image, "testsrc2=size=640x360:rate=1");
		writeFileSync(join(root, subtitleName), "1\n00:00:00,000 --> 00:00:01,000\nScene Finder fixture\n");
	});
	assert.ok(ffmpeg);
	for (const [width, height] of [[1440, 900], [360, 800]] as const) {
		await runScenario(`Chromium ${width}×${height}`, width, height, () => {
			const executablePath = findChromium();
			assert.ok(executablePath, "Chromium executable unavailable");
			return chromium.launch({ executablePath, headless: true });
		}, root, ffmpeg, image);
	}
	for (const [width, height] of [[1440, 900], [360, 800]] as const) {
		await runScenario(`WebKit ${width}×${height}`, width, height, () => webkit.launch({ headless: true }), root, ffmpeg, image);
	}
} catch (error) {
	if (!(error instanceof FailedCheck)) await check("runs Scene Finder E2E", () => { throw error; }).catch(() => undefined);
} finally {
	rmSync(root, { recursive: true, force: true });
}
console.log(`${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
