import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { type Language, LOCALE_TAGS } from "@reelix/core";
import type { Manifest } from "./manifest.ts";

/** A screen and everything put inline into it; larger is refused. */
const SCREEN_LIMIT = 1024 * 1024;

/**
 * What a screen may do inside its frame: run its own scripts and styles, show pictures given as data, and
 * nothing else. No request leaves the frame; the page outside talks to it by messages (docs/plugins.md §16, phase 8).
 */
export const SCREEN_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

/**
 * `window.reelix` inside the frame: `run(operation, input)` runs one of the plugin's own operations (as the
 * plugin) and resolves with `{ output, text }`; `lang`, `theme`, `scheme` and `onContext(fn)` follow the owner's
 * language and theme tokens, which are also set as CSS variables (`--bg`, `--fg`, `--primary`, …).
 * `lang` is `en`, `zh`, `fr` or `ru`; the document's `<html lang>` is the app's own tag for it (`zh-CN` for `zh`), so Chinese text gets Simplified Chinese glyphs. The app's webfonts cannot load in the frame: the font variables (`--ui-font`, `--display-font`) name the fonts installed on the device instead, with Simplified Chinese ones where the app uses its Chinese webfont.
 *
 * The root page is `/plugins/<id>` and has an empty `path`. Subpages use `/plugins/<id>/<path>`. Read `path` or subscribe with `onPath(fn)`. Call `go(path, { title, replace? })` to navigate in the same frame and name the breadcrumb; `go` to the current path with a title only names it. Paths have at most 200 characters from `[A-Za-z0-9._~/-]`. Dot segments and a leading `//` are invalid. Titles are plain text and have at most 120 characters.
 * Call `actions([{ id, label, primary?, busy?, open? }])` to set up to two header buttons. Labels are plain text and have at most 60 characters. Subscribe with `onAction(fn)` to receive the pressed button's ID. The optional `open: "inbox"` tells Reelix to open its Inbox. Subscribe with `onChanged(fn)` to refresh data after a plugin change.
 * Call `open({ kind, ... })` from a user gesture to open the Inbox, a title (with `id`), a chat draft, or the native player (with `titleId` and optional `season` and `episode`).
 * Call `setup(entry?, part?)` to have Reelix open the plugin's set-up, which a screen cannot draw: its card in Settings, or Reelix's own form over the page where it has one (docs/plugin-pages.md §1.3). `entry` and `part` are the plugin's own names, at most 80 characters from `[A-Za-z0-9._~-]`. Nothing is answered.
 * Scene Finder's `setup("upload")` opens a native image picker. `onUploaded(fn)` receives one attachment reference and thumbnail per uploaded image.
 * `t(key, values?)` reads the plugin's `screen.*` messages for the current language, with English fallback. It substitutes `{name}` and `{{name}}` placeholders. A numeric `count` selects a plural suffix such as `_one` or `_other`. It returns the key if the message is missing.
 * With kit 1, `format` supplies `bytes(n)`, `number(n)`, `ratio(n)`, `ago(iso)`, and `date(iso)`. `spark(el, numbers)` draws a small chart.
 *
 * It says `ready` to the page once; the page answers with a message port, and everything after goes over that
 * port. A document the frame navigates to later never has the port (docs/plugins.md §16, phase 8).
 */
