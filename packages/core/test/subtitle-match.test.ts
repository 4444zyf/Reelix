import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { crc32, deflateRawSync } from "node:zlib";
import type { SubtitleHit, SubtitleQuery, SubtitleSource } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import { findBinary } from "../src/probe.ts";
import { runOperation } from "../src/registry.ts";
import {
	clearSubtitleMatchCache,
	matchLinesToText,
	matchSubtitleLines,
	searchSubtitleCandidates,
} from "../src/subtitles/pipeline.ts";
import { getTitle } from "../src/titles.ts";
import { ReelixError } from "../src/util.ts";
import { makeZip } from "./fakes/zip.ts";
import { insertTitle, tempApp, touch } from "./helpers.ts";

function makeSrt(cues: { start: string; end: string; text: string }[]): string {
	return cues.map((c, i) => `${i + 1}\n${c.start} --> ${c.end}\n${c.text}\n`).join("\n");
}

function registerVideo(
	app: ReturnType<typeof tempApp>["app"],
	titleId: string,
	dest: string,
	episodes: { season: number; episode: number }[],
): number {
	touch(dest, 128);
	const res = app.db
		.prepare("INSERT INTO files (title_id, source, dest, kind, linked, created_at) VALUES (?, ?, ?, 'video', 0, datetime('now'))")
		.run(titleId, dest, dest);
	const fileId = Number(res.lastInsertRowid);
	const insEp = app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, ?, ?)");
	for (const ep of episodes) insEp.run(fileId, ep.season, ep.episode);
	return fileId;
}

/** Build a zip where the declared uncompressed size can be spoofed to simulate a header-lying zip bomb. */
function makeSpoofedZip(entry: { name: string; data: Buffer; spoofedUsize?: number }): Buffer {
	const name = Buffer.from(entry.name, "utf8");
	const comp = deflateRawSync(entry.data);
	const crc = crc32(entry.data);
	const usize = entry.spoofedUsize ?? entry.data.length;
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(0x800, 6);
	local.writeUInt16LE(8, 8);
	local.writeUInt32LE(crc, 14);
	local.writeUInt32LE(comp.length, 18);
	local.writeUInt32LE(usize, 22);
	local.writeUInt16LE(name.length, 26);

	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(0x800, 8);
	central.writeUInt16LE(8, 10);
	central.writeUInt32LE(crc, 16);
	central.writeUInt32LE(comp.length, 20);
	central.writeUInt32LE(usize, 24);
	central.writeUInt16LE(name.length, 28);
	central.writeUInt32LE(0, 42);

	const cd = Buffer.concat([central, name]);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(cd.length, 12);
	end.writeUInt32LE(local.length + name.length + comp.length, 16);
	return Buffer.concat([local, name, comp, cd, end]);
}

function registerSubProvider(
	t: TestContext,
	app: ReturnType<typeof tempApp>["app"],
	impl: SubtitleSource,
) {
	const unregister = app.seams.register("reelix:subtitle.source@1", impl, {
		plugin: "fake-subs",
		builtIn: true,
		order: 0,
		track: (fn) => fn(),
		isOpen: () => true,
		signal: new AbortController().signal,
		onFailure: (_reg, f) => assert.fail(`Unexpected provider failure: ${String(f.error)}`),
	});
	t.after(unregister);
}

test("external sidecar uses isSidecarOf: Show.S01E01.srt never matches Show.S01E010.mkv and vice versa", async () => {
	clearSubtitleMatchCache();
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:1001", kind: "tv", tmdb_id: 1001, name: "Show", folder_name: "Show", year: 2024 });
		const dir = join(library, "Shows", "Show (2024)", "Season 01");
		const v1 = join(dir, "Show.S01E01.mkv");
		const v10 = join(dir, "Show.S01E010.mkv");
		registerVideo(app, "tv:1001", v1, [{ season: 1, episode: 1 }]);
		registerVideo(app, "tv:1001", v10, [{ season: 1, episode: 10 }]);

		const uniqueLine = "The observatory clock strikes midnight inside the glass vault.";
		writeFileSync(join(dir, "Show.S01E01.srt"), makeSrt([{ start: "00:02:10,000", end: "00:02:14,000", text: uniqueLine }]));

		const res = await matchSubtitleLines(app, getTitle(app, "tv:1001")!, { lines: [uniqueLine], season: 1 });
		assert.equal(res.searchedLocalFiles, 1);
		assert.equal(res.matches.length, 1);
		assert.deepEqual(res.matches[0]!.episodes, [{ season: 1, episode: 1 }]);
		assert.equal(res.matches[0]!.videoPath, v1);

		// Only Show.S01E010.srt exists, while only Show.S01E01.mkv is registered -> must NOT falsely associate
		const { app: app2, library: lib2 } = tempApp();
		try {
			insertTitle(app2, { id: "tv:1002", kind: "tv", tmdb_id: 1002, name: "Show", folder_name: "Show", year: 2024 });
			const dir2 = join(lib2, "Shows", "Show (2024)", "Season 01");
			const ep1 = join(dir2, "Show.S01E01.mkv");
			registerVideo(app2, "tv:1002", ep1, [{ season: 1, episode: 1 }]);
			writeFileSync(join(dir2, "Show.S01E010.srt"), makeSrt([{ start: "00:03:00,000", end: "00:03:04,000", text: uniqueLine }]));
			// Also a longer name that merely starts with the video's basename
			writeFileSync(join(dir2, "Show.S01E01-extra-S01E02.en.srt"), makeSrt([{ start: "00:03:10,000", end: "00:03:14,000", text: uniqueLine }]));

			const res2 = await matchSubtitleLines(app2, getTitle(app2, "tv:1002")!, { lines: [uniqueLine], season: 1 });
			assert.equal(res2.searchedLocalFiles, 0);
			assert.equal(res2.matches.length, 0);
		} finally {
			app2.close();
		}
	} finally {
		app.close();
	}
});

