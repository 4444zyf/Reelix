import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type AgentSessionInfo, Type, type BrowserTarget } from "@reelix/plugin";
import type { AgentBrowserCapability } from "../../../packages/server/src/browser/service.ts";

const target = {
	ref: Type.Optional(Type.String({ description: "an element's number from browser_snapshot" })),
	text: Type.Optional(Type.String({ description: "visible text of the element" })),
	selector: Type.Optional(Type.String({ description: "a CSS selector" })),
	x: Type.Optional(Type.Number({ description: "a point on the page in pixels, from a screenshot or a snapshot's @x,y" })),
	y: Type.Optional(Type.Number()),
};

export function registerTools(pi: ExtensionAPI, session: AgentSessionInfo, browser: AgentBrowserCapability): void {
	const text = (value: string, details: unknown = {}, image?: { data: string; mimeType: string }) => ({
		content: [{ type: "text" as const, text: value }, ...(image ? [{ type: "image" as const, ...image }] : [])],
		details,
	});
	const tool = <P extends Parameters<ExtensionAPI["registerTool"]>[0]["parameters"]>(
		name: string, description: string, parameters: P,
		run: (p: Parameters<ToolDefinition<P, any, any>["execute"]>[1], cwd: string, signal?: AbortSignal) => Promise<ReturnType<typeof text>>,
	) => pi.registerTool({
		name,
		label: name,
		description,
		parameters,
		execute: (_id, p, signal, _update, ctx) => run(p, ctx.cwd, signal),
	});
	const current = async (signal?: AbortSignal) => (await browser.tabFor(signal)).id;

	tool("browser_open", "Open a URL in the real browser (saved profile: cookies persist). Prefer plain requests (Reelix operations, curl) when they work. Use the browser for sites that need it, verification, or web pages like Jackett's.", Type.Object({ url: Type.String() }), async (p, _cwd, signal) => {
		const tab = await current(signal);
		const url = await browser.goto(tab, p.url, signal);
		session.notice(`Browser (${tab}) at ${url} — open the live view to watch`);
		return text(await browser.snapshot(tab, signal), { tab, url });
	});
	tool("browser_snapshot", "Read the current page as structured text with numbered interactive elements and their positions.", Type.Object({}), async (_p, _cwd, signal) =>
		text(await browser.snapshot(await current(signal), signal)));
	tool("browser_click", "Click by ref, visible text, CSS selector, or x,y from a screenshot. Set double or right for a double-click or right-click.", Type.Object({ ...target, double: Type.Optional(Type.Boolean()), right: Type.Optional(Type.Boolean()) }), async (p, _cwd, signal) =>
		text(`Clicked. Now at ${await browser.click(await current(signal), p, p, signal)}`));
	tool("browser_type", "Type into an input by ref, selector, coordinates, or current focus. Secret names granted for this turn can be used on their assigned site. Set submit to press Enter.", Type.Object({ ref: target.ref, selector: target.selector, x: target.x, y: target.y, text: Type.Optional(Type.String()), secret: Type.Optional(Type.String()), submit: Type.Optional(Type.Boolean()) }), async (p, _cwd, signal) => {
		if (p.secret === undefined && p.text === undefined) throw new Error("Give text, or secret.");
		const tab = await current(signal);
		const field = { ref: p.ref, selector: p.selector, x: p.x, y: p.y, submit: p.submit };
		if (p.secret !== undefined) {
			await browser.typeSecret(tab, field, p.secret, signal);
			return text(`Typed the secret ${p.secret}.`);
		}
		await browser.typeText(tab, field, p.text!, signal);
		return text("Typed.");
	});
	tool("browser_key", "Press a key or combination such as Enter, Tab, Escape, ArrowDown, Backspace or Control+A.", Type.Object({ key: Type.String() }), async (p, _cwd, signal) =>
		text(`Pressed ${p.key}. Now at ${await browser.pressKey(await current(signal), p.key, signal)}`));
	tool("browser_mouse", "Move, drag from x,y to to_x,to_y, or scroll by dy and dx at x,y. Coordinates are in page pixels.", Type.Object({
		action: Type.Union([Type.Literal("move"), Type.Literal("drag"), Type.Literal("scroll")]),
		x: Type.Number(), y: Type.Number(), to_x: Type.Optional(Type.Number()), to_y: Type.Optional(Type.Number()), dx: Type.Optional(Type.Number()), dy: Type.Optional(Type.Number()),
	}), async (p, _cwd, signal) => text(`Done. Now at ${await browser.mouse(await current(signal), p, signal)}`));
	tool("browser_wait", "Wait for a number of seconds or until some text appears.", Type.Object({ seconds: Type.Optional(Type.Number({ maximum: 120 })), text: Type.Optional(Type.String()) }), async (p, _cwd, signal) =>
		text(`Waited. ${await browser.wait(await current(signal), { seconds: p.seconds ?? (p.text ? 30 : 5), text: p.text }, signal)}`));
	tool("browser_screenshot", "Take a screenshot whose pixels can be used as coordinates. Pass ref to crop to one element, such as a QR code. The saved path can be used with show or notify.", Type.Object({ full: Type.Optional(Type.Boolean()), ref: Type.Optional(Type.String()) }), async (p, cwd, signal) => {
		const shot = await browser.screenshotToCwd(await current(signal), cwd, p, signal);
		return text(`Screenshot saved at ${shot.path}`, { path: shot.path }, shot.image);
	});
	tool("browser_download", "Click a target that downloads a file and save it to the working folder.", Type.Object(target), async (p: BrowserTarget, cwd, signal) => {
		const path = await browser.downloadToCwd(await current(signal), p, cwd, signal);
		return text(`Downloaded to ${path}`, { path });
	});
	tool("browser_upload", "Choose a file from your working folder for a file input by ref or selector.", Type.Object({ ref: target.ref, selector: target.selector, path: Type.String() }), async (p, cwd, signal) => {
		const path = await browser.uploadFromCwd(await current(signal), p, p.path, cwd, signal);
		return text(`Chose ${path}.`);
	});
	tool("browser_eval", "Run a small JavaScript expression in the page and return its JSON result for reading data.", Type.Object({ expression: Type.String() }), async (p, _cwd, signal) =>
		text(await browser.eval(await current(signal), p.expression, signal)));
	tool("browser_tabs", "List your tabs, open a new tab, switch or close a tab by id, or go back in the current tab. Popups opened by a site appear here.", Type.Object({
		action: Type.Union([Type.Literal("list"), Type.Literal("new"), Type.Literal("switch"), Type.Literal("back"), Type.Literal("close")]),
		id: Type.Optional(Type.String()), url: Type.Optional(Type.String()),
	}), async (p, _cwd, signal) => {
		if (p.action === "new") {
			const tab = await browser.newTab(signal);
			if (p.url) await browser.goto(tab.id, p.url, signal);
		} else if (p.action === "back") await browser.back(await current(signal), signal);
		else if (p.action === "switch" || p.action === "close") {
			const mine = browser.tabsOf();
			if (!p.id || !mine.some((tab) => tab.id === p.id)) throw new Error(`No tab ${p.id} of yours. Yours: ${mine.map((tab) => tab.id).join(", ")}`);
			await browser[p.action](p.id, signal);
		}
		return text(browser.tabsOf().map((tab, index) => `${tab.id}${index === 0 ? " (current)" : ""}: ${tab.url}`).join("\n") || "No tabs open.");
	});
	tool("browser_wait_for_answer", "Background jobs can hold the current page open while waiting for the owner's answer to an Inbox item.", Type.Object({ inbox_id: Type.String(), minutes: Type.Optional(Type.Number({ maximum: 10 })) }), async (p, _cwd, signal) => {
		const answer = await browser.waitForAnswer(await current(signal), p.inbox_id, p.minutes ?? 5, signal);
		return text(answer !== undefined ? `The owner answered: ${answer}` : "No answer yet. Park now with notify (wait=true). The tab will be released and you can restart verification when resumed.");
	});
	tool("browser_close", "Close your browser tabs when you are done with them.", Type.Object({}), async () => {
		await browser.release();
		return text("Closed.");
	});
}
