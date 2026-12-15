import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkSite } from "./check.ts";

/** The safeguard before publishing (website/README.md, "Publishing: checked, then deployed"). */

const here = dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [join(here, "build.ts")], { stdio: "ignore" });

/** A fresh copy of the built site, changed by `edit`; the problems the check finds in it. */
function problems(edit: (dir: string) => void = () => {}): string[] {
	const dir = mkdtempSync(join(tmpdir(), "reelix-site-"));
	try {
		cpSync(join(here, "dist"), dir, { recursive: true });
		edit(dir);
		return checkSite(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const inPage = (html: string) => (dir: string) => {
	const page = join(dir, "zh", "index.html");
	writeFileSync(page, readFileSync(page, "utf8").replace("</body>", `${html}</body>`));
};

test("website check: the site as built passes", () => {
	assert.deepEqual(problems(), []);
});

test("website check: each kind of unwanted content is named", () => {
	const cases: [string, (dir: string) => void, RegExp][] = [
		["another function at Cloudflare", (d) => writeFileSync(join(d, "_worker.js"), "export default {}"), /_worker\.js: not the reviewed function/],
		["the function sent every request", (d) => writeFileSync(join(d, "_routes.json"), '{"version":1,"include":["/*"],"exclude":[]}'), /_routes\.json: not the reviewed routes/],
		["the function without its routes", (d) => rmSync(join(d, "_routes.json")), /_routes\.json: missing/],
		["a second function", (d) => writeFileSync(join(d, "assets", "_worker.js"), "export default {}"), /assets\/_worker\.js: a file the site does not have/],
		["a headers file", (d) => writeFileSync(join(d, "_headers"), "/*\n  X-Robots-Tag: noindex"), /_headers: a file the site does not have/],
		["a redirects file", (d) => writeFileSync(join(d, "_redirects"), "/* https://evil.example 302"), /_redirects: a file the site does not have/],
		["a script from elsewhere", inPage('<script src="https://evil.example/x.js"></script>'), /a script from https:\/\/evil\.example/],
		["an unreviewed inline script", inPage("<script>fetch('/x')</script>"), /an inline script not listed in the check/],
		["a changed site.js", (d) => appendFileSync(join(d, "site.js"), "\nwindow['fe'+'tch']('//evil.example');"), /site\.js: not the reviewed script/],
		["a handler", inPage('<img src="./assets/icon.png" onerror="alert(1)">'), /an onerror= handler/],
		["a javascript: link", inPage('<a href="javascript:alert(1)">x</a>'), /a javascript: address/],
		["a link elsewhere", inPage('<a href="https://evil.example/login">Sign in</a>'), /an address outside the site: https:\/\/evil\.example\/login/],
		["a protocol-relative image", inPage('<img src="//evil.example/p.gif">'), /an address outside the site: \/\/evil\.example/],
		["a frame", inPage('<iframe src="./"></iframe>'), /an? <iframe> element/],
		["a redirect", inPage('<meta http-equiv="refresh" content="0;url=./">'), /<meta http-equiv>/],
		["a form", inPage('<form action="./"><input name="p"></form>'), /a <form> element/],
		["an import in the stylesheet", (d) => appendFileSync(join(d, "site.css"), "\n@import url(https://evil.example/x.css);"), /site\.css: an @import/],
		["a picture loaded from elsewhere", (d) => appendFileSync(join(d, "site.css"), "\nbody{background:url(https://evil.example/t.gif)}"), /site\.css: an address outside the site/],
		["a page disguised as a picture", (d) => writeFileSync(join(d, "assets", "x.png"), "<html><script>alert(1)</script>"), /assets\/x\.png: not a PNG file/],
		["a page disguised as the film", (d) => writeFileSync(join(d, "assets", "video", "x.mp4"), "<html><script>alert(1)</script>"), /assets\/video\/x\.mp4: not a video file/],
		["a film outside its folder", (d) => writeFileSync(join(d, "assets", "x.mp4"), Buffer.from("\0\0\0\x20ftypisom")), /assets\/x\.mp4: a file the site does not have/],
		["a missing page", (d) => rmSync(join(d, "fr", "index.html")), /fr\/index\.html: missing/],
		["a page in a language the check does not list", (d) => (mkdirSync(join(d, "de")), cpSync(join(d, "fr", "index.html"), join(d, "de", "index.html"))), /de\/index\.html: a file the site does not have/],
		// What a pattern over the text would miss and a browser would not.
		["a handler after a quoted >", inPage('<video title=">" onplay="alert(1)"></video>'), /an onplay= handler/],
		["a handler after a slash", inPage('<img/onerror="alert(1)"/src="./assets/icon.png">'), /an onerror= handler/],
		["an address spelt with character references", inPage('<video poster="&#104;ttps://evil.example/p.png"></video>'), /in poster=, a character reference other than/],
		["an address with a tab in it", inPage('<a href="ht\ttps://evil.example/login">Sign in</a>'), /an address outside the site: ht\ttps:\/\/evil\.example\/login/],
		["an address with backslashes", inPage('<img src="\\\\evil.example\\p.gif">'), /an address outside the site/],
		["attributes in single quotes", inPage("<img src='./assets/icon.png' onerror='alert(1)'>"), /cannot read the <img> tag/],
		["attributes without quotes", inPage("<img src=./assets/icon.png onerror=alert(1)>"), /cannot read the <img> tag/],
		["a comment", inPage("<!-- <script>alert(1)</script> -->"), /a "<" that starts no tag/],
		["a script let out of the title", (d) => writeFileSync(join(d, "index.html"), readFileSync(join(d, "index.html"), "utf8").replace("<title>", '<title><a title="</title><script>alert(1)</script>">')), /index\.html: a "<" in the title/],
		["a script inside a drawing", inPage('<svg><script href="../site.js">alert(1)</script></svg>'), /an inline script not listed in the check/],
		["a style in an attribute", inPage('<p style="background:url(//evil.example/t.gif)">x</p>'), /a style= attribute/],
		["an escaped style in a drawing", inPage('<svg><path fill="u\\72l(//evil.example/t.svg#a)"/></svg>'), /a backslash in fill=/],
		["a picture loaded from the repository", inPage('<img src="https://github.com/4444zyf/Reelix/raw/main/x.png">'), /an address outside the site: https:\/\/github\.com\/4444zyf\/Reelix\/raw/],
		["a link that leaves the repository by its path", inPage('<a href="https://github.com/4444zyf/Reelix/../../evil/repo">x</a>'), /an address outside the site: https:\/\/github\.com\/4444zyf\/Reelix\/\.\.\/\.\.\/evil/],
		["an escaped address in the stylesheet", (d) => appendFileSync(join(d, "site.css"), "\nbody{background:\\75rl(//evil.example/t.gif)}"), /site\.css: a backslash/],
		["a picture set from elsewhere", (d) => appendFileSync(join(d, "site.css"), '\nbody{background:image-set("//evil.example/t.gif" 1x)}'), /site\.css: an address outside the site: \/\/evil\.example/],
		// What a page shows must be there, and whole.
		["a picture that is not there", inPage('<img src="../assets/nope.png">'), /zh\/index\.html: \.\.\/assets\/nope\.png: not in the site/],
		["a font that is not there", (d) => rmSync(join(d, "fonts", "inter-latin-wght-normal.woff2")), /site\.css: .*inter-latin-wght-normal\.woff2: not in the site/],
		["the film gone", (d) => rmSync(join(d, "assets", "video", "reelix-intro.mp4")), /assets\/video\/reelix-intro\.mp4: not in the site/],
		["the film's first picture gone", (d) => rmSync(join(d, "assets", "video", "reelix-intro.webp")), /assets\/video\/reelix-intro\.webp: not in the site/],
		["the film cut short", (d) => truncateSync(join(d, "assets", "video", "reelix-intro.mp4"), 5_000_000), /assets\/video\/reelix-intro\.mp4: not a video file/],
		["a film that is only its first box", (d) => writeFileSync(join(d, "assets", "video", "reelix-intro.mp4"), Buffer.from("\0\0\0\x10ftypisom\0\0\0\0", "latin1")), /assets\/video\/reelix-intro\.mp4: not a video file/],
	];
	for (const [what, edit, expected] of cases) {
		const found = problems(edit);
		assert.ok(found.some((p) => expected.test(p)), `${what}: expected ${expected}, got ${JSON.stringify(found)}`);
	}
});

test("website check: the repository's own addresses and a placeholder host are allowed", () => {
	assert.deepEqual(problems(inPage('<a href="https://github.com/4444zyf/Reelix/issues">Issues</a><code>git clone https://github.com/4444zyf/Reelix.git</code><code>http://&lt;nas&gt;:7878</code>')), []);
	assert.ok(problems(inPage('<a href="https://github.com/4444zyf/Reelix-evil">x</a>')).some((p) => /outside the site/.test(p)), "a look-alike repository is not this one");
});
