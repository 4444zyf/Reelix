import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type AgentSessionInfo, Type } from "@reelix/plugin";
import type { Page } from "playwright-core";
import { click, fill, locate, sleep, snapshot, snapshotText } from "./actions.ts";
import type { Browser, Tab } from "./browser.ts";

/** What the tools need besides the browser: the owner's answer to an Inbox item. */
export type ToolDeps = { browser: Browser; answer(inboxId: string): Promise<{ status: string; answer?: string } | undefined> };

const target = {
	ref: Type.Optional(Type.String({ description: "an element's number from browser_snapshot" })),
	text: Type.Optional(Type.String({ description: "visible text of the element" })),
	selector: Type.Optional(Type.String({ description: "a CSS selector" })),
	x: Type.Optional(Type.Number({ description: "a point on the page in pixels, from a screenshot or a snapshot's @x,y" })),
	y: Type.Optional(Type.Number()),
};

/**
 * The agent's browser tools, registered in one session. Two ways to work: the page as structured text with numbered
 * elements, or screenshots and positions, as a person would. A turn a plugin handed a browser profile and secrets
 * (docs/sites.md) works in that profile, and types those secrets by name, only on their origin. Results go back as
 * they are: Reelix blanks out secrets and marks the page text as outside text after this. Files land in the session's
 * working folder.
 */
