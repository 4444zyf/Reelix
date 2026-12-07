import type { PluginCheck } from "@reelix/plugin-testing";
import { FAKE_TORRENT, NEXUS_TITLE } from "./fake-sites.ts";

const origin = "https://tracker.example";
const page = "tracker";

export default {
	settings: { sites: [{ url: origin, engine: "nexusphp", search: true }] },
	secrets: { "sites.0.username": "fixture-user", "sites.0.password": "fixture-password" },
	browser: {
		id: "recorded-tracker-browser",
		label: "Recorded tracker browser",
		external: false,
		async open() { return { page }; },
		async close() {},
		async act(_page, action) {
			if (action.do === "goto") return { url: action.url, title: "Tracker" };
			if (action.do !== "eval") throw new Error("Unexpected action in the tracker recording");
			const value = action.expression.includes("const links")
				? { loggedOut: false, recognized: true, rows: [{ id: "71", title: NEXUS_TITLE, marks: "Free" }] }
				: action.expression.includes("download.php")
					? { bytes: FAKE_TORRENT.toString("base64") }
					: true;
			return { url: origin, title: "Tracker", value };
		},
	},
	seams: { "reelix:indexer@1": { provider: "sites", query: { queries: ["Sintel"] }, expectHits: 1 } },
} satisfies PluginCheck;
