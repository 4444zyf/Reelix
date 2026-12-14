/** Every word on screen. Change a sentence here, then `npm run stills` to look and `npm run render` to make the film. */

export const HOOK = {
	/** The old, fragmented stack. */
	tags: ["Rule tables", "Regex", "Manual renaming", "6 separate dashboards"],
	lines: ["Your media library,", "now with judgement"],
} as const;

/** The film the prompt asks for, and what each step shows for it. */
export const FILM = {
	prompt: "Find Dune: Part Two in 4K HDR — hard-link to Jellyfin with subtitles.",
	title: "Dune: Part Two",
	poster: { word: "DUNE", sub: "PART TWO", from: "#3a2210", to: "#d98a3a", ink: "#fbead0" },
	meta: "2024 · Film · 166 min",
	found: 14,
	release: "Dune.Part.Two.2024.2160p.UHD.BluRay.HDR.x265-GRP",
	tags: ["2160p", "HDR", "x265"],
	size: "24.6 GB",
	seeders: 312,
	file: "Movies/Dune Part Two (2024)/Dune Part Two (2024).mkv",
	subtitle: "Dune Part Two (2024).en.srt",
} as const;

export const LOOP = {
	faces: ["Web", "Telegram", "Voice"],
	placeholder: "Ask Reelix…",
	/** The rail's name for each step, and the line the chat shows as it finishes. */
	steps: [
		{ rail: "Identify", done: "Identified on TMDB" },
		{ rail: "Pick release", done: `Picked 1 of ${FILM.found} releases` },
		{ rail: "qBittorrent", done: "Added to qBittorrent" },
		{ rail: "Hard-link", done: "Hard-linked into the library" },
		{ rail: "Subtitles", done: "Subtitles checked and placed" },
	],
	picked: "Picked",
	seeding: "seeding",
	hardLink: "hard link",
	inSync: "in sync",
	caption: ["Zero copies.", "Seeding never stops."],
} as const;

export const AGENT = {
	eyebrow: "The agent is the product",
	beats: [
		{ title: ["Visual Library", "& Seasons"], lines: ["Jellyfin-ready.", "Hard-linked.", "Safe 14-day trash."] },
		{ title: ["Follow in", "Plain Words"], lines: ["New episodes,", "fetched as they air."] },
		{ title: ["One Quiet", "Inbox"], lines: ["Asks only on a real tie.", "Remembers your taste."] },
	],
} as const;

export const AROUND = {
	eyebrow: "Everything around the film",
	programme: { label: "Weekly Programme", text: "The week as a short magazine page." },
	collection: { label: "Collection Curator", text: "The missing part of a series, with the reason." },
	faces: { label: "One operation, every face", names: ["Voice", "Web", "Telegram", "CLI"], text: "The same agent, with the same note of your taste." },
	subtitles: { label: "Subtitle Translation", text: "When none exists, Reelix translates one. The video is never touched.", from: "Sintel (2010).en.srt", to: "Sintel (2010).zh.srt" },
	filmNight: { label: "Film Night", text: "Three films, one vote link, the winner ready before the evening.", votes: [2, 4, 1] },
	mcp: { label: "MCP Server", text: "Open to other agents. You choose what each may do.", tools: ["reelix_library", "reelix_title", "reelix_downloads", "reelix_ask"] },
	trackers: { label: "Tracker Strategy", text: "A goal, a plan you approve, a ratio looked after." },
	plugins: { label: "Plugins", text: "Almost everything that talks to an outside service." },
} as const;

export const FINALE = {
	name: "Reelix",
	subtitle: "An agent-native copilot for your movie, TV and anime collection.",
	bar: ["Self-hosted", "Docker", "MIT", "EN / 中文 / FR / RU"],
} as const;
