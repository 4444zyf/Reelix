/**
 * The safeguard before the website is published (website/README.md, "Publishing: checked, then deployed").
 * It reads the built site, not its sources, and fails on anything a visitor would get that it does not expect.
 * It imports nothing of the site's own: what it expects is written here, where the owner reviews it (.github/CODEOWNERS).
 * Run: node website/check.ts [dir]   (default: website/dist)
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The pages: English at the root, the other languages in their folders. A new language is added here too. */
const PAGES = ["index.html", "zh/index.html", "fr/index.html", "ru/index.html"];

/**
 * Everything that may run in a visitor's browser, by SHA-256 of its exact text. A change to site.js or to an
 * inline script changes its hash here too, in the same pull request.
 */
const SCRIPTS: Record<string, string> = {
	"site.js": "51c28aa0b8d8898008cd79faa75af5d0f4fb9fea0af0ad7ff93c5a011373afbe",
	"inline: the saved theme before first paint": "6333cff5f86eb723337969e76e698381207429a081934205ee4346014c814c7f",
};

/**
 * The one thing that runs at Cloudflare, and the addresses it runs for, pinned the same way: the function that answers
 * a request for part of the film (website/README.md, "The film's function"), and the routes file that sends it the
 * film and nothing else.
 */
const EDGE: Record<string, string> = {
	"_worker.js": "8d2b1d5dbcace0fe1965f13fa040c7b5d789e3d28133d5b89738cd3bd20f2237",
	"_routes.json": "4e92df3dda99c618f2bfd5288dcef526cc5014b9d87d6caff5a57a4dfeb1a1d4",
};

/** The one address outside the site a page may link to: this repository on GitHub (its pages and its clone address). */
const REPOSITORY = /^https:\/\/github\.com\/4444zyf\/Reelix(?:\.git)?(?:[/?#]|$)/;
/** In a page's text, also an address whose host is a placeholder for the reader's own machine, such as `http://<nas>:7878`. */
const PLACEHOLDER = /^https?:\/\/&lt;[a-z-]+&gt;(?::\d+)?(?:\/|$)/i;

const MB = 1024 * 1024;
/** Each kind of file the site may hold: where, what it must be, how large. */
const KINDS: { name: string; path: RegExp; is?: (b: Buffer) => boolean; max: number }[] = [
	{ name: "page", path: /^(?:[a-z]{2}\/)?index\.html$/, max: MB / 2 },
	{ name: "stylesheet", path: /^site\.css$/, max: MB / 2 },
	{ name: "script", path: /^site\.js$/, max: MB / 4 },
	{ name: "function", path: /^_(?:worker\.js|routes\.json)$/, max: MB / 4 },
	{ name: "font", path: /^fonts\/[\w.-]+\.woff2$/, is: (b) => b.subarray(0, 4).toString("latin1") === "wOF2", max: MB },
	{ name: "PNG", path: /^assets\/[\w./-]+\.png$/, is: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), max: 3 * MB },
	{ name: "WebP", path: /^assets\/[\w./-]+\.webp$/, is: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP", max: 3 * MB },
	// The introduction film (video/README.md). Cloudflare Pages takes no file over 25 MiB.
	{ name: "video", path: /^assets\/video\/[\w.-]+\.mp4$/, is: isFilm, max: 24 * MB },
];
const TOTAL = 60 * MB;

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}

/** The boxes an MP4 is made of between two places in it, or nothing when they do not fill that space exactly. */
function boxes(b: Buffer, from: number, to: number): { type: string; from: number; to: number }[] | undefined {
	const found = [];
	for (let at = from; at < to; ) {
		if (at + 8 > to) return undefined;
		let size = b.readUInt32BE(at);
		let head = 8;
		if (size === 1) {
			if (at + 16 > to) return undefined;
			size = Number(b.readBigUInt64BE(at + 8));
			head = 16;
		} else if (size === 0) size = to - at;
		if (size < head || at + size > to) return undefined;
		found.push({ type: b.toString("latin1", at + 4, at + 8), from: at + head, to: at + size });
		at += size;
	}
	return found;
}

/** A whole film: its type first, an index that lists a track, the pictures and sound, and not a byte missing or added. */
function isFilm(b: Buffer): boolean {
	const top = boxes(b, 0, b.length);
	const index = top?.find((x) => x.type === "moov");
	if (!top || top[0]?.type !== "ftyp" || !index || !top.some((x) => x.type === "mdat")) return false;
	return !!boxes(b, index.from, index.to)?.some((x) => x.type === "trak");
}

/** Where pages are taken to be, to work an address out the way a browser does. */
const SITE = "https://site.invalid";

/**
 * An address a page or the stylesheet points at, worked out as a browser would from the file it is in: `file` is
 * what it names inside the site, `repository` that it is this project on GitHub; `problem` says why it may not be there.
 */
function address(url: string, where: string): { file?: string; repository?: boolean; problem?: string } {
	let to: URL;
	try {
		to = new URL(url, `${SITE}/${where}`);
	} catch {
		return { problem: `an address that cannot be read: ${url}` };
	}
	if (/^(?:javascript|data|vbscript|file|blob):$/.test(to.protocol)) return { problem: `a ${to.protocol} address` };
	if (to.origin !== SITE) return REPOSITORY.test(to.href) ? { repository: true } : { problem: `an address outside the site: ${url}` };
	let file: string;
	try {
		file = decodeURIComponent(to.pathname.slice(1));
	} catch {
		return { problem: `an address that cannot be read: ${url}` };
	}
	return { file: file === "" || file.endsWith("/") ? `${file}index.html` : file };
}

type Tag = { name: string; attrs: [name: string, value: string][]; body?: string };

/** The space between the parts of a tag, as HTML has it (JavaScript's `\s` is wider). */
const GAP = "\\t\\n\\f\\r ";

/**
 * The tags of a page. It reads only the plain HTML the site's own pages are written in: a doctype, tags whose
 * attributes are bare or in double quotes, `<` written `&lt;` in text. Anything a browser would have to guess at (a
 * comment, another quote, a stray `<`) is a problem, and reading stops where the page can no longer be followed, so
 * nothing can sit where a browser reads a tag and this does not.
 */
function readPage(html: string, say: (problem: string) => void): Tag[] {
	const tags: Tag[] = [];
	if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(html)) say("a control character");
	const take = (pattern: RegExp, at: number) => {
		pattern.lastIndex = at;
		return pattern.exec(html);
	};
	// A tag's name runs to the first gap, "/" or ">", as a browser reads it.
	const endTag = new RegExp(`</[a-z][^${GAP}/>]*[${GAP}]*>`, "iy");
	const startTag = new RegExp(`<([a-z][^${GAP}/>]*)`, "iy");
	const gap = new RegExp(`[${GAP}/]*`, "y");
	const attribute = new RegExp(`([^${GAP}"'<>/=\`]+)(?:="([^"]*)")?(?=[${GAP}/>])`, "y");
	let at = take(/<!doctype html>/iy, 0)?.[0].length ?? 0;
	while ((at = html.indexOf("<", at)) !== -1) {
		const end = take(endTag, at);
		if (end) {
			at += end[0].length;
			continue;
		}
		const start = take(startTag, at);
		if (!start) {
			say(`a "<" that starts no tag: ${JSON.stringify(html.slice(at, at + 24))}`);
			at++;
			continue;
		}
		const tag: Tag = { name: start[1]!.toLowerCase(), attrs: [] };
		at += start[0].length;
		for (;;) {
			at += take(gap, at)![0].length;
			if (html[at] === ">") break;
			const attr = take(attribute, at);
			if (!attr) {
				say(`cannot read the <${tag.name}> tag at ${JSON.stringify(html.slice(at, at + 24))}`);
				return tags;
			}
			tag.attrs.push([attr[1]!.toLowerCase(), attr[2] ?? ""]);
			at += attr[0].length;
		}
		at++;
		tags.push(tag);
		// What follows these two is text up to their end tag, whatever it looks like.
		if (tag.name === "script" || tag.name === "title") {
			const close = take(new RegExp(`</${tag.name}[${GAP}/>]`, "ig"), at);
			if (!close) {
				say(`a <${tag.name}> without its end`);
				return tags;
			}
			tag.body = html.slice(at, close.index);
			at = close.index;
		}
	}
	return tags;
}

