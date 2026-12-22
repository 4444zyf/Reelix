/**
 * Scene Finder in a real browser, with a disposable Reelix server and loopback recognition providers.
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
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { findBinary } from "@reelix/core";
import { type Browser, type FrameLocator, type Locator, type Page, chromium, webkit } from "playwright-core";
import { findChromium } from "../../../plugins/browser/src/chromium.ts";
import type { HistoryRecord } from "../../../plugins/scene-finder/src/types.ts";
import { insertTitle, tempApp } from "../../core/test/helpers.ts";
import { hashPassword } from "../src/auth.ts";

const repo = resolve(import.meta.dirname, "../../..");
const webDir = join(repo, "packages/web/dist");
const password = "scene-finder-e2e-password";
const plugin = "scene-finder";
const screenPath = "/plugins/" + plugin;
const screenRunPath = "/api/plugin-screens/" + plugin + "/run";
const recordPattern = /\/plugins\/scene-finder\/record\/[^/?#]+$/;
const iframeSelector = 'iframe[data-testid="plugin-screen"]';
const title = { id: "tv:2002", kind: "tv", tmdb_id: 2002, name: "Scene Finder Test Show", year: 2020, media_class: "anime" } as const;
const anilistId = 12345;
const episode = 3;
const timestamp = 14.2;
const checkTimeout = 15_000;
const identifyTimeout = 75_000;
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

function seed(root: string, ffmpeg: string, urls: { trace: string; anime: string }) {
	const { app, library } = tempApp({ base: root });
	try {
		app.setConfig("web.host", "127.0.0.1");
		app.setConfig("language", "en");
		app.setSecret("web.password_hash", hashPassword(password));
		app.setSecret("tmdb.api_key", "fixture-key");
		app.setConfig("tmdb.base_url", urls.trace + "/tmdb");
		app.setConfig("plugins.scene-finder", {
			external_search: true, enable_trace_moe: true, enable_animetrace: true, online_subtitle_lookup: false,
			trace_moe_url: urls.trace, animetrace_url: urls.anime,
		});
		insertTitle(app, title);
		const video = join(library, "Anime", title.name, `${title.name} S01E03.mp4`);
		mkdirSync(dirname(video), { recursive: true });
		execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=5",
			"-t", "16", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", video], { timeout: checkTimeout });
		const file = app.db.prepare("INSERT INTO files (title_id, dest, kind, linked, created_at) VALUES (?, ?, 'video', 0, datetime('now'))").run(title.id, video);
		app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, 1, ?)").run(file.lastInsertRowid, episode);
		const season = { episodes: [{ episode_number: episode, name: "Test episode", air_date: "2020-01-01" }] };
		app.db.prepare("INSERT INTO tmdb_seasons (tmdb_id, season, language, json, fetched_at) VALUES (?, 1, ?, ?, ?)")
			.run(title.tmdb_id, app.tmdb().language, JSON.stringify(season), new Date().toISOString());
		const mappingDir = join(app.paths.pluginData, plugin);
		mkdirSync(mappingDir, { recursive: true });
		writeFileSync(join(mappingDir, "anime-mappings.json"), JSON.stringify({
			schemaVersion: 1, syncedAt: new Date().toISOString(), sourceUrl: urls.trace,
			entries: { [anilistId]: { anilistId, tmdbId: title.tmdb_id, kind: title.kind, tmdbSeason: 1 } },
		}));
		return app.paths.root;
	} finally {
		app.close();
	}
}

async function fakeProvider(routes: Record<string, unknown>) {
	const requests: { route: string; jpeg: boolean }[] = [];
	const server = createServer((req, res) => {
		const route = `${req.method} ${req.url?.split("?")[0]}`;
		const request = { route, jpeg: false };
		requests.push(request);
		req.once("data", (chunk: Buffer) => { request.jpeg = chunk[0] === 0xff && chunk[1] === 0xd8; });
		req.on("end", () => {
			const value = routes[route];
			res.writeHead(value === undefined ? 404 : 200, { "content-type": "application/json" });
			res.end(JSON.stringify(value ?? { error: "Unexpected test provider request" }));
		});
		req.resume();
	});
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		requests,
		close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }),
	};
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

async function operation<T>(page: Page, name: string, input: object = {}): Promise<T> {
	const response = await page.request.post("/api/op/" + encodeURIComponent(name), { data: input });
	assert.ok(response.ok(), `${name}: HTTP ${response.status()} ${await response.text()}`);
	return (await response.json() as { output: T }).output;
}

async function clickOperation(page: Page, button: Locator, name: string) {
	const [response] = await Promise.all([
		page.waitForResponse((result) => new URL(result.url()).pathname === "/api/op/" + name && result.request().method() === "POST"),
		button.click(),
	]);
	assert.ok(response.ok(), `${name}: HTTP ${response.status()} ${await response.text()}`);
}

function screenResponse(page: Page, operation: string, timeout = checkTimeout) {
	return page.waitForResponse((response) =>
		new URL(response.url()).pathname === screenRunPath
		&& response.request().method() === "POST"
		&& response.request().postDataJSON()?.operation === operation, { timeout });
}

async function themeMatches(page: Page, scheme: "light" | "dark", theme: string) {
	await page.emulateMedia({ colorScheme: scheme });
	await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, theme);
	const tokens = await page.evaluate(() => {
		const style = getComputedStyle(document.documentElement);
		return Object.fromEntries(["--bg", "--fg", "--primary", "--line", "--radius"].map((name) => [name, style.getPropertyValue(name).trim()]));
	});
	assert.ok(Object.values(tokens).every(Boolean), `Host theme tokens are missing for ${theme}`);
	const frame = await (await page.locator(iframeSelector).elementHandle())?.contentFrame();
	assert.ok(frame, "Plugin screen has no document");
	await frame.waitForFunction(({ scheme, tokens }) => {
		const style = getComputedStyle(document.documentElement);
		return style.colorScheme === scheme && Object.entries(tokens).every(([name, value]) => style.getPropertyValue(name).trim() === value);
	}, { scheme, tokens }, { timeout: checkTimeout });
	return tokens["--bg"];
}

async function assertNoOverflow(page: Page, screen?: FrameLocator) {
	const host = await page.evaluate(() => ({
		viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
	}));
	assert.equal(host.viewport, 360);
	assert.ok(host.content <= host.viewport, `Host overflows: ${host.content}px in ${host.viewport}px`);
	if (screen) {
		const frame = await screen.locator("html").evaluate((root) => ({ viewport: root.clientWidth, content: root.scrollWidth }));
		assert.ok(frame.content <= frame.viewport, `Frame overflows: ${frame.content}px in ${frame.viewport}px`);
	}
}

async function upload(page: Page, screen: FrameLocator, path: string) {
	await screen.getByTestId("sf-upload-btn").click();
	const sheet = page.getByRole("dialog", { name: "Upload image" });
	await sheet.getByRole("button", { name: "Choose images" }).waitFor();
	await sheet.locator('input[type="file"]').setInputFiles(path);
	const [response] = await Promise.all([
		page.waitForResponse((r) => new URL(r.url()).pathname === "/api/plugin-screens/scene-finder/upload" && r.request().method() === "POST"),
		sheet.getByRole("button", { name: "Upload", exact: true }).click(),
	]);
	assert.ok(response.ok(), `Upload: HTTP ${response.status()} ${await response.text()}`);
	const { thumbDataUrl } = await response.json() as { thumbDataUrl: string };
	assert.match(thumbDataUrl, /^data:image\/[^;]+;base64,[\w+/]+=*$/);
	await sheet.waitFor({ state: "hidden" });
	const thumbnail = screen.locator(`img[src="${thumbDataUrl}"]`).first();
	await thumbnail.waitFor();
	assert.ok(await thumbnail.evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth > 0)));
}

async function identify(page: Page, screen: FrameLocator, button: string, previousId?: string) {
	const [response] = await Promise.all([
		screenResponse(page, "identify", identifyTimeout),
		screen.getByTestId(button).click(),
	]);
	assert.ok(response.ok(), `Identify: HTTP ${response.status()} ${await response.text()}`);
	const output = (await response.json()).output as { historyId: string; externalSearchDisabled: boolean };
	assert.ok(output.historyId, "Identify returned no history record");
	if (previousId) assert.notEqual(output.historyId, previousId, "Geometry rerun reused the previous record");
	await page.waitForURL((url) => recordPattern.test(url.pathname) && url.pathname.endsWith("/" + output.historyId));
	const record = await operation<HistoryRecord>(page, "scene-finder.history_get", { id: output.historyId });
	return { record, externalSearchDisabled: output.externalSearchDisabled };
}

type Playbook = { version: number; content: string };
type Proposal = { id: string; title: string; baseVersion: number; proposedContentHash: string; proposedContent: string };

async function runScenario(
	label: string, width: number, height: number, launch: () => Promise<Browser>, root: string, ffmpeg: string, image: string, privateImage: string,
) {
	const step = (name: string, run: () => Promise<void> | void) => check(`${label} ${name}`, run);
	let trace: Awaited<ReturnType<typeof fakeProvider>> | undefined;
	let anime: Awaited<ReturnType<typeof fakeProvider>> | undefined;
	let reelix: ReturnType<typeof startReelix> | undefined;
	let browser: Browser | undefined;
	try {
		trace = await fakeProvider({
			"POST /search": { result: [{
				anilist: { id: anilistId, title: { english: title.name }, seasonYear: title.year },
				episode, from: timestamp, to: timestamp + 1, similarity: 0.98,
			}] },
			"GET /me": { quotaUsed: 0, quota: 1000, concurrency: 1 },
		});
		anime = await fakeProvider({
			"GET /v1/model/list": { data: [{ name: "fixture", enabled: true }] },
			"POST /v1/search": { code: 0, data: [{ character: [{ name: "Test character", work: title.name }] }] },
		});
		const data = seed(root, ffmpeg, { trace: trace.url, anime: anime.url });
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
		let expectingAdminRefusal = false;
		page.on("console", (message) => {
			if (message.type() !== "error") return;
			if (expectingAdminRefusal && message.location().url.endsWith(screenRunPath) && /403|Forbidden/i.test(message.text())) return;
			errors.push(message.text());
		});
		page.on("pageerror", (error) => errors.push(error.message));
		page.on("request", (request) => {
			if (request.method() === "POST" && chatMessagesPath.test(new URL(request.url()).pathname)) submittedMessages.push(request.url());
		});
		const screen = page.frameLocator(iframeSelector);

		try {
			await step("signs in and opens Scene finder under Plugins", async () => {
				await page.goto("/");
				const field = page.locator('input[type="password"]').first();
				await field.fill(password);
				await field.press("Enter");
				const main = page.getByRole("navigation", { name: "Main navigation" });
				const name = { name: "Scene finder", exact: true };
				if (width === 360) {
					await main.getByRole("button", { name: "More" }).click();
					const menu = page.getByRole("menu");
					await menu.getByText("Plugins", { exact: true }).waitFor();
					await menu.getByRole("menuitem", name).click();
				} else {
					await page.getByRole("navigation", { name: "Plugins", exact: true }).getByRole("link", name).click();
				}
				await page.waitForURL(screenPath);
				assert.equal(await main.getByRole("link", name).count(), 0);
				assert.ok((await page.context().cookies()).some((cookie) => cookie.httpOnly), "No signed-in session cookie");
			});
			await step("sandboxes the iframe and matches Marquee and Paper tokens", async () => {
				await screen.getByTestId("sf-identify-btn").waitFor();
				assert.equal(await page.locator(iframeSelector).getAttribute("sandbox"), "allow-scripts");
				const marquee = await themeMatches(page, "dark", "marquee");
				if (width === 360) await assertNoOverflow(page, screen);
				const paper = await themeMatches(page, "light", "paper");
				assert.notEqual(paper, marquee);
				if (width === 360) await assertNoOverflow(page, screen);
			});
			await step("uploads a real JPEG through the native sheet and receives the iframe thumbnail", async () => {
				await upload(page, screen, image);
				await screen.getByTestId("sf-notes").fill("Local browser fixture");
			});

			let record!: HistoryRecord;
			await step("identifies a grounded trace.moe title, episode and timestamp", async () => {
				({ record } = await identify(page, screen, "sf-identify-btn"));
				for (const name of ["Original", "Prepared"]) {
					const comparison = screen.getByRole("img", { name, exact: true });
					await comparison.waitFor();
					assert.ok(await comparison.evaluate((element: HTMLImageElement) => element.decode().then(() => element.naturalWidth > 0)));
				}
				await screen.getByText(title.name).first().waitFor();
				assert.match(await screen.locator("body").innerText(), /S0?1\s*[·:–-]?\s*E0?3|\b(?:episode|ep\.?)\s*0?3\b/i);
				assert.match(await screen.locator("body").innerText(), /14\.2|0:14/);
				assert.match(await screen.locator("body").innerText(), /trace[._]moe/i);
				assert.equal(record.best?.reelixId, title.id);
				assert.equal(record.best?.season, 1);
				assert.equal(record.best?.episode, episode);
				assert.equal(record.best?.timestampS, timestamp);
				assert.equal(record.best?.timestampSource, "trace_moe");
				assert.ok(trace?.requests.some((request) => request.route === "POST /search" && request.jpeg), "trace.moe received no JPEG");
				assert.match(record.images[0]?.processedDhash ?? "", /^[\da-f]{16}$/i);
				if (width === 360) await assertNoOverflow(page, screen);
			});
			await step("drags a corner and mirrors into a new transformed record", async () => {
				const canvas = screen.getByTestId("sf-canvas");
				await canvas.scrollIntoViewIfNeeded();
				const box = await canvas.boundingBox();
				assert.ok(box, "The corner editor has no bounding box");
				await page.mouse.move(box.x + 12, box.y + 12);
				await page.mouse.down();
				await page.mouse.move(box.x + box.width * 0.18, box.y + box.height * 0.16, { steps: 8 });
				await page.mouse.up();
				await screen.getByTestId("sf-mirror").check();
				const previous = record;
				({ record } = await identify(page, screen, "sf-rerun-btn", previous.id));
				const geometry = record.images[0];
				assert.ok(geometry?.screenQuad, "The rerun did not record a screen quadrilateral");
				assert.equal(geometry.screenQuad.length, 4);
				const [corner] = geometry.screenQuad;
				assert.ok(Math.abs(corner.x - 180) <= 10 && Math.abs(corner.y - 160) <= 10, `Dragged corner arrived at ${corner.x},${corner.y}`);
				assert.equal(geometry.mirrored, true);
				assert.ok(geometry.applied.includes("perspective"), `Applied: ${geometry.applied.join(", ")}`);
				assert.ok(geometry.applied.includes("hflip"), `Applied: ${geometry.applied.join(", ")}`);
				assert.notEqual(geometry.processedSha256, previous.images[0]?.processedSha256);
			});

			let proposal!: Proposal;
			let initialPlaybook!: Playbook;
			await step("records correction feedback and opens Memory & evolution", async () => {
				await screen.getByTestId("sf-confirm-btn").waitFor();
				await screen.getByTestId("sf-wrong-btn").waitFor();
				await screen.getByTestId("sf-correct-btn").click();
				const corrected = "Scene Finder Test Show (corrected)";
				await screen.getByRole("textbox", { name: "Actual title", exact: true }).fill(corrected);
				await screen.getByRole("textbox", { name: "Reelix ID (optional)", exact: true }).fill(title.id);
				await screen.getByRole("spinbutton", { name: "Season (optional)", exact: true }).fill("1");
				await screen.getByRole("spinbutton", { name: "Episode (optional)", exact: true }).fill(String(episode));
				const [feedback] = await Promise.all([
					screenResponse(page, "memory"),
					screen.getByRole("button", { name: "Save correction", exact: true }).click(),
				]);
				assert.ok(feedback.ok(), await feedback.text());
				const saved = await operation<HistoryRecord>(page, "scene-finder.history_get", { id: record.id });
				assert.equal(saved.feedback, "corrected");
				assert.equal(saved.correctedTo?.title, corrected);
				assert.equal(saved.correctedTo?.reelixId, title.id);
				await screen.getByRole("heading", { name: corrected, exact: true }).waitFor();

				initialPlaybook = await operation<Playbook>(page, "scene-finder.playbook_get");
				({ proposal } = await operation<{ proposal: Proposal }>(page, "scene-finder.memory", {
					action: "propose_rule", op: "add", title: "Use the corrected anime title",
					ruleText: "Review the corrected title before confirming.", rationale: "Owner correction recorded in the E2E fixture.",
					evidenceIds: [record.id],
				}));
				await screen.getByTestId("sf-tab-memory").click();
				await page.waitForURL(screenPath + "/memory");
				await screen.getByTestId("sf-manage-playbook-btn").waitFor();
			});
			await step("refuses iframe approval and editing at the admin gate", async () => {
				expectingAdminRefusal = true;
				try {
					for (const [operation, input] of [
						["playbook_approve", { proposalId: proposal.id, baseVersion: proposal.baseVersion, proposedContentHash: proposal.proposedContentHash }],
						["playbook_edit", { content: "- Refused iframe edit", baseVersion: initialPlaybook.version }],
					] as const) {
						const [response, refusal] = await Promise.all([
							screenResponse(page, operation),
							screen.locator("html").evaluate(async (_root, { operation, input }) => {
								const { reelix } = window as unknown as { reelix: { run(name: string, input: object): Promise<unknown> } };
								try { await reelix.run(operation, input); }
								catch (error) { return (error as Error & { code?: string }).code; }
							}, { operation, input }),
						]);
						assert.equal(response.status(), 403);
						assert.equal(refusal, "owner_only");
					}
				} finally {
					expectingAdminRefusal = false;
				}
				const current = await operation<Playbook>(page, "scene-finder.playbook_get");
				assert.equal(current.version, initialPlaybook.version);
				assert.equal(current.content, initialPlaybook.content);
			});
			await step("approves, edits and rolls back the playbook in the native sheet", async () => {
				await screen.getByTestId("sf-manage-playbook-btn").click();
				const sheet = page.getByRole("dialog", { name: "Scene Finder playbook" });
				const proposals = sheet.getByRole("combobox", { name: "Proposal" });
				await proposals.selectOption({ label: proposal.title });
				await clickOperation(page, sheet.getByRole("button", { name: "Approve", exact: true }), "scene-finder.playbook_approve");
				await sheet.getByText("There are no pending proposals.", { exact: true }).waitFor();
				const approved = await operation<Playbook>(page, "scene-finder.playbook_get");
				assert.equal(approved.version, initialPlaybook.version + 1);
				assert.equal(approved.content, proposal.proposedContent);

				await sheet.getByRole("button", { name: "Current playbook", exact: true }).click();
				const edited = "- Check the episode number before confirming.";
				await sheet.getByRole("textbox", { name: /^Markdown/ }).fill(edited);
				await clickOperation(page, sheet.getByRole("button", { name: "Save playbook" }), "scene-finder.playbook_edit");
				const changed = await operation<Playbook>(page, "scene-finder.playbook_get");
				assert.equal(changed.version, approved.version + 1);
				assert.equal(changed.content.trim(), edited);

				await sheet.getByRole("button", { name: "Snapshot history", exact: true }).click();
				const snapshot = sheet.locator("details").filter({ hasText: new RegExp(`^Version ${approved.version}\\b`) });
				await snapshot.locator("summary").click();
				await clickOperation(page, snapshot.getByRole("button", { name: "Rollback", exact: true }), "scene-finder.playbook_rollback");
				const rolledBack = await operation<Playbook>(page, "scene-finder.playbook_get");
				assert.equal(rolledBack.version, changed.version + 1);
				assert.equal(rolledBack.content, approved.content);
				await sheet.getByRole("button", { name: "Close", exact: true }).click();
			});
			await step("appends scene context to the existing chat draft without sending it", async () => {
				await page.goBack();
				await page.waitForURL(recordPattern);
				await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Chat", exact: true }).click();
				const composer = page.getByRole("textbox", { name: "Message to Reelix" });
				const draft = "Existing unsent draft";
				await composer.fill(draft);
				await page.goBack();
				await page.waitForURL(recordPattern);
				await screen.getByTestId("sf-chat-btn").click();
				await page.waitForURL("/chat");
				await page.getByText("Added to your existing chat draft", { exact: true }).waitFor();
				const value = await composer.inputValue();
				assert.ok(value.startsWith(draft + "\n\n"), `Draft prefix missing: ${value}`);
				assert.ok(value.slice(draft.length).includes(title.name), "Draft did not include the scene title");
				assert.deepEqual(submittedMessages, []);
				await page.goBack();
				await page.waitForURL(recordPattern);
			});
			await step("opens the library title and the native Play sheet", async () => {
				await screen.getByTestId("sf-title-btn").click();
				await page.waitForURL((url) => decodeURIComponent(url.pathname) === "/library/" + title.id);
				await page.getByRole("heading", { name: title.name, exact: true }).waitFor();
				await page.goBack();
				await page.waitForURL(recordPattern);
				await screen.getByTestId("sf-play-btn").click();
				const play = page.getByRole("dialog", { name: "Play", exact: true });
				await play.getByText(title.name, { exact: true }).waitFor();
				assert.match(await play.innerText(), /S0?1\s*E0?3/i);
				await play.getByRole("button", { name: "Close", exact: true }).click();
			});
			await step("shows the privacy banner and identifies with zero provider requests", async () => {
				assert.ok(trace && anime);
				const before = [trace.requests.length, anime.requests.length];
				const { values } = await operation<{ values: object }>(page, "plugin.settings", { id: plugin });
				const configured = await operation<{ state: string; result: string }>(page, "plugin.configure", {
					id: plugin, settings: { ...values, external_search: false },
				});
				assert.equal(configured.result, "applied");
				assert.equal(configured.state, "active");
				await page.goto(screenPath);
				await screen.getByTestId("sf-privacy-banner").waitFor();
				await upload(page, screen, privateImage);
				const result = await identify(page, screen, "sf-identify-btn", record.id);
				assert.equal(result.externalSearchDisabled, true);
				assert.ok(result.record.enginesRun.some((engine) => engine.engineId === "external_search" && engine.status === "skipped"));
				assert.deepEqual([trace.requests.length, anime.requests.length], before);
				assert.deepEqual(submittedMessages, []);
			});
			await step("sends a JPEG and subtitle in Chat and restores both after reload", async () => {
				await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Chat", exact: true }).click();
				await page.waitForURL("/chat");
				const composer = page.getByRole("textbox", { name: "Message to Reelix" });
				// The earlier scene step deliberately left a draft in this composer.
				await composer.clear();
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
			await step("keeps the page and iframe free of console and page errors", () => assert.deepEqual(errors, []));
		}
	} catch (error) {
		if (!(error instanceof FailedCheck)) {
			await step("runs the browser scenario", () => { throw error; }).catch(() => undefined);
		}
	} finally {
		const cleanup = await Promise.allSettled([browser?.close(), reelix?.close(), trace?.close(), anime?.close()]);
		for (const result of cleanup) {
			if (result.status === "rejected") await step("cleans up the browser and servers", () => { throw result.reason; }).catch(() => undefined);
		}
	}
}

const root = mkdtempSync(join(tmpdir(), "reelix-scene-finder-e2e-"));
try {
	const ffmpeg = findBinary("ffmpeg");
	const image = join(root, "scene.jpg");
	const privateImage = join(root, "private-scene.jpg");
	await check("builds local image fixtures", () => {
		assert.ok(existsSync(join(webDir, "index.html")), "Build packages/web/dist with npm run web:build first");
		assert.ok(ffmpeg, "Set REELIX_FFMPEG to an FFmpeg executable");
		fixtureImage(ffmpeg, image, "testsrc2=size=640x360:rate=1");
		fixtureImage(ffmpeg, privateImage, "smptebars=size=640x360:rate=1");
		writeFileSync(join(root, subtitleName), "1\n00:00:00,000 --> 00:00:01,000\nScene Finder fixture\n");
	});
	assert.ok(ffmpeg);
	for (const [width, height] of [[1440, 900], [360, 800]] as const) {
		await runScenario(`Chromium ${width}×${height}`, width, height, () => {
			const executablePath = findChromium();
			assert.ok(executablePath, "Chromium executable unavailable");
			return chromium.launch({ executablePath, headless: true });
		}, root, ffmpeg, image, privateImage);
	}
	for (const [width, height] of [[1440, 900], [360, 800]] as const) {
		await runScenario(`WebKit ${width}×${height}`, width, height, () => webkit.launch({ headless: true }), root, ffmpeg, image, privateImage);
	}
} catch (error) {
	if (!(error instanceof FailedCheck)) await check("runs Scene Finder E2E", () => { throw error; }).catch(() => undefined);
} finally {
	rmSync(root, { recursive: true, force: true });
}
console.log(`${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
