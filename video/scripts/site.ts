/**
 * Puts the rendered film on the website: copies video/out/reelix-intro.mp4 into website/assets/video and renders
 * its poster (the frame at POSTER seconds) beside it. The site's own check and deploy take it from there
 * (website/README.md). Run after `npm run render`: npm run site
 */
import { cpSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import { renderStill, selectComposition } from "@remotion/renderer";
import { FPS, POSTER } from "../src/timeline.ts";

const here = dirname(fileURLToPath(import.meta.url));
const film = join(here, "..", "out", "reelix-intro.mp4");
const site = join(here, "..", "..", "website", "assets", "video");

mkdirSync(site, { recursive: true });
cpSync(film, join(site, "reelix-intro.mp4"));
const serveUrl = await bundle({ entryPoint: join(here, "..", "src", "index.ts"), publicDir: join(here, "..", "public") });
const composition = await selectComposition({ serveUrl, id: "ReelixIntro" });
await renderStill({ serveUrl, composition, frame: Math.round(POSTER * FPS), output: join(site, "reelix-intro.webp"), imageFormat: "webp" });
console.log(`website/assets/video: reelix-intro.mp4 (${(statSync(film).size / 1024 / 1024).toFixed(1)} MB) and its poster`);