/** Elements the pages do not have: other documents and plugins, forms, a base address, and those whose content a browser reads as text. */
const NO_ELEMENTS = ["iframe", "frame", "frameset", "object", "embed", "applet", "form", "base", "portal", "math", "style", "textarea", "xmp", "noembed", "noframes", "noscript", "plaintext"];
/** Attributes that hold an address. */
const ADDRESSES = ["href", "src", "srcset", "imagesrcset", "action", "formaction", "poster", "data", "xlink:href", "ping", "background", "cite", "manifest", "longdesc"];

function checkPage(where: string, html: string, has: (file: string) => boolean, problems: string[]): void {
	const say = (p: string) => problems.push(`${where}: ${p}`);
	// Only a link may lead to the repository: a picture or a script from there would be loaded from another site.
	const points = (url: string, link: boolean) => {
		const to = address(url, where);
		if (to.problem) say(to.problem);
		else if (to.repository && !link) say(`an address outside the site: ${url}`);
		else if (to.file !== undefined && !has(to.file)) say(`${url}: not in the site`);
	};
	for (const tag of readPage(html, say)) {
		if (NO_ELEMENTS.includes(tag.name)) say(`a <${tag.name}> element`);
		const attrs = new Map<string, string>();
		for (const [name, raw] of tag.attrs) {
			if (/&(?!(?:amp|lt|gt|quot);)/.test(raw)) say(`in ${name}=, a character reference other than &amp; &lt; &gt; &quot;`);
			const value = raw.replace(/&(amp|lt|gt|quot);/g, (_, c: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[c]!);
			// A browser keeps the first of two attributes with one name; both are checked.
			if (!attrs.has(name)) attrs.set(name, value);
			if (name.startsWith("on")) say(`an ${name}= handler`);
			if (name === "style") say("a style= attribute");
			if (name === "http-equiv") say("a <meta http-equiv> (a redirect or a policy)");
			// A style written into an attribute (an SVG's fill) can escape its letters; the pages' own text is free to hold one.
			if (value.includes("\\") && !name.startsWith("data-")) say(`a backslash in ${name}=`);
			if (ADDRESSES.includes(name)) for (const part of name.endsWith("srcset") ? value.split(",").map((s) => s.trim().split(/\s+/)[0] ?? "") : [value]) points(part, tag.name === "a" && name === "href");
			// A <meta content> is text ("Reelix: an agent-native…"), except where it is an address.
			else if (name === "content" && /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|(?:javascript|data|vbscript|file|blob):)/i.test(value.trim())) points(value, false);
		}
		if (tag.name === "title" && tag.body!.includes("<")) say('a "<" in the title');
		if (tag.name === "script") {
			const src = attrs.get("src");
			if (src !== undefined) {
				if (address(src, where).file !== "site.js") say(`a script from ${src}`);
				if (tag.body!.trim()) say("a script with both a source and a body");
			} else if (!Object.values(SCRIPTS).includes(sha256(tag.body!))) say(`an inline script not listed in the check (sha256 ${sha256(tag.body!)})`);
		}
	}
	// Every address written out anywhere on the page, and every style's.
	for (const m of html.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) if (!REPOSITORY.test(m[0]) && !PLACEHOLDER.test(m[0])) say(`an address outside the site: ${m[0]}`);
	for (const m of html.matchAll(/url\(\s*["']?([^"')]+)/gi)) {
		const to = address(m[1]!, where);
		if (to.problem || to.repository) say(`in a style, ${to.problem ?? `an address outside the site: ${m[1]}`}`);
	}
}

function checkStylesheet(where: string, css: string, has: (file: string) => boolean, problems: string[]): void {
	const say = (p: string) => problems.push(`${where}: ${p}`);
	if (/@import\b/i.test(css)) say("an @import");
	if (/expression\s*\(|(?<![\w-])behavior\s*:|-moz-binding/i.test(css)) say("script in a stylesheet");
	// An escape can spell `url` so that it is not seen; the stylesheet needs none.
	if (css.includes("\\")) say("a backslash");
	// What a url() names, and every quoted text: `image-set()` and `src()` take an address without a url().
	for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s][^)]*?))\s*\)|"([^"\n]*)"|'([^'\n]*)'/gi)) {
		const named = m[1] ?? m[2] ?? m[3];
		const to = address(named ?? m[4] ?? m[5] ?? "", where);
		if (to.problem || to.repository) say(to.problem ?? `an address outside the site: ${named ?? m[4] ?? m[5]}`);
		else if (named !== undefined && !has(to.file!)) say(`${named}: not in the site`);
	}
	if (/url\(/i.test(css.replace(/url\(\s*(?:"[^"]*"|'[^']*'|[^"')\s][^)]*?)\s*\)/gi, ""))) say("a url() that cannot be read");
}

/** Every problem with the built site in `dir`; none means it may be published. */
export function checkSite(dir: string): string[] {
	const problems: string[] = [];
	let total = 0;
	const all = files(dir).map((file) => ({ file, rel: relative(dir, file).split(sep).join("/") }));
	const has = (rel: string) => all.some((f) => f.rel === rel);
	for (const { file, rel } of all) {
		const kind = KINDS.find((k) => k.path.test(rel));
		const size = statSync(file).size;
		total += size;
		if (!kind || (kind.name === "page" && !PAGES.includes(rel))) {
			problems.push(`${rel}: a file the site does not have (only pages, site.css, site.js, fonts, images, the film and its function)`);
			continue;
		}
		if (size > kind.max) problems.push(`${rel}: ${(size / MB).toFixed(1)} MB, over the ${kind.name} cap of ${(kind.max / MB).toFixed(1)} MB`);
		const body = readFileSync(file);
		if (kind.is && !kind.is(body)) problems.push(`${rel}: not a ${kind.name} file, whatever its name says`);
		if (kind.name === "page") checkPage(rel, body.toString("utf8"), has, problems);
		if (kind.name === "stylesheet") checkStylesheet(rel, body.toString("utf8"), has, problems);
		if (kind.name === "function" && sha256(body) !== EDGE[rel]) problems.push(`${rel}: not the reviewed ${rel === "_worker.js" ? "function" : "routes"} (sha256 ${sha256(body)}); a change to it updates EDGE in website/check.ts`);
		if (kind.name === "script" && sha256(body) !== SCRIPTS["site.js"]) problems.push(`${rel}: not the reviewed script (sha256 ${sha256(body)}); a change to it updates SCRIPTS in website/check.ts`);
	}
	// Without its routes file the function would run for every request, so neither may go missing.
	for (const needed of [...PAGES, ...Object.keys(EDGE)]) if (!has(needed)) problems.push(`${needed}: missing`);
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
