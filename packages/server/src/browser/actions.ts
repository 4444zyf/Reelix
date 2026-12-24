import { type BrowserAction, type BrowserResult, type BrowserTarget, OutcomeError } from "@reelix/plugin";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { ReelixError } from "@reelix/core";
import type { Download, ElementHandle, Page, Request } from "playwright-core";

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
export async function snapshot(page: Page, signal?: AbortSignal): Promise<Snapshot> {
	const s = (await abortable(signal, () => page.evaluate(SNAPSHOT_JS))) as Omit<Snapshot, "frames">;
	const frames = page.frames().filter((f) => f !== page.mainFrame()).map((f) => f.url()).filter((u) => u && u !== "about:blank");
	return { ...s, frames: frames.slice(0, 5) };
}

export function snapshotText(s: Snapshot): string {
	return `Title: ${s.title}\nURL: ${s.url}${s.frames.length ? `\nFrames: ${s.frames.join(", ")}` : ""}\n\nInteractive elements (ref, then @x,y on the page; use ref with browser_click / browser_type, or x,y from a screenshot):\n${s.elements.join("\n")}\n\nPage text:\n${s.text}`;
}

export function locate(page: Page, p: BrowserTarget) {
	if (p.ref) return page.locator(`[data-rx=${JSON.stringify(p.ref)}]`).first();
	if (p.selector) return page.locator(p.selector).first();
	if (p.text) return page.getByText(p.text, { exact: false }).first();
	throw new Error("Give ref (from a snapshot), text, selector, or x and y.");
}

const at = (p: BrowserTarget): p is BrowserTarget & { x: number; y: number } => typeof p.x === "number" && typeof p.y === "number" && !p.ref && !p.selector && !p.text;