test("merged episodes (S01E01-E02) are preserved from all file_episodes rows", async () => {
	clearSubtitleMatchCache();
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:1003", kind: "tv", tmdb_id: 1003, name: "Twin Show", folder_name: "Twin Show", year: 2025 });
		const dir = join(library, "Shows", "Twin Show (2025)", "Season 01");
		const vMerged = join(dir, "Twin.Show.S01E01-E02.mkv");
		registerVideo(app, "tv:1003", vMerged, [
			{ season: 1, episode: 1 },
			{ season: 1, episode: 2 },
		]);
		const line = "We boarded the midnight submarine beneath the frozen harbor.";
		writeFileSync(join(dir, "Twin.Show.S01E01-E02.en.srt"), makeSrt([{ start: "01:05:12,000", end: "01:05:16,000", text: line }]));

		const res = await matchSubtitleLines(app, getTitle(app, "tv:1003")!, { lines: [line], season: 1 });
		assert.equal(res.matches.length, 1);
		assert.deepEqual(res.matches[0]!.episodes, [
			{ season: 1, episode: 1 },
			{ season: 1, episode: 2 },
		]);
		assert.equal(res.matches[0]!.timestampS, 3912);
		const text = matchLinesToText(res);
		assert.match(text, /S01E01-E02 @ 01:05:12/);
	} finally {
		app.close();
	}
});

test("Traditional/Simplified folding matches across scripts while preserving original Traditional text", async () => {
	clearSubtitleMatchCache();
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:1004", kind: "tv", tmdb_id: 1004, name: "Time Gate", folder_name: "Time Gate", year: 2024 });
		const dir = join(library, "Shows", "Time Gate (2024)", "Season 01");
		const video = join(dir, "Time.Gate.S01E03.mkv");
		registerVideo(app, "tv:1004", video, [{ season: 1, episode: 3 }]);

		const tradLine = "我們必須在時間結束之前離開這裡，否則記憶將會消失。";
		const ass = `[Script Info]
Title: Time Gate
PlayResX: 1280
PlayResY: 720

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:12:00.00,0:12:03.00,Default,,0,0,0,,前情對話
Dialogue: 0,0:12:04.00,0:12:08.00,Default,,0,0,0,,{\\i1}${tradLine}{\\i0}
Dialogue: 0,0:12:09.00,0:12:12.00,Default,,0,0,0,,快走吧！
`;
		writeFileSync(join(dir, "Time.Gate.S01E03.zh-Hant.ass"), ass);

		const res = await matchSubtitleLines(app, getTitle(app, "tv:1004")!, {
			lines: ["我们必须在时间结束之前离开这里，否则记忆将会消失"],
			season: 1,
		});
		assert.equal(res.matches.length, 1);
		assert.ok(res.matches[0]!.score >= 0.9, `expected high score, got ${res.matches[0]!.score}`);
		assert.equal(res.matches[0]!.snippet, tradLine, "original Traditional display text must be preserved");
		assert.deepEqual(res.matches[0]!.contextBefore, ["前情對話"]);
		assert.deepEqual(res.matches[0]!.contextAfter, ["快走吧！"]);
	} finally {
		app.close();
	}
});