export function registerTools(pi: ExtensionAPI, session: AgentSessionInfo, d: ToolDeps): void {
	const owner = session.threadId;
	const profile = () => {
		const g = session.browser();
		return g ? `${g.plugin}/${g.profile}` : "";
	};
	const text = (t: string, details: unknown = {}, image?: { data: string; mimeType: string }) => ({ content: [{ type: "text" as const, text: t }, ...(image ? [{ type: "image" as const, ...image }] : [])], details });
	const tool = (name: string, description: string, parameters: any, run: (p: any, page: Page, tab: Tab, cwd: string) => Promise<any>): ToolDefinition<any, any, any> => ({
		name,
		label: name,
		description,
		parameters,
		async execute(_id, p, _signal, _update, ctx) {
			const tab = await d.browser.tabFor(owner, profile());
			return run(p, tab.page, tab, ctx.cwd);
		},
	});
	const screenshot = async (page: Page, cwd: string, o: { full?: boolean; ref?: string } = {}) => {
		const dir = join(cwd, "screenshots");
		mkdirSync(dir, { recursive: true });
		const path = join(dir, `${Date.now()}.png`);
		const buf = o.ref ? await locate(page, { ref: o.ref }).screenshot({ path }) : await page.screenshot({ path, fullPage: !!o.full });
		return { path, image: { data: buf.toString("base64"), mimeType: "image/png" } };
	};
	const tools = [
		tool("browser_open", "Open a URL in the real browser (saved profile: cookies persist). Prefer plain requests (reelix operations, curl) when they work; use the browser for sites that need it, verification, or web pages like Jackett's.", Type.Object({ url: Type.String() }), async (p, page, tab) => {
			await page.goto(p.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
			await sleep(1500);
			session.notice(`Browser (${tab.id}) at ${page.url()} — open the live view to watch`);
			return text(snapshotText(await snapshot(page)), { tab: tab.id, url: page.url() });
		}),
		tool("browser_snapshot", "Read the current page as structured text with numbered interactive elements and their positions.", Type.Object({}), async (_p, page) => text(snapshotText(await snapshot(page)))),
		tool("browser_click", "Click an element by ref (from browser_snapshot), visible text or CSS selector, or a point x,y on the page (from a screenshot). double=true double-clicks, right=true right-clicks. Also works for a checkbox like 'Verify you are human'.", Type.Object({ ...target, double: Type.Optional(Type.Boolean()), right: Type.Optional(Type.Boolean()) }), async (p, page) => {
			await click(page, p, { double: p.double, right: p.right });
			await sleep(1500);
			return text(`Clicked. Now at ${page.url()}`);
		}),
		tool(
			"browser_type",
			`Type into an input (by ref/text/selector, or at x,y), or with no target into whatever has focus. submit=true presses Enter.${session.browser() ? ` secret= types one of the secrets this task was given (${session.browser()!.secrets.join(", ")}) instead of text: you never see it, and it is refused on a page outside its site.` : ""}`,
			Type.Object({ ref: target.ref, selector: target.selector, x: target.x, y: target.y, text: Type.Optional(Type.String({ description: "what to type" })), secret: Type.Optional(Type.String()), submit: Type.Optional(Type.Boolean()) }),
			async (p, page) => {
				let value = p.text as string | undefined;
				let origin: string | undefined;
				if (p.secret !== undefined) {
					const s = session.browser()?.secret(p.secret);
					if (!s) throw new Error(`No secret "${p.secret}" was given to this task, or it is empty.`);
					value = s.value;
					origin = s.origin;
				}
				if (value === undefined) throw new Error("Give text, or secret.");
				if (p.ref || p.selector || (p.x !== undefined && p.y !== undefined)) await fill(page, { ref: p.ref, selector: p.selector, x: p.x, y: p.y }, value, origin);
				else if (origin !== undefined) await fill(page, { selector: ":focus" }, value, origin);
				else await page.keyboard.type(value, { delay: 20 });
				if (p.submit) await page.keyboard.press("Enter");
				await sleep(1000);
				return text(p.secret !== undefined ? `Typed the secret ${p.secret}.` : "Typed.");
			},
		),
		tool("browser_key", "Press a key or a combination on the page: Enter, Tab, Escape, ArrowDown, Backspace, Control+A, …", Type.Object({ key: Type.String() }), async (p, page) => {
			await page.keyboard.press(p.key);
			await sleep(500);
			return text(`Pressed ${p.key}. Now at ${page.url()}`);
		}),
		tool(
			"browser_mouse",
			"Use the mouse at points on the page (pixels, from a screenshot): move, drag from x,y to to_x,to_y (a slider), or scroll by dy (and dx) at x,y.",
			Type.Object({ action: Type.Union([Type.Literal("move"), Type.Literal("drag"), Type.Literal("scroll")]), x: Type.Number(), y: Type.Number(), to_x: Type.Optional(Type.Number()), to_y: Type.Optional(Type.Number()), dx: Type.Optional(Type.Number()), dy: Type.Optional(Type.Number()) }),
			async (p, page) => {
				await page.mouse.move(p.x, p.y);
				if (p.action === "drag") {
					if (p.to_x === undefined || p.to_y === undefined) throw new Error("A drag needs to_x and to_y.");
					await page.mouse.down();
					await page.mouse.move(p.to_x, p.to_y, { steps: 25 });
					await page.mouse.up();
				} else if (p.action === "scroll") await page.mouse.wheel(p.dx ?? 0, p.dy ?? 300);
				await sleep(700);
				return text(`Done. Now at ${page.url()}`);
			},
		),
		tool("browser_wait", "Wait for seconds, or until some text appears (e.g. after a Cloudflare check).", Type.Object({ seconds: Type.Optional(Type.Number({ maximum: 120 })), text: Type.Optional(Type.String()) }), async (p, page) => {
			if (p.text) await page.getByText(p.text).first().waitFor({ timeout: Math.min(120, p.seconds ?? 30) * 1000 });
			else await sleep(Math.min(120, p.seconds ?? 5) * 1000);
			return text(`Waited. URL: ${page.url()}, title: ${await page.title()}`);
		}),
		tool("browser_screenshot", "Take a screenshot you can see (and that show/notify can pass to the owner via its saved path). Its pixels are the page's: use them as x,y with browser_click, browser_type and browser_mouse. ref= crops to one element, e.g. a QR code.", Type.Object({ full: Type.Optional(Type.Boolean()), ref: Type.Optional(Type.String()) }), async (p, page, _tab, cwd) => {
			const s = await screenshot(page, cwd, p);
			return text(`Screenshot saved at ${s.path}`, { path: s.path }, s.image);
		}),
		tool("browser_download", "Click something that downloads a file and save it (returns the saved path).", Type.Object(target), async (p, page, _tab, cwd) => {
			const dir = join(cwd, "browser-downloads");
			mkdirSync(dir, { recursive: true });
			const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), click(page, p)]);
			const path = join(dir, `${Date.now()}-${dl.suggestedFilename()}`);
			await dl.saveAs(path);
			return text(`Downloaded to ${path}`, { path });
		}),
		tool("browser_upload", "Choose a file for a file input (by ref or selector), from a path in your working folder.", Type.Object({ ref: Type.Optional(Type.String()), selector: Type.Optional(Type.String()), path: Type.String() }), async (p, page, _tab, cwd) => {
			const file = resolve(cwd, p.path);
			if (!file.startsWith(`${resolve(cwd)}/`)) throw new Error("Upload only files from your working folder.");
			await locate(page, p).setInputFiles(file, { timeout: 15_000 });
			return text(`Chose ${file}.`);
		}),
		tool("browser_eval", "Run a small JavaScript expression in the page and return its JSON result (for reading data; not for disguising the browser).", Type.Object({ expression: Type.String() }), async (p, page) => {
			const r = await page.evaluate(p.expression);
			return text(JSON.stringify(r, null, 1)?.slice(0, 8000) ?? "undefined");
		}),
		tool(
			"browser_tabs",
			"Your tabs: list them, open a new one (url optional), switch to one by id (the others stay open), go back in the current one, or close one. A window a site opens (a sign-in) appears here.",
			Type.Object({ action: Type.Union([Type.Literal("list"), Type.Literal("new"), Type.Literal("switch"), Type.Literal("back"), Type.Literal("close")]), id: Type.Optional(Type.String()), url: Type.Optional(Type.String()) }),
			async (p, page) => {
				const mine = () => d.browser.tabsOf(owner);
				const pick = () => {
					const t = mine().find((x) => x.id === p.id);
					if (!t) throw new Error(`No tab ${p.id} of yours. Yours: ${mine().map((x) => x.id).join(", ")}`);
					return t;
				};
				if (p.action === "new") {
					const t = await d.browser.newTab(owner, profile());
					if (p.url) await t.page.goto(p.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
				} else if (p.action === "switch") {
					const t = pick();
					t.leasedAt = Date.now();
					await t.page.bringToFront();
				} else if (p.action === "back") await page.goBack({ timeout: 15_000 }).catch(() => {});
				else if (p.action === "close") await pick().page.close();
				const list = mine();
				return text(list.map((t, i) => `${t.id}${i === 0 ? " (current)" : ""}: ${t.page.url()}`).join("\n") || "No tabs open.");
			},
		),
		tool("browser_wait_for_answer", "Background jobs: hold the page open for a few minutes waiting for the owner's answer to an Inbox item (e.g. a code sent to their phone). Returns the answer, or says none came.", Type.Object({ inbox_id: Type.String(), minutes: Type.Optional(Type.Number({ maximum: 10 })) }), async (p) => {
			const until = Date.now() + Math.min(10, p.minutes ?? 5) * 60_000;
			while (Date.now() < until) {
				const it = await d.answer(p.inbox_id);
				if (it?.status === "answered") return text(`The owner answered: ${it.answer}`);
				await sleep(3000);
			}
			return text("No answer yet. Park now with notify (wait=true); the tab will be released and you will restart the verification when resumed.");
		}),
		tool("browser_close", "Close your browser tabs (done with the pages).", Type.Object({}), async () => {
			await d.browser.release(owner);
			return text("Closed.");
		}),
	];
	for (const t of tools) pi.registerTool(t);
}
