import { type BrowserAction, type BrowserResult, type BrowserTarget, OutcomeError } from "@reelix/plugin";
import type { Page } from "playwright-core";

// ------------------------------------------------------------------ reading a page as structured text

const SNAPSHOT_JS = `(() => {
	let n = 0;
	const out = [];
	const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
	document.querySelectorAll("[data-rx]").forEach((e) => e.removeAttribute("data-rx"));
	const sel = "a[href], button, input, textarea, select, img, [role=button], [role=checkbox], [role=link], [onclick], iframe, summary, label";
	for (const el of document.querySelectorAll(sel)) {
		if (!visible(el) || n >= 150) continue;
		const tag = el.tagName.toLowerCase();
		if (tag === "img" && !el.closest("form")) continue;
		const ref = String(++n);
		el.setAttribute("data-rx", ref);
		const type = el.getAttribute("type") || el.getAttribute("role") || "";
		const name = el.getAttribute("name") ? " name=" + el.getAttribute("name") : "";
		const label = (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("src") || "").replace(/\\s+/g, " ").trim().slice(0, 80);
		const href = tag === "a" ? (el.getAttribute("href") || "").slice(0, 100) : "";
		const r = el.getBoundingClientRect();
		const at = " @" + Math.round(r.x + r.width / 2) + "," + Math.round(r.y + r.height / 2);
		out.push("[" + ref + "] " + tag + (type ? ":" + type : "") + name + " " + JSON.stringify(type === "password" ? "" : label) + (href ? " -> " + href : "") + (el.disabled ? " (disabled)" : "") + at);
	}
	const text = (document.body ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n").slice(0, 6000);
	return { title: document.title, url: location.href, text, elements: out };
})()`;

export type Snapshot = { title: string; url: string; text: string; elements: string[]; frames: string[] };

/** The page as text, with its interactive elements numbered (`ref`) and placed (`@x,y`, the centre in page pixels). */
export async function snapshot(page: Page): Promise<Snapshot> {
	const s = (await page.evaluate(SNAPSHOT_JS)) as Omit<Snapshot, "frames">;
	const frames = page.frames().filter((f) => f !== page.mainFrame()).map((f) => f.url()).filter((u) => u && u !== "about:blank");
	return { ...s, frames: frames.slice(0, 5) };
}

export function snapshotText(s: Snapshot): string {
	return `Title: ${s.title}\nURL: ${s.url}${s.frames.length ? `\nFrames: ${s.frames.join(", ")}` : ""}\n\nInteractive elements (ref, then @x,y on the page; use ref with browser_click / browser_type, or x,y from a screenshot):\n${s.elements.join("\n")}\n\nPage text:\n${s.text}`;
}

export function locate(page: Page, p: BrowserTarget) {
	if (p.ref) return page.locator(`[data-rx="${p.ref}"]`).first();
	if (p.selector) return page.locator(p.selector).first();
	if (p.text) return page.getByText(p.text, { exact: false }).first();
	throw new Error("Give ref (from a snapshot), text, selector, or x and y.");
}

const at = (p: BrowserTarget): p is BrowserTarget & { x: number; y: number } => typeof p.x === "number" && typeof p.y === "number" && !p.ref && !p.selector && !p.text;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The origin of the page, compared with the one a value is tied to. */
export function onOrigin(page: Page, origin: string): boolean {
	try {
		return new URL(page.url()).origin === new URL(origin).origin;
	} catch {
		return false;
	}
}

/** Click a target: an element, or a point on the page. */
export async function click(page: Page, target: BrowserTarget, o: { double?: boolean; right?: boolean } = {}): Promise<void> {
	const opts = { button: o.right ? ("right" as const) : ("left" as const), clickCount: o.double ? 2 : 1 };
	if (at(target)) await page.mouse.click(target.x, target.y, opts);
	else await locate(page, target).click({ ...opts, timeout: 15_000 });
}

