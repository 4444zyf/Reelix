/**
 * Renders single frames of the film as PNG into video/out/stills, to look at before a full render.
 * Run: npm run stills            (one frame from each scene)
 *      npm run stills -- 3 12.5  (the frames at those seconds)
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import { renderStill, selectComposition } from "@remotion/renderer";
import { FPS } from "../src/timeline.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "out", "stills");
const seconds = process.argv.slice(2).length ? process.argv.slice(2).map(Number) : [3, 12, 24, 37, 49];
if (seconds.some(Number.isNaN)) throw new Error("Give the frames as seconds, for example: npm run stills -- 3 12.5");

mkdirSync(out, { recursive: true });
const serveUrl = await bundle({ entryPoint: join(here, "..", "src", "index.ts"), publicDir: join(here, "..", "public") });
const composition = await selectComposition({ serveUrl, id: "ReelixIntro" });
for (const s of seconds) {
	const output = join(out, `${s.toFixed(2).padStart(5, "0")}.png`);
	await renderStill({ serveUrl, composition, frame: Math.min(composition.durationInFrames - 1, Math.round(s * FPS)), output, imageFormat: "png" });
	console.log(output);
}