test("multi-line 60-second same-file co-occurrence boost beats isolated single-line hit and prefers order", async () => {
	clearSubtitleMatchCache();
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:1005", kind: "tv", tmdb_id: 1005, name: "Signal", folder_name: "Signal", year: 2024 });
		const dir = join(library, "Shows", "Signal (2024)", "Season 01");
		const lineA = "Turn off the northern radar before the storm arrives.";
		const lineB = "Someone inside the bunker already cut the backup cable.";

		// Ep 1: isolated single-line hit
		registerVideo(app, "tv:1005", join(dir, "Signal.S01E01.mkv"), [{ season: 1, episode: 1 }]);
		writeFileSync(join(dir, "Signal.S01E01.en.srt"), makeSrt([{ start: "00:08:00,000", end: "00:08:04,000", text: lineA }]));

		// Ep 2: both lines within 30s, in order
		registerVideo(app, "tv:1005", join(dir, "Signal.S01E02.mkv"), [{ season: 1, episode: 2 }]);
		writeFileSync(
			join(dir, "Signal.S01E02.en.srt"),
			makeSrt([
				{ start: "00:10:05,000", end: "00:10:09,000", text: lineA },
				{ start: "00:10:35,000", end: "00:10:39,000", text: lineB },
			]),
		);

		// Ep 3: both lines > 60s apart (no co-occurrence boost)
		registerVideo(app, "tv:1005", join(dir, "Signal.S01E03.mkv"), [{ season: 1, episode: 3 }]);
		writeFileSync(
			join(dir, "Signal.S01E03.en.srt"),
			makeSrt([
				{ start: "00:05:00,000", end: "00:05:04,000", text: lineA },
				{ start: "00:20:00,000", end: "00:20:04,000", text: lineB },
			]),
		);

		// Ep 4: both lines within 30s, reversed order
		registerVideo(app, "tv:1005", join(dir, "Signal.S01E04.mkv"), [{ season: 1, episode: 4 }]);
		writeFileSync(
			join(dir, "Signal.S01E04.en.srt"),
			makeSrt([
				{ start: "00:12:05,000", end: "00:12:09,000", text: lineB },
				{ start: "00:12:30,000", end: "00:12:34,000", text: lineA },
			]),
		);

		const res = await matchSubtitleLines(app, getTitle(app, "tv:1005")!, { lines: [lineA, lineB], season: 1 });
		assert.equal(res.matches[0]!.episode, 2, "in-order 60s co-occurrence must rank first");
		assert.equal(res.matches[0]!.matchedCount, 2);
		const ep1 = res.matches.find((m) => m.episode === 1)!;
		const ep3 = res.matches.find((m) => m.episode === 3)!;
		const ep4 = res.matches.find((m) => m.episode === 4)!;
		assert.equal(ep1.matchedCount, 1);
		assert.equal(ep3.matchedCount, 1);
		assert.equal(ep4.matchedCount, 2);
		assert.ok(res.matches[0]!.score > ep4.score, "in-order pair should outscore reversed pair");
		assert.ok(res.matches[0]!.score > ep1.score + 0.2, "co-occurrence should decisively beat isolated line");
		assert.ok(res.matches[0]!.score > ep3.score + 0.2, "lines >60s apart should not boost");
	} finally {
		app.close();
	}
});

test("short generic utterances and lyrics are downweighted, and close Top-1/Top-2 margin flags ambiguity", async () => {
	clearSubtitleMatchCache();
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:1006", kind: "tv", tmdb_id: 1006, name: "Echoes", folder_name: "Echoes", year: 2024 });
		const dir = join(library, "Shows", "Echoes (2024)", "Season 01");
		const distinctive = "The silver pendulum stops whenever someone opens the cellar door.";
		const lyric = "♪ The silver pendulum stops whenever someone opens the cellar door ♪";

		registerVideo(app, "tv:1006", join(dir, "Echoes.S01E01.mkv"), [{ season: 1, episode: 1 }]);
		writeFileSync(
			join(dir, "Echoes.S01E01.en.srt"),
			makeSrt([
				{ start: "00:01:00,000", end: "00:01:03,000", text: "Thank you" },
				{ start: "00:02:00,000", end: "00:02:04,000", text: lyric },
				{ start: "00:05:00,000", end: "00:05:05,000", text: distinctive },
			]),
		);

		const title = getTitle(app, "tv:1006")!;
		const genericRes = await matchSubtitleLines(app, title, { lines: ["Thank you"], season: 1 });
		assert.ok(genericRes.matches[0]!.score < 0.45, `generic short utterance should be downweighted, got ${genericRes.matches[0]!.score}`);
		assert.equal(genericRes.ambiguous, true);

		const fullRes = await matchSubtitleLines(app, title, { lines: [distinctive], season: 1 });
		const spoken = fullRes.matches.find((m) => m.timestampS === 300)!;
		const sung = fullRes.matches.find((m) => m.timestampS === 120)!;
		assert.ok(spoken.score > sung.score + 0.3, `spoken (${spoken.score}) should beat lyric (${sung.score})`);
		assert.equal(fullRes.ambiguous, false);

		// Add identical catchphrase in Ep 2 -> ambiguous due to narrow Top-1/Top-2 margin
		registerVideo(app, "tv:1006", join(dir, "Echoes.S01E02.mkv"), [{ season: 1, episode: 2 }]);
		writeFileSync(join(dir, "Echoes.S01E02.en.srt"), makeSrt([{ start: "00:06:00,000", end: "00:06:04,000", text: distinctive }]));

		const dupRes = await matchSubtitleLines(app, title, { lines: [distinctive], season: 1 });
		assert.equal(dupRes.ambiguous, true);
		assert.ok(dupRes.scoreMargin !== undefined && dupRes.scoreMargin < 0.08);
	} finally {
		app.close();
	}
});