/** Put text in a target: fill an element, or click a point and type there. A value tied to an origin goes only into a page on it. */
export async function fill(page: Page, target: BrowserTarget, value: string, origin?: string): Promise<void> {
	if (origin !== undefined && !onOrigin(page, origin)) throw new Error(`Refused: the page is on ${safeOrigin(page)}, and this value may only be typed on ${origin}.`);
	if (at(target)) {
		await page.mouse.click(target.x, target.y);
		await page.keyboard.type(value, { delay: 20 });
	} else await locate(page, target).fill(value, { timeout: 15_000 });
}

const safeOrigin = (page: Page) => {
	try {
		return new URL(page.url()).origin;
	} catch {
		return "no address";
	}
};

/** One action of `reelix:browser@1`, in a page. */
export async function act(page: Page, a: BrowserAction): Promise<BrowserResult> {
	const done = async (extra: Partial<BrowserResult> = {}): Promise<BrowserResult> => ({ url: page.url(), title: await page.title().catch(() => ""), ...extra });
	switch (a.do) {
		case "goto":
			await page.goto(a.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
			return done();
		case "snapshot": {
			const s = await snapshot(page);
			return done({ snapshot: { text: s.text, elements: s.elements } });
		}
		case "download": {
			const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15_000 }), click(page, a.target)]);
			try {
				const maxBytes = 16 * 1024 * 1024;
				const chunks: Buffer[] = [];
				let size = 0;
				for await (const chunk of await download.createReadStream()) {
					size += chunk.length;
					if (size > maxBytes) throw new Error("The download is too large.");
					chunks.push(chunk);
				}
				return done({ bytes: new Uint8Array(Buffer.concat(chunks, size)) });
			} finally {
				await download.delete().catch(() => {});
			}
		}
		case "click":
			await click(page, a.target);
			await page.waitForLoadState("domcontentloaded").catch(() => {});
			return done();
		case "fill":
			await fill(page, a.target, a.value, a.origin);
			return done();
		case "upload": {
			const origin = safeOrigin(page);
			if (origin === "null" || !onOrigin(page, a.origin)) throw new Error(`Refused: the page is on ${origin}, and this image may only be uploaded on ${a.origin}.`);
			if (!(a.bytes instanceof Uint8Array) || !a.bytes.byteLength || a.bytes.byteLength > 8 * 1024 * 1024) throw new Error("Upload requires a non-empty Uint8Array of at most 8 MB.");
			if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(a.mimeType)) throw new Error("Upload requires a JPEG, PNG, WebP, or GIF image.");
			const sanitized = a.filename.replace(/[/\\'"\p{Cc}]/gu, "").replace(/^\.+/, "").trim();
			const name = !sanitized ? "upload.jpg" : sanitized;
			await locate(page, a.target).setInputFiles({ name, mimeType: a.mimeType, buffer: Buffer.from(a.bytes) }, { timeout: 15_000 });
			return done();
		}
		case "press":
			await page.keyboard.press(a.key);
			await page.waitForLoadState("domcontentloaded").catch(() => {});
			return done();
		case "wait":
			if (a.text) await page.getByText(a.text).first().waitFor({ timeout: Math.min(120, a.seconds ?? 30) * 1000 });
			else await sleep(Math.min(120, a.seconds ?? 2) * 1000);
			return done();
		case "screenshot": {
			const buf = a.target ? await locate(page, a.target).screenshot() : await page.screenshot();
			return done({ image: new Uint8Array(buf) });
		}
		case "eval":
			try {
				return done({ value: JSON.parse(JSON.stringify((await page.evaluate(a.expression)) ?? null)) });
			} catch (error) {
				if (error instanceof Error && /execution context was destroyed|cannot find context with specified id/i.test(error.message)) {
					throw new OutcomeError({ outcome: "unavailable", message: error.message });
				}
				throw error;
			}
		default:
			throw new Error(`unknown action ${JSON.stringify((a as { do?: unknown }).do)}`);
	}
}
