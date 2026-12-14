/**
 * Fills video/public from the repository's own files, so the film uses the product's real mark, screens and fonts
 * and keeps no second copy of them in git: the screenshots and the mark from website/assets, the fonts from the
 * fontsource packages the web UI uses (run `npm install` at the repository root first). It also draws the film
 * grain. Run: npm run assets
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { FINALE } from "../src/copy.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const pub = join(here, "..", "public");
const fontsource = join(repo, "node_modules", "@fontsource-variable");

const SHOTS = ["library", "title", "following", "inbox", "programme", "collection", "trackers", "plugins"];

rmSync(join(pub, "shots"), { recursive: true, force: true });
rmSync(join(pub, "fonts"), { recursive: true, force: true });
mkdirSync(join(pub, "shots"), { recursive: true });
mkdirSync(join(pub, "fonts"), { recursive: true });

for (const name of SHOTS) cpSync(join(repo, "website", "assets", "shots", "en", "marquee", `${name}.webp`), join(pub, "shots", `${name}.webp`));
cpSync(join(repo, "website", "assets", "brand", "reelix-icon.png"), join(pub, "reelix-icon.png"));

/** The faces the film loads (src/fonts.tsx reads this list). */
const faces: { family: string; file: string; weight: string; unicodeRange?: string }[] = [];
const font = (family: string, from: string, unicodeRange?: string) => {
	const file = from.split("/").pop()!;
	cpSync(join(fontsource, from), join(pub, "fonts", file));
	faces.push({ family, file, weight: "100 900", ...(unicodeRange ? { unicodeRange } : {}) });
};
font("Fraunces", "fraunces/files/fraunces-latin-wght-normal.woff2");
font("Inter", "inter/files/inter-latin-wght-normal.woff2");
font("JetBrains Mono", "jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2");

/** Chinese comes in about a hundred slices; take only those holding the characters the film shows. */
const ranges = JSON.parse(readFileSync(join(fontsource, "noto-sans-sc", "unicode.json"), "utf8")) as Record<string, string>;
const holds = (range: string, code: number) =>
	range.split(",").some((part) => {
		const m = /U\+([0-9a-f]+)(?:-([0-9a-f]+))?/i.exec(part);
		if (!m) return false;
		const from = Number.parseInt(m[1]!, 16);
		return code >= from && code <= (m[2] ? Number.parseInt(m[2], 16) : from);
	});
const chinese = [...new Set([...FINALE.bar.join("")].filter((c) => c.codePointAt(0)! > 0x2e7f))];
for (const [slice, range] of Object.entries(ranges)) {
	if (!/^\[\d+\]$/.test(slice) || !chinese.some((c) => holds(range, c.codePointAt(0)!))) continue;
	font("Noto Sans SC", `noto-sans-sc/files/noto-sans-sc-${slice.slice(1, -1)}-wght-normal.woff2`, range);
}
writeFileSync(join(pub, "fonts", "faces.json"), JSON.stringify(faces, null, "\t"));

/** A PNG from raw RGBA, with nothing but zlib. */
function png(width: number, height: number, rgba: Uint8Array): Buffer {
	const table = Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	const crc = (b: Buffer) => {
		let c = 0xffffffff;
		for (const x of b) c = table[(c ^ x) & 0xff]! ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc(body), body.length + 4);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 6, 0, 0, 0], 8);
	const rows = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) Buffer.from(rgba.buffer, y * width * 4, width * 4).copy(rows, y * (width * 4 + 1) + 1);
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** Film grain: each pixel lightens (warm ivory) or darkens by a seeded random amount; the film lays it over at 2–3 %. */
const SIZE = 512;
const grain = new Uint8Array(SIZE * SIZE * 4);
let seed = 0x9e3779b9;
const next = () => {
	seed ^= seed << 13;
	seed ^= seed >>> 17;
	seed ^= seed << 5;
	return (seed >>> 0) / 0xffffffff;
};
for (let i = 0; i < SIZE * SIZE; i++) {
	const v = next() + next() - 1;
	grain.set(v > 0 ? [255, 240, 220, Math.round(v * 255)] : [0, 0, 0, Math.round(-v * 255)], i * 4);
}
writeFileSync(join(pub, "grain.png"), png(SIZE, SIZE, grain));

console.log(`video/public: ${SHOTS.length} screens, ${faces.length} font files, the mark, the grain`);