test("hard budgets (maxLocalFiles, deadline, maxFileBytes, AbortSignal) set partial/truncated and cue cache invalidates on change", async () => {
	clearSubtitleMatchCache();
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:1007", kind: "tv", tmdb_id: 1007, name: "Marathon", folder_name: "Marathon", year: 2024 });
		const dir = join(library, "Shows", "Marathon (2024)", "Season 01");
		const needle = "We finally reached the lighthouse above the basalt cliffs.";
		for (let e = 1; e <= 5; e++) {
			const name = `Marathon.S01E0${e}`;
			registerVideo(app, "tv:1007", join(dir, `${name}.mkv`), [{ season: 1, episode: e }]);
			writeFileSync(
				join(dir, `${name}.en.srt`),
				makeSrt([{ start: "00:04:00,000", end: "00:04:04,000", text: e === 5 ? needle : `Episode ${e} unrelated ordinary line here.` }]),
			);
		}
		const title = getTitle(app, "tv:1007")!;

		// maxLocalFiles budget
		const capped = await matchSubtitleLines(app, title, { lines: [needle], season: 1, budgets: { maxLocalFiles: 3 } });
		assert.equal(capped.searchedLocalFiles, 3);
		assert.equal(capped.partial, true);
		assert.equal(capped.truncated, true);
		assert.equal(capped.matches.length, 0);

		// deadline budget
		const expired = await matchSubtitleLines(app, title, { lines: [needle], season: 1, budgets: { localDeadlineMs: 0 } });
		assert.equal(expired.partial, true);
		assert.equal(expired.truncated, true);

		// AbortSignal
		const ac = new AbortController();
		ac.abort();
		const aborted = await matchSubtitleLines(app, title, { lines: [needle], season: 1, signal: ac.signal });
		assert.equal(aborted.partial, true);
		assert.equal(aborted.truncated, true);

		// maxFileBytes skip
		const tiny = await matchSubtitleLines(app, title, { lines: [needle], season: 1, budgets: { maxFileBytes: 20 } });
		assert.equal(tiny.partial, true);
		assert.equal(tiny.skippedFiles.filter((f) => f.file.endsWith(".srt") && /limit/i.test(f.reason)).length, 5);

		// Cue cache invalidation when file content/size changes
		const ep1Sub = join(dir, "Marathon.S01E01.en.srt");
		const first = await matchSubtitleLines(app, title, { lines: ["brand new secret phrase appears now"], season: 1 });
		assert.equal(first.matches.length, 0);
		writeFileSync(ep1Sub, makeSrt([{ start: "00:01:00,000", end: "00:01:04,000", text: "A brand new secret phrase appears now in the hall." }]));
		const future = new Date(Date.now() + 5000);
		utimesSync(ep1Sub, future, future);
		const second = await matchSubtitleLines(app, title, { lines: ["brand new secret phrase appears now"], season: 1 });
		assert.equal(second.matches.length, 1);
		assert.equal(second.matches[0]!.episode, 1);
	} finally {
		app.close();
	}
});

function stubProbe(t: TestContext, root: string, source: string): void {
	const path = join(root, "ffprobe-stub");
	const previous = process.env.REELIX_FFPROBE;
	writeFileSync(path, `#!/usr/bin/env node\n${source}\n`, { mode: 0o700 });
	process.env.REELIX_FFPROBE = path;
	t.after(() => {
		if (previous === undefined) delete process.env.REELIX_FFPROBE;
		else process.env.REELIX_FFPROBE = previous;
	});
}

test("failed sidecar reads and probes mark the local result partial and consume the file budget", async (t) => {
	const { app, root, library } = tempApp();
	t.after(() => { app.close(); rmSync(root, { recursive: true, force: true }); });
	stubProbe(t, root, 'console.error("fixture probe failed"); process.exitCode = 1;');
	const id = "tv:1010";
	insertTitle(app, { id, kind: "tv", tmdb_id: 1010, name: "Unreadable" });
	const first = join(library, "Unreadable.S01E01.mkv");
	const second = join(library, "Unreadable.S01E02.mkv");
	registerVideo(app, id, first, [{ season: 1, episode: 1 }]);
	registerVideo(app, id, second, [{ season: 1, episode: 2 }]);
	symlinkSync(join(root, "missing.srt"), join(library, "Unreadable.S01E01.en.srt"));
	const opts = { lines: ["We reached the lighthouse above the basalt cliffs."], season: 1 };
	const title = getTitle(app, id)!;
	const full = await matchSubtitleLines(app, title, opts);
	assert.equal(full.partial, true);
	assert.equal(full.truncated, false);
	assert.equal(full.searchedLocalFiles, 1);
	assert.equal(full.skippedFiles.filter((file) => /probe failed/.test(file.reason)).length, 2);
	assert.ok(full.skippedFiles.some((file) => file.file.endsWith(".srt") && /ENOENT/.test(file.reason)));
	const capped = await matchSubtitleLines(app, title, { ...opts, budgets: { maxLocalFiles: 2 } });
	assert.equal(capped.partial, true);
	assert.equal(capped.truncated, true);
	assert.equal(capped.skippedFiles.length, 2);
});

