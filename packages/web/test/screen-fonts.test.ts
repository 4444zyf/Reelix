import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { frameFonts } from "../src/lib/screen-fonts.ts";

test("a plugin screen's font stacks name installed Simplified Chinese fonts where the app uses its Chinese webfont", () => {
	assert.equal(
		frameFonts('"Inter Variable", "Noto Sans SC Variable", ui-sans-serif, system-ui, sans-serif'),
		'"Inter Variable", "Noto Sans SC Variable", ui-sans-serif, system-ui, "Noto Sans SC", "Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif',
		"after the device's Latin fonts, before the last generic family",
	);
	assert.match(frameFonts("'Fraunces Variable', 'Noto Serif SC Variable', ui-serif, Georgia, serif"), /Georgia, "Noto Serif SC", .*"Songti SC", SimSun, serif$/);
	assert.equal(frameFonts('"Mine", "Noto Sans SC Variable"'), '"Mine", "Noto Sans SC Variable", "Noto Sans SC", "Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei"');
	// A stack without the app's Chinese webfont is the theme's own business: Chinese falls to the device there as in the app.
	const mono = '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace';
	assert.equal(frameFonts(mono), mono);
});

test("every Chinese webfont the built-in themes name has stand-ins in a plugin screen", () => {
	const themes = new URL("../../../themes/", import.meta.url);
	const stacks = readdirSync(themes, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.flatMap((d) => Array.from(readFileSync(new URL(`${d.name}/theme.css`, themes), "utf8").matchAll(/--(?:ui|display|mono)-font:\s*([^;]+);/g), (m) => m[1]!));
	assert.ok(stacks.length >= 6);
	for (const stack of stacks) {
		const chinese = Array.from(stack.matchAll(/"([^"]* SC[^"]*)"/g), (m) => m[1]!);
		for (const face of chinese) assert.notEqual(frameFonts(`"${face}", serif`), `"${face}", serif`, face);
	}
});
