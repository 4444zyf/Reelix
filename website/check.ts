/**
 * The safeguard before the website is published (website/README.md, "Publishing: checked, then deployed").
 * It reads the built site, not its sources, and fails on anything a visitor would get that it does not expect.
 * Run: node website/check.ts [dir]   (default: website/dist)
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LANGS } from "./src/page.ts";

/**
 * Everything that may run in a visitor's browser, by SHA-256 of its exact text. A change to site.js or to an
 * inline script changes its hash here too, in the same pull request, where the owner reviews it (.github/CODEOWNERS).
 */
export const SCRIPTS: Record<string, string> = {
	"site.js": "51c28aa0b8d8898008cd79faa75af5d0f4fb9fea0af0ad7ff93c5a011373afbe",
	"inline: the saved theme before first paint": "6333cff5f86eb723337969e76e698381207429a081934205ee4346014c814c7f",
};

/**
 * The one thing that runs at Cloudflare, and the addresses it runs for, pinned the same way: the function that answers
 * a request for part of the film (website/README.md, "The film's function"), and the routes file that sends it the
 * film and nothing else.
 */
export const EDGE: Record<string, string> = {
	"_worker.js": "560a89b6344ad81011123a96456a01cf0e1d4243bc79b1d2050b81187c38119c",
	"_routes.json": "4e92df3dda99c618f2bfd5288dcef526cc5014b9d87d6caff5a57a4dfeb1a1d4",
};

/**
 * Addresses outside the site a page may link to: this repository on GitHub (its pages and its clone address), and an
 * address whose host is a placeholder for the reader's own machine, such as `http://<nas>:7878` in the install steps.
 */