test("the local deadline limits a running probe and the caller can cancel it", async (t) => {
	const { app, root, library } = tempApp();
	t.after(() => { app.close(); rmSync(root, { recursive: true, force: true }); });
	const marker = join(root, "probing");
	stubProbe(t, root, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started"); setTimeout(() => console.log("{}"), 5_000);`);
	const id = "movie:1011";
	insertTitle(app, { id, kind: "movie", tmdb_id: 1011, name: "Slow probe" });
	registerVideo(app, id, join(library, "Slow probe.mkv"), []);
	const title = getTitle(app, id)!;
	const lines = ["We reached the lighthouse above the basalt cliffs."];
	const start = Date.now();
	const expired = await matchSubtitleLines(app, title, { lines, budgets: { localDeadlineMs: 600 } });
	assert.ok(existsSync(marker), "probe started before the deadline");
	assert.ok(Date.now() - start < 2_000, "probe stops before its normal completion");
	assert.equal(expired.partial, true);
	assert.equal(expired.truncated, true);
	assert.match(expired.skippedFiles[0]!.reason, /ffprobe failed/);

	rmSync(marker);
	const stop = new AbortController();
	const pending = matchSubtitleLines(app, title, { lines, signal: stop.signal });
	try {
		const ready = AbortSignal.timeout(2_000);
		while (!existsSync(marker)) await delay(15, undefined, { signal: ready });
	} finally { stop.abort(); }
	const cancelled = await pending;
	assert.equal(cancelled.partial, true);
	assert.equal(cancelled.truncated, true);
	assert.match(cancelled.skippedFiles[0]!.reason, /aborted/i);
});

test("embedded extraction receives the remaining deadline and caller cancellation", { skip: !findBinary("ffmpeg") || process.platform === "win32" }, async (t) => {
	const { app, root, library } = tempApp();
	t.after(() => { app.close(); rmSync(root, { recursive: true, force: true }); });
	const id = "movie:1012";
	insertTitle(app, { id, kind: "movie", tmdb_id: 1012, name: "Slow extract" });
	const path = join(library, "Slow extract.mkv");
	registerVideo(app, id, path, []);
	rmSync(path);
	execFileSync("mkfifo", [path]);
	const releaseReader = () => {
		try {
			closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
			return true;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENXIO") throw e;
			return false;
		}
	};
	const watchdog = setTimeout(releaseReader, 5000);
	t.after(() => clearTimeout(watchdog));
	const probe = 'console.log(JSON.stringify({ streams: [{ index: 1, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" } }] }));';
	stubProbe(t, root, `setTimeout(() => { ${probe} }, 1400);`);
	const title = getTitle(app, id)!;
	const opts = { lines: ["We reached the lighthouse above the basalt cliffs."], languages: ["en" as const] };
	const start = Date.now();
	const result = await matchSubtitleLines(app, title, {
		...opts, budgets: { localDeadlineMs: 2200 }, signal: AbortSignal.timeout(4100),
	});
	assert.equal(releaseReader(), false, "FFmpeg has exited after the deadline");
	assert.ok(Date.now() - start < 2950, "FFmpeg uses the time left after ffprobe");
	assert.equal(result.partial, true);
	assert.equal(result.truncated, true);
	assert.equal(result.searchedLocalFiles, 1);
	assert.equal(result.skippedFiles[0]!.file, "Slow extract.mkv#1");

	writeFileSync(join(root, "ffprobe-stub"), `#!/usr/bin/env node\n${probe}\n`);
	const cancelled = await matchSubtitleLines(app, title, { ...opts, budgets: { localDeadlineMs: 3000 }, signal: AbortSignal.timeout(750) });
	assert.equal(releaseReader(), false, "FFmpeg has exited after cancellation");
	assert.equal(cancelled.partial, true);
	assert.equal(cancelled.truncated, true);
	assert.equal(cancelled.skippedFiles[0]!.file, "Slow extract.mkv#1");
	assert.match(cancelled.skippedFiles[0]!.reason, /aborted/i);
});

test("online read-only branch: no linkDouban, no videoHash, skips cooldown/verification, enforces cumulative pack cap, cleans temp dirs", async (t) => {
	clearSubtitleMatchCache();
	const w = tempApp();
	const started = await startPlugins([], { app: w.app });
	t.after(async () => {
		await started.close();
		w.app.close();
	});

	insertTitle(w.app, { id: "movie:2001", kind: "movie", tmdb_id: 2001, name: "Harbor", folder_name: "Harbor", year: 2023 });
	const videoPath = join(w.library, "Movies", "Harbor (2023)", "Harbor (2023).mkv");
	registerVideo(w.app, "movie:2001", videoPath, []);
	assert.equal(getTitle(w.app, "movie:2001")!.douban_id, null);

	// Pre-seed cooldown for provider "cooled"
	const futureUntil = new Date(Date.now() + 3600_000).toISOString();
	w.app.db
		.prepare("INSERT INTO provider_outcomes (seam, provider, method, outcome, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)")
		.run("reelix:subtitle.source@1", "cooled", "download", "rate_limited", JSON.stringify({ until: futureUntil }), new Date().toISOString());

	let cooledCalled = false;
	const capturedQueries: SubtitleQuery[] = [];
	const downloadedRefs: string[] = [];

	registerSubProvider(t, w.app, {
		id: "cooled",
		label: "Cooled",
		kinds: ["movie"],
		languages: ["en"],
		async search() {
			cooledCalled = true;
			return [];
		},
		async download() {
			throw new Error("should not download");
		},
	});

	registerSubProvider(t, w.app, {
		id: "verify-search",
		label: "VerifySearch",
		kinds: ["movie"],
		languages: ["en"],
		async search() {
			return { outcome: "needs_verification", url: "https://example.test/verify-search" };
		},
		async download() {
			throw new Error("should not download");
		},
	});

	registerSubProvider(t, w.app, {
		id: "verify-dl",
		label: "VerifyDL",
		kinds: ["movie"],
		languages: ["en"],
		async search(q) {
			capturedQueries.push(q);
			return [{ ref: "v1", name: "Harbor", languages: ["en"], language: "en", formats: ["srt"], downloads: 5000, ids: { douban: "7654321" } }];
		},
		async download(ref) {
			downloadedRefs.push(`verify-dl:${ref}`);
			return { outcome: "needs_verification", url: "https://example.test/verify-dl" };
		},
	});

	const targetLine = "The lighthouse keeper left the brass compass inside the lantern room.";
	const nonMatchZip = makeZip([{ name: "Harbor.en.srt", data: Buffer.from(makeSrt([{ start: "00:01:00,000", end: "00:01:03,000", text: "Nothing matches here today." }])) }]);
	const matchZip = makeZip([{ name: "Harbor.en.srt", data: Buffer.from(makeSrt([{ start: "00:42:15,000", end: "00:42:19,000", text: targetLine }])) }]);

	registerSubProvider(t, w.app, {
		id: "good",
		label: "Good",
		kinds: ["movie"],
		languages: ["en"],
		async search(q) {
			capturedQueries.push(q);
			const hits: SubtitleHit[] = [
				{ ref: "machine", name: "Harbor", languages: ["en"], language: "en", formats: ["srt"], downloads: 999999, machine: true },
				{ ref: "p1", name: "Harbor", languages: ["en"], language: "en", formats: ["srt"], downloads: 500, ids: { douban: "9999999" } },
				{ ref: "p2", name: "Harbor", languages: ["en"], language: "en", formats: ["srt"], downloads: 400 },
				{ ref: "p3", name: "Harbor", languages: ["en"], language: "en", formats: ["srt"], downloads: 300 },
				{ ref: "p4", name: "Harbor", languages: ["en"], language: "en", formats: ["srt"], downloads: 200 },
			];
			return hits;
		},
		async download(ref) {
			downloadedRefs.push(`good:${ref}`);
			return { bytes: ref === "p1" ? nonMatchZip : matchZip, filename: `${ref}.zip` };
		},
	});

	w.app.setConfig("subtitles.languages", ["en"]);
	const title = getTitle(w.app, "movie:2001")!;
	for (const [source, outcome] of [["cooled", "rate_limited"], ["verify-search", "needs_verification"]] as const) {
		w.app.setConfig("subtitles.sources", [source]);
		const search = await searchSubtitleCandidates(w.app, title, { languages: ["en"] });
		assert.deepEqual(search.errors, []);
		const result = await matchSubtitleLines(w.app, title, { lines: [targetLine], allow_online: true, languages: ["en"] });
		assert.equal(result.skippedSources.find((s) => s.source === source)?.outcome?.outcome, outcome);
		assert.equal(result.partial, true, source);
		assert.equal(result.truncated, false, source);
	}
	w.app.setConfig("subtitles.sources", ["cooled", "verify-search", "verify-dl", "good"]);

	const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("reelix-submatch-")));

	// Direct read-only searchSubtitleCandidates checks
	const candRes = await searchSubtitleCandidates(w.app, title, { languages: ["en"] });
	assert.equal(cooledCalled, false, "cooled provider must not be queried");
	assert.equal(candRes.have.length, 0, "searchSubtitleCandidates must not call existingSubtitles when omitted");
	assert.equal(candRes.skipped.find((s) => s.source === "cooled")?.outcome?.outcome, "rate_limited");
	assert.equal(candRes.skipped.find((s) => s.source === "verify-search")?.outcome?.outcome, "needs_verification");
	assert.ok(capturedQueries.every((q) => q.videoHash === undefined && q.text === undefined), "no videoHash or dialogue text sent");
	assert.equal(getTitle(w.app, "movie:2001")!.douban_id, null, "linkDouban must NOT run");

	// Full matchSubtitleLines online read-only branch
	downloadedRefs.length = 0;
	const res = await matchSubtitleLines(w.app, title, {
		lines: [targetLine],
		allow_online: true,
		max_online_packs: 2,
		languages: ["en"],
	});
	assert.equal(res.downloadedPacks, 2, "cumulative online pack cap must be obeyed");
	assert.ok(!downloadedRefs.includes("good:machine"), "machine-translated pack must be skipped");
	assert.ok(!downloadedRefs.includes("good:p3") && !downloadedRefs.includes("good:p4"), "extra packs beyond cap must not be downloaded");
	assert.ok(res.skippedSources.some((s) => s.source === "verify-dl" && s.outcome?.outcome === "needs_verification"));
	assert.equal(res.matches.length, 1);
	assert.equal(res.matches[0]!.source, "online");
	assert.equal(res.matches[0]!.timestampS, 2535);
	assert.match(res.note ?? "", /external subtitle timings/i);
	assert.equal(getTitle(w.app, "movie:2001")!.douban_id, null, "DB must remain untouched after online matching");

	const afterTmp = readdirSync(tmpdir()).filter((n) => n.startsWith("reelix-submatch-")).filter((n) => !beforeTmp.has(n));
	assert.deepEqual(afterTmp, [], "temp directories must be removed in finally");
});

