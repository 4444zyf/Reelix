/**
 * The app's Chinese webfonts, and the fonts installed on a device that stand in for each inside a plugin's screen:
 * the same face first, then the Simplified Chinese font of macOS and iOS, then of Windows.
 */
const INSTALLED: Record<string, string[]> = {
	"Noto Sans SC Variable": ['"Noto Sans SC"', '"Noto Sans CJK SC"', '"Source Han Sans SC"', '"PingFang SC"', '"Microsoft YaHei"'],
	"Noto Serif SC Variable": ['"Noto Serif SC"', '"Noto Serif CJK SC"', '"Source Han Serif SC"', '"Songti SC"', "SimSun"],
};
const GENERIC = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded", "emoji", "math", "fangsong"]);

/**
 * A theme's font stack as a plugin's screen gets it (docs/plugin-pages.md §1.4). The frame's CSP lets no request
 * out, so none of the app's webfonts load there and the stack falls through to the device's fonts. Where the app
 * would draw Chinese with its webfont, the stand-ins are named after the device's own Latin fonts and before the
 * last generic family, so Latin text keeps the system's face and Chinese text gets a Simplified Chinese one
 * whatever the device prefers.
 */
export function frameFonts(stack: string): string {
	const families = stack.split(",").map((f) => f.trim()).filter(Boolean);
	const standIns = families.flatMap((f) => INSTALLED[f.replace(/^["']|["']$/g, "")] ?? []);
	if (!standIns.length) return stack;
	const end = GENERIC.has(families.at(-1)!.toLowerCase()) ? families.length - 1 : families.length;
	return [...families.slice(0, end), ...standIns, ...families.slice(end)].join(", ");
}