const BRIDGE = `((messages, lang, tags) => {
	const pending = new Map();
	const listeners = new Set();
	const paths = new Set();
	const actions = new Set();
	const changes = new Set();
	const uploads = new Set();
	const waiting = [];
	const validPath = (path) => typeof path === "string" && path.length <= 200 && !/[^A-Za-z0-9._~/-]/.test(path)
		&& !path.startsWith("//") && !path.split("/").some((part) => part === "." || part === "..");
	const text = (value, max) => typeof value === "string" && value.trim() && value.length <= max && !/[\\r\\n]/.test(value);
	const flag = (value) => value === undefined || typeof value === "boolean";
	const validAction = (action) => action && typeof action === "object" && typeof action.id === "string" && action.id.length > 0 && action.id.length <= 80 &&
		!/[^A-Za-z0-9._~-]/.test(action.id) && text(action.label, 60) && flag(action.primary) && flag(action.busy) && (action.open === undefined || action.open === "inbox");
	const named = (value) => value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 80 && !/[^A-Za-z0-9._~-]/.test(value));
	const titleId = (value) => typeof value === "string" && /^(?:movie|tv|local):[A-Za-z0-9_-]{1,40}$/.test(value);
	const index = (value) => value === undefined || (Number.isSafeInteger(value) && value >= 0);
	const draftText = (value) => value.replace(/\\r\\n?/g, "\\n").replace(/\\t/g, " ").replace(/[\\x00-\\x09\\x0b-\\x1f\\x7f]/g, "").trim()
		.slice(0, 500).replace(/[\\ud800-\\udbff]$/, "").trimEnd();
	const openTarget = (target) => {
		if (!target || typeof target !== "object" || Array.isArray(target) || !Object.hasOwn(target, "kind")) return;
		const { kind, id, draft, titleId: title, season, episode } = target;
		const keys = (...allowed) => Object.keys(target).every((key) => key === "kind" || allowed.includes(key));
		if (kind === "inbox" && keys()) return { kind };
		if (kind === "title" && keys("id") && Object.hasOwn(target, "id") && titleId(id)) return { kind, id };
		if (kind === "chat" && keys("draft") && Object.hasOwn(target, "draft") && typeof draft === "string") {
			const sanitized = draftText(draft);
			if (sanitized) return { kind, draft: sanitized };
		}
		if (kind === "play" && keys("titleId", "season", "episode") && Object.hasOwn(target, "titleId") &&
			titleId(title) && index(season) && index(episode)) return { kind, titleId: title, season, episode };
	};
	let path = "";
	const state = { lang, theme: {}, scheme: "dark" };
	let port;
	let next = 1;
	const send = (m) => (port ? port.postMessage(m) : waiting.push(m));
	const receive = (m) => {
		if (!m || m.reelix !== 1) return;
		if (m.type === "context") {
			Object.assign(state, { lang: m.lang, theme: m.theme, scheme: m.scheme });
			const root = document.documentElement;
			for (const [k, v] of Object.entries(m.theme)) root.style.setProperty(k, v);
			root.lang = tags[m.lang] ?? m.lang;
			root.style.colorScheme = m.scheme;
			for (const fn of listeners) fn({ lang: state.lang, theme: state.theme, scheme: state.scheme });
		} else if (m.type === "path" && validPath(m.path)) {
			path = m.path;
			for (const fn of paths) fn(path);
		} else if (m.type === "action" && typeof m.id === "string") {
			for (const fn of actions) fn(m.id);
		} else if (m.type === "changed") {
			for (const fn of changes) fn();
		} else if (m.type === "uploaded" && m.attachment && typeof m.attachment.attachmentId === "string") {
			for (const fn of uploads) fn(m.attachment);
		} else if (m.type === "result" || m.type === "error") {
			const p = pending.get(m.id);
			if (!p) return;
			pending.delete(m.id);
			if (m.type === "result") p.resolve({ output: m.output, text: m.text });
			else p.reject(Object.assign(new Error(m.message), { code: m.code }));
		}
	};
	addEventListener("message", (e) => {
		if (port || e.source !== parent || !e.data || e.data.reelix !== 1 || e.data.type !== "connect" || !e.ports[0]) return;
		port = e.ports[0];
		port.onmessage = (ev) => receive(ev.data);
		for (const m of waiting.splice(0)) port.postMessage(m);
	});
	const kit = self.__rxKit;
	delete self.__rxKit;
	Object.defineProperty(window, "reelix", {
		value: Object.freeze({
			run(operation, input) {
				const id = next++;
				return new Promise((resolve, reject) => {
					pending.set(id, { resolve, reject });
					send({ reelix: 1, type: "run", id, operation, input: input ?? {} });
				});
			},
			get lang() { return state.lang; },
			get theme() { return state.theme; },
			get scheme() { return state.scheme; },
			onContext(fn) { listeners.add(fn); },
			get path() { return path; },
			onPath(fn) { paths.add(fn); },
			go(path, options) {
				if (!validPath(path) || !options || typeof options !== "object" || Array.isArray(options) || !text(options.title, 120) || !flag(options.replace)) throw new TypeError("Invalid screen path or navigation options");
				send({ reelix: 1, type: "go", path, title: options.title, replace: options.replace ?? false });
			},
			actions(list) {
				if (!Array.isArray(list) || list.length > 2 || !Array.from(list).every(validAction) || new Set(list.map((a) => a.id)).size !== list.length) throw new TypeError("Invalid screen actions");
				send({ reelix: 1, type: "actions", actions: list.map(({ id, label, primary, busy, open }) => ({ id, label, primary, busy, ...(open === "inbox" ? { open } : {}) })) });
			},
			onAction(fn) { actions.add(fn); },
			open(target) {
				const normalized = openTarget(target);
				if (!normalized) throw new TypeError("Invalid screen open target");
				if (navigator.userActivation?.isActive === false) return;
				send({ reelix: 1, type: "open", target: normalized });
			},
			setup(entry, part) {
				if (!named(entry) || !named(part)) throw new TypeError("Invalid set-up entry or part");
				send({ reelix: 1, type: "setup", entry, part });
			},
			onChanged(fn) { changes.add(fn); },
			onUploaded(fn) { uploads.add(fn); },
			t(key, values) {
				const pick = (lang) => {
					const catalog = messages[lang];
					const get = (id) => catalog && Object.hasOwn(catalog, id) ? catalog[id] : undefined;
					if (typeof values?.count !== "number") return get(key);
					const plural = new Intl.PluralRules(lang).select(values.count);
					return get(key + "_" + plural) ?? get(key + "_other") ?? get(key);
				};
				const message = pick(state.lang) ?? pick("en");
				return message === undefined ? key : message.replace(/\\{\\{\\s*(\\w+)\\s*\\}\\}|\\{(\\w+)\\}/g, (match, legacy, single) => {
					const name = legacy ?? single;
					return values && Object.hasOwn(values, name) ? String(values[name]) : match;
				});
			},
			...(kit && { format: kit.format, spark: kit.spark }),
		}),
	});
	parent.postMessage({ reelix: 1, type: "ready" }, "*");
})`;