test("online source, fetch, and subtitle parse errors mark the result partial", async (t) => {
	const { app, root } = tempApp();
	let plugins: Awaited<ReturnType<typeof startPlugins>> | undefined;
	t.after(async () => {
		await plugins?.close();
		app.close();
		rmSync(root, { recursive: true, force: true });
	});
	insertTitle(app, { id: "movie:2002", kind: "movie", tmdb_id: 2002, name: "Harbor", year: 2023 });
	const title = getTitle(app, "movie:2002")!;
	const match = () => matchSubtitleLines(app, title, { lines: ["The lighthouse keeper left the brass compass."], allow_online: true, languages: ["en"] });

	await t.test("search throws without a plugin runtime", async () => {
		const result = await match();
		assert.equal(result.partial, true);
		assert.match(result.skippedSources[0]!.reason, /needs a plugin/i);
	});

	plugins = await startPlugins([], { app });
	await t.test("search reports a missing source", async () => {
		app.setConfig("subtitles.sources", ["missing-source"]);
		const result = await match();
		assert.equal(result.partial, true);
		assert.match(result.skippedSources[0]!.reason, /missing-source: no such subtitle source/i);
	});

	for (const failedStep of ["fetch", "parse"] as const) {
		await t.test(`${failedStep} fails for an online candidate`, async (st) => {
			registerSubProvider(st, app, {
				id: "harbor-subs",
				label: "Harbor Subs",
				kinds: ["movie"],
				languages: ["en"],
				async search() {
					return [{ ref: "pack", name: "Harbor", languages: ["en"], language: "en", formats: ["srt"] }];
				},
				async download() {
					return { bytes: Buffer.from(failedStep === "fetch" ? "" : "Invalid subtitle"), filename: "Harbor.srt" };
				},
			});
			app.setConfig("subtitles.sources", ["harbor-subs"]);
			const result = await match();
			assert.equal(result.partial, true);
			assert.equal(result.truncated, false);
			if (failedStep === "fetch") assert.match(result.skippedSources[0]!.reason, /empty file/i);
			else assert.match(result.skippedFiles[0]!.reason, /no timed lines/i);
		});
	}
});

