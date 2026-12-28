import type { PluginCheck } from "@reelix/plugin-testing";

const server = {
	serverId: "f3a9b8c7d6e54f3a9b8c7d6e5f4a3b2c",
	userId: "4c8c5d4e2f3a4b1c9d8e7f6a5b4c3d2e",
	itemId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
	showItemId: "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
	publicUrl: "https://jellyfin.example.ts.net",
};

/**
 * Conformance fixture for NetEase Popcorn's `bmh` CLI player plugin.
 * It provides direct-play actions rather than URL links, so `expectLinks` is 0.
 */
export default {
	settings: { cli_path: "/Applications/网易爆米花.app/Contents/MacOS/bmh" },
	seams: {
		"reelix:player@1": {
			provider: "baomihua",
			requests: [
				{ ids: { tmdb: 45745 }, kind: "movie", series: false, server },
				{ ids: { tmdb: 95396 }, kind: "show", series: true, season: 1, episode: 2, server },
				{ ids: {}, kind: "movie", series: false },
			],
			expectLinks: 0,
		},
	},
} satisfies PluginCheck;
