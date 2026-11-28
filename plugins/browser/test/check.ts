import type { PluginCheck } from "@reelix/plugin-testing";
import { findChromium } from "../src/chromium.ts";

/** The conformance suite of `reelix:browser@1` runs against pages it serves itself, in this machine's Chromium. */
export default {
	settings: { chromium: findChromium() ?? "", headed: false, cdp: "" },
	seams: { "reelix:browser@1": { provider: "browser" } },
} satisfies PluginCheck;