/** A file the screen names, inside the screen's own folder. */
function own(folder: string, ref: string): string | undefined {
	if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(ref)) return undefined; // another site: the CSP refuses it anyway
	const file = join(folder, ref.split(/[?#]/)[0]!);
	if (!existsSync(file)) return undefined;
	const real = realpathSync(file);
	return real.startsWith(folder + sep) ? real : undefined;
}

/**
 * A plugin's screen as one document for a sandboxed frame: its HTML file, with the scripts and style sheets
 * it names from the screen's folder put inline, and Reelix's CSP and `window.reelix` ahead of everything it wrote.
 */
export function screenDocument(dir: string, screen: NonNullable<Manifest["screen"]>, lang: Language, messages: Record<string, Record<string, string>>): string {
	const root = realpathSync(dir);
	const file = realpathSync(join(root, screen.entry));
	if (!file.startsWith(root + sep)) throw new Error("the screen file is outside the plugin's folder");
	const folder = dirname(file);
	// Each file's size is checked before it is read: what is put inline counts too.
	let total = 0;
	const read = (f: string) => {
		const st = statSync(f);
		if (!st.isFile()) throw new Error(`${f} is not a file`);
		total += st.size;
		if (total > SCREEN_LIMIT) throw new Error(`the screen is larger than ${SCREEN_LIMIT / 1024} KB with what it puts inline`);
		return readFileSync(f, "utf8");
	};
	let html = read(file);
	html = html.replace(/<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (whole, before: string, ref: string, after: string) => {
		const found = own(folder, ref);
		return found ? `<script${before}${after}>${read(found).replace(/<\/script/gi, "<\\/script")}</script>` : whole;
	});
	html = html.replace(/<link\b[^>]*\brel\s*=\s*["']stylesheet["'][^>]*>/gi, (whole) => {
		const ref = /\bhref\s*=\s*["']([^"']+)["']/i.exec(whole)?.[1];
		const found = ref && own(folder, ref);
		return found ? `<style>${read(found).replace(/<\/style/gi, "<\\/style")}</style>` : whole;
	});
	const head = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${SCREEN_CSP}"><meta charset="utf-8">`;
	const language = `<script>document.documentElement.lang = ${JSON.stringify(LOCALE_TAGS[lang])};</script>`;
	const bridge = `<script>${BRIDGE}(${JSON.stringify(messages).replace(/</g, "\\u003c")}, ${JSON.stringify(lang)}, ${JSON.stringify(LOCALE_TAGS)});</script>`;
	const body = html.replace(/^\s*<!doctype[^>]*>/i, "");
	if (Buffer.byteLength(head + language + bridge + body) > SCREEN_LIMIT) throw new Error(`the screen is larger than ${SCREEN_LIMIT / 1024} KB with what it puts inline`);
	if (screen.kit !== 1) return head + language + bridge + body;

	const css = readFileSync(new URL("../../../plugin/kit/1/kit.css", import.meta.url), "utf8");
	const js = readFileSync(new URL("../../../plugin/kit/1/kit.js", import.meta.url), "utf8");
	const kit = `<style>${css.replace(/<\/style/gi, "<\\/style")}</style><script>${js.replace(/<\/script/gi, "<\\/script")}</script>`;
	return head + language + kit + bridge + body;
}
