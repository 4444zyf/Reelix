/** The Marquee theme's colours and faces (themes/marquee/theme.css). The film uses nothing outside this list. */
export const C = {
	bg: "#0c0a08",
	card: "#15120e",
	raised: "#1a1611",
	line: "rgba(255, 240, 220, 0.08)",
	lineStrong: "rgba(255, 240, 220, 0.14)",
	amber: "#f2b84b",
	amberInk: "#1a1208",
	fg: "#efe7dc",
	muted: "#a89c8c",
	success: "#8fd18b",
	info: "#7cc4e0",
	bubble: "#2a2219",
} as const;

export const F = {
	display: '"Fraunces", serif',
	ui: '"Inter", sans-serif',
	mono: '"JetBrains Mono", "Noto Sans SC", monospace',
} as const;

/** `C.amber` and friends with an alpha, for glows and washes. */
export const alpha = (hex: string, a: number) => {
	const n = Number.parseInt(hex.slice(1), 16);
	return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};