test("online archive safety: nested archive, path traversal, >20 files, and zip bombs are rejected and cleaned up", async (t) => {
	clearSubtitleMatchCache();
	const cases: { name: string; bytes: Buffer; expectPattern: RegExp }[] = [
		{
			name: "nested-zip",
			bytes: makeZip([{ name: "inner.zip", data: makeZip([{ name: "a.srt", data: Buffer.from("x") }]) }]),
			expectPattern: /nested archive/i,
		},
		{
			name: "path-traversal",
			bytes: makeZip([{ name: "../escape.srt", data: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nevil\n") }]),
			expectPattern: /unsafe path/i,
		},
		{
			name: "too-many-files",
			bytes: makeZip(Array.from({ length: 21 }, (_, i) => ({ name: `ep${i + 1}.srt`, data: Buffer.from("x") }))),
			expectPattern: /20/,
		},
		{
			name: "zip-bomb-declared",
			bytes: makeZip([{ name: "huge.srt", data: Buffer.alloc(11 * 1024 * 1024, 0x41) }]),
			expectPattern: /10 MB/i,
		},
		{
			name: "zip-bomb-spoofed-header",
			bytes: makeSpoofedZip({ name: "liar.srt", data: Buffer.alloc(11 * 1024 * 1024, 0x41), spoofedUsize: 100 }),
			expectPattern: /10 MB/i,
		},
	];

	for (const c of cases) {
		const w = tempApp();
		const started = await startPlugins([], { app: w.app });
		try {
			insertTitle(w.app, { id: "movie:3001", kind: "movie", tmdb_id: 3001, name: "Archive Test", folder_name: "Archive Test", year: 2024 });
			registerSubProvider(t, w.app, {
				id: `bad-${c.name}`,
				label: c.name,
				kinds: ["movie"],
				languages: ["en"],
				async search() {
					return [{ ref: "x", name: "Archive Test", languages: ["en"], language: "en", formats: ["srt"] }];
				},
				async download() {
					return { bytes: c.bytes, filename: `${c.name}.zip` };
				},
			});
			w.app.setConfig("subtitles.sources", [`bad-${c.name}`]);
			w.app.setConfig("subtitles.languages", ["en"]);

			const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("reelix-submatch-")));
			const res = await matchSubtitleLines(w.app, getTitle(w.app, "movie:3001")!, {
				lines: ["some distinctive test line"],
				allow_online: true,
				max_online_packs: 1,
				languages: ["en"],
			});
			assert.equal(res.downloadedPacks, 1);
			assert.equal(res.partial, true);
			assert.equal(res.matches.length, 0);
			assert.ok(res.skippedFiles.some((f) => c.expectPattern.test(f.reason)), `${c.name}: expected ${c.expectPattern}, got ${JSON.stringify(res.skippedFiles)}`);
			assert.ok(!existsSync(join(tmpdir(), "escape.srt")), "path traversal must not write outside temp dir");

			const afterTmp = readdirSync(tmpdir()).filter((n) => n.startsWith("reelix-submatch-")).filter((n) => !beforeTmp.has(n));
			assert.deepEqual(afterTmp, [], `${c.name}: temp directory must be removed in finally`);
		} finally {
			await started.close();
			w.app.close();
		}
	}
});

test("subtitle.match_lines operation registration, default allow_online=false, and input validation", async (t) => {
	clearSubtitleMatchCache();
	const w = tempApp();
	const started = await startPlugins([], { app: w.app });
	t.after(async () => {
		await started.close();
		w.app.close();
	});

	const op = w.app.operations.get("subtitle.match_lines");
	assert.ok(op);
	assert.equal(op.effect, "read");
	assert.equal(op.tool, "subtitle_match_lines");

	insertTitle(w.app, { id: "movie:4001", kind: "movie", tmdb_id: 4001, name: "Op Test", folder_name: "Op Test", year: 2024 });
	let onlineSearched = false;
	registerSubProvider(t, w.app, {
		id: "spy",
		label: "Spy",
		kinds: ["movie"],
		languages: ["en"],
		async search() {
			onlineSearched = true;
			return [];
		},
		async download() {
			throw new Error("unexpected");
		},
	});
	w.app.setConfig("subtitles.sources", ["spy"]);
	w.app.setConfig("subtitles.languages", ["en"]);

	const res = await runOperation(
		w.app,
		"subtitle.match_lines",
		{ title_id: "movie:4001", lines: ["Distinctive test dialogue line here"] },
		{ actor: "agent:test" },
	);
	assert.equal(onlineSearched, false, "allow_online must default to false");
	assert.match(res.text, /Op Test \(2024\)/);
	assert.match(res.text, /No matching subtitle lines found/);

	await assert.rejects(
		() => runOperation(w.app, "subtitle.match_lines", { title_id: "movie:4001", lines: [] }, { actor: "agent:test" }),
		(e: unknown) => e instanceof ReelixError && e.code === "invalid_input",
	);
	await assert.rejects(
		() => runOperation(w.app, "subtitle.match_lines", { title_id: "movie:4001", lines: ["hi"], max_online_packs: 5 }, { actor: "agent:test" }),
		(e: unknown) => e instanceof ReelixError && e.code === "invalid_input",
	);
	await assert.rejects(
		() => runOperation(w.app, "subtitle.match_lines", { title_id: "movie:4001", lines: ["x".repeat(201)] }, { actor: "agent:test" }),
		(e: unknown) => e instanceof ReelixError && e.code === "invalid_input",
	);
});