const ALLOWED = [/^https:\/\/github\.com\/4444zyf\/Reelix(?:\.git)?(?:[/?#]|$)/, /^https?:\/\/&lt;[a-z-]+&gt;(?::\d+)?(?:\/|$)/i];

const MB = 1024 * 1024;
/** Each kind of file the site may hold: where, what it starts with, how large. */
const KINDS: { name: string; path: RegExp; magic?: (b: Buffer) => boolean; max: number }[] = [
	{ name: "page", path: new RegExp(`^(?:(?:${LANGS.filter((l) => l !== "en").join("|")})/)?index\\.html$`), max: MB / 2 },
	{ name: "stylesheet", path: /^site\.css$/, max: MB / 2 },
	{ name: "script", path: /^site\.js$/, max: MB / 4 },
	{ name: "font", path: /^fonts\/[\w.-]+\.woff2$/, magic: (b) => b.subarray(0, 4).toString("latin1") === "wOF2", max: MB },
	{ name: "PNG", path: /^assets\/[\w./-]+\.png$/, magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), max: 3 * MB },
	{ name: "WebP", path: /^assets\/[\w./-]+\.webp$/, magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP", max: 3 * MB },
	// The introduction film (video/README.md). Cloudflare Pages takes no file over 25 MiB.
	{ name: "function", path: /^_(?:worker\.js|routes\.json)$/, max: MB / 4 },
	{ name: "video", path: /^assets\/video\/[\w.-]+\.mp4$/, magic: (b) => b.subarray(4, 8).toString("latin1") === "ftyp", max: 24 * MB },
];
const TOTAL = 60 * MB;

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}

/** An address a page or the stylesheet points at: inside the site, or on the allowed list. */
function addressProblem(url: string): string | undefined {
	const u = url.trim().replace(/&amp;/g, "&");
	if (/^(?:javascript|data|vbscript|file|blob):/i.test(u.replace(/[\s\u0000-\u001f]/g, ""))) return `a ${u.split(":")[0]}: address`;
	if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(u) && !ALLOWED.some((a) => a.test(u))) return `an address outside the site: ${u}`;
	return undefined;
}

function checkPage(where: string, html: string, problems: string[]): void {
	const say = (p: string) => problems.push(`${where}: ${p}`);
	for (const tag of ["iframe", "frame", "object", "embed", "applet", "form", "base", "portal"]) if (new RegExp(`<${tag}\\b`, "i").test(html)) say(`a <${tag}> element`);
	if (/<meta\b[^>]*http-equiv/i.test(html)) say("a <meta http-equiv> (a redirect or a policy)");
	for (const m of html.matchAll(/<[a-z][^>]*?\s(on[a-z]+)\s*=/gi)) say(`an ${m[1]}= handler`);
	for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
		const [, attrs, body] = m as unknown as [string, string, string];
		const src = /\bsrc\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
		if (src) {
			if (!/^(?:\.\.?\/)*site\.js$/.test(src)) say(`a script from ${src}`);
			if (body.trim()) say("a script with both a source and a body");
		} else if (!Object.values(SCRIPTS).includes(sha256(body))) say(`an inline script not listed in the check (sha256 ${sha256(body)})`);
	}
	if ((html.match(/<script\b/gi) ?? []).length !== (html.match(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi) ?? []).length) say("a <script> without its end");
	// Every address in an attribute, and every address written out anywhere on the page.
	for (const m of html.matchAll(/\s(?:href|src|srcset|action|formaction|poster|data|xlink:href|content|ping|background)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
		const value = m[1] ?? m[2] ?? m[3] ?? "";
		const name = m[0].trim().split("=")[0]!.toLowerCase();
		// A <meta content> is text ("Reelix: an agent-native…"), except where it is an address.
		if (name === "content" && !/^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|(?:javascript|data|vbscript|file|blob):)/i.test(value.trim())) continue;
		for (const part of name === "srcset" ? value.split(",").map((s) => s.trim().split(/\s+/)[0] ?? "") : [value]) {
			const p = addressProblem(part);
			if (p) say(p);
		}
	}
	for (const m of html.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) if (!ALLOWED.some((a) => a.test(m[0]))) say(`an address outside the site: ${m[0]}`);
	for (const m of html.matchAll(/url\(\s*["']?([^"')]+)/gi)) {
		const p = addressProblem(m[1]!);
		if (p) say(`in a style, ${p}`);
	}
}

function checkStylesheet(where: string, css: string, problems: string[]): void {
	if (/@import\b/i.test(css)) problems.push(`${where}: an @import`);
	if (/expression\s*\(|(?<![\w-])behavior\s*:|-moz-binding/i.test(css)) problems.push(`${where}: script in a stylesheet`);
	for (const m of css.matchAll(/url\(\s*["']?([^"')]+)/gi)) {
		const p = addressProblem(m[1]!);
		if (p) problems.push(`${where}: ${p}`);
		else if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(m[1]!.trim())) problems.push(`${where}: url() outside the site: ${m[1]}`);
	}
}

/** Every problem with the built site in `dir`; none means it may be published. */
export function checkSite(dir: string): string[] {
	const problems: string[] = [];
	let total = 0;
	const all = files(dir);
	for (const file of all) {
		const rel = relative(dir, file).split(sep).join("/");
		const kind = KINDS.find((k) => k.path.test(rel));
		const size = statSync(file).size;
		total += size;
		if (!kind) {
			problems.push(`${rel}: a file the site does not have (only pages, site.css, site.js, fonts, images, the film and its function)`);
			continue;
		}
		if (size > kind.max) problems.push(`${rel}: ${(size / MB).toFixed(1)} MB, over the ${kind.name} cap of ${(kind.max / MB).toFixed(1)} MB`);
		const body = readFileSync(file);
		if (kind.magic && !kind.magic(body)) problems.push(`${rel}: not a ${kind.name} file, whatever its name says`);
		if (kind.name === "page") checkPage(rel, body.toString("utf8"), problems);
		if (kind.name === "stylesheet") checkStylesheet(rel, body.toString("utf8"), problems);
		if (kind.name === "function" && sha256(body) !== EDGE[rel]) problems.push(`${rel}: not the reviewed ${rel === "_worker.js" ? "function" : "routes"} (sha256 ${sha256(body)}); a change to it updates EDGE in website/check.ts`);
		if (kind.name === "script" && sha256(body) !== SCRIPTS["site.js"]) problems.push(`${rel}: not the reviewed script (sha256 ${sha256(body)}); a change to it updates SCRIPTS in website/check.ts`);
	}
	// Without its routes file the function would run for every request, so neither may go missing.
	for (const needed of ["index.html", ...LANGS.filter((l) => l !== "en").map((l) => `${l}/index.html`), ...Object.keys(EDGE)]) if (!all.some((f) => relative(dir, f).split(sep).join("/") === needed)) problems.push(`${needed}: missing`);
	if (total > TOTAL) problems.push(`the site is ${(total / MB).toFixed(1)} MB, over ${TOTAL / MB} MB`);
	return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const dir = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "dist");
	const problems = checkSite(dir);
	if (problems.length) {
		console.error(`The website is not published: ${problems.length} problem(s).\n${problems.map((p) => `- ${p}`).join("\n")}`);
		process.exit(1);
	}
	console.log(`${relative(process.cwd(), dir) || "."}: checked, nothing unexpected.`);
}