export async function abortable<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
	if (!signal) return run();
	signal.throwIfAborted();
	let onAbort!: () => void;
	const stopped = new Promise<never>((_, reject) => {
		onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([run(), stopped]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export function navigationUrl(value: string): string {
	try {
		const url = new URL(value);
		if (url.protocol === "http:" || url.protocol === "https:") return url.href;
	} catch {}
	throw new ReelixError("invalid_input", "Enter an HTTP or HTTPS browser address.");
}

export async function goto(page: Page, url: string, signal?: AbortSignal): Promise<void> {
	await settle(page, () => page.goto(navigationUrl(url), { waitUntil: "domcontentloaded", timeout: 45_000, signal }), signal);
}

/** Wait for a short quiet period after mutations and requests, bounded for pages that poll. */
export async function settle<T>(page: Page, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const requests = new Set<Request>();
	const started = (req: Request) => { if (["document", "fetch", "xhr", "script"].includes(req.resourceType())) requests.add(req); };
	const ended = (req: Request) => requests.delete(req);
	page.on("request", started);
	page.on("requestfinished", ended);
	page.on("requestfailed", ended);
	try {
		signal?.throwIfAborted();
		const result = await run();
		const limit = AbortSignal.timeout(1500);
		const waiting = signal ? AbortSignal.any([signal, limit]) : limit;
		try {
			await abortable(waiting, () => Promise.all([
				(async () => { while (requests.size) await delay(50, undefined, { signal: waiting }); })(),
				page.evaluate(() => new Promise<void>((resolve) => {
					let timer: ReturnType<typeof setTimeout>;
					const observer = new MutationObserver(() => {
						clearTimeout(timer);
						timer = setTimeout(finish, 120);
					});
					const finish = () => { clearTimeout(timer); clearTimeout(cap); observer.disconnect(); resolve(); };
					const cap = setTimeout(finish, 1200);
					observer.observe(document, { childList: true, subtree: true, attributes: true });
					timer = setTimeout(finish, 120);
				})),
			]));
		} catch {
			signal?.throwIfAborted();
		}
		return result;
	} finally {
		page.off("request", started);
		page.off("requestfinished", ended);
		page.off("requestfailed", ended);
	}
}

export async function click(page: Page, target: BrowserTarget, o: { double?: boolean; right?: boolean } = {}, signal?: AbortSignal): Promise<void> {
	const opts = { button: o.right ? ("right" as const) : ("left" as const), clickCount: o.double ? 2 : 1 };
	await settle(page, () => at(target) ? page.mouse.click(target.x, target.y, opts) : locate(page, target).click({ ...opts, timeout: 15_000, signal }), signal);
}

function targetElement(page: Page, target: BrowserTarget, signal?: AbortSignal): Promise<ElementHandle<Element>> {
	if (at(target)) {
		return page.evaluateHandle(({ x, y }) => {
			let el = document.elementFromPoint(x, y);
			while (el instanceof HTMLIFrameElement && el.contentDocument) {
				const rect = el.getBoundingClientRect();
				x -= rect.left + el.clientLeft;
				y -= rect.top + el.clientTop;
				el = el.contentDocument.elementFromPoint(x, y);
			}
			return el;
		}, { x: target.x, y: target.y }).then(async (handle) => {
			const element = handle.asElement() as ElementHandle<Element> | null;
			if (element) return element;
			await handle.dispose();
			throw new ReelixError("invalid_input", "No input at that point.");
		});
	}
	return locate(page, target).elementHandle({ timeout: 15_000, signal });
}

type BoundInput = { kind: "text"; value: string } | { kind: "file"; name: string; mimeType: string; bytes: string };

/**
 * The service holds the page's action lock across this operation. Resolve a fixed element once so navigation
 * cannot cause a Locator to retry in another document. Origin, connection, and the write are one JS turn.
 */
export async function documentInput(page: Page, target: BrowserTarget, origin: string, input: () => BoundInput, signal?: AbortSignal): Promise<void> {
	const expected = new URL(navigationUrl(origin)).origin;
	const changed = new AbortController();
	const stop = signal ? AbortSignal.any([signal, changed.signal]) : changed.signal;
	const refuse = () => new ReelixError("refused", `Refused: this input may only be used on ${expected} in the original document.`);
	const invalidate = () => changed.abort(refuse());
	const navigation = (request: Request) => { if (request.isNavigationRequest()) invalidate(); };
	page.on("request", navigation);
	page.on("framenavigated", invalidate);
	page.on("framedetached", invalidate);
	page.on("close", invalidate);
	page.on("crash", invalidate);
	let element: ElementHandle<Element> | undefined;
	try {
		stop.throwIfAborted();
		element = await targetElement(page, target, stop);
		const frame = await element.ownerFrame();
		if (!frame || frame.isDetached()) throw refuse();
		const frameUrl = frame.url();
		if (new URL(frameUrl).origin !== expected) throw refuse();
		const verified = await abortable(stop, () => element!.evaluate((el, expected) =>
			el.isConnected && el.ownerDocument?.defaultView?.origin === expected, expected));
		stop.throwIfAborted();
		if (!verified || frame.url() !== frameUrl) throw refuse();
		// Do not surface Playwright errors from this call. Its arguments contain the protected bytes.
		const payload = input();
		try {
			const applied = await element.evaluate((el, { expected, payload }) => {
				const win = el.ownerDocument?.defaultView;
				if (!win || !el.isConnected || win.origin !== expected || win.document !== el.ownerDocument) return false;
				const control = el as HTMLInputElement | HTMLTextAreaElement;
				const isInput = el.tagName === "INPUT";
				if (payload.kind === "file") {
					if (!isInput || control.type !== "file" || control.disabled) return false;
					const transfer = new DataTransfer();
					transfer.items.add(new File([Uint8Array.from(atob(payload.bytes), (char) => char.charCodeAt(0))], payload.name, { type: payload.mimeType }));
					(control as HTMLInputElement).files = transfer.files;
				} else {
					if ((!isInput && el.tagName !== "TEXTAREA") || control.type === "file" || control.disabled || control.readOnly) return false;
					const prototype = isInput ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
					Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(el, payload.value);
				}
				el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
				if (payload.kind === "file") el.dispatchEvent(new Event("change", { bubbles: true }));
				return true;
			}, { expected, payload });
			stop.throwIfAborted();
			if (!applied) throw refuse();
		} catch {
			throw refuse();
		}
	} finally {
		page.off("request", navigation);
		page.off("framenavigated", invalidate);
		page.off("framedetached", invalidate);
		page.off("close", invalidate);
		page.off("crash", invalidate);
		await element?.dispose().catch(() => undefined);
	}
}

export async function fill(page: Page, target: BrowserTarget, value: string, origin?: string, signal?: AbortSignal): Promise<void> {
	if (origin !== undefined) await documentInput(page, target, origin, () => ({ kind: "text", value }), signal);
	else if (at(target)) {
		signal?.throwIfAborted();
		await page.mouse.click(target.x, target.y);
		signal?.throwIfAborted();
		await page.keyboard.insertText(value);
	} else await locate(page, target).fill(value, { timeout: 15_000, signal });
}

export function waitOnPage(page: Page, options: { text?: string; seconds?: number }, signal?: AbortSignal): Promise<unknown> {
	const ms = Math.max(1, Math.min(120, options.seconds ?? (options.text ? 30 : 2)) * 1000);
	return options.text ? page.getByText(options.text).first().waitFor({ timeout: ms, signal }) : delay(ms, undefined, { signal });
}

export async function withDownload<T>(
	page: Page, target: BrowserTarget, timeout: number, signal: AbortSignal | undefined,
	use: (download: Download, stream: Readable) => Promise<T>,
): Promise<T> {
	const deadline = AbortSignal.timeout(timeout);
	const local = new AbortController();
	const stop = AbortSignal.any([deadline, local.signal, ...(signal ? [signal] : [])]);
	let download: Download | undefined;
	let stream: Readable | undefined;
	const cancel = () => {
		stream?.destroy();
		void download?.cancel().catch(() => undefined);
	};
	stop.addEventListener("abort", cancel, { once: true });
	try {
		await Promise.all([
			page.waitForEvent("download", { timeout, signal: stop }).then((value) => { download = value; }),
			click(page, target, {}, stop),
		]);
		stop.throwIfAborted();
		stream = await abortable(stop, () => download!.createReadStream());
		const result = await use(download!, stream);
		stop.throwIfAborted();
		return result;
	} finally {
		if (!stream || stop.aborted) cancel();
		stop.removeEventListener("abort", cancel);
		local.abort();
		await download?.delete().catch(() => undefined);
	}
}

/** One action of `reelix:browser@1`, in a page. */
export async function act(page: Page, a: BrowserAction, signal?: AbortSignal): Promise<BrowserResult> {
	const done = async (extra: Partial<BrowserResult> = {}): Promise<BrowserResult> => ({ url: page.url(), title: await page.title().catch(() => ""), ...extra });
	switch (a.do) {
		case "goto":
			await goto(page, a.url, signal);
			return done();
		case "snapshot": {
			const s = await snapshot(page, signal);
			return done({ snapshot: { text: s.text, elements: s.elements } });
		}
		case "download": {
			const bytes = await withDownload(page, a.target, 15_000, signal, async (_download, stream) => {
				const maxBytes = 16 * 1024 * 1024;
				const chunks: Buffer[] = [];
				let size = 0;
				for await (const chunk of stream) {
					size += chunk.length;
					if (size > maxBytes) throw new Error("The download is too large.");
					chunks.push(chunk);
				}
				return new Uint8Array(Buffer.concat(chunks, size));
			});
			return done({ bytes });
		}
		case "click":
			await click(page, a.target, {}, signal);
			return done();
		case "fill":
			await fill(page, a.target, a.value, a.origin, signal);
			return done();
		case "upload": {
			if (!(a.bytes instanceof Uint8Array) || !a.bytes.byteLength || a.bytes.byteLength > 8 * 1024 * 1024) throw new Error("Upload requires a non-empty Uint8Array of at most 8 MB.");
			if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(a.mimeType)) throw new Error("Upload requires a JPEG, PNG, WebP, or GIF image.");
			const sanitized = a.filename.replace(/[/\\'"\p{Cc}]/gu, "").replace(/^\.+/, "").trim();
			const name = !sanitized ? "upload.jpg" : sanitized;
			await documentInput(page, a.target, a.origin, () => ({ kind: "file", name, mimeType: a.mimeType, bytes: Buffer.from(a.bytes).toString("base64") }), signal);
			return done();
		}
		case "press":
			await settle(page, () => page.keyboard.press(a.key), signal);
			return done();
		case "wait":
			await waitOnPage(page, a, signal);
			return done();
		case "screenshot": {
			const buf = a.target ? await locate(page, a.target).screenshot({ signal }) : await page.screenshot({ signal });
			return done({ image: new Uint8Array(buf) });
		}
		case "eval":
			try {
				return done({ value: JSON.parse(JSON.stringify((await abortable(signal, () => page.evaluate(a.expression))) ?? null)) });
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
