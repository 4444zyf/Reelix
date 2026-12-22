import type { PluginCheck } from "@reelix/plugin-testing";

const url = "https://graph.baidu.com/";
const image = { mimeType: "image/jpeg", imageBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) };

export default {
	plugins: ["../../scene-finder"],
	settings: { enabled_baidu: true },
	browser: {
		id: "recorded-scene-browser",
		label: "Recorded scene browser",
		external: false,
		async open() { return { page: "recorded-image-search" }; },
		async close() {},
		async act(_page, action) {
			switch (action.do) {
				case "goto":
				case "upload":
					return { url, title: "Baidu" };
				case "eval":
					return { url, title: "Baidu", value: { hasFile: true, rows: [{ title: "Recorded scene", url }] } };
				default:
					throw new Error(`Unexpected recorded image search action: ${action.do}`);
			}
		},
	},
	pluginSeams: {
		"scene-finder:provider@1": {
			provider: "scene-browser-search",
			calls: [
				{ method: "search", args: [image] },
			],
		},
	},
} satisfies PluginCheck;
