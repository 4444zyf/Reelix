import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { LANGUAGES, doctor, runOperation } from "@reelix/core";
import { OperationError } from "@reelix/plugin";
import { checkPluginFolder, settingsCopy, startPlugins } from "@reelix/plugin-testing";
import { Value } from "typebox/value";
import { createApproval } from "../../../packages/core/src/approvals.ts";
import { insertTitle, tempApp } from "../../../packages/core/test/helpers.ts";
import { readArtifact, saveChatAttachment } from "../../../packages/server/src/media.ts";
import { readManifest } from "../../../packages/server/src/plugins/manifest.ts";
import { screenDocument } from "../../../packages/server/src/plugins/screen.ts";
import { syncAnimeMappings } from "../src/anime-map.ts";
import { alignCandidateWithReelix, enforceProvenance, fuseCandidates, matchSubtitlesForCandidate } from "../src/grounding.ts";
import { runIdentify } from "../src/identify.ts";
import sceneFinderPlugin from "../src/index.ts";
import { SceneMemoryManager, effectiveBestOf } from "../src/memory.ts";
import { runPrepare } from "../src/prepare.ts";
import { clearAnimeTraceModelCache } from "../src/providers/animetrace.ts";
import { SearchCoordinator } from "../src/search.ts";
import {
	HISTORY_CORRUPT_LOCK,
	computeGroupSha256,
	isHistoryFile,
	recoverStore,
	sha256Hex,
	withStoreLock,
} from "../src/store.ts";
import { makeTestJpeg, startFakeProviders } from "./fake-providers.ts";

const PLUGIN_DIR = join(import.meta.dirname, "..");
const SCENE_JPEG = makeTestJpeg("scene");
const BLACK_JPEG = makeTestJpeg("black");
const OVERSIZED_JPEG = makeTestJpeg("oversized");

async function createWorld(o: {
	settings?: Record<string, unknown>;
	secrets?: Record<string, string>;
	model?: { text: string; model?: string; times?: number }[];
} = {}) {
	clearAnimeTraceModelCache();
	const w = tempApp();
	const fake = await startFakeProviders(SCENE_JPEG);
	const baseSettings = {
		trace_moe_url: fake.urls.traceMoe,
		animetrace_url: fake.urls.animeTrace,
		google_vision_url: fake.urls.googleVision,
		serpapi_url: fake.urls.serpApi,
		saucenao_url: fake.urls.sauceNao,
		find_scene_url: fake.urls.findScene,
		anime_mapping_url: fake.urls.animeMapping,
		...o.settings,
	};
	const t = await startPlugins([PLUGIN_DIR], {
		app: w.app,
		builtIn: [PLUGIN_DIR],
		settings: { "scene-finder": baseSettings },
		secrets: o.secrets ?? {},
		model: o.model ?? [
			{
				text: JSON.stringify({
					mediaType: "anime",
					captureKind: "screenshot",
					aspectHint: "16:9",
					mirrored: false,
					subtitles: [],
					cues: ["sky"],
				}),
			},
		],
	});
	const attScene = saveChatAttachment(w.app, SCENE_JPEG, "thread-1");
	const attBlack = saveChatAttachment(w.app, BLACK_JPEG, "thread-1");
	const attOversized = saveChatAttachment(w.app, OVERSIZED_JPEG, "thread-1");
	return {
		...w,
		t,
		fake,
		attScene,
		attBlack,
		attOversized,
		async close() {
			await t.close();
			w.app.close();
			await fake.close();
		},
	};
}

test("manifest, settings.schema.json, 4 locales and checkPluginFolder pass cleanly", async () => {
	const check = await checkPluginFolder(PLUGIN_DIR);
	assert.deepEqual([check.errors, check.warnings], [[], []]);

	const copy = await settingsCopy(PLUGIN_DIR);
	assert.ok(copy);
	assert.equal(readFileSync(copy.file, "utf8"), copy.expected);

	const flat = (o: Record<string, unknown>, prefix = ""): string[] =>
		Object.entries(o).flatMap(([k, v]) =>
			typeof v === "object" && v !== null ? flat(v as Record<string, unknown>, `${prefix}${k}/`) : [`${prefix}${k}`],
		);
	const enKeys = new Set(flat(JSON.parse(readFileSync(join(PLUGIN_DIR, "locales/en.json"), "utf8"))));
	for (const lang of LANGUAGES) {
		const langKeys = new Set(flat(JSON.parse(readFileSync(join(PLUGIN_DIR, "locales", `${lang}.json`), "utf8"))));
		assert.deepEqual([...langKeys].sort(), [...enKeys].sort(), lang);
	}
});

test("external_search: false guarantees zero outbound requests across model, title.find, search, identify, status, test and doctor", async () => {
	const w = await createWorld({ settings: { external_search: false } });
	try {
		const searchRes = await runOperation(
			w.app,
			"scene-finder.search",
			{ attachmentIds: [w.attScene.attachmentId], mediaType: "anime" },
			{ actor: "owner:web" },
		);
		assert.equal((searchRes.output as { externalSearchDisabled: boolean }).externalSearchDisabled, true);

		const statusRes = await runOperation(w.app, "scene-finder.status", {}, { actor: "owner:web" });
		assert.equal((statusRes.output as { external_search: boolean }).external_search, false);

		const testRes = await runOperation(w.app, "scene-finder.test", { syncMappings: true }, { actor: "owner:web" });
		assert.equal((testRes.output as { outboundRequests: number }).outboundRequests, 0);

		const doc = (await doctor(w.app)).filter((c) => c.name === "scene-finder");
		assert.equal(doc[0]?.state, "passed");

		// Track whether title.find / title.season are called.
		const origTitleFind = w.app.operations.get("title.find")!;
		const origTitleSeason = w.app.operations.get("title.season")!;
		let outboundCoreOps = 0;
		const origRun = origTitleFind.run;
		const origSeasonRun = origTitleSeason.run;
		origTitleFind.run = async (...args) => { outboundCoreOps++; return origRun(...args); };
		origTitleSeason.run = async (...args) => { outboundCoreOps++; return origSeasonRun(...args); };
		try {
			const idOut = (
				await runOperation(
					w.app,
					"scene-finder.identify",
					{ attachmentIds: [w.attScene.attachmentId], skipDiagnosis: false, subtitles: ["Hello world"] },
					{ actor: "owner:web" },
				)
			).output as { visionCalls: number; externalSearchDisabled: boolean; warnings: string[] };
			assert.equal(idOut.externalSearchDisabled, true);
			assert.equal(idOut.visionCalls, 0, "external_search=false must skip ALL model calls");
			assert.ok(idOut.warnings.some((m) => /zero outbound/i.test(m)));
		} finally {
			origTitleFind.run = origRun;
			origTitleSeason.run = origSeasonRun;
		}

		assert.equal(w.t.model.calls.length, 0, "zero model calls must occur when external_search=false");
		assert.equal(outboundCoreOps, 0, "zero title.find/title.season calls must occur when external_search=false");
		assert.equal(w.fake.requests.length, 0, "zero HTTP requests must leave when external_search=false");
	} finally {
		await w.close();
	}
});

test("agent.prompt@1 returns <= 350 chars cue for chat and undefined for job", async () => {
	const w = await createWorld();
	try {
		const chat = await w.t.hook("agent.prompt@1", { session: { kind: "chat" } });
		assert.equal(chat.length, 1);
		assert.ok(chat[0]!.item.text.length <= 350, `cue length was ${chat[0]!.item.text.length}`);

		const job = await w.t.hook("agent.prompt@1", { session: { kind: "job" } });
		assert.equal(job.length, 0);
	} finally {
		await w.close();
	}
});

test("prepare enforces max 3 attempts per runId and returns review frames", async () => {
	const w = await createWorld();
	try {
		const r1 = await runOperation(
			w.app,
			"scene-finder.prepare",
			{ runId: "prep_cap", attachmentIds: [w.attScene.attachmentId], mirrored: true },
			{ actor: "owner:web" },
		);
		assert.equal((r1.output as { frames: string[] }).frames.length, 1);
		await runOperation(w.app, "scene-finder.prepare", { runId: "prep_cap", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });
		await runOperation(w.app, "scene-finder.prepare", { runId: "prep_cap", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.prepare",
					{ runId: "prep_cap", attachmentIds: [w.attScene.attachmentId] },
					{ actor: "owner:web" },
				),
			/3 prepare attempts/,
		);
	} finally {
		await w.close();
	}
});

test("all 6 providers work against fake servers (trace.moe 200/402/expired preview/concurrency=1, AnimeTrace enabled filter, Vision, SerpApi 500KB ladder, SauceNAO, find-scene no retry)", async () => {
	const w = await createWorld({
		settings: {
			enable_saucenao: true,
			enable_google_vision: true,
			enable_serpapi_lens: true,
			enable_find_scene: true,
		},
		secrets: {
			"plugins.scene-finder.saucenao_key": "sn-key",
			"plugins.scene-finder.google_vision_key": "gv-key",
			"plugins.scene-finder.serpapi_key": "sp-key",
			"plugins.scene-finder.find_scene_key": "fs-token",
		},
	});
	try {
		// trace.moe 200 + preview download + AnimeTrace enabled===true filter
		const resAnime = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ attachmentIds: [w.attScene.attachmentId], engines: ["trace_moe", "animetrace"] },
				{ actor: "owner:web" },
			)
		).output as { hits: { engineId: string; episodeRange?: number[]; modelVersion?: string; previewArtifactId?: string }[]; frames: string[] };
		assert.ok(resAnime.hits.some((h) => h.engineId === "trace_moe" && h.episodeRange?.[0] === 1 && h.episodeRange?.[1] === 2));
		assert.equal(resAnime.frames.length, 1);
		assert.ok(resAnime.hits.some((h) => h.engineId === "animetrace" && h.modelVersion === "anime_model_lovelive"));

		// trace.moe concurrency=1 queue check
		w.fake.state.traceMoeDelayMs = 60;
		await Promise.all([
			runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "q1", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"], cutBorders: 2 },
				{ actor: "owner:web" },
			),
			runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "q2", attachmentIds: [w.attScene.attachmentId], engines: ["trace_moe"], cutBorders: 2 },
				{ actor: "owner:web" },
			),
		]);
		w.fake.state.traceMoeDelayMs = 0;
		assert.equal(w.fake.state.traceMoeMaxActive, 1, "trace.moe queue must serialize requests");

		// trace.moe expired preview (410) handled gracefully
		w.fake.state.traceMoePreviewStatus = 410;
		const expRes = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "exp_run", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"], cutBorders: 1 },
				{ actor: "owner:web" },
			)
		).output as { hits: { previewExpired?: boolean }[]; frames: string[] };
		assert.equal(expRes.frames.length, 0);
		assert.equal(expRes.hits[0]?.previewExpired, true);
		w.fake.state.traceMoePreviewStatus = 200;

		// Google Vision + SauceNAO + SerpApi (with oversized >500KB image compressed before upload)
		assert.ok(OVERSIZED_JPEG.length > 500 * 1024, "oversized fixture must exceed 500 KB");
		const liveRes = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{
					runId: "live_run",
					attachmentIds: [w.attOversized.attachmentId],
					engines: ["google_vision", "saucenao", "serpapi_lens"],
				},
				{ actor: "owner:web" },
			)
		).output as { hits: { engineId: string }[] };
		assert.ok(liveRes.hits.some((h) => h.engineId === "google_vision"));
		assert.ok(liveRes.hits.some((h) => h.engineId === "saucenao"));
		assert.ok(liveRes.hits.some((h) => h.engineId === "serpapi_lens"));
		assert.ok(w.fake.state.serpApiUploadBytes <= 500 * 1024, `SerpApi uploaded ${w.fake.state.serpApiUploadBytes} bytes`);

		// find-scene success + no-retry on 500
		const fsOk = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "fs_ok", engines: ["find_scene"], subtitles: ["There is no spoon."] },
				{ actor: "owner:web" },
			)
		).output as { hits: { engineId: string; timestampS?: number }[] };
		assert.equal(fsOk.hits[0]?.timestampS, 1625.5);
		const callsBefore = w.fake.state.findSceneCalls;
		w.fake.state.findSceneStatus = 500;
		const fsFail = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "fs_fail", engines: ["find_scene"], subtitles: ["Unique failing quote"] },
				{ actor: "owner:web" },
			)
		).output as { enginesRun: { status: string }[] };
		assert.equal(fsFail.enginesRun[0]?.status, "unavailable");
		assert.equal(w.fake.state.findSceneCalls - callsBefore, 1, "find-scene must never retry paid calls");

		// trace.moe 402 quota exceeded cooldown
		w.fake.state.traceMoeStatus = 402;
		const q402 = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "q402", attachmentIds: [w.attOversized.attachmentId], engines: ["trace_moe"] },
				{ actor: "owner:web" },
			)
		).output as { enginesRun: { status: string }[] };
		assert.equal(q402.enginesRun[0]?.status, "quota_exceeded");
	} finally {
		await w.close();
	}
});

test("L3 admin enforcement, playbook_apply preview hash binding, and ledger redaction", async () => {
	const w = await createWorld();
	try {
		const prep = (
			await runOperation(
				w.app,
				"scene-finder.prepare",
				{ runId: "ledger_run", attachmentIds: [w.attScene.attachmentId] },
				{ actor: "owner:web" },
			)
		).output as { runId: string };

		await runOperation(
			w.app,
			"scene-finder.memory",
			{
				action: "record",
				runId: prep.runId,
				mediaType: "movie",
				captureKind: "screenshot",
				subtitles: ["SECRET_OCR_LINE_SHOULD_NOT_BE_STORED"],
				notes: "PRIVATE_NOTE_REDACT_ME",
				candidates: [],
			},
			{ actor: "owner:web" },
		);

		const ledgerRow = w.app.db
			.prepare("SELECT input_json, output_json FROM actions WHERE op = 'scene-finder.memory' ORDER BY id DESC LIMIT 1")
			.get() as { input_json: string; output_json: string };
		assert.ok(!ledgerRow.input_json.includes("SECRET_OCR_LINE_SHOULD_NOT_BE_STORED"));
		assert.ok(!ledgerRow.input_json.includes("PRIVATE_NOTE_REDACT_ME"));
		assert.ok(!ledgerRow.output_json.includes("SECRET_OCR_LINE_SHOULD_NOT_BE_STORED"));

		// Propose L3 rule
		const proposed = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{
					action: "propose_rule",
					title: "Check subtitles",
					op: "add",
					ruleText: "Always check local subtitles before online packs.",
					rationale: "Reduces external requests.",
					evidenceIds: [],
				},
				{ actor: "agent:thread-1" },
			)
		).output as { proposal: { id: string; baseVersion: number; proposedContentHash: string } };

		// Agent & plugin MUST NOT run admin L3 ops
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.playbook_approve",
					{ proposalId: proposed.proposal.id },
					{ actor: "agent:thread-1" },
				),
			/owner only/i,
		);
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.playbook_edit",
					{ content: "- [R001] hacked" },
					{ actor: "plugin:other" },
				),
			/plugins can never run it/i,
		);

		// Owner can approve via admin op with hash binding
		const approved = (
			await runOperation(
				w.app,
				"scene-finder.playbook_approve",
				{
					proposalId: proposed.proposal.id,
					baseVersion: proposed.proposal.baseVersion,
					proposedContentHash: proposed.proposal.proposedContentHash,
				},
				{ actor: "owner:web" },
			)
		).output as { version: number };
		assert.equal(approved.version, 1);
	} finally {
		await w.close();
	}
});

test("identify uses <= 2 vision model calls, keeps playbook in user <data>, and skips diagnosis when requested", async () => {
	const w = await createWorld({
		settings: { external_search: true },
		model: [
			{
				text: JSON.stringify({
					mediaType: "anime",
					captureKind: "screenshot",
					aspectHint: "16:9",
					subtitles: [],
				}),
				times: 1,
			},
			{
				text: JSON.stringify({ confirmed: true }),
				times: 1,
			},
		],
	});
	try {
		w.fake.state.traceMoeSimilarity = 0.87; // borderline -> triggers Vision Call #2!
		await runOperation(
			w.app,
			"scene-finder.playbook_edit",
			{ content: "- [R001] PLAYBOOK_DATA_MARKER" },
			{ actor: "owner:web" },
		);

		const res = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "id_run_1", attachmentIds: [w.attScene.attachmentId] },
				{ actor: "owner:web" },
			)
		).output as { visionCalls: number; best?: { title: string; confidence: string } };
		assert.ok(res.visionCalls <= 2);
		assert.equal(res.visionCalls, 2);
		assert.equal(res.best?.title, "Your Name.");
		assert.equal(res.best?.confidence, "confirmed");

		const firstCall = w.t.model.calls[0]!;
		assert.ok(!firstCall.system.includes("PLAYBOOK_DATA_MARKER"), "playbook must NOT be placed in system prompt");
		assert.ok(firstCall.user.includes("PLAYBOOK_DATA_MARKER"), "playbook belongs inside user <data> block");

		// skipDiagnosis + overrideGeometry skips Vision Call #1
		const callsBefore = w.t.model.calls.length;
		w.fake.state.traceMoeSimilarity = 0.96;
		const skipped = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{
					runId: "id_run_skip",
					attachmentIds: [w.attBlack.attachmentId],
					skipDiagnosis: true,
					overrideGeometry: { mirrored: true, aspectHint: "16:9" },
				},
				{ actor: "owner:web" },
			)
		).output as { visionCalls: number };
		assert.equal(skipped.visionCalls, 0);
		assert.equal(w.t.model.calls.length, callsBefore);
	} finally {
		await w.close();
	}
});

test("offline AniList->TMDB mapping sync respects external_search and seam schema rejects extra fields", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		const synced = (
			await runOperation(w.app, "scene-finder.test", { syncMappings: true }, { actor: "owner:web" })
		).output as { animeMappings: { synced: boolean; count: number } };
		assert.equal(synced.animeMappings.synced, true);
		assert.equal(synced.animeMappings.count, 2);

		const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8"));
		const resultSchema = pkg.reelix.owns.seams["scene-finder:provider@1"].methods.search.result;
		assert.equal(
			[...Value.Errors(resultSchema, { status: "ok", candidates: [{ title: "Test", provider: "demo", year: 2024 }] })].length,
			0,
		);
		assert.equal([...Value.Errors(resultSchema, { status: "rate_limited", message: "slow down" })].length, 0);
		assert.ok(
			[...Value.Errors(resultSchema, { status: "ok", candidates: [{ title: "Test", provider: "demo", localPath: "/etc/passwd" }] })].length > 0,
		);
	} finally {
		await w.close();
	}
});

test("standalone screen manifest, CSP compilation, safety checks, size budget, and locale keys", () => {
	const manifest = readManifest(PLUGIN_DIR, new Set(), true);
	assert.deepEqual(manifest.screen, {
		entry: "screen/index.html",
		title: "Scene finder",
		icon: "sparkles",
		kit: 1,
	});
	assert.equal(manifest.screen?.place, undefined);

	const en = JSON.parse(readFileSync(join(PLUGIN_DIR, "locales/en.json"), "utf8")) as {
		screen: Record<string, unknown>;
	};
	const flatten = (o: Record<string, unknown>, prefix = ""): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(o)) {
			const next = prefix ? `${prefix}.${k}` : k;
			if (typeof v === "string") out[next] = v;
			else if (v && typeof v === "object") Object.assign(out, flatten(v as Record<string, unknown>, next));
		}
		return out;
	};
	const screenMessages = flatten(en.screen);
	const html = screenDocument(PLUGIN_DIR, manifest.screen!, "en", { en: screenMessages });
	assert.ok(Buffer.byteLength(html) < 1024 * 1024, `compiled screen exceeded 1 MB: ${Buffer.byteLength(html)}`);

	const rawBytes =
		Buffer.byteLength(readFileSync(join(PLUGIN_DIR, "screen/index.html"))) +
		Buffer.byteLength(readFileSync(join(PLUGIN_DIR, "screen/screen.css"))) +
		Buffer.byteLength(readFileSync(join(PLUGIN_DIR, "screen/screen.js")));
	assert.ok(rawBytes < 64 * 1024, `raw screen assets should stay under 64 KB, got ${rawBytes}`);

	const js = readFileSync(join(PLUGIN_DIR, "screen/screen.js"), "utf8");
	assert.doesNotMatch(js, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
	assert.doesNotMatch(js, /\bplaybook_(?:approve|reject|edit|rollback)\b/);
	assert.doesNotMatch(js, /target\s*[:=]\s*["']_blank["']/);
	assert.doesNotMatch(js, /h\(\s*["']form["']/);
	assert.doesNotMatch(js, /\.length\s*&&/);

	for (const id of [
		"sf-upload-btn",
		"sf-identify-btn",
		"sf-notes",
		"sf-canvas",
		"sf-mirror",
		"sf-rerun-btn",
		"sf-confirm-btn",
		"sf-correct-btn",
		"sf-wrong-btn",
		"sf-chat-btn",
		"sf-title-btn",
		"sf-play-btn",
		"sf-tab-identify",
		"sf-tab-memory",
		"sf-manage-playbook-btn",
		"sf-privacy-banner",
	]) {
		assert.ok(js.includes(`"${id}"`), `missing data-testid ${id}`);
	}

	for (const match of js.matchAll(/\bt\("([a-z0-9_.]+)"/g)) {
		const key = match[1]!;
		assert.ok(Object.hasOwn(screenMessages, key), `missing screen locale key: ${key}`);
	}
});

test("history_get returns originalArtifact, preparedArtifact, previewArtifacts, and originalExpired", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		const identified = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{
					runId: "hg_transformed",
					attachmentIds: [w.attScene.attachmentId],
					skipDiagnosis: true,
					overrideGeometry: { mirrored: true, aspectHint: "16:9" },
				},
				{ actor: "owner:web" },
			)
		).output as { historyId: string };

		const detail = (
			await runOperation(w.app, "scene-finder.history_get", { id: identified.historyId }, { actor: "owner:web" })
		).output as {
			originalExpired: boolean;
			originalArtifact?: { artifactId: string; dataUrl?: string };
			preparedArtifact?: { artifactId: string; dataUrl?: string };
			previewArtifacts: { artifactId: string; dataUrl?: string }[];
			images: { sourceAttachmentId?: string; originalArtifactId?: string }[];
		};

		assert.equal(detail.originalExpired, false);
		assert.equal(detail.images[0]?.sourceAttachmentId, w.attScene.attachmentId);
		assert.ok(detail.originalArtifact?.dataUrl?.startsWith("data:image/"));
		assert.ok(detail.preparedArtifact?.dataUrl?.startsWith("data:image/"));
		assert.notEqual(detail.originalArtifact?.artifactId, detail.preparedArtifact?.artifactId);
		assert.equal(detail.previewArtifacts.length, 1);
		assert.ok(detail.previewArtifacts[0]?.dataUrl?.startsWith("data:image/"));

		// A run recorded without prepare has no originalArtifactId -> originalExpired: true
		await runOperation(
			w.app,
			"scene-finder.search",
			{ runId: "hg_no_prepare", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"] },
			{ actor: "owner:web" },
		);
		const rec = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{
					action: "record",
					runId: "hg_no_prepare",
					mediaType: "anime",
					captureKind: "screenshot",
					candidates: [],
				},
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const expiredDetail = (
			await runOperation(w.app, "scene-finder.history_get", { id: rec.historyId }, { actor: "owner:web" })
		).output as { originalExpired: boolean; artifactExpired: boolean; originalArtifact?: unknown };
		assert.equal(expiredDetail.originalExpired, true);
		assert.equal(expiredDetail.artifactExpired, true);
		assert.equal(expiredDetail.originalArtifact, undefined);
	} finally {
		await w.close();
	}
});

test("real playbook_apply destructive op enforces preview hash binding and rejects drift", async () => {
	const w = await createWorld();
	try {
		const proposed = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{
					action: "propose_rule",
					title: "Preserve subtitles",
					op: "add",
					ruleText: "Keep bottom subtitles intact for trace.moe.",
					rationale: "Protects 8x8 color grid.",
					evidenceIds: [],
				},
				{ actor: "agent:thread-1" },
			)
		).output as { proposal: { id: string; baseVersion: number; proposedContentHash: string } };

		// Unapproved agent call MUST be rejected by core destructive gate.
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.playbook_apply",
					{ proposalId: proposed.proposal.id },
					{ actor: "agent:thread-1" },
				),
			(err: unknown) => (err as { code?: string })?.code === "approval_required",
		);

		const op = w.app.operations.get("scene-finder.playbook_apply")!;
		const preview1 = await op.preview!(
			{ app: w.app, actor: "agent:thread-1", requestId: "prev_1" },
			{ proposalId: proposed.proposal.id },
		);
		createApproval(w.app, {
			operation: "scene-finder.playbook_apply",
			input: { proposalId: proposed.proposal.id },
			target: preview1.target,
			requestedBy: "agent:thread-1",
			approvedBy: "owner:web",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});

		// Drift playbook version after approval -> old approval no longer matches target.
		await runOperation(
			w.app,
			"scene-finder.playbook_edit",
			{ content: "- [R001] Owner edit before apply" },
			{ actor: "owner:web" },
		);
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.playbook_apply",
					{ proposalId: proposed.proposal.id },
					{ actor: "agent:thread-1" },
				),
			(err: unknown) => (err as { code?: string })?.code === "approval_required",
		);

		// Re-preview & approve against drifted version -> succeeds!
		const preview2 = await op.preview!(
			{ app: w.app, actor: "agent:thread-1", requestId: "prev_2" },
			{ proposalId: proposed.proposal.id },
		);
		createApproval(w.app, {
			operation: "scene-finder.playbook_apply",
			input: { proposalId: proposed.proposal.id },
			target: preview2.target,
			requestedBy: "agent:thread-1",
			approvedBy: "owner:web",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		const applied = (
			await runOperation(
				w.app,
				"scene-finder.playbook_apply",
				{ proposalId: proposed.proposal.id },
				{ actor: "agent:thread-1" },
			)
		).output as { version: number };
		assert.equal(applied.version, 2);
	} finally {
		await w.close();
	}
});

test("memory_upsert redacts output ledger and recall toText includes corrections/presets/engineStats", async () => {
	const w = await createWorld();
	try {
		await runOperation(
			w.app,
			"scene-finder.memory_upsert",
			{
				kind: "correction",
				mediaType: "anime",
				confusedFrom: "SECRET_CONFUSED_NAME",
				actualTitle: "SECRET_ACTUAL_NAME",
				reason: "SECRET_REASON_TEXT",
			},
			{ actor: "owner:web" },
		);
		const corrRow = w.app.db
			.prepare("SELECT output_json FROM actions WHERE op = 'scene-finder.memory_upsert' ORDER BY id DESC LIMIT 1")
			.get() as { output_json: string };
		assert.ok(!corrRow.output_json.includes("SECRET_CONFUSED_NAME"));
		assert.ok(!corrRow.output_json.includes("SECRET_ACTUAL_NAME"));
		assert.ok(!corrRow.output_json.includes("SECRET_REASON_TEXT"));
		assert.equal(JSON.parse(corrRow.output_json).kind, "correction");

		await runOperation(
			w.app,
			"scene-finder.memory_upsert",
			{
				kind: "preset",
				preset: { key: "SECRET_PRESET_KEY", label: "SECRET_PRESET_LABEL", captureKind: "photo_of_screen" },
			},
			{ actor: "owner:web" },
		);
		const presetRow = w.app.db
			.prepare("SELECT output_json FROM actions WHERE op = 'scene-finder.memory_upsert' ORDER BY id DESC LIMIT 1")
			.get() as { output_json: string };
		assert.ok(!presetRow.output_json.includes("SECRET_PRESET_KEY"));
		assert.ok(!presetRow.output_json.includes("SECRET_PRESET_LABEL"));
		assert.equal(JSON.parse(presetRow.output_json).kind, "preset");

		const recalled = await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "recall", mediaType: "anime" },
			{ actor: "owner:web" },
		);
		assert.match(recalled.text, /<data name="corrections">/);
		assert.match(recalled.text, /<data name="capture_presets">/);
	} finally {
		await w.close();
	}
});

test("exact reuse skips wrong records, honors correctedTo, and resolves unknown mediaType from diagnosis", async () => {
	const w = await createWorld({
		settings: { external_search: true },
		model: [
			{
				text: JSON.stringify({
					mediaType: "anime",
					captureKind: "photo_of_screen",
					aspectHint: "16:9",
					subtitles: [],
				}),
			},
		],
	});
	try {
		const first = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "reuse_1", attachmentIds: [w.attScene.attachmentId], mediaType: "unknown", captureKind: "unknown" },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; best?: { title: string } };
		assert.equal(first.best?.title, "Your Name.");

		// Verify unknown was resolved from diagnosis.
		const saved = (
			await runOperation(w.app, "scene-finder.history_get", { id: first.historyId }, { actor: "owner:web" })
		).output as { mediaType: string; captureKind: string };
		assert.equal(saved.mediaType, "anime");
		assert.equal(saved.captureKind, "photo_of_screen");

		// Mark corrected -> exact reuse builds best from correctedTo and clears stale timestamp.
		await runOperation(
			w.app,
			"scene-finder.memory",
			{
				action: "feedback",
				historyId: first.historyId,
				feedback: "corrected",
				correctedTo: { title: "Weathering With You" },
			},
			{ actor: "owner:web" },
		);
		const reusedCorr = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "reuse_2", attachmentIds: [w.attScene.attachmentId] },
				{ actor: "owner:web" },
			)
		).output as { reusedHistory?: boolean; best?: { title: string; timestampS?: number; timestampSource?: string } };
		assert.equal(reusedCorr.reusedHistory, true);
		assert.equal(reusedCorr.best?.title, "Weathering With You");
		assert.equal(reusedCorr.best?.timestampS, undefined);
		assert.equal(reusedCorr.best?.timestampSource, undefined);

		// Mark wrong -> must NOT short-circuit reuse.
		await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "feedback", historyId: first.historyId, feedback: "wrong" },
			{ actor: "owner:web" },
		);
		const afterWrong = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "reuse_3", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { reusedHistory?: boolean };
		assert.notEqual(afterWrong.reusedHistory, true);
	} finally {
		await w.close();
	}
});

test("concurrent prepare enforces cap=3 and concurrent identify dedupes per runId", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		const prepResults = await Promise.allSettled(
			Array.from({ length: 5 }, () =>
				runOperation(
					w.app,
					"scene-finder.prepare",
					{ runId: "conc_prep", attachmentIds: [w.attScene.attachmentId] },
					{ actor: "owner:web" },
				),
			),
		);
		assert.equal(prepResults.filter((r) => r.status === "fulfilled").length, 3);
		assert.equal(prepResults.filter((r) => r.status === "rejected").length, 2);

		const [idA, idB] = await Promise.all([
			runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "conc_id", attachmentIds: [w.attBlack.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			),
			runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "conc_id", attachmentIds: [w.attBlack.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			),
		]);
		const outA = idA.output as { historyId: string; repeated?: boolean };
		const outB = idB.output as { historyId: string; repeated?: boolean };
		assert.equal(outA.historyId, outB.historyId);
		assert.equal(outA.repeated || outB.repeated, true);
	} finally {
		await w.close();
	}
});

test("history_delete and cache_clear delete artifacts via ctx.media.deleteArtifacts", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		const idRes = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "del_art_run", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; best?: unknown };
		const detail = (
			await runOperation(w.app, "scene-finder.history_get", { id: idRes.historyId }, { actor: "owner:web" })
		).output as { preparedArtifact?: { artifactId: string } };
		assert.ok(detail.preparedArtifact?.artifactId);

		await runOperation(w.app, "scene-finder.history_delete", { id: idRes.historyId }, { actor: "owner:web" });
		assert.throws(() => readArtifact(w.app, "scene-finder", detail.preparedArtifact!.artifactId, "del_art_run"));

		// cache_clear deletes all remaining artifacts.
		const prep = (
			await runOperation(
				w.app,
				"scene-finder.prepare",
				{ runId: "cc_run", attachmentIds: [w.attBlack.attachmentId] },
				{ actor: "owner:web" },
			)
		).output as { items: { artifactId: string }[] };
		const cleared = (await runOperation(w.app, "scene-finder.cache_clear", {}, { actor: "owner:web" })).output as {
			deletedArtifacts: number;
		};
		assert.ok(cleared.deletedArtifacts >= 1);
		assert.throws(() => readArtifact(w.app, "scene-finder", prep.items[0]!.artifactId, "cc_run"));
	} finally {
		await w.close();
	}
});

test("real plugin-to-core subtitle.match_lines handles local match, merged episodes, and ambiguity", async () => {
	const w = await createWorld({ settings: { external_search: true, online_subtitle_lookup: false } });
	try {
		insertTitle(w.app, { id: "tv:9991", kind: "tv", tmdb_id: 9991, name: "Subtitle Match Show", year: 2024 });
		const showDir = join(w.library, "TV", "Subtitle Match Show");
		mkdirSync(showDir, { recursive: true });
		const videoPath = join(showDir, "Subtitle Match Show S01E01-E02.mkv");
		writeFileSync(videoPath, "");
		const fileRow = w.app.db
			.prepare("INSERT INTO files (title_id, dest, kind, linked, created_at) VALUES (?, ?, 'video', 0, datetime('now'))")
			.run("tv:9991", videoPath);
		w.app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, 1, 1)").run(fileRow.lastInsertRowid);
		w.app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, 1, 2)").run(fileRow.lastInsertRowid);
		writeFileSync(
			join(showDir, "Subtitle Match Show S01E01-E02.en.srt"),
			[
				"1",
				"00:01:02,000 --> 00:01:05,000",
				"The golden clock strikes midnight tonight.",
				"",
				"2",
				"00:05:10,000 --> 00:05:13,000",
				"The golden clock strikes midnight tonight.",
				"",
			].join("\n"),
		);

		const res = await runOperation(
			w.app,
			"subtitle.match_lines",
			{ title_id: "tv:9991", lines: ["The golden clock strikes midnight tonight."] },
			{ actor: "owner:web" },
		);
		const out = res.output as { matches: { episodes: { episode: number }[]; timestampS: number }[]; ambiguous: boolean };
		assert.equal(out.matches.length >= 1, true);
		assert.equal(out.matches[0]!.episodes.length, 2);
		assert.equal(out.ambiguous, true);

		// Drive plugin grounding adapter directly against real core `subtitle.match_lines`.
		const adapterCtx = {
			reelix: {
				run: async (opName: string, input: Record<string, unknown>) =>
					(await runOperation(w.app, opName, input, { actor: "plugin:scene-finder" })).output,
			},
			t: (key: string, vars?: Record<string, unknown>) => `${key}${vars?.error ? `: ${String(vars.error)}` : ""}`,
		} as unknown as Parameters<typeof matchSubtitlesForCandidate>[0];
		const runState = {
			runId: "sub_adapter",
			createdAt: "",
			updatedAt: "",
			prepareCount: 0,
			preparedFrames: [],
			sourceAttachments: [],
			enginesRun: [],
			previewArtifactIds: [],
			onlineSubtitlePacksUsed: 0,
			visionCalls: 0,
			stateRevision: 0,
		};
		const subRes = await matchSubtitlesForCandidate(
			adapterCtx,
			{ title: "Subtitle Match Show", kind: "tv", reelixId: "tv:9991", season: 1, confidence: "likely" },
			["The golden clock strikes midnight tonight."],
			{
				external_search: true,
				enable_trace_moe: true,
				enable_animetrace: true,
				enable_saucenao: false,
				enable_google_vision: false,
				enable_serpapi_lens: false,
				enable_find_scene: false,
				model_preference: "chat",
				online_subtitle_lookup: false,
				online_subtitle_max_packs: 2,
				memory_auto_propose: true,
				evolution_min_repeats: 2,
				history_limit: 50,
				cache_hours: 24,
				trace_moe_url: w.fake.urls.traceMoe,
				trace_moe_media_url: w.fake.urls.traceMoe,
				animetrace_url: w.fake.urls.animeTrace,
				saucenao_url: w.fake.urls.sauceNao,
				google_vision_url: w.fake.urls.googleVision,
				serpapi_url: w.fake.urls.serpApi,
				find_scene_url: w.fake.urls.findScene,
				anime_mapping_url: w.fake.urls.animeMapping,
			},
			runState,
		);
		assert.ok(subRes);
		assert.equal(subRes.ambiguous, true);
		assert.equal(subRes.matches[0]?.source, "local_subtitle");
		assert.deepEqual(subRes.matches[0]?.episodeRange, [1, 2]);
		assert.equal(subRes.matches[0]?.episode, undefined, "merged range must omit single episode");
		assert.equal(subRes.matches[0]?.kind, "tv");
		assert.ok(subRes.warnings.includes("warnings.subtitle_ambiguous"));

		const fused = fuseCandidates([], subRes.matches);
		assert.equal(fused[0]?.reelixId, "tv:9991");
		assert.deepEqual(fused[0]?.episodeRange, [1, 2]);
		assert.equal(fused[0]?.episode, undefined);
		assert.equal(fused[0]?.timestampSource, "local_subtitle");
		assert.equal(fused[0]?.confidence, "likely", "ambiguous match must cap confidence at likely");

		// Cumulative online pack counter + error propagation as localized warning (never swallowed).
		const fakeSubCtx = {
			reelix: {
				run: async () => ({
					title: "Online Show",
					matches: [{ source: "online", file: "s01e01.srt", episodes: [{ season: 1, episode: 1 }], timestampS: 10, score: 0.9 }],
					ambiguous: false,
					partial: true,
					truncated: false,
					skippedFiles: [],
					searchedLocalFiles: 0,
					downloadedPacks: 1,
				}),
			},
			t: (key: string, vars?: Record<string, unknown>) => `${key}${vars?.error ? `: ${String(vars.error)}` : ""}`,
		} as unknown as Parameters<typeof matchSubtitlesForCandidate>[0];
		const settingsOnline = {
			external_search: true,
			enable_trace_moe: true,
			enable_animetrace: true,
			enable_saucenao: false,
			enable_google_vision: false,
			enable_serpapi_lens: false,
			enable_find_scene: false,
			model_preference: "chat" as const,
			online_subtitle_lookup: true,
			online_subtitle_max_packs: 2,
			memory_auto_propose: true,
			evolution_min_repeats: 2,
			history_limit: 50,
			cache_hours: 24,
			trace_moe_url: w.fake.urls.traceMoe,
			trace_moe_media_url: w.fake.urls.traceMoe,
			animetrace_url: w.fake.urls.animeTrace,
			saucenao_url: w.fake.urls.sauceNao,
			google_vision_url: w.fake.urls.googleVision,
			serpapi_url: w.fake.urls.serpApi,
			find_scene_url: w.fake.urls.findScene,
			anime_mapping_url: w.fake.urls.animeMapping,
		};
		const onlineRes = await matchSubtitlesForCandidate(
			fakeSubCtx,
			{ title: "Online Show", kind: "tv", reelixId: "tv:9991", confidence: "likely" },
			["line one"],
			settingsOnline,
			runState,
		);
		assert.equal(runState.onlineSubtitlePacksUsed, 1);
		assert.equal(onlineRes?.matches[0]?.source, "online_subtitle");
		assert.ok(onlineRes?.warnings.includes("warnings.subtitle_partial"));

		const failingCtx = {
			reelix: { run: async () => { throw new Error("boom"); } },
			t: (key: string, vars?: Record<string, unknown>) => `${key}${vars?.error ? `: ${String(vars.error)}` : ""}`,
		} as unknown as Parameters<typeof matchSubtitlesForCandidate>[0];
		const errRes = await matchSubtitlesForCandidate(
			failingCtx,
			{ title: "Online Show", kind: "tv", reelixId: "tv:9991", confidence: "likely" },
			["line one"],
			settingsOnline,
			runState,
		);
		assert.ok(errRes?.warnings.some((m) => m.includes("warnings.subtitle_failed") && m.includes("boom")));
	} finally {
		await w.close();
	}
});

test("AnimeTrace caches by model version, cools down on 429, and preview downloads obey allowed origins", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		// First AnimeTrace call populates cache under enabled model version.
		await runOperation(
			w.app,
			"scene-finder.search",
			{ runId: "at_1", attachmentIds: [w.attScene.attachmentId], engines: ["animetrace"] },
			{ actor: "owner:web" },
		);
		const atSearchCount1 = w.fake.requests.filter((r) => r.url === "/animetrace/v1/search").length;
		const at2 = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "at_2", attachmentIds: [w.attScene.attachmentId], engines: ["animetrace"] },
				{ actor: "owner:web" },
			)
		).output as { enginesRun: { cached: boolean }[] };
		assert.equal(at2.enginesRun[0]?.cached, true);
		assert.equal(w.fake.requests.filter((r) => r.url === "/animetrace/v1/search").length, atSearchCount1);

		// HTTP 429 triggers endpoint-level cooldown so the next uncached call skips the network.
		w.fake.state.animeTraceSearchStatus = 429;
		const at429 = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "at_429", attachmentIds: [w.attBlack.attachmentId], engines: ["animetrace"] },
				{ actor: "owner:web" },
			)
		).output as { enginesRun: { status: string }[] };
		assert.equal(at429.enginesRun[0]?.status, "rate_limited");
		const atSearchCountAfter429 = w.fake.requests.filter((r) => r.url === "/animetrace/v1/search").length;
		const atCooled = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "at_cooled", attachmentIds: [w.attOversized.attachmentId], engines: ["animetrace"] },
				{ actor: "owner:web" },
			)
		).output as { enginesRun: { status: string }[] };
		assert.equal(atCooled.enginesRun[0]?.status, "rate_limited");
		assert.equal(w.fake.requests.filter((r) => r.url === "/animetrace/v1/search").length, atSearchCountAfter429);
		w.fake.state.animeTraceSearchStatus = 200;

		// Separate origin for trace_moe_media_url is refused when it doesn't match configured URLs.
		const origMediaUrl = w.fake.urls.traceMoe;
		const prevReqs = w.fake.requests.length;
		w.app.setConfig("plugins.scene-finder", {
			trace_moe_url: origMediaUrl,
			trace_moe_media_url: "https://media.other.example",
			animetrace_url: w.fake.urls.animeTrace,
			external_search: true,
		});
		// Ensure the preview URL returned by fake trace.moe (on loopback) still works via trace_moe_url origin.
		const okOrigin = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "origin_ok", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"] },
				{ actor: "owner:web" },
			)
		).output as { frames: string[] };
		assert.equal(okOrigin.frames.length, 1);
		assert.ok(w.fake.requests.length > prevReqs);
	} finally {
		await w.close();
	}
});

test("4-language localized output for disabled external_search across en, zh, fr, ru", async () => {
	const expectations: Record<string, RegExp> = {
		en: /disabled|zero outbound/i,
		zh: /外部反搜已关闭/,
		fr: /désactivée|aucune requête/i,
		ru: /выключен|исходящих/i,
	};
	for (const lang of LANGUAGES) {
		const w = await createWorld({ settings: { external_search: false } });
		try {
			w.app.setConfig("language", lang);
			const res = await runOperation(
				w.app,
				"scene-finder.search",
				{ attachmentIds: [w.attScene.attachmentId], mediaType: "anime" },
				{ actor: "owner:web" },
			);
			const out = res.output as { warnings: string[] };
			assert.match(out.warnings[0] ?? "", expectations[lang]!, `locale ${lang} warning`);
			assert.match(res.text, expectations[lang]!, `locale ${lang} toText`);
		} finally {
			await w.close();
		}
	}
});

test("feedback invalidates identifyCompleted on same runId, returns effectiveBest, and wrong deletes correctedTo", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		const first = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "same_fb_run", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; best?: { title: string } };
		assert.equal(first.best?.title, "Your Name.");

		// Mark corrected -> history_get returns effectiveBest, same runId never returns stale cached judgment.
		await runOperation(
			w.app,
			"scene-finder.memory",
			{
				action: "feedback",
				historyId: first.historyId,
				feedback: "corrected",
				correctedTo: { title: "Corrected Anime" },
			},
			{ actor: "owner:web" },
		);
		const getCorr = (
			await runOperation(w.app, "scene-finder.history_get", { id: first.historyId }, { actor: "owner:web" })
		).output as { correctedTo?: { title: string }; effectiveBest?: { title: string } };
		assert.equal(getCorr.correctedTo?.title, "Corrected Anime");
		assert.equal(getCorr.effectiveBest?.title, "Corrected Anime");

		const afterCorr = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "same_fb_run", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { reusedHistory?: boolean; best?: { title: string } };
		assert.equal(afterCorr.reusedHistory, true);
		assert.equal(afterCorr.best?.title, "Corrected Anime");

		// Switch corrected -> wrong: deletes correctedTo, effectiveBest undefined, same runId runs fresh!
		await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "feedback", historyId: first.historyId, feedback: "wrong" },
			{ actor: "owner:web" },
		);
		const getWrong = (
			await runOperation(w.app, "scene-finder.history_get", { id: first.historyId }, { actor: "owner:web" })
		).output as { correctedTo?: unknown; effectiveBest?: unknown };
		assert.equal(getWrong.correctedTo, undefined);
		assert.equal(getWrong.effectiveBest, undefined);

		const afterWrong = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "same_fb_run", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; reusedHistory?: boolean; repeated?: boolean };
		assert.notEqual(afterWrong.reusedHistory, true);
		assert.notEqual(afterWrong.repeated, true);
		assert.notEqual(afterWrong.historyId, first.historyId);
	} finally {
		await w.close();
	}
});

test("concurrent matchSubtitlesForCandidate synchronously reserves packs and refunds unused budget", async () => {
	let requestedSum = 0;
	const calls: number[] = [];
	const mockCtx = {
		reelix: {
			run: async (_op: string, input: Record<string, unknown>) => {
				const max = Number(input.max_online_packs ?? 0);
				calls.push(max);
				requestedSum += max;
				await new Promise((r) => setTimeout(r, 25));
				return {
					title: "Concurrent Show",
					matches: [],
					ambiguous: false,
					partial: false,
					truncated: false,
					skippedFiles: [],
					searchedLocalFiles: 0,
					downloadedPacks: 1,
				};
			},
		},
		t: (key: string) => key,
	} as unknown as Parameters<typeof matchSubtitlesForCandidate>[0];

	const runState = {
		runId: "sub_conc",
		createdAt: "",
		updatedAt: "",
		stateRevision: 0,
		prepareCount: 0,
		preparedFrames: [],
		sourceAttachments: [],
		enginesRun: [],
		previewArtifactIds: [],
		onlineSubtitlePacksUsed: 0,
		visionCalls: 0,
	};
	const settings = {
		external_search: true,
		enable_trace_moe: true,
		enable_animetrace: true,
		enable_saucenao: false,
		enable_google_vision: false,
		enable_serpapi_lens: false,
		enable_find_scene: false,
		model_preference: "chat" as const,
		online_subtitle_lookup: true,
		online_subtitle_max_packs: 2,
		memory_auto_propose: true,
		evolution_min_repeats: 2,
		history_limit: 50,
		cache_hours: 24,
		trace_moe_url: "https://api.trace.moe",
		trace_moe_media_url: "https://media.trace.moe",
		animetrace_url: "https://api.animetrace.com",
		saucenao_url: "https://saucenao.com",
		google_vision_url: "https://vision.googleapis.com",
		serpapi_url: "https://serpapi.com",
		find_scene_url: "https://api.find-scene.com",
		anime_mapping_url: "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json",
	};

	const [a, b] = await Promise.all([
		matchSubtitlesForCandidate(
			mockCtx,
			{ title: "Concurrent Show", kind: "tv", reelixId: "tv:1", confidence: "likely" },
			["line one"],
			settings,
			runState,
		),
		matchSubtitlesForCandidate(
			mockCtx,
			{ title: "Concurrent Show", kind: "tv", reelixId: "tv:1", confidence: "likely" },
			["line two"],
			settings,
			runState,
		),
	]);
	assert.ok(a && b);
	assert.ok(requestedSum <= 2, `concurrent calls requested ${requestedSum} packs (calls=${calls.join(",")})`);
	assert.equal(runState.onlineSubtitlePacksUsed, 1, "unused reserved pack must be refunded in finally");
});

test("exhausted prepareCount rejects identify with prepare_limit and malformed diagnosis JSON does not throw", async () => {
	const w = await createWorld({
		settings: { external_search: true },
		model: [
			{
				text: JSON.stringify({ subtitles: {}, cues: 123, mediaType: 42, guess: "bad" }),
			},
		],
	});
	try {
		// Malformed diagnosis JSON completes cleanly without throwing.
		const ok = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "bad_diag", attachmentIds: [w.attScene.attachmentId] },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; best?: { title: string } };
		assert.ok(ok.historyId);
		assert.equal(ok.best?.title, "Your Name.");

		// Exhaust prepare budget (3 attempts), then identify with attachmentIds must throw prepare_limit.
		await runOperation(w.app, "scene-finder.prepare", { runId: "exh_run", attachmentIds: [w.attBlack.attachmentId] }, { actor: "owner:web" });
		await runOperation(w.app, "scene-finder.prepare", { runId: "exh_run", attachmentIds: [w.attBlack.attachmentId] }, { actor: "owner:web" });
		await runOperation(w.app, "scene-finder.prepare", { runId: "exh_run", attachmentIds: [w.attBlack.attachmentId] }, { actor: "owner:web" });
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.identify",
					{ runId: "exh_run", attachmentIds: [w.attBlack.attachmentId], forceRerun: true, skipDiagnosis: true },
					{ actor: "owner:web" },
				),
			(err: unknown) => (err as { code?: string })?.code === "prepare_limit",
		);
	} finally {
		await w.close();
	}
});

test("evicted orphan run deletes artifacts and direct search records exact searched frames and warnings", async () => {
	const w = await createWorld({ settings: { external_search: true, history_limit: 1 } });
	try {
		const id1 = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "evict_1", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const detail1 = (
			await runOperation(w.app, "scene-finder.history_get", { id: id1.historyId }, { actor: "owner:web" })
		).output as { preparedArtifact?: { artifactId: string } };
		assert.ok(detail1.preparedArtifact?.artifactId);

		// Second identify evicts evict_1 and must delete its artifacts.
		const id2 = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "evict_2", attachmentIds: [w.attBlack.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		assert.ok(id2.historyId);
		assert.throws(() => readArtifact(w.app, "scene-finder", detail1.preparedArtifact!.artifactId, "evict_1"));

		// Direct search after prepare with different attachment records the searched attachment, not stale prepared frame.
		await runOperation(w.app, "scene-finder.prepare", { runId: "direct_search", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });
		await runOperation(
			w.app,
			"scene-finder.search",
			{ runId: "direct_search", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"] },
			{ actor: "owner:web" },
		);
		const rec = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "record", runId: "direct_search", mediaType: "anime", captureKind: "screenshot", candidates: [] },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const got = (
			await runOperation(w.app, "scene-finder.history_get", { id: rec.historyId }, { actor: "owner:web" })
		).output as { images: { sourceAttachmentId?: string }[] };
		assert.equal(got.images[0]?.sourceAttachmentId, w.attBlack.attachmentId);
	} finally {
		await w.close();
	}
});

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 10));
	}
}

test("P1-1: aborted queued forced rerun in runIdentify and aborted queued trace.moe search reject immediately", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		// (a) Aborted queued forced rerun in runIdentify rejects immediately while predecessor is pending.
		w.fake.state.traceMoeDelayMs = 600;
		let id1Done = false;
		const id1 = runOperation(
			w.app,
			"scene-finder.identify",
			{ runId: "abort_id_run", attachmentIds: [w.attScene.attachmentId], engines: ["trace_moe"], skipDiagnosis: true },
			{ actor: "owner:web" },
		).finally(() => {
			id1Done = true;
		});
		await waitUntil(() => w.fake.state.traceMoeActive > 0);

		const acId = new AbortController();
		const id2 = runOperation(
			w.app,
			"scene-finder.identify",
			{ runId: "abort_id_run", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"], forceRerun: true, skipDiagnosis: true },
			{ actor: "owner:web", signal: acId.signal },
		);
		await new Promise((r) => setTimeout(r, 30));
		acId.abort(new DOMException("aborted identify", "AbortError"));
		await assert.rejects(() => id2);
		assert.equal(id1Done, false, "queued forced rerun must reject before predecessor finishes");
		await id1;
		w.fake.state.traceMoeDelayMs = 0;

		// (b) Aborted queued trace.moe search rejects immediately without firing HTTP request and leaves queue healthy.
		const traceCallsBefore = w.fake.requests.filter((r) => r.url.startsWith("/trace/search")).length;
		w.fake.state.traceMoeDelayMs = 600;
		let s1Done = false;
		const s1 = runOperation(
			w.app,
			"scene-finder.search",
			{ runId: "abort_tm_1", attachmentIds: [w.attOversized.attachmentId], engines: ["trace_moe"], cutBorders: 2 },
			{ actor: "owner:web" },
		).finally(() => {
			s1Done = true;
		});
		await waitUntil(() => w.fake.state.traceMoeActive > 0);

		const acTm = new AbortController();
		const s2 = runOperation(
			w.app,
			"scene-finder.search",
			{ runId: "abort_tm_2", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"], cutBorders: 2 },
			{ actor: "owner:web", signal: acTm.signal },
		);
		await new Promise((r) => setTimeout(r, 30));
		acTm.abort(new DOMException("aborted trace.moe", "AbortError"));
		await assert.rejects(() => s2);
		assert.equal(s1Done, false, "queued trace.moe search must reject before predecessor finishes");
		await s1;
		w.fake.state.traceMoeDelayMs = 0;

		const traceCallsAfter = w.fake.requests.filter((r) => r.url.startsWith("/trace/search")).length;
		assert.equal(traceCallsAfter, traceCallsBefore + 1, "aborted queued trace.moe search must not hit network");

		// Subsequent search succeeds (queue release was not stalled).
		const s3 = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "abort_tm_3", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"], cutBorders: 2 },
				{ actor: "owner:web" },
			)
		).output as { enginesRun: { status: string }[] };
		assert.equal(s3.enginesRun[0]?.status, "ok");
	} finally {
		await w.close();
	}
});

test("P1-3: input-bound completion cache, cache_clear invalidation, isolated search thumb, and non-leaking forced rerun", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		// (a) Completed run with prepareCount === 3 + different attachment throws prepare_limit (never returns stale cache).
		const firstPrep = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "p13_prep", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		assert.ok(firstPrep.historyId);
		await runOperation(w.app, "scene-finder.prepare", { runId: "p13_prep", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });
		await runOperation(w.app, "scene-finder.prepare", { runId: "p13_prep", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.identify",
					{ runId: "p13_prep", attachmentIds: [w.attBlack.attachmentId], skipDiagnosis: true },
					{ actor: "owner:web" },
				),
			(err: unknown) => (err as { code?: string })?.code === "prepare_limit",
		);

		// (b) cache_clear invalidates identifyCompleted.
		await runOperation(
			w.app,
			"scene-finder.identify",
			{ runId: "p13_cache", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
			{ actor: "owner:web" },
		);
		const dupBeforeClear = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "p13_cache", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { repeated?: boolean };
		assert.equal(dupBeforeClear.repeated, true);

		await runOperation(w.app, "scene-finder.cache_clear", {}, { actor: "owner:web" });
		const afterClear = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "p13_cache", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { repeated?: boolean };
		assert.notEqual(afterClear.repeated, true, "cache_clear must invalidate identifyCompleted");

		// (c) Preparing image A then directly searching image B records image B with image B's thumbnail.
		await runOperation(w.app, "scene-finder.prepare", { runId: "ref_a", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });
		const recA = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "record", runId: "ref_a", mediaType: "anime", captureKind: "screenshot", candidates: [] },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const thumbA = (
			(await runOperation(w.app, "scene-finder.history_get", { id: recA.historyId }, { actor: "owner:web" })).output as { thumbDataUrl?: string }
		).thumbDataUrl;

		await runOperation(w.app, "scene-finder.prepare", { runId: "ref_b", attachmentIds: [w.attBlack.attachmentId] }, { actor: "owner:web" });
		const recB = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "record", runId: "ref_b", mediaType: "anime", captureKind: "screenshot", candidates: [] },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const thumbB = (
			(await runOperation(w.app, "scene-finder.history_get", { id: recB.historyId }, { actor: "owner:web" })).output as { thumbDataUrl?: string }
		).thumbDataUrl;
		assert.ok(thumbA && thumbB && thumbA !== thumbB);

		await runOperation(w.app, "scene-finder.prepare", { runId: "p13_thumb", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });
		await runOperation(
			w.app,
			"scene-finder.search",
			{ runId: "p13_thumb", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"] },
			{ actor: "owner:web" },
		);
		const recSearchB = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "record", runId: "p13_thumb", mediaType: "anime", captureKind: "screenshot", candidates: [] },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const gotSearchB = (
			await runOperation(w.app, "scene-finder.history_get", { id: recSearchB.historyId }, { actor: "owner:web" })
		).output as { images: { sourceAttachmentId?: string }[]; thumbDataUrl?: string };
		assert.equal(gotSearchB.images[0]?.sourceAttachmentId, w.attBlack.attachmentId);
		assert.equal(gotSearchB.thumbDataUrl, thumbB);
		assert.notEqual(gotSearchB.thumbDataUrl, thumbA);

		// (d) Forced rerun on same runId records ONLY the rerun's enginesRun and previews and does NOT double-count engineStats.
		await runOperation(w.app, "scene-finder.stats_reset", {}, { actor: "owner:web" });
		const firstRun = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "p13_rerun", attachmentIds: [w.attOversized.attachmentId], engines: ["trace_moe"], forceRerun: true, skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const detail1 = (
			await runOperation(w.app, "scene-finder.history_get", { id: firstRun.historyId }, { actor: "owner:web" })
		).output as { enginesRun: { engineId: string }[]; previewArtifactIds: string[] };
		assert.deepEqual(detail1.enginesRun.map((e) => e.engineId), ["trace_moe"]);
		assert.equal(detail1.previewArtifactIds.length, 1);

		const rerun = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "p13_rerun", attachmentIds: [w.attOversized.attachmentId], engines: ["animetrace"], forceRerun: true, skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const detail2 = (
			await runOperation(w.app, "scene-finder.history_get", { id: rerun.historyId }, { actor: "owner:web" })
		).output as { enginesRun: { engineId: string }[]; previewArtifactIds: string[] };
		assert.deepEqual(detail2.enginesRun.map((e) => e.engineId), ["animetrace"]);
		assert.deepEqual(detail2.previewArtifactIds, []);

		const memList = (
			await runOperation(w.app, "scene-finder.memory_list", {}, { actor: "owner:web" })
		).output as { engineStats: { engineId: string; runs: number }[] };
		assert.equal(memList.engineStats.filter((b) => b.engineId === "trace_moe").reduce((s, b) => s + b.runs, 0), 1);
		assert.equal(memList.engineStats.filter((b) => b.engineId === "animetrace").reduce((s, b) => s + b.runs, 0), 1);
	} finally {
		await w.close();
	}
});

test("P1-4: recall/history toText, listHistory, and screen.js reflect effectiveBest and separate rejected matches", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		const idCorr = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "p14_corr", attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		await runOperation(
			w.app,
			"scene-finder.memory",
			{
				action: "feedback",
				historyId: idCorr.historyId,
				feedback: "corrected",
				correctedTo: { title: "Corrected Masterpiece", season: 2, episode: 5 },
			},
			{ actor: "owner:web" },
		);

		const idWrong = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{ runId: "p14_wrong", attachmentIds: [w.attBlack.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "feedback", historyId: idWrong.historyId, feedback: "wrong" },
			{ actor: "owner:web" },
		);

		const recalledCorr = await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "recall", attachmentIds: [w.attScene.attachmentId] },
			{ actor: "owner:web" },
		);
		const corrExactLine = recalledCorr.text.split("\n").find((l) => l.startsWith("Exact matches:")) ?? "";
		assert.match(corrExactLine, /^Exact matches: 1 \(/);
		assert.match(corrExactLine, /Corrected Masterpiece \[corrected\]/);
		assert.doesNotMatch(corrExactLine, /Your Name\./);

		const recalledWrong = await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "recall", attachmentIds: [w.attBlack.attachmentId] },
			{ actor: "owner:web" },
		);
		const wrongLines = recalledWrong.text
			.split("\n")
			.filter((l) => l.startsWith("Exact matches:") || l.startsWith("Rejected prior exact matches") || l.startsWith("Near dHash matches:"))
			.join("\n");
		assert.match(wrongLines, /Exact matches: 0/);
		assert.match(wrongLines, /Rejected prior exact matches \(do NOT reuse\): 1/);
		assert.doesNotMatch(wrongLines, /Your Name\./);

		const listed = await runOperation(w.app, "scene-finder.history", {}, { actor: "owner:web" });
		const items = (listed.output as { items: { id: string; effectiveBest?: { title: string } }[] }).items;
		assert.equal(items.find((i) => i.id === idCorr.historyId)?.effectiveBest?.title, "Corrected Masterpiece");
		assert.equal(items.find((i) => i.id === idWrong.historyId)?.effectiveBest, undefined);
		assert.match(listed.text, /Corrected Masterpiece/);
		assert.match(listed.text, /Unmatched/);
		assert.doesNotMatch(listed.text, /Your Name\./);

		// Execute screen.js in a minimal VM harness to test effectiveBest() and rootView() history card rendering.
		class MockNode {
			tagName: string;
			props: Record<string, unknown> = {};
			children: (MockNode | string)[] = [];
			className = "";
			textContent = "";
			constructor(tagName: string) {
				this.tagName = tagName;
			}
			setAttribute(k: string, v: string) {
				this.props[k] = v;
			}
			addEventListener() {}
			append(...nodes: (MockNode | string)[]) {
				this.children.push(...nodes);
			}
			replaceChildren(...nodes: (MockNode | string)[]) {
				this.children = nodes;
			}
		}
		const enScreen = JSON.parse(readFileSync(join(PLUGIN_DIR, "locales/en.json"), "utf8")).screen as Record<string, unknown>;
		const lookup = (key: string, vars: Record<string, unknown> = {}) => {
			let cur: unknown = enScreen;
			for (const part of key.replace(/^screen\./, "").split(".")) {
				cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
			}
			return typeof cur === "string"
				? cur.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ""))
				: key;
		};
		const pageEl = new MockNode("main");
		const sandbox = {
			Node: MockNode,
			document: {
				getElementById: () => pageEl,
				createElement: (tag: string) => new MockNode(tag),
				createTextNode: (text: string) => text,
				body: new MockNode("body"),
			},
			reelix: {
				path: "",
				t: lookup,
				format: { ago: () => "1m ago", number: (n: number) => String(n), bytes: (n: number) => `${n} B` },
				run: async (op: string) => {
					if (op === "status") return { output: { external_search: true } };
					if (op === "history") {
						return {
							output: {
								total: 2,
								pinnedCount: 0,
								maxPinned: 10,
								items: [
									{
										id: "h_corr",
										mediaType: "anime",
										feedback: "corrected",
										createdAt: "2026-12-22T00:00:00.000Z",
										best: { title: "Stale Raw Title", confidence: "guess", season: 9, episode: 9 },
										correctedTo: { title: "Corrected Fallback", season: 2, episode: 5 },
									},
									{
										id: "h_wrong",
										mediaType: "anime",
										feedback: "wrong",
										createdAt: "2026-12-22T00:00:00.000Z",
										best: { title: "Rejected Stale Title", confidence: "confirmed", season: 3, episode: 4 },
									},
								],
							},
						};
					}
					return { output: {} };
				},
				go: () => {},
				open: () => {},
				setup: () => {},
				actions: () => {},
				onPath: () => {},
				onChanged: () => {},
				onContext: () => {},
				onUploaded: () => {},
			},
		};
		const screenSource = readFileSync(join(PLUGIN_DIR, "screen/screen.js"), "utf8");
		runInNewContext(screenSource, sandbox);
		await new Promise((r) => setTimeout(r, 20));
		const textOf = (n: MockNode | string): string =>
			typeof n === "string" ? n : n.children.map(textOf).join(" ");
		const rendered = textOf(pageEl);
		assert.match(rendered, /Corrected Fallback/);
		assert.match(rendered, /S2E5/);
		assert.match(rendered, /Confirmed/);
		assert.match(rendered, /Unmatched/);
		assert.doesNotMatch(rendered, /Stale Raw Title/);
		assert.doesNotMatch(rendered, /Rejected Stale Title/);
		assert.doesNotMatch(rendered, /S9E9/);
		assert.doesNotMatch(rendered, /S3E4/);
	} finally {
		await w.close();
	}
});

test("P2-2 & P2-4: subtitle_truncated takes precedence over subtitle_partial and zh ops toText is fully localized", async () => {
	const truncCtx = {
		reelix: {
			run: async () => ({
				title: "Show",
				matches: [],
				ambiguous: false,
				partial: true,
				truncated: true,
				skippedFiles: [],
				searchedLocalFiles: 1,
				downloadedPacks: 0,
			}),
		},
		t: (key: string) => key,
	} as unknown as Parameters<typeof matchSubtitlesForCandidate>[0];
	const runState = {
		runId: "trunc_run",
		createdAt: "",
		updatedAt: "",
		stateRevision: 0,
		prepareCount: 0,
		preparedFrames: [],
		sourceAttachments: [],
		enginesRun: [],
		previewArtifactIds: [],
		onlineSubtitlePacksUsed: 0,
		visionCalls: 0,
	};
	const truncRes = await matchSubtitlesForCandidate(
		truncCtx,
		{ title: "Show", kind: "tv", reelixId: "tv:1", confidence: "likely" },
		["hello world"],
		{
			external_search: true,
			enable_trace_moe: true,
			enable_animetrace: true,
			enable_saucenao: false,
			enable_google_vision: false,
			enable_serpapi_lens: false,
			enable_find_scene: false,
			model_preference: "chat",
			online_subtitle_lookup: false,
			online_subtitle_max_packs: 2,
			memory_auto_propose: true,
			evolution_min_repeats: 2,
			history_limit: 50,
			cache_hours: 24,
			trace_moe_url: "https://api.trace.moe",
			trace_moe_media_url: "https://media.trace.moe",
			animetrace_url: "https://api.animetrace.com",
			saucenao_url: "https://saucenao.com",
			google_vision_url: "https://vision.googleapis.com",
			serpapi_url: "https://serpapi.com",
			find_scene_url: "https://api.find-scene.com",
			anime_mapping_url: "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json",
		},
		runState,
	);
	assert.ok(truncRes?.warnings.includes("warnings.subtitle_truncated"));
	assert.ok(!truncRes?.warnings.includes("warnings.subtitle_partial"));

	const w = await createWorld({ settings: { external_search: false } });
	try {
		w.app.setConfig("language", "zh");
		const prep = await runOperation(w.app, "scene-finder.prepare", { runId: "zh_ops", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });
		assert.match(prep.text, /预处理 1 帧/);
		assert.doesNotMatch(prep.text, /\bops\./);

		const rec = await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "record", runId: "zh_ops", mediaType: "anime", captureKind: "screenshot", candidates: [] },
			{ actor: "owner:web" },
		);
		const recId = (rec.output as { historyId: string }).historyId;
		assert.match(rec.text, /已记录/);
		assert.doesNotMatch(rec.text, /\bops\./);

		const fb = await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "feedback", historyId: recId, feedback: "wrong" },
			{ actor: "owner:web" },
		);
		assert.match(fb.text, /反馈已保存/);
		assert.doesNotMatch(fb.text, /\bops\./);

		const prop = await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "propose_rule", title: "规则", op: "add", ruleText: "保留字幕", rationale: "提高准确率" },
			{ actor: "agent:thread-1" },
		);
		assert.match(prop.text, /已提交策略提案/);
		assert.doesNotMatch(prop.text, /\bops\./);

		const hist = await runOperation(w.app, "scene-finder.history", {}, { actor: "owner:web" });
		assert.match(hist.text, /共 1 条记录/);
		assert.doesNotMatch(hist.text, /\bops\./);

		const histGet = await runOperation(w.app, "scene-finder.history_get", { id: recId }, { actor: "owner:web" });
		assert.match(histGet.text, /未匹配/);
		assert.doesNotMatch(histGet.text, /\bops\./);

		const memList = await runOperation(w.app, "scene-finder.memory_list", {}, { actor: "owner:web" });
		assert.match(memList.text, /条纠错/);
		assert.doesNotMatch(memList.text, /\bops\./);

		const recalledZh = await runOperation(
			w.app,
			"scene-finder.memory",
			{ action: "recall", attachmentIds: [w.attScene.attachmentId] },
			{ actor: "owner:web" },
		);
		assert.match(recalledZh.text, /演进策略 v/);
		assert.match(recalledZh.text, /已拒绝的历史精确匹配/);
		assert.doesNotMatch(recalledZh.text, /\bops\./);

		const status = await runOperation(w.app, "scene-finder.status", {}, { actor: "owner:web" });
		assert.match(status.text, /离线番剧映射/);
		assert.match(status.text, /演进策略/);
		assert.doesNotMatch(status.text, /\bops\./);
	} finally {
		await w.close();
	}
});

test("Batch 2 P1-A: tool schemas reject empty best.title, negative ids/season/episode, and corrected without correctedTo", async () => {
	const w = await createWorld({ settings: { external_search: false } });
	try {
		await runOperation(w.app, "scene-finder.prepare", { runId: "schema_run", attachmentIds: [w.attScene.attachmentId] }, { actor: "owner:web" });

		await assert.rejects(() =>
			runOperation(
				w.app,
				"scene-finder.memory",
				{
					action: "record",
					runId: "schema_run",
					mediaType: "anime",
					captureKind: "screenshot",
					best: { title: "", kind: "anime", confidence: "confirmed" },
				},
				{ actor: "owner:web" },
			),
		);
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.memory",
					{
						action: "record",
						runId: "schema_run",
						mediaType: "anime",
						captureKind: "screenshot",
						best: { title: "   ", kind: "anime", confidence: "confirmed" },
					},
					{ actor: "owner:web" },
				),
			/must not be empty/i,
		);
		for (const badBest of [
			{ title: "Bad", kind: "anime", anilistId: -1, confidence: "confirmed" },
			{ title: "Bad", kind: "anime", season: -1, confidence: "confirmed" },
			{ title: "Bad", kind: "anime", episode: -1, confidence: "confirmed" },
		]) {
			await assert.rejects(() =>
				runOperation(
					w.app,
					"scene-finder.memory",
					{
						action: "record",
						runId: "schema_run",
						mediaType: "anime",
						captureKind: "screenshot",
						best: badBest,
					},
					{ actor: "owner:web" },
				),
			);
		}

		const valid = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "record", runId: "schema_run", mediaType: "anime", captureKind: "screenshot", candidates: [] },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };

		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.memory",
					{ action: "feedback", historyId: valid.historyId, feedback: "corrected" },
					{ actor: "owner:web" },
				),
			/correctedTo\.title/i,
		);
		await assert.rejects(() =>
			runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "feedback", historyId: valid.historyId, feedback: "corrected", correctedTo: { title: "Fixed", season: -1 } },
				{ actor: "owner:web" },
			),
		);
		await assert.rejects(() =>
			runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "feedback", historyId: valid.historyId, feedback: "corrected", correctedTo: { title: "Fixed", episode: -1 } },
				{ actor: "owner:web" },
			),
		);
		await assert.rejects(() =>
			runOperation(
				w.app,
				"scene-finder.memory_upsert",
				{ kind: "correction", mediaType: "anime", confusedFrom: "A", actualTitle: "B", season: -1 },
				{ actor: "owner:web" },
			),
		);
		await assert.rejects(() =>
			runOperation(
				w.app,
				"scene-finder.memory_upsert",
				{ kind: "correction", mediaType: "anime", confusedFrom: "A", actualTitle: "B", episode: -1 },
				{ actor: "owner:web" },
			),
		);
	} finally {
		await w.close();
	}
});

test("Batch 2 P1-B: non-forced identify with same runId and different attachments records distinct historyIds for both history_limit=10 and 0", async () => {
	for (const historyLimit of [10, 0]) {
		const w = await createWorld({ settings: { external_search: true, history_limit: historyLimit } });
		try {
			const runId = `dedup_lim_${historyLimit}`;
			const first = (
				await runOperation(
					w.app,
					"scene-finder.identify",
					{ runId, attachmentIds: [w.attScene.attachmentId], skipDiagnosis: true },
					{ actor: "owner:web" },
				)
			).output as { historyId: string };
			const second = (
				await runOperation(
					w.app,
					"scene-finder.identify",
					{ runId, attachmentIds: [w.attBlack.attachmentId], skipDiagnosis: true },
					{ actor: "owner:web" },
				)
			).output as { historyId: string; repeated?: boolean; best?: Record<string, unknown> };
			assert.notEqual(second.historyId, first.historyId, `history_limit=${historyLimit} must mint a fresh historyId for B`);
			assert.notEqual(second.repeated, true);

			const gotA = (
				await runOperation(w.app, "scene-finder.history_get", { id: first.historyId }, { actor: "owner:web" })
			).output as { images: { sourceAttachmentId?: string }[] };
			const gotB = (
				await runOperation(w.app, "scene-finder.history_get", { id: second.historyId }, { actor: "owner:web" })
			).output as { images: { sourceAttachmentId?: string }[] };
			assert.equal(gotA.images[0]?.sourceAttachmentId, w.attScene.attachmentId);
			assert.equal(gotB.images[0]?.sourceAttachmentId, w.attBlack.attachmentId);

			// Repeating B (via identify and direct memory record) is idempotent.
			const repeatId = (
				await runOperation(
					w.app,
					"scene-finder.identify",
					{ runId, attachmentIds: [w.attBlack.attachmentId], skipDiagnosis: true },
					{ actor: "owner:web" },
				)
			).output as { historyId: string; repeated?: boolean };
			assert.equal(repeatId.historyId, second.historyId);
			assert.equal(repeatId.repeated, true);

			const repeatRec = (
				await runOperation(
					w.app,
					"scene-finder.memory",
					{ action: "record", runId, mediaType: "anime", captureKind: "screenshot", best: second.best, candidates: [] },
					{ actor: "owner:web" },
				)
			).output as { historyId: string; repeated: boolean };
			assert.equal(repeatRec.historyId, second.historyId);
			assert.equal(repeatRec.repeated, true);
		} finally {
			await w.close();
		}
	}
});

test("Batch 2 P1-C: aborting explicit search on B during makeThumb leaves prepared A untouched and avoids mixed frame/thumb", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-p1c-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x01]);
		const bytesB = new Uint8Array([0xff, 0xd8, 0xff, 0x02]);
		const thumbA = new Uint8Array([0xff, 0xd8, 0xff, 0xaa, 0xd9]);
		const shaA = sha256Hex(bytesA);
		const shaB = sha256Hex(bytesB);
		const ac = new AbortController();
		let abortOnThumb = false;

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async ({ attachmentId }: { attachmentId?: string }) => ({
					sha256: attachmentId === "att_b" ? shaB : shaA,
					dhash: attachmentId === "att_b" ? "2222222222222222" : "1111111111111111",
					lowEntropy: false,
				}),
				transformImage: async ({ attachmentId }: { attachmentId?: string }) => ({
					artifactId: attachmentId === "att_b" ? "art_b" : "art_a",
					path: `/tmp/${attachmentId}.jpg`,
					reviewPath: `/tmp/${attachmentId}.jpg`,
					width: 640,
					height: 360,
					applied: ["upright"],
				}),
				readAttachment: async (id: string) => ({
					bytes: id === "att_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
					sha256: id === "att_b" ? shaB : shaA,
				}),
				saveArtifact: async () => ({ artifactId: "art_b_raw", reviewPath: "/tmp/art_b_raw.jpg" }),
				makeThumb: async () => {
					if (abortOnThumb) {
						ac.abort(new DOMException("aborted during makeThumb", "AbortError"));
						throw new DOMException("aborted during makeThumb", "AbortError");
					}
					return { bytes: thumbA, mimeType: "image/jpeg" };
				},
			},
		} as unknown as Parameters<typeof runPrepare>[0];

		await runPrepare(mockCtx, mem, { runId: "p1c_run", attachmentIds: ["att_a"] });
		abortOnThumb = true;

		await assert.rejects(() =>
			coordinator.search(
				mockCtx,
				mem,
				{
					external_search: false,
					enable_trace_moe: true,
					enable_animetrace: true,
					enable_saucenao: false,
					enable_google_vision: false,
					enable_serpapi_lens: false,
					enable_find_scene: false,
					model_preference: "chat",
					online_subtitle_lookup: false,
					online_subtitle_max_packs: 2,
					memory_auto_propose: true,
					evolution_min_repeats: 2,
					history_limit: 10,
					cache_hours: 24,
					trace_moe_url: "https://api.trace.moe",
					trace_moe_media_url: "https://media.trace.moe",
					animetrace_url: "https://api.animetrace.com",
					saucenao_url: "https://saucenao.com",
					google_vision_url: "https://vision.googleapis.com",
					serpapi_url: "https://serpapi.com",
					find_scene_url: "https://api.find-scene.com",
					anime_mapping_url: "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json",
				},
				{},
				{ runId: "p1c_run", attachmentIds: ["att_b"] },
				ac.signal,
			),
		);

		const run = mem.getRun("p1c_run")!;
		assert.equal(run.lastSearchedFrames, undefined);
		assert.equal(run.lastSearchedThumbBytes, undefined);
		assert.deepEqual(run.sourceAttachments.map((a) => a.attachmentId), ["att_a"]);
		assert.deepEqual(run.thumbBytes, thumbA);

		const recorded = await mem.recordHistory(
			{ runId: "p1c_run", mediaType: "anime", captureKind: "screenshot", candidates: [] },
			{ historyLimit: 10 },
		);
		assert.equal(recorded.record.images[0]?.sourceAttachmentId, "att_a");
		assert.equal(recorded.record.images[0]?.originalSha256, shaA);
		const stored = mem.getHistory(recorded.historyId)!;
		assert.equal(stored.thumbDataUrl, `data:image/jpeg;base64,${Buffer.from(thumbA).toString("base64")}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Batch 2 P1-D: aborting active trace.moe HTTP request mid-flight rejects and leaves run untouched", async () => {
	const w = await createWorld({ settings: { external_search: true } });
	try {
		await runOperation(
			w.app,
			"scene-finder.prepare",
			{ runId: "p1d_run", attachmentIds: [w.attScene.attachmentId] },
			{ actor: "owner:web" },
		);

		w.fake.state.traceMoeDelayMs = 600;
		const ac = new AbortController();
		const pending = runOperation(
			w.app,
			"scene-finder.search",
			{ runId: "p1d_run", attachmentIds: [w.attBlack.attachmentId], engines: ["trace_moe"] },
			{ actor: "owner:web", signal: ac.signal },
		);
		await waitUntil(() => w.fake.state.traceMoeActive > 0);
		ac.abort(new DOMException("aborted trace.moe mid-flight", "AbortError"));

		await assert.rejects(() => pending, (err: unknown) => {
			const msg = err instanceof Error ? err.message : String(err);
			const name = err instanceof Error ? err.name : "";
			return name === "AbortError" || name === "TimeoutError" || /abort|timeout/i.test(msg);
		});
		w.fake.state.traceMoeDelayMs = 0;

		const rec = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "record", runId: "p1d_run", mediaType: "anime", captureKind: "screenshot", candidates: [] },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const got = (
			await runOperation(w.app, "scene-finder.history_get", { id: rec.historyId }, { actor: "owner:web" })
		).output as { images: { sourceAttachmentId?: string }[]; enginesRun: unknown[] };
		assert.equal(got.images[0]?.sourceAttachmentId, w.attScene.attachmentId);
		assert.deepEqual(got.enginesRun, []);
	} finally {
		await w.close();
	}
});

test("Review #5 Batch 2 P1-1: feedback-aware & judgment-consistent deduplication across single runId and history_limit=0", async () => {
	// (a) One runId: Identify A -> mark A wrong -> Identify B -> Identify A again with new provider judgment.
	let servedTitle = "Title Alpha";
	const stub = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			if (req.url?.startsWith("/search")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						result: [
							{
								anilist: { id: servedTitle === "Title Alpha" ? 1001 : 1002, title: { english: servedTitle } },
								episode: servedTitle === "Title Alpha" ? 1 : 2,
								from: servedTitle === "Title Alpha" ? 10 : 20,
								similarity: 0.96,
							},
						],
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end("not found");
		});
	});
	await new Promise<void>((resolveListen) => stub.listen(0, "127.0.0.1", resolveListen));
	const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
	const wA = await createWorld({
		settings: { external_search: true, cache_hours: 0, enable_animetrace: false, trace_moe_url: stubUrl },
	});
	try {
		const runId = "p11_one_run";
		const idA1 = (
			await runOperation(
				wA.app,
				"scene-finder.identify",
				{ runId, attachmentIds: [wA.attScene.attachmentId], engines: ["trace_moe"], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; best?: { title: string } };
		assert.equal(idA1.best?.title, "Title Alpha");

		await runOperation(
			wA.app,
			"scene-finder.memory",
			{ action: "feedback", historyId: idA1.historyId, feedback: "wrong" },
			{ actor: "owner:web" },
		);

		const idB = (
			await runOperation(
				wA.app,
				"scene-finder.identify",
				{ runId, attachmentIds: [wA.attBlack.attachmentId], engines: ["trace_moe"], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		assert.notEqual(idB.historyId, idA1.historyId);

		servedTitle = "Title Beta";
		const idA2 = (
			await runOperation(
				wA.app,
				"scene-finder.identify",
				{ runId, attachmentIds: [wA.attScene.attachmentId], engines: ["trace_moe"], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; best?: { title: string } };
		assert.notEqual(idA2.historyId, idA1.historyId);
		assert.notEqual(idA2.historyId, idB.historyId);
		assert.equal(idA2.best?.title, "Title Beta");

		const storedA2 = (
			await runOperation(wA.app, "scene-finder.history_get", { id: idA2.historyId }, { actor: "owner:web" })
		).output as { feedback: string; best?: { title: string } };
		assert.equal(storedA2.feedback, "pending");
		assert.equal(storedA2.best?.title, "Title Beta");

		const storedA1 = (
			await runOperation(wA.app, "scene-finder.history_get", { id: idA1.historyId }, { actor: "owner:web" })
		).output as { feedback: string; best?: { title: string } };
		assert.equal(storedA1.feedback, "wrong");
		assert.equal(storedA1.best?.title, "Title Alpha");
	} finally {
		await wA.close();
		await new Promise<void>((resolveClose) => stub.close(() => resolveClose()));
	}

	// (b) history_limit: 0: Identify A -> correct A to "New" and confirm -> Identify A again.
	const wEph = await createWorld({ settings: { external_search: true, history_limit: 0 } });
	try {
		const runId = "p11_eph_corr";
		const first = (
			await runOperation(
				wEph.app,
				"scene-finder.identify",
				{ runId, attachmentIds: [wEph.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; best?: { title: string } };
		assert.equal(first.best?.title, "Your Name.");

		await runOperation(
			wEph.app,
			"scene-finder.memory",
			{ action: "feedback", historyId: first.historyId, feedback: "corrected", correctedTo: { title: "New" } },
			{ actor: "owner:web" },
		);
		await runOperation(
			wEph.app,
			"scene-finder.memory",
			{ action: "feedback", historyId: first.historyId, feedback: "confirmed" },
			{ actor: "owner:web" },
		);

		const again = (
			await runOperation(
				wEph.app,
				"scene-finder.identify",
				{ runId, attachmentIds: [wEph.attScene.attachmentId], skipDiagnosis: true },
				{ actor: "owner:web" },
			)
		).output as { historyId: string; best?: { title: string } };
		assert.notEqual(again.historyId, first.historyId);

		const gotAgain = (
			await runOperation(wEph.app, "scene-finder.history_get", { id: again.historyId }, { actor: "owner:web" })
		).output as { feedback: string; effectiveBest?: { title: string } };
		assert.equal(gotAgain.feedback, "pending");
		assert.equal(again.best?.title, gotAgain.effectiveBest?.title);

		const gotFirst = (
			await runOperation(wEph.app, "scene-finder.history_get", { id: first.historyId }, { actor: "owner:web" })
		).output as { feedback: string; effectiveBest?: { title: string } };
		assert.equal(gotFirst.feedback, "corrected");
		assert.equal(gotFirst.effectiveBest?.title, "New");
	} finally {
		await wEph.close();
	}
});

test("Review #5 Batch 2 P1-2: implicit search snapshots prepared frames and thumbnail before first await", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-p12-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x11]);
		const bytesB = new Uint8Array([0xff, 0xd8, 0xff, 0x22]);
		const thumbA = new Uint8Array([0xff, 0xd8, 0xff, 0xaa, 0xd9]);
		const thumbB = new Uint8Array([0xff, 0xd8, 0xff, 0xbb, 0xd9]);
		const shaA = sha256Hex(bytesA);
		const shaB = sha256Hex(bytesB);

		let enteredFetch!: () => void;
		const inFetch = new Promise<void>((resolve) => {
			enteredFetch = resolve;
		});
		let releaseFetch!: () => void;
		const fetchGate = new Promise<void>((resolve) => {
			releaseFetch = resolve;
		});

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async ({ attachmentId, artifactId }: { attachmentId?: string; artifactId?: string }) => {
					const isB = attachmentId === "att_b" || artifactId === "art_b";
					return {
						sha256: isB ? shaB : shaA,
						dhash: isB ? "2222222222222222" : "1111111111111111",
						lowEntropy: false,
					};
				},
				transformImage: async ({ attachmentId }: { attachmentId?: string }) => {
					const isB = attachmentId === "att_b";
					return {
						artifactId: isB ? "art_b" : "art_a",
						path: `/tmp/${isB ? "b" : "a"}.jpg`,
						reviewPath: `/tmp/${isB ? "b" : "a"}.jpg`,
						width: isB ? 800 : 640,
						height: isB ? 450 : 360,
						applied: ["upright"],
					};
				},
				readArtifact: async ({ artifactId }: { artifactId: string }) => ({
					bytes: artifactId === "art_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
				}),
				makeThumb: async ({ artifactId }: { artifactId?: string }) => ({
					bytes: artifactId === "art_b" ? thumbB : thumbA,
					mimeType: "image/jpeg",
				}),
			},
			http: {
				fetch: async () => {
					enteredFetch();
					await fetchGate;
					return {
						ok: true,
						status: 200,
						headers: {},
						bytes: Buffer.from(
							JSON.stringify({
								result: [{ anilist: { id: 1, title: { english: "Show A" } }, episode: 1, from: 10, similarity: 0.95 }],
							}),
						),
					};
				},
			},
		} as unknown as Parameters<typeof runPrepare>[0];

		const settings = {
			external_search: true,
			enable_trace_moe: true,
			enable_animetrace: false,
			enable_saucenao: false,
			enable_google_vision: false,
			enable_serpapi_lens: false,
			enable_find_scene: false,
			model_preference: "chat" as const,
			online_subtitle_lookup: false,
			online_subtitle_max_packs: 2,
			memory_auto_propose: true,
			evolution_min_repeats: 2,
			history_limit: 10,
			cache_hours: 0,
			trace_moe_url: "https://api.trace.moe",
			trace_moe_media_url: "https://media.trace.moe",
			animetrace_url: "https://api.animetrace.com",
			saucenao_url: "https://saucenao.com",
			google_vision_url: "https://vision.googleapis.com",
			serpapi_url: "https://serpapi.com",
			find_scene_url: "https://api.find-scene.com",
			anime_mapping_url: "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json",
		};

		await runPrepare(mockCtx, mem, { runId: "p12_race", attachmentIds: ["att_a"] });
		const searchPromise = coordinator.search(mockCtx, mem, settings, {}, { runId: "p12_race", engines: ["trace_moe"] });
		await inFetch;
		await runPrepare(mockCtx, mem, { runId: "p12_race", attachmentIds: ["att_b"] });
		releaseFetch();
		await searchPromise;

		const recorded = await mem.recordHistory(
			{
				runId: "p12_race",
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Show A", kind: "anime", confidence: "confirmed", evidence: ["trace_moe (95%)"] },
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.equal(recorded.record.images[0]?.sourceAttachmentId, "att_a");
		assert.equal(recorded.record.images[0]?.artifactId, "art_a");
		assert.equal(recorded.record.images[0]?.originalSha256, shaA);
		assert.deepEqual(recorded.record.enginesRun.map((e) => e.engineId), ["trace_moe"]);
		const stored = mem.getHistory(recorded.historyId)!;
		assert.equal(stored.thumbDataUrl, `data:image/jpeg;base64,${Buffer.from(thumbA).toString("base64")}`);
		assert.notEqual(stored.thumbDataUrl, `data:image/jpeg;base64,${Buffer.from(thumbB).toString("base64")}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #5 Batch 2 P1-3: abort during makeThumb preserves enginesRun and abort during exact-history read.title rejects", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-p13-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x33]);
		const shaA = sha256Hex(bytesA);
		const thumbA = new Uint8Array([0xff, 0xd8, 0xff, 0xcc, 0xd9]);
		const settings = {
			external_search: true,
			enable_trace_moe: true,
			enable_animetrace: false,
			enable_saucenao: false,
			enable_google_vision: false,
			enable_serpapi_lens: false,
			enable_find_scene: false,
			model_preference: "chat" as const,
			online_subtitle_lookup: false,
			online_subtitle_max_packs: 2,
			memory_auto_propose: true,
			evolution_min_repeats: 2,
			history_limit: 10,
			cache_hours: 0,
			trace_moe_url: "https://api.trace.moe",
			trace_moe_media_url: "https://media.trace.moe",
			animetrace_url: "https://api.animetrace.com",
			saucenao_url: "https://saucenao.com",
			google_vision_url: "https://vision.googleapis.com",
			serpapi_url: "https://serpapi.com",
			find_scene_url: "https://api.find-scene.com",
			anime_mapping_url: "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json",
		};

		// (a) Abort identify during makeThumb preserves the preceding successful search's run.enginesRun.
		const acThumb = new AbortController();
		let abortOnThumb = false;
		const ctxThumb = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async () => ({ sha256: shaA, dhash: "1111111111111111", lowEntropy: false }),
				readAttachment: async () => ({ bytes: bytesA, mimeType: "image/jpeg", sha256: shaA }),
				transformImage: async () => ({
					artifactId: "art_a",
					path: "/tmp/a.jpg",
					reviewPath: "/tmp/a.jpg",
					width: 640,
					height: 360,
					applied: ["upright"],
				}),
				readArtifact: async () => ({ bytes: bytesA, mimeType: "image/jpeg" }),
				makeThumb: async () => {
					if (abortOnThumb) {
						acThumb.abort(new DOMException("aborted during makeThumb", "AbortError"));
						throw new DOMException("aborted during makeThumb", "AbortError");
					}
					return { bytes: thumbA, mimeType: "image/jpeg" };
				},
			},
			http: {
				fetch: async () => ({
					ok: true,
					status: 200,
					headers: {},
					bytes: Buffer.from(
						JSON.stringify({
							result: [{ anilist: { id: 1, title: { english: "Show A" } }, episode: 1, from: 10, similarity: 0.95 }],
						}),
					),
				}),
			},
			reelix: {
				read: { title: async () => ({ inLibrary: false }) },
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		await runPrepare(ctxThumb, mem, { runId: "p13_thumb_keep", attachmentIds: ["att_a"] });
		await coordinator.search(ctxThumb, mem, settings, {}, { runId: "p13_thumb_keep", engines: ["trace_moe"] });
		const runBefore = mem.getRun("p13_thumb_keep")!;
		assert.deepEqual(runBefore.enginesRun.map((e) => e.engineId), ["trace_moe"]);

		abortOnThumb = true;
		await assert.rejects(() =>
			runIdentify(
				ctxThumb,
				mem,
				coordinator,
				settings,
				{},
				{ runId: "p13_thumb_keep", attachmentIds: ["att_a"], forceRerun: true, skipDiagnosis: true },
				acThumb.signal,
			),
		);
		assert.deepEqual(mem.getRun("p13_thumb_keep")!.enginesRun.map((e) => e.engineId), ["trace_moe"]);

		// (b) Abort identify during exact-history ctx.reelix.read.title() rejects with abort and leaves identifyCompleted unset.
		const seedRun = mem.getOrCreateRun("p13_seed");
		seedRun.sourceAttachments.push({
			attachmentId: "att_seed",
			sha256: shaA,
			dhash: "4444444444444444",
			lowEntropy: false,
		});
		await mem.recordHistory(
			{
				runId: seedRun.runId,
				mediaType: "movie",
				captureKind: "screenshot",
				best: { title: "Exact Movie", kind: "movie", reelixId: "movie:372058", confidence: "confirmed" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		let enteredTitleRead!: () => void;
		const inTitleRead = new Promise<void>((resolve) => {
			enteredTitleRead = resolve;
		});
		const acReuse = new AbortController();
		const ctxReuse = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async () => ({ sha256: shaA, dhash: "4444444444444444", lowEntropy: false }),
				readAttachment: async () => ({ bytes: bytesA, mimeType: "image/jpeg", sha256: shaA }),
			},
			reelix: {
				read: {
					title: () =>
						new Promise<{ inLibrary: boolean }>(() => {
							enteredTitleRead();
						}),
				},
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		const pendingReuse = runIdentify(
			ctxReuse,
			mem,
			coordinator,
			settings,
			{},
			{ runId: "p13_reuse_abort", attachmentIds: ["att_seed"], skipDiagnosis: true },
			acReuse.signal,
		);
		await inTitleRead;
		acReuse.abort(new DOMException("aborted during title read", "AbortError"));
		await assert.rejects(() => pendingReuse, (err: unknown) => {
			return err instanceof DOMException && (err.name === "AbortError" || err.name === "TimeoutError");
		});
		assert.equal(mem.getRun("p13_reuse_abort")!.identifyCompleted, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #5 Batch 2 P1-4: prepare-only record strips unsupported trace_moe timestamps end-to-end", async () => {
	const w = await createWorld({ settings: { external_search: false } });
	try {
		await runOperation(
			w.app,
			"scene-finder.prepare",
			{ runId: "p14_e2e_1", attachmentIds: [w.attScene.attachmentId] },
			{ actor: "owner:web" },
		);
		const rec1 = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{
					action: "record",
					runId: "p14_e2e_1",
					mediaType: "anime",
					captureKind: "screenshot",
					best: {
						title: "Vision Claim",
						kind: "anime",
						evidence: ["vision_model"],
						timestampSource: "trace_moe",
						timestampS: 42,
						confidence: "confirmed",
					},
					candidates: [],
				},
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const got1 = (
			await runOperation(w.app, "scene-finder.history_get", { id: rec1.historyId }, { actor: "owner:web" })
		).output as { best?: { timestampS?: number; timestampSource?: string; confidence: string } };
		assert.equal(got1.best?.timestampS, undefined);
		assert.equal(got1.best?.timestampSource, undefined);
		assert.equal(got1.best?.confidence, "likely");

		await runOperation(
			w.app,
			"scene-finder.prepare",
			{ runId: "p14_e2e_2", attachmentIds: [w.attBlack.attachmentId] },
			{ actor: "owner:web" },
		);
		const rec2 = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{
					action: "record",
					runId: "p14_e2e_2",
					mediaType: "anime",
					captureKind: "screenshot",
					best: {
						title: "Unbacked TraceMoe Claim",
						kind: "anime",
						evidence: ["trace_moe"],
						timestampSource: "trace_moe",
						timestampS: 42,
						confidence: "confirmed",
					},
					candidates: [],
				},
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const got2 = (
			await runOperation(w.app, "scene-finder.history_get", { id: rec2.historyId }, { actor: "owner:web" })
		).output as { best?: { timestampS?: number; timestampSource?: string; confidence: string } };
		assert.equal(got2.best?.timestampS, undefined);
		assert.equal(got2.best?.timestampSource, undefined);
		assert.equal(got2.best?.confidence, "likely");
	} finally {
		await w.close();
	}
});

test("Review #5 Batch 2 P2-1: syncAnimeMappings propagates abort and does not write anime-mappings.json", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-p21-"));
	try {
		const settings = {
			external_search: true,
			enable_trace_moe: true,
			enable_animetrace: true,
			enable_saucenao: false,
			enable_google_vision: false,
			enable_serpapi_lens: false,
			enable_find_scene: false,
			model_preference: "chat" as const,
			online_subtitle_lookup: false,
			online_subtitle_max_packs: 2,
			memory_auto_propose: true,
			evolution_min_repeats: 2,
			history_limit: 10,
			cache_hours: 24,
			trace_moe_url: "https://api.trace.moe",
			trace_moe_media_url: "https://media.trace.moe",
			animetrace_url: "https://api.animetrace.com",
			saucenao_url: "https://saucenao.com",
			google_vision_url: "https://vision.googleapis.com",
			serpapi_url: "https://serpapi.com",
			find_scene_url: "https://api.find-scene.com",
			anime_mapping_url: "https://example.invalid/anime-list-mini.json",
		};

		// Pre-aborted signal rejects without calling http.fetch or writing file.
		let fetchCalls = 0;
		const preAborted = new AbortController();
		preAborted.abort(new DOMException("already aborted", "AbortError"));
		const ctxPre = {
			signal: new AbortController().signal,
			http: {
				fetch: async () => {
					fetchCalls++;
					throw new Error("should not be called");
				},
			},
		} as unknown as Parameters<typeof syncAnimeMappings>[0];
		await assert.rejects(() => syncAnimeMappings(ctxPre, dir, settings, preAborted.signal));
		assert.equal(fetchCalls, 0);
		assert.equal(existsSync(join(dir, "anime-mappings.json")), false);

		// Mid-flight abort rejects and does not write anime-mappings.json.
		const midAbort = new AbortController();
		const ctxMid = {
			signal: new AbortController().signal,
			http: {
				fetch: async (_url: string, opts?: { signal?: AbortSignal }) => {
					midAbort.abort(new DOMException("aborted mid-sync", "AbortError"));
					opts?.signal?.throwIfAborted();
					return {
						ok: true,
						status: 200,
						headers: {},
						bytes: Buffer.from(JSON.stringify([{ anilist_id: 1, themoviedb_id: 2, type: "MOVIE" }])),
					};
				},
			},
		} as unknown as Parameters<typeof syncAnimeMappings>[0];
		await assert.rejects(
			() => syncAnimeMappings(ctxMid, dir, settings, midAbort.signal),
			(err: unknown) => err instanceof DOMException && (err.name === "AbortError" || err.name === "TimeoutError"),
		);
		assert.equal(existsSync(join(dir, "anime-mappings.json")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const REVIEW6_BASE_SETTINGS = {
	external_search: true,
	enable_trace_moe: true,
	enable_animetrace: false,
	enable_saucenao: false,
	enable_google_vision: false,
	enable_serpapi_lens: false,
	enable_find_scene: false,
	model_preference: "chat" as const,
	online_subtitle_lookup: false,
	online_subtitle_max_packs: 2,
	memory_auto_propose: true,
	evolution_min_repeats: 2,
	history_limit: 10,
	cache_hours: 0,
	trace_moe_url: "https://api.trace.moe",
	trace_moe_media_url: "https://media.trace.moe",
	animetrace_url: "https://api.animetrace.com",
	saucenao_url: "https://saucenao.com",
	google_vision_url: "https://vision.googleapis.com",
	serpapi_url: "https://serpapi.com",
	find_scene_url: "https://api.find-scene.com",
	anime_mapping_url: "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json",
};

test("Review #6 Batch 2 P1-3: exact-history reuse revalidates after async read.title() on concurrent wrong/correction", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r6-p13-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x41]);
		const shaA = sha256Hex(bytesA);
		const seedRun = mem.getOrCreateRun("r6_p13_seed");
		seedRun.sourceAttachments.push({
			attachmentId: "att_a",
			sha256: shaA,
			dhash: "1111111111111111",
			lowEntropy: false,
		});
		const seeded = await mem.recordHistory(
			{
				runId: seedRun.runId,
				mediaType: "movie",
				captureKind: "screenshot",
				best: { title: "Rejected Movie", kind: "movie", reelixId: "movie:100", confidence: "confirmed" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		let enteredRead!: () => void;
		const inRead = new Promise<void>((resolve) => {
			enteredRead = resolve;
		});
		let releaseRead!: () => void;
		const readGate = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		const readCalls: string[] = [];

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async () => ({ sha256: shaA, dhash: "1111111111111111", lowEntropy: false }),
				readAttachment: async () => ({ bytes: bytesA, mimeType: "image/jpeg", sha256: shaA }),
				transformImage: async () => ({
					artifactId: "art_fresh",
					path: "/tmp/fresh.jpg",
					reviewPath: "/tmp/fresh.jpg",
					width: 640,
					height: 360,
					applied: ["upright"],
				}),
				readArtifact: async () => ({ bytes: bytesA, mimeType: "image/jpeg" }),
				makeThumb: async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mimeType: "image/jpeg" }),
			},
			http: {
				fetch: async () => ({
					ok: true,
					status: 200,
					headers: {},
					bytes: Buffer.from(
						JSON.stringify({
							result: [{ anilist: { id: 99, title: { english: "Fresh Replacement" } }, episode: 1, from: 15, similarity: 0.97 }],
						}),
					),
				}),
			},
			reelix: {
				read: {
					title: async (id: string) => {
						readCalls.push(id);
						if (readCalls.length === 1) {
							enteredRead();
							await readGate;
						}
						return { inLibrary: id === "movie:200" };
					},
				},
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		const pending = runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r6_p13_wrong", attachmentIds: ["att_a"], engines: ["trace_moe"], skipDiagnosis: true },
		);
		await inRead;
		await mem.recordFeedback(
			{ historyId: seeded.historyId, feedback: "wrong" },
			{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
		);
		releaseRead();

		const result = (await pending) as {
			historyId: string;
			reusedHistory?: boolean;
			best?: { title: string };
		};
		assert.notEqual(result.reusedHistory, true);
		assert.notEqual(result.historyId, seeded.historyId);
		assert.equal(result.best?.title, "Fresh Replacement");
		const completedId = (mem.getRun("r6_p13_wrong")?.identifyCompleted?.output as { historyId?: string } | undefined)?.historyId;
		assert.equal(completedId, result.historyId);
		assert.notEqual(completedId, seeded.historyId);

		// Concurrent correction to a different reelixId re-checks inLibrary on the new reelixId.
		const seedCorr = await mem.recordHistory(
			{
				runId: seedRun.runId,
				mediaType: "movie",
				captureKind: "screenshot",
				best: { title: "Old Movie", kind: "movie", reelixId: "movie:100", confidence: "confirmed" },
				candidates: [],
			},
			{ historyLimit: 10, forceNew: true },
		);
		readCalls.length = 0;
		const inCorrRead = new Promise<void>((resolve) => {
			enteredRead = resolve;
		});
		const corrGate = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		readGate.catch(() => undefined);
		const ctxCorr = {
			...mockCtx,
			reelix: {
				read: {
					title: async (id: string) => {
						readCalls.push(id);
						if (readCalls.length === 1) {
							enteredRead();
							await corrGate;
						}
						return { inLibrary: id === "movie:200" };
					},
				},
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		const pendingCorr = runIdentify(
			ctxCorr,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r6_p13_corr", attachmentIds: ["att_a"], engines: ["trace_moe"], skipDiagnosis: true },
		);
		await inCorrRead;
		await mem.recordFeedback(
			{
				historyId: seedCorr.historyId,
				feedback: "corrected",
				correctedTo: { title: "Corrected Movie", reelixId: "movie:200" },
			},
			{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
		);
		releaseRead();

		const corrResult = (await pendingCorr) as {
			historyId: string;
			reusedHistory?: boolean;
			best?: { title: string; reelixId?: string; inLibrary?: boolean };
		};
		assert.equal(corrResult.reusedHistory, true);
		assert.equal(corrResult.historyId, seedCorr.historyId);
		assert.equal(corrResult.best?.title, "Corrected Movie");
		assert.equal(corrResult.best?.reelixId, "movie:200");
		assert.equal(corrResult.best?.inLibrary, true);
		assert.deepEqual(readCalls, ["movie:100", "movie:200"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #6 Batch 2 P1-4/P1-5 (a): concurrent prepare B during identify A title alignment does not corrupt A's persisted record or overwrite B", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r6-p14a-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x11]);
		const bytesB = new Uint8Array([0xff, 0xd8, 0xff, 0x22]);
		const thumbA = new Uint8Array([0xff, 0xd8, 0xff, 0xaa, 0xd9]);
		const thumbB = new Uint8Array([0xff, 0xd8, 0xff, 0xbb, 0xd9]);
		const shaA = sha256Hex(bytesA);
		const shaB = sha256Hex(bytesB);

		let enteredAlign!: () => void;
		const inAlign = new Promise<void>((resolve) => {
			enteredAlign = resolve;
		});
		let releaseAlign!: () => void;
		const alignGate = new Promise<void>((resolve) => {
			releaseAlign = resolve;
		});

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async ({ attachmentId, artifactId }: { attachmentId?: string; artifactId?: string }) => {
					const isB = attachmentId === "att_b" || artifactId === "art_b";
					return {
						sha256: isB ? shaB : shaA,
						dhash: isB ? "2222222222222222" : "1111111111111111",
						lowEntropy: false,
					};
				},
				readAttachment: async (id: string) => ({
					bytes: id === "att_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
					sha256: id === "att_b" ? shaB : shaA,
				}),
				transformImage: async ({ attachmentId }: { attachmentId?: string }) => {
					const isB = attachmentId === "att_b";
					return {
						artifactId: isB ? "art_b" : "art_a",
						path: `/tmp/${isB ? "b" : "a"}.jpg`,
						reviewPath: `/tmp/${isB ? "b" : "a"}.jpg`,
						width: isB ? 800 : 640,
						height: isB ? 450 : 360,
						applied: ["upright"],
					};
				},
				readArtifact: async ({ artifactId }: { artifactId: string }) => ({
					bytes: artifactId === "art_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
				}),
				makeThumb: async ({ artifactId }: { artifactId?: string }) => ({
					bytes: artifactId === "art_b" ? thumbB : thumbA,
					mimeType: "image/jpeg",
				}),
			},
			http: {
				fetch: async () => ({
					ok: true,
					status: 200,
					headers: {},
					bytes: Buffer.from(
						JSON.stringify({
							result: [{ anilist: { id: 42, title: { english: "Anime A" } }, episode: 3, from: 77, similarity: 0.96 }],
						}),
					),
				}),
			},
			reelix: {
				read: { title: async () => ({ inLibrary: true }) },
				run: async (op: string) => {
					if (op === "title.find") {
						enteredAlign();
						await alignGate;
						return { resolved: { id: "tv:42", name: "Anime A", kind: "tv" } };
					}
					return {};
				},
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		const identifyA = runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r6_p14a", attachmentIds: ["att_a"], engines: ["trace_moe"], skipDiagnosis: true },
		);
		await inAlign;
		await runPrepare(mockCtx, mem, { runId: "r6_p14a", attachmentIds: ["att_b"] });
		releaseAlign();

		const outA = (await identifyA) as { historyId: string; best?: { title: string; timestampS?: number } };
		assert.equal(outA.best?.title, "Anime A");
		assert.equal(outA.best?.timestampS, 77);

		const savedA = mem.getHistory(outA.historyId)!;
		assert.equal(savedA.record.best?.title, "Anime A");
		assert.equal(savedA.record.best?.timestampS, 77);
		assert.equal(savedA.record.images[0]?.sourceAttachmentId, "att_a");
		assert.equal(savedA.record.images[0]?.artifactId, "art_a");
		assert.equal(savedA.record.images[0]?.originalSha256, shaA);
		assert.deepEqual(savedA.record.enginesRun.map((e) => e.engineId), ["trace_moe"]);
		assert.equal(savedA.thumbDataUrl, `data:image/jpeg;base64,${Buffer.from(thumbA).toString("base64")}`);

		// Run B's newer preparedFrames and thumbBytes must NOT be overwritten by finishing A.
		const runState = mem.getRun("r6_p14a")!;
		assert.equal(runState.preparedFrames[0]?.artifactId, "art_b");
		assert.deepEqual(runState.thumbBytes, thumbB);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #6 Batch 2 P1-4/P1-5 (b): aborting identify B during search leaves A's enginesRun and preparedFrames intact", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r6-p14b-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x51]);
		const bytesB = new Uint8Array([0xff, 0xd8, 0xff, 0x52]);
		const thumbA = new Uint8Array([0xff, 0xd8, 0xff, 0xaa, 0xd9]);
		const thumbB = new Uint8Array([0xff, 0xd8, 0xff, 0xbb, 0xd9]);
		const shaA = sha256Hex(bytesA);
		const shaB = sha256Hex(bytesB);

		let pauseFetch = false;
		let enteredFetch!: () => void;
		const inFetch = new Promise<void>((resolve) => {
			enteredFetch = resolve;
		});
		const acB = new AbortController();

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async ({ attachmentId, artifactId }: { attachmentId?: string; artifactId?: string }) => {
					const isB = attachmentId === "att_b" || artifactId === "art_b";
					return {
						sha256: isB ? shaB : shaA,
						dhash: isB ? "2222222222222222" : "1111111111111111",
						lowEntropy: false,
					};
				},
				readAttachment: async (id: string) => ({
					bytes: id === "att_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
					sha256: id === "att_b" ? shaB : shaA,
				}),
				transformImage: async ({ attachmentId }: { attachmentId?: string }) => {
					const isB = attachmentId === "att_b";
					return {
						artifactId: isB ? "art_b" : "art_a",
						path: `/tmp/${isB ? "b" : "a"}.jpg`,
						reviewPath: `/tmp/${isB ? "b" : "a"}.jpg`,
						width: 640,
						height: 360,
						applied: ["upright"],
					};
				},
				readArtifact: async ({ artifactId }: { artifactId: string }) => ({
					bytes: artifactId === "art_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
				}),
				makeThumb: async ({ artifactId }: { artifactId?: string }) => ({
					bytes: artifactId === "art_b" ? thumbB : thumbA,
					mimeType: "image/jpeg",
				}),
			},
			http: {
				fetch: async (_url: string, opts?: { signal?: AbortSignal }) => {
					if (pauseFetch) {
						enteredFetch();
						await new Promise<never>((_resolve, reject) => {
							opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true });
						});
					}
					return {
						ok: true,
						status: 200,
						headers: {},
						bytes: Buffer.from(
							JSON.stringify({
								result: [{ anilist: { id: 1, title: { english: "Show A" } }, episode: 1, from: 10, similarity: 0.95 }],
							}),
						),
					};
				},
			},
			reelix: {
				read: { title: async () => ({ inLibrary: false }) },
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		await runPrepare(mockCtx, mem, { runId: "r6_p14b", attachmentIds: ["att_a"] });
		await coordinator.search(mockCtx, mem, REVIEW6_BASE_SETTINGS, {}, { runId: "r6_p14b", engines: ["trace_moe"] });

		pauseFetch = true;
		const pendingB = runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r6_p14b", attachmentIds: ["att_b"], engines: ["trace_moe"], skipDiagnosis: true },
			acB.signal,
		);
		await inFetch;
		acB.abort(new DOMException("aborted identify B during search", "AbortError"));
		await assert.rejects(() => pendingB, (err: unknown) => err instanceof DOMException && err.name === "AbortError");

		const run = mem.getRun("r6_p14b")!;
		assert.deepEqual(run.enginesRun.map((e) => e.engineId), ["trace_moe"]);
		assert.equal(run.preparedFrames[0]?.artifactId, "art_a");
		assert.deepEqual(run.thumbBytes, thumbA);
		assert.deepEqual(run.sourceAttachments.map((a) => a.attachmentId), ["att_a"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #6 Batch 2 P1-4/P1-5 (c): alignCandidateWithReelix rejects immediately when read.title() hangs and signal aborts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r6-p15c-"));
	try {
		let enteredRead!: () => void;
		const inRead = new Promise<void>((resolve) => {
			enteredRead = resolve;
		});
		const mockCtx = {
			signal: new AbortController().signal,
			reelix: {
				read: {
					title: () =>
						new Promise<{ inLibrary: boolean }>(() => {
							enteredRead();
						}),
				},
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof alignCandidateWithReelix>[0];

		const ac = new AbortController();
		const pending = alignCandidateWithReelix(
			mockCtx,
			dir,
			{ title: "Hang Movie", kind: "movie", reelixId: "movie:999", confidence: "likely" },
			{ externalSearch: false, signal: ac.signal },
		);
		await inRead;
		ac.abort(new DOMException("aborted read.title", "AbortError"));
		await assert.rejects(
			() => pending,
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #6 Batch 2 P1-6 (c): exact-history reuse strips unsupported persisted trace_moe timestamps and episodes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r6-p16c-"));
	try {
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x61]);
		const shaA = sha256Hex(bytesA);
		writeFileSync(
			join(dir, "history.json"),
			JSON.stringify({
				schemaVersion: 1,
				records: [
					{
						id: "hist_unsupported",
						runId: "run_old",
						createdAt: "2026-12-22T00:00:00.000Z",
						updatedAt: "2026-12-22T00:00:00.000Z",
						mediaType: "anime",
						captureKind: "screenshot",
						groupSha256: sha256Hex(shaA),
						images: [
							{
								sourceAttachmentId: "att_a",
								width: 640,
								height: 360,
								applied: [],
								originalSha256: shaA,
								originalDhash: "1111111111111111",
								originalLowEntropy: false,
								processedSha256: shaA,
								processedDhash: "1111111111111111",
								processedLowEntropy: false,
								aspectHint: "16:9",
								mirrored: false,
								denoise: false,
							},
						],
						previewArtifactIds: [],
						enginesRun: [],
						best: {
							title: "Legacy Unsupported",
							kind: "anime",
							evidence: ["trace_moe (95%)"],
							season: 1,
							episode: 3,
							anilistEpisode: 3,
							timestampSource: "trace_moe",
							timestampS: 42,
							confidence: "confirmed",
						},
						candidates: [
							{
								title: "Legacy Unsupported",
								kind: "anime",
								evidence: ["trace_moe (95%)"],
								season: 1,
								episode: 3,
								anilistEpisode: 3,
								timestampSource: "trace_moe",
								timestampS: 42,
								confidence: "confirmed",
							},
						],
						feedback: "pending",
						pinned: false,
						hasThumb: false,
						appliedFeedbackHashes: [],
					},
				],
			}),
		);

		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async () => ({ sha256: shaA, dhash: "1111111111111111", lowEntropy: false }),
				readAttachment: async () => ({ bytes: bytesA, mimeType: "image/jpeg", sha256: shaA }),
			},
			reelix: {
				read: { title: async () => ({ inLibrary: false }) },
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		const res = (await runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r6_p16c", attachmentIds: ["att_a"], skipDiagnosis: true },
		)) as {
			reusedHistory?: boolean;
			best?: Record<string, unknown>;
			candidates: Record<string, unknown>[];
		};
		assert.equal(res.reusedHistory, true);
		for (const item of [res.best!, res.candidates[0]!]) {
			assert.equal(item.timestampS, undefined);
			assert.equal(item.timestampSource, undefined);
			assert.equal(item.season, undefined);
			assert.equal(item.episode, undefined);
			assert.equal(item.anilistEpisode, undefined);
			assert.equal(item.confidence, "likely");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #6 Batch 2 P1-7 (b): after 51 ephemeral identifications, repeating the first runs freshly and returns a live historyId", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r6-p17b-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const ephSettings = { ...REVIEW6_BASE_SETTINGS, history_limit: 0, external_search: false };

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async ({ attachmentId }: { attachmentId?: string }) => ({
					sha256: sha256Hex(attachmentId ?? "x"),
					dhash: "1111111111111111",
					lowEntropy: false,
				}),
				readAttachment: async (id: string) => ({
					bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
					mimeType: "image/jpeg",
					sha256: sha256Hex(id),
				}),
				transformImage: async ({ attachmentId }: { attachmentId?: string }) => ({
					artifactId: `art_${attachmentId}`,
					path: `/tmp/${attachmentId}.jpg`,
					reviewPath: `/tmp/${attachmentId}.jpg`,
					width: 640,
					height: 360,
					applied: ["upright"],
				}),
				readArtifact: async () => ({
					bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
					mimeType: "image/jpeg",
				}),
				makeThumb: async () => ({
					bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
					mimeType: "image/jpeg",
				}),
			},
			reelix: {
				read: { title: async () => ({ inLibrary: false }) },
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		const first = (await runIdentify(
			mockCtx,
			mem,
			coordinator,
			ephSettings,
			{},
			{ runId: "eph_0", attachmentIds: ["att_0"], skipDiagnosis: true },
		)) as { historyId: string; ephemeral: boolean };
		assert.equal(first.ephemeral, true);

		for (let i = 1; i <= 50; i++) {
			await runIdentify(
				mockCtx,
				mem,
				coordinator,
				ephSettings,
				{},
				{ runId: `eph_${i}`, attachmentIds: [`att_${i}`], skipDiagnosis: true },
			);
		}

		assert.equal(mem.getHistory(first.historyId), undefined, "first ephemeral record must be evicted after 51 entries");

		const repeated = (await runIdentify(
			mockCtx,
			mem,
			coordinator,
			ephSettings,
			{},
			{ runId: "eph_0", attachmentIds: ["att_0"], skipDiagnosis: true },
		)) as { historyId: string; repeated?: boolean; ephemeral: boolean };
		assert.notEqual(repeated.repeated, true);
		assert.notEqual(repeated.historyId, first.historyId);
		assert.ok(mem.getHistory(repeated.historyId), "new historyId must be live in ephemeral store");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #6 Batch 2 P2-1: syncAnimeMappings throws abort on pre-aborted disabled sync and concurrent abort + HTTP 503", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r6-p21-"));
	try {
		// Pre-aborted disabled sync must throw abort, NOT return { skipped: true }.
		let fetchCalls = 0;
		const preAborted = new AbortController();
		preAborted.abort(new DOMException("already aborted while disabled", "AbortError"));
		const ctxDisabled = {
			signal: new AbortController().signal,
			http: {
				fetch: async () => {
					fetchCalls++;
					throw new Error("must not call fetch");
				},
			},
		} as unknown as Parameters<typeof syncAnimeMappings>[0];
		await assert.rejects(
			() => syncAnimeMappings(ctxDisabled, dir, { ...REVIEW6_BASE_SETTINGS, external_search: false }, preAborted.signal),
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
		assert.equal(fetchCalls, 0);

		// Concurrent abort + HTTP 503 must throw abort, NOT return { synced: false, message: "HTTP 503" }.
		const abort503 = new AbortController();
		const ctx503 = {
			signal: new AbortController().signal,
			http: {
				fetch: async () => {
					abort503.abort(new DOMException("aborted on 503", "AbortError"));
					return { ok: false, status: 503, headers: {}, bytes: Buffer.alloc(0) };
				},
			},
		} as unknown as Parameters<typeof syncAnimeMappings>[0];
		await assert.rejects(
			() => syncAnimeMappings(ctx503, dir, REVIEW6_BASE_SETTINGS, abort503.signal),
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #7 P0-3: noncanonical IDs fail isHistoryFile, keep corruption lock, and delete 0 thumbnails", async () => {
	const shaA = sha256Hex("r7-p03-a");
	const baseImage = {
		sourceAttachmentId: "2026-12-22_123e4567-e89b-12d3-a456-426614174000",
		originalArtifactId: "123e4567-e89b-12d3-a456-426614174001",
		artifactId: "123e4567-e89b-12d3-a456-426614174002",
		width: 640,
		height: 360,
		applied: ["upright"],
		originalSha256: shaA,
		originalDhash: "1111111111111111",
		originalLowEntropy: false,
		processedSha256: shaA,
		processedDhash: "1111111111111111",
		processedLowEntropy: false,
		aspectHint: "16:9",
		mirrored: false,
		denoise: false,
	};
	const baseRecord = {
		id: "hist_abcdef123456",
		runId: "run_abcdef123456",
		createdAt: "2026-12-22T00:00:00.000Z",
		updatedAt: "2026-12-22T00:00:00.000Z",
		mediaType: "anime",
		captureKind: "screenshot",
		groupSha256: computeGroupSha256([shaA]),
		images: [baseImage],
		previewArtifactIds: ["123e4567-e89b-12d3-a456-426614174003"],
		enginesRun: [],
		candidates: [],
		feedback: "pending",
		pinned: false,
		hasThumb: false,
		appliedFeedbackHashes: [],
	};
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [baseRecord] }), true);

	for (const [label, badRecord] of [
		["trailing space id", { ...baseRecord, id: "hist_ok " }],
		["leading space id", { ...baseRecord, id: " hist_ok" }],
		["slash id", { ...baseRecord, id: "hist/bad" }],
		["traversal id", { ...baseRecord, id: "hist..bad" }],
		["trailing space runId", { ...baseRecord, runId: "run_ok " }],
		["traversal artifactId", { ...baseRecord, images: [{ ...baseImage, artifactId: "../art" }] }],
		["trailing space originalArtifactId", { ...baseRecord, images: [{ ...baseImage, originalArtifactId: "art " }] }],
		["slash sourceAttachmentId", { ...baseRecord, images: [{ ...baseImage, sourceAttachmentId: "att/1" }] }],
		["noncanonical previewArtifactId", { ...baseRecord, previewArtifactIds: ["prev..1"] }],
	] as const) {
		assert.equal(isHistoryFile({ schemaVersion: 1, records: [badRecord] }), false, label);
	}

	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r7-p03-"));
	try {
		await recoverStore(dir);
		writeFileSync(join(dir, HISTORY_CORRUPT_LOCK), JSON.stringify({ reason: "prior_corrupt" }));
		writeFileSync(join(dir, "thumbs", "keep_thumb.jpg"), "thumb-bytes");
		writeFileSync(
			join(dir, "history.json"),
			JSON.stringify({ schemaVersion: 1, records: [{ ...baseRecord, id: "hist_trailing " }] }),
		);

		const recovered = await recoverStore(dir);
		assert.equal(recovered.historyCorrupt, true);
		assert.equal(recovered.orphanThumbsRemoved, 0);
		assert.equal(existsSync(join(dir, HISTORY_CORRUPT_LOCK)), true);
		assert.equal(existsSync(join(dir, "thumbs", "keep_thumb.jpg")), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #7 P1-6: mismatched groupSha256 fails isHistoryFile and is never returned as an exactMatch in recall", () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r7-p16-"));
	try {
		const shaA = sha256Hex("r7-p16-a");
		const shaB = sha256Hex("r7-p16-b");
		const makeRecord = (groupSha256: string) => ({
			id: "hist_p16_1",
			runId: "run_p16_1",
			createdAt: "2026-12-22T00:00:00.000Z",
			updatedAt: "2026-12-22T00:00:00.000Z",
			mediaType: "anime",
			captureKind: "screenshot",
			groupSha256,
			images: [
				{
					sourceAttachmentId: "att_a",
					width: 640,
					height: 360,
					applied: [],
					originalSha256: shaA,
					originalDhash: "1111111111111111",
					originalLowEntropy: false,
					processedSha256: shaA,
					processedDhash: "1111111111111111",
					processedLowEntropy: false,
					aspectHint: "16:9",
					mirrored: false,
					denoise: false,
				},
			],
			previewArtifactIds: [],
			enginesRun: [],
			best: { title: "Valid Group", kind: "anime", confidence: "likely" },
			candidates: [],
			feedback: "pending",
			pinned: false,
			hasThumb: false,
			appliedFeedbackHashes: [],
		});

		const forgedGroupSha = computeGroupSha256([shaB]);
		assert.equal(isHistoryFile({ schemaVersion: 1, records: [makeRecord(forgedGroupSha)] }), false);

		const mem = new SceneMemoryManager(dir);
		writeFileSync(join(dir, "history.json"), JSON.stringify({ schemaVersion: 1, records: [makeRecord(forgedGroupSha)] }));
		assert.throws(
			() => mem.recall({ hashes: [{ sha256: shaB, dhash: "2222222222222222", lowEntropy: false }] }),
			(err: unknown) => err instanceof OperationError && err.code === "store_corrupt",
		);

		const validGroupSha = computeGroupSha256([shaA]);
		writeFileSync(join(dir, "history.json"), JSON.stringify({ schemaVersion: 1, records: [makeRecord(validGroupSha)] }));
		const recalled = mem.recall({ hashes: [{ sha256: shaA, dhash: "1111111111111111", lowEntropy: false }] });
		assert.equal(recalled.exactMatches.length, 1);
		assert.equal(recalled.exactMatches[0]?.id, "hist_p16_1");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #7 P1-1: implicit identify paused during artifact read while B is prepared does not cache A under B's frames", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r7-p11-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x1a]);
		const bytesB = new Uint8Array([0xff, 0xd8, 0xff, 0x2b]);
		const shaA = sha256Hex(bytesA);
		const shaB = sha256Hex(bytesB);

		let enteredReadA!: () => void;
		const inReadA = new Promise<void>((resolve) => {
			enteredReadA = resolve;
		});
		let releaseReadA!: () => void;
		const readAGate = new Promise<void>((resolve) => {
			releaseReadA = resolve;
		});
		let pausedOnce = false;

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async ({ attachmentId, artifactId }: { attachmentId?: string; artifactId?: string }) => {
					const isB = attachmentId === "att_b" || artifactId === "art_b";
					return {
						sha256: isB ? shaB : shaA,
						dhash: isB ? "2222222222222222" : "1111111111111111",
						lowEntropy: false,
					};
				},
				readAttachment: async (id: string) => ({
					bytes: id === "att_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
					sha256: id === "att_b" ? shaB : shaA,
				}),
				transformImage: async ({ attachmentId }: { attachmentId?: string }) => {
					const isB = attachmentId === "att_b";
					return {
						artifactId: isB ? "art_b" : "art_a",
						path: `/tmp/${isB ? "b" : "a"}.jpg`,
						reviewPath: `/tmp/${isB ? "b" : "a"}.jpg`,
						width: 640,
						height: 360,
						applied: ["upright"],
					};
				},
				readArtifact: async ({ artifactId }: { artifactId: string }) => {
					if (artifactId === "art_a" && !pausedOnce) {
						pausedOnce = true;
						enteredReadA();
						await readAGate;
					}
					return { bytes: artifactId === "art_b" ? bytesB : bytesA, mimeType: "image/jpeg" };
				},
				makeThumb: async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mimeType: "image/jpeg" }),
			},
			http: {
				fetch: async (_url: string, opts?: { body?: Uint8Array | Buffer }) => {
					const isB = opts?.body ? Buffer.from(opts.body).includes(0x2b) : false;
					return {
						ok: true,
						status: 200,
						headers: {},
						bytes: Buffer.from(
							JSON.stringify({
								result: [
									{
										anilist: { id: isB ? 202 : 101, title: { english: isB ? "Anime B" : "Anime A" } },
										episode: isB ? 2 : 1,
										from: isB ? 22 : 11,
										similarity: 0.96,
									},
								],
							}),
						),
					};
				},
			},
			reelix: {
				read: { title: async () => ({ inLibrary: false }) },
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		await runPrepare(mockCtx, mem, { runId: "r7_p11", attachmentIds: ["att_a"] });
		const pendingA = runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r7_p11", engines: ["trace_moe"], skipDiagnosis: true },
		);
		await inReadA;
		await runPrepare(mockCtx, mem, { runId: "r7_p11", attachmentIds: ["att_b"] });
		releaseReadA();

		const outA = (await pendingA) as { historyId: string; best?: { title: string } };
		assert.equal(outA.best?.title, "Anime A");

		const run = mem.getRun("r7_p11")!;
		assert.equal(run.preparedFrames[0]?.artifactId, "art_b");
		assert.equal(run.identifyCompleted, undefined);

		const outB = (await runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r7_p11", engines: ["trace_moe"], skipDiagnosis: true },
		)) as { historyId: string; repeated?: boolean; best?: { title: string } };
		assert.notEqual(outB.repeated, true);
		assert.notEqual(outB.historyId, outA.historyId);
		assert.equal(outB.best?.title, "Anime B");

		const repeatB = (await runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r7_p11", engines: ["trace_moe"], skipDiagnosis: true },
		)) as { historyId: string; repeated?: boolean };
		assert.equal(repeatB.repeated, true);
		assert.equal(repeatB.historyId, outB.historyId);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #7 P1-2: identify paused during title alignment while direct search for B completes preserves B's state", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r7-p12-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x31]);
		const bytesB = new Uint8Array([0xff, 0xd8, 0xff, 0x32]);
		const shaA = sha256Hex(bytesA);
		const shaB = sha256Hex(bytesB);

		let enteredAlign!: () => void;
		const inAlign = new Promise<void>((resolve) => {
			enteredAlign = resolve;
		});
		let releaseAlign!: () => void;
		const alignGate = new Promise<void>((resolve) => {
			releaseAlign = resolve;
		});

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async ({ attachmentId, artifactId }: { attachmentId?: string; artifactId?: string }) => {
					const isB = attachmentId === "att_b" || artifactId === "art_b";
					return {
						sha256: isB ? shaB : shaA,
						dhash: isB ? "2222222222222222" : "1111111111111111",
						lowEntropy: false,
					};
				},
				readAttachment: async (id: string) => ({
					bytes: id === "att_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
					sha256: id === "att_b" ? shaB : shaA,
				}),
				transformImage: async ({ attachmentId }: { attachmentId?: string }) => {
					const isB = attachmentId === "att_b";
					return {
						artifactId: isB ? "art_b" : "art_a",
						path: `/tmp/${isB ? "b" : "a"}.jpg`,
						reviewPath: `/tmp/${isB ? "b" : "a"}.jpg`,
						width: 640,
						height: 360,
						applied: ["upright"],
					};
				},
				readArtifact: async ({ artifactId }: { artifactId: string }) => ({
					bytes: artifactId === "art_b" ? bytesB : bytesA,
					mimeType: "image/jpeg",
				}),
				saveArtifact: async ({ bytes }: { bytes: Uint8Array }) => ({
					artifactId: bytes.includes(0x32) ? "art_b" : "art_a",
					path: "/tmp/saved.jpg",
					reviewPath: "/tmp/saved.jpg",
				}),
				makeThumb: async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mimeType: "image/jpeg" }),
			},
			http: {
				fetch: async (_url: string, opts?: { body?: Uint8Array | Buffer }) => {
					const isB = opts?.body ? Buffer.from(opts.body).includes(0x32) : false;
					return {
						ok: true,
						status: 200,
						headers: {},
						bytes: Buffer.from(
							JSON.stringify({
								result: [
									{
										anilist: { id: isB ? 22 : 11, title: { english: isB ? "Show B" : "Show A" } },
										episode: isB ? 2 : 1,
										from: isB ? 20 : 10,
										similarity: 0.96,
									},
								],
							}),
						),
					};
				},
			},
			reelix: {
				read: { title: async () => ({ inLibrary: true }) },
				run: async (op: string) => {
					if (op === "title.find") {
						enteredAlign();
						await alignGate;
						return { resolved: { id: "tv:11", name: "Show A", kind: "tv" } };
					}
					return {};
				},
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		const identifyA = runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r7_p12", attachmentIds: ["att_a"], engines: ["trace_moe"], skipDiagnosis: true },
		);
		await inAlign;
		await coordinator.search(mockCtx, mem, REVIEW6_BASE_SETTINGS, {}, { runId: "r7_p12", attachmentIds: ["att_b"], engines: ["trace_moe"] });
		releaseAlign();

		const outA = (await identifyA) as { historyId: string; best?: { title: string } };
		assert.equal(outA.best?.title, "Show A");
		const savedA = mem.getHistory(outA.historyId)!;
		assert.equal(savedA.record.images[0]?.originalSha256, shaA);

		const run = mem.getRun("r7_p12")!;
		assert.equal(run.lastSearchedFrames?.[0]?.originalSha256, shaB);
		assert.deepEqual(run.enginesRun.map((e) => e.engineId), ["trace_moe"]);
		assert.equal(run.identifyCompleted, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #7 P1-3: registered memory record operation aborts cleanly while queued behind store lock", async () => {
	// Part A: directly activate the plugin in the same module instance so withStoreLock shares lockQueues
	// (startPlugins loads plugins via jiti with moduleCache: false).
	const dataDir = mkdtempSync(join(tmpdir(), "scene-finder-r7-p13-"));
	try {
		const ops = new Map<string, { run: (input: Record<string, unknown>, call: { actor: string; signal?: AbortSignal }) => Promise<unknown> }>();
		const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0x71]);
		const shaA = sha256Hex(bytesA);
		const mockCtx = {
			signal: new AbortController().signal,
			folder: async () => dataDir,
			t: (key: string) => key,
			hook: async () => {},
			card: async () => {},
			check: async () => {},
			operation: async (spec: { name: string; run: (input: Record<string, unknown>, call: { actor: string; signal?: AbortSignal }) => Promise<unknown> }) => {
				ops.set(spec.name, spec);
			},
			screen: { changed: async () => {} },
			media: {
				dhash: async () => ({ sha256: shaA, dhash: "1111111111111111", lowEntropy: false }),
				transformImage: async () => ({
					artifactId: "art_p13",
					path: "/tmp/p13.jpg",
					reviewPath: "/tmp/p13.jpg",
					width: 640,
					height: 360,
					applied: ["upright"],
				}),
				makeThumb: async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mimeType: "image/jpeg" }),
			},
		} as unknown as Parameters<typeof sceneFinderPlugin.activate>[0];

		await sceneFinderPlugin.activate(mockCtx, { ...REVIEW6_BASE_SETTINGS, external_search: false });
		await ops.get("prepare")!.run({ runId: "r7_p13_run", attachmentIds: ["att_p13"] }, { actor: "owner:web" });

		let lockHeld!: () => void;
		const inLock = new Promise<void>((resolve) => {
			lockHeld = resolve;
		});
		let releaseLock!: () => void;
		const lockGate = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		let holderDone = false;
		const holder = withStoreLock(dataDir, async () => {
			lockHeld();
			await lockGate;
		}).finally(() => {
			holderDone = true;
		});
		await inLock;

		const ac = new AbortController();
		const pending = ops.get("memory")!.run(
			{
				action: "record",
				runId: "r7_p13_run",
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Should Not Persist", kind: "anime", confidence: "likely" },
				candidates: [],
			},
			{ actor: "owner:web", signal: ac.signal },
		);

		await new Promise((r) => setTimeout(r, 20));
		ac.abort(new DOMException("aborted memory record", "AbortError"));
		await assert.rejects(
			() => pending,
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
		assert.equal(holderDone, false, "registered memory record must reject before lock holder finishes");

		releaseLock();
		await holder;

		assert.equal(existsSync(join(dataDir, "history.json")), false);
		const listed = (await ops.get("history")!.run({}, { actor: "owner:web" })) as {
			items: unknown[];
			total: number;
		};
		assert.equal(listed.total, 0);
		assert.deepEqual(listed.items, []);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}

	// Part B: end-to-end check that Reelix's operation wrapper forwards call.signal into scene-finder.memory.
	const w = await createWorld({ settings: { external_search: false } });
	try {
		await runOperation(
			w.app,
			"scene-finder.prepare",
			{ runId: "r7_p13_e2e", attachmentIds: [w.attScene.attachmentId] },
			{ actor: "owner:web" },
		);
		const preAborted = new AbortController();
		preAborted.abort(new DOMException("pre-aborted memory record", "AbortError"));
		await assert.rejects(
			() =>
				runOperation(
					w.app,
					"scene-finder.memory",
					{
						action: "record",
						runId: "r7_p13_e2e",
						mediaType: "anime",
						captureKind: "screenshot",
						best: { title: "Should Not Persist", kind: "anime", confidence: "likely" },
						candidates: [],
					},
					{ actor: "owner:web", signal: preAborted.signal },
				),
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
		const listed = (await runOperation(w.app, "scene-finder.history", {}, { actor: "owner:web" })).output as {
			items: unknown[];
			total: number;
		};
		assert.equal(listed.total, 0);
		assert.deepEqual(listed.items, []);
	} finally {
		await w.close();
	}
});

test("Review #7 P1-4: pending record with owner_correction evidence strips fields and downgrades confirmed to likely", async () => {
	const stripped = enforceProvenance({
		title: "Forged Correction",
		kind: "anime",
		evidence: ["owner_correction"],
		season: 2,
		episode: 5,
		episodeRange: [5, 6],
		anilistEpisode: 5,
		confidence: "confirmed",
	});
	assert.deepEqual(stripped.evidence, []);
	assert.equal(stripped.season, undefined);
	assert.equal(stripped.episode, undefined);
	assert.equal(stripped.episodeRange, undefined);
	assert.equal(stripped.anilistEpisode, undefined);
	assert.equal(stripped.confidence, "likely");

	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r7-p14-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const run = mem.getOrCreateRun("r7_p14");
		run.sourceAttachments.push({
			attachmentId: "att_a",
			sha256: sha256Hex("r7-p14"),
			dhash: "1111111111111111",
			lowEntropy: false,
		});
		const recorded = await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: {
					title: "Spoofed Pending",
					kind: "anime",
					evidence: ["owner_correction"],
					season: 2,
					episode: 5,
					anilistEpisode: 5,
					confidence: "confirmed",
				},
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.deepEqual(recorded.record.best?.evidence, []);
		assert.equal(recorded.record.best?.season, undefined);
		assert.equal(recorded.record.best?.episode, undefined);
		assert.equal(recorded.record.best?.anilistEpisode, undefined);
		assert.equal(recorded.record.best?.confidence, "likely");

		// Genuine owner correction still preserves season/episode and confirmed via effectiveBestOf.
		await mem.recordFeedback(
			{
				historyId: recorded.historyId,
				feedback: "corrected",
				correctedTo: { title: "Actual Anime", reelixId: "tv:900", season: 2, episode: 5 },
			},
			{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
		);
		const got = mem.getHistory(recorded.historyId)!.record;
		const eff = effectiveBestOf(got)!;
		assert.equal(eff.title, "Actual Anime");
		assert.equal(eff.season, 2);
		assert.equal(eff.episode, 5);
		assert.equal(eff.confidence, "confirmed");
		assert.deepEqual(eff.evidence, ["owner_correction"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #7 P1-5: zero-engine legacy record strips unsupported trace_moe metadata in history_get, listHistory, and recall", async () => {
	const w = await createWorld({ settings: { external_search: false } });
	try {
		const dataDir = join(w.app.paths.pluginData, "scene-finder");
		const shaA = sha256Hex("r7-p15-a");
		const legacyJudgment = {
			title: "Legacy Show",
			kind: "anime",
			evidence: ["trace_moe (95%)"],
			season: 1,
			episode: 3,
			anilistEpisode: 3,
			timestampSource: "trace_moe",
			timestampS: 42,
			confidence: "confirmed",
		};
		writeFileSync(
			join(dataDir, "history.json"),
			JSON.stringify({
				schemaVersion: 1,
				records: [
					{
						id: "hist_r7_legacy",
						runId: "run_r7_legacy",
						createdAt: "2026-12-22T00:00:00.000Z",
						updatedAt: "2026-12-22T00:00:00.000Z",
						mediaType: "anime",
						captureKind: "screenshot",
						groupSha256: computeGroupSha256([shaA]),
						images: [
							{
								sourceAttachmentId: "att_legacy",
								width: 640,
								height: 360,
								applied: [],
								originalSha256: shaA,
								originalDhash: "1111111111111111",
								originalLowEntropy: false,
								processedSha256: shaA,
								processedDhash: "1111111111111111",
								processedLowEntropy: false,
								aspectHint: "16:9",
								mirrored: false,
								denoise: false,
							},
						],
						previewArtifactIds: [],
						enginesRun: [],
						best: legacyJudgment,
						candidates: [legacyJudgment],
						feedback: "pending",
						pinned: false,
						hasThumb: false,
						appliedFeedbackHashes: [],
					},
				],
			}),
		);

		const assertStripped = (item: Record<string, unknown>, label: string) => {
			assert.equal(item.timestampS, undefined, label);
			assert.equal(item.timestampSource, undefined, label);
			assert.equal(item.season, undefined, label);
			assert.equal(item.episode, undefined, label);
			assert.equal(item.anilistEpisode, undefined, label);
			assert.equal(item.confidence, "likely", label);
		};

		const detail = (
			await runOperation(w.app, "scene-finder.history_get", { id: "hist_r7_legacy" }, { actor: "owner:web" })
		).output as {
			best: Record<string, unknown>;
			candidates: Record<string, unknown>[];
			effectiveBest: Record<string, unknown>;
		};
		assertStripped(detail.best, "history_get.best");
		assertStripped(detail.candidates[0]!, "history_get.candidates[0]");
		assertStripped(detail.effectiveBest, "history_get.effectiveBest");

		const listed = (await runOperation(w.app, "scene-finder.history", {}, { actor: "owner:web" })).output as {
			items: { best: Record<string, unknown>; candidates: Record<string, unknown>[]; effectiveBest: Record<string, unknown> }[];
		};
		assertStripped(listed.items[0]!.best, "history.best");
		assertStripped(listed.items[0]!.candidates[0]!, "history.candidates[0]");
		assertStripped(listed.items[0]!.effectiveBest, "history.effectiveBest");

		const mem = new SceneMemoryManager(dataDir);
		const recalled = mem.recall({ hashes: [{ sha256: shaA, dhash: "1111111111111111", lowEntropy: false }] });
		assertStripped(recalled.exactMatches[0]!.best! as unknown as Record<string, unknown>, "recall.best");
		assertStripped(recalled.exactMatches[0]!.candidates[0]! as unknown as Record<string, unknown>, "recall.candidates[0]");
		assertStripped(recalled.exactMatches[0]!.effectiveBest! as unknown as Record<string, unknown>, "recall.effectiveBest");
	} finally {
		await w.close();
	}
});

test("Review #7 P2-3: public prepare and search operation outputs omit internal staging fields", async () => {
	const w = await createWorld({ settings: { external_search: false } });
	try {
		const prepOut = (
			await runOperation(
				w.app,
				"scene-finder.prepare",
				{ runId: "r7_p23_run", attachmentIds: [w.attScene.attachmentId] },
				{ actor: "owner:web" },
			)
		).output as Record<string, unknown>;
		assert.equal(Object.hasOwn(prepOut, "stagedSourceAttachments"), false);
		assert.equal(Object.hasOwn(prepOut, "stagedThumbBytes"), false);

		const searchOut = (
			await runOperation(
				w.app,
				"scene-finder.search",
				{ runId: "r7_p23_run" },
				{ actor: "owner:web" },
			)
		).output as Record<string, unknown>;
		assert.equal(Object.hasOwn(searchOut, "stagedSnapshot"), false);
	} finally {
		await w.close();
	}
});

test("Review #8 P1-1: implicit identify and implicit search prioritize lastSearchedFrames over preparedFrames without inflight cross-dedup", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r8-p11-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("R8_FRAME_A")]);
		const bytesB = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("R8_FRAME_B")]);
		const bytesC = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("R8_FRAME_C")]);
		const shaA = sha256Hex(bytesA);
		const shaB = sha256Hex(bytesB);
		const shaC = sha256Hex(bytesC);

		const seedA = mem.getOrCreateRun("r8_seed_a");
		seedA.sourceAttachments.push({ attachmentId: "att_a", sha256: shaA, dhash: "1111111111111111", lowEntropy: false });
		await mem.recordHistory(
			{
				runId: seedA.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Show A", kind: "anime", reelixId: "tv:101", confidence: "likely" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		const seedB = mem.getOrCreateRun("r8_seed_b");
		seedB.sourceAttachments.push({ attachmentId: "att_b", sha256: shaB, dhash: "2222222222222222", lowEntropy: false });
		await mem.recordHistory(
			{
				runId: seedB.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Show B", kind: "anime", reelixId: "tv:202", confidence: "likely" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		let enteredReadB!: () => void;
		const inReadB = new Promise<void>((resolve) => {
			enteredReadB = resolve;
		});
		let releaseReadB!: () => void;
		const readBGate = new Promise<void>((resolve) => {
			releaseReadB = resolve;
		});
		let pausedB = false;

		const infoFor = (id: string) => {
			if (id === "att_b" || id === "art_b" || id === "saved_b") {
				return { bytes: bytesB, sha256: shaB, dhash: "2222222222222222", artId: "art_b" };
			}
			if (id === "att_c" || id === "art_c" || id === "saved_c") {
				return { bytes: bytesC, sha256: shaC, dhash: "3333333333333333", artId: "art_c" };
			}
			return { bytes: bytesA, sha256: shaA, dhash: "1111111111111111", artId: "art_a" };
		};

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async ({ attachmentId, artifactId }: { attachmentId?: string; artifactId?: string }) => {
					const info = infoFor(attachmentId ?? artifactId ?? "att_a");
					return { sha256: info.sha256, dhash: info.dhash, lowEntropy: false };
				},
				readAttachment: async (id: string) => {
					const info = infoFor(id);
					return { bytes: info.bytes, mimeType: "image/jpeg", sha256: info.sha256 };
				},
				transformImage: async ({ attachmentId, artifactId }: { attachmentId?: string; artifactId?: string }) => {
					const info = infoFor(attachmentId ?? artifactId ?? "att_a");
					return {
						artifactId: info.artId,
						path: `/tmp/${info.artId}.jpg`,
						reviewPath: `/tmp/${info.artId}.jpg`,
						width: 640,
						height: 360,
						applied: ["upright"],
					};
				},
				readArtifact: async ({ artifactId }: { artifactId: string }) => {
					const info = infoFor(artifactId);
					return { bytes: info.bytes, mimeType: "image/jpeg" };
				},
				saveArtifact: async ({ bytes }: { bytes: Uint8Array }) => {
					const buf = Buffer.from(bytes);
					const artifactId = buf.includes("R8_FRAME_B") ? "saved_b" : buf.includes("R8_FRAME_C") ? "saved_c" : "saved_a";
					return { artifactId, path: `/tmp/${artifactId}.jpg`, reviewPath: `/tmp/${artifactId}.jpg` };
				},
				makeThumb: async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mimeType: "image/jpeg" }),
			},
			http: {
				fetch: async (_url: string, opts?: { body?: Uint8Array | Buffer }) => {
					const body = opts?.body ? Buffer.from(opts.body) : Buffer.alloc(0);
					const isB = body.includes("R8_FRAME_B");
					const isC = body.includes("R8_FRAME_C");
					return {
						ok: true,
						status: 200,
						headers: {},
						bytes: Buffer.from(
							JSON.stringify({
								result: [
									{
										anilist: {
											id: isB ? 202 : isC ? 303 : 101,
											title: { english: isB ? "Show B" : isC ? "Show C" : "Show A" },
										},
										episode: isB ? 2 : isC ? 3 : 1,
										from: isB ? 22 : isC ? 33 : 11,
										similarity: 0.96,
									},
								],
							}),
						),
					};
				},
			},
			reelix: {
				read: {
					title: async (id: string) => {
						if (id === "tv:202" && !pausedB) {
							pausedB = true;
							enteredReadB();
							await readBGate;
						}
						return { inLibrary: true };
					},
				},
				run: async () => ({}),
			},
		} as unknown as Parameters<typeof runIdentify>[0];

		// Part A: Prepare A, directly search B, pause implicit identify #1 (B), directly search A, start implicit identify #2 (A).
		await runPrepare(mockCtx, mem, { runId: "r8_p11", attachmentIds: ["att_a"] });
		await coordinator.search(
			mockCtx,
			mem,
			{ ...REVIEW6_BASE_SETTINGS, external_search: false },
			{},
			{ runId: "r8_p11", attachmentIds: ["att_b"] },
		);

		const pending1 = runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r8_p11", skipDiagnosis: true },
		);
		await inReadB;

		await coordinator.search(
			mockCtx,
			mem,
			{ ...REVIEW6_BASE_SETTINGS, external_search: false },
			{},
			{ runId: "r8_p11", attachmentIds: ["att_a"] },
		);
		const pending2 = runIdentify(
			mockCtx,
			mem,
			coordinator,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r8_p11", skipDiagnosis: true },
		);

		releaseReadB();
		const [res1, res2] = (await Promise.all([pending1, pending2])) as [
			{ best?: { title: string }; reusedHistory?: boolean; repeated?: boolean },
			{ best?: { title: string }; reusedHistory?: boolean; repeated?: boolean },
		];
		assert.equal(res1.best?.title, "Show B");
		assert.equal(res1.reusedHistory, true);
		assert.notEqual(res1.repeated, true);
		assert.equal(res2.best?.title, "Show A");
		assert.equal(res2.reusedHistory, true);
		assert.notEqual(res2.repeated, true);

		// Part B: Implicit search loads bytes from lastSearchedFrames (attachment fallback and artifactId) before preparedFrames.
		await runPrepare(mockCtx, mem, { runId: "r8_p11_search", attachmentIds: ["att_a"] });
		await coordinator.search(
			mockCtx,
			mem,
			{ ...REVIEW6_BASE_SETTINGS, external_search: false },
			{},
			{ runId: "r8_p11_search", attachmentIds: ["att_b"] },
		);
		const implicitB = await coordinator.search(
			mockCtx,
			mem,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r8_p11_search", engines: ["trace_moe"] },
		);
		assert.equal(implicitB.hits[0]?.title, "Show B");

		await coordinator.search(
			mockCtx,
			mem,
			{ ...REVIEW6_BASE_SETTINGS, external_search: false },
			{},
			{ runId: "r8_p11_search", artifactIds: ["art_c"] },
		);
		const implicitC = await coordinator.search(
			mockCtx,
			mem,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r8_p11_search", engines: ["trace_moe"] },
		);
		assert.equal(implicitC.hits[0]?.title, "Show C");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #8 P1-2: cached search aborts cleanly when blocked behind withStoreLock with zero cache writes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r8-p12-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
		const sha = sha256Hex(bytes);

		let fetchCalls = 0;
		const makeCtx = (fetchImpl: (url: string, opts?: { signal?: AbortSignal }) => Promise<unknown>) =>
			({
				signal: new AbortController().signal,
				t: (key: string) => key,
				media: {
					dhash: async () => ({ sha256: sha, dhash: "1111111111111111", lowEntropy: false }),
					readAttachment: async () => ({ bytes, mimeType: "image/jpeg", sha256: sha }),
					saveArtifact: async () => ({ artifactId: "art_1", path: "/tmp/1.jpg", reviewPath: "/tmp/1.jpg" }),
					makeThumb: async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mimeType: "image/jpeg" }),
				},
				http: { fetch: fetchImpl },
			}) as unknown as Parameters<SearchCoordinator["search"]>[0];

		// Part A: Abort while getCacheEntry is waiting on withStoreLock.
		let lockHeld!: () => void;
		const inLock = new Promise<void>((resolve) => {
			lockHeld = resolve;
		});
		let releaseLock!: () => void;
		const lockGate = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		let holderDone = false;
		const holder = withStoreLock(dir, async () => {
			lockHeld();
			await lockGate;
		}).finally(() => {
			holderDone = true;
		});
		await inLock;

		const ac = new AbortController();
		const ctxGet = makeCtx(async () => {
			fetchCalls++;
			throw new Error("fetch must not run after abort during getCacheEntry");
		});
		const pendingGet = coordinator.search(
			ctxGet,
			mem,
			{ ...REVIEW6_BASE_SETTINGS, cache_hours: 24 },
			{},
			{ runId: "r8_cache_get", attachmentIds: ["att_1"], engines: ["trace_moe"] },
			ac.signal,
		);

		await new Promise((r) => setTimeout(r, 20));
		ac.abort(new DOMException("aborted during cache get", "AbortError"));
		await assert.rejects(
			() => pendingGet,
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
		assert.equal(holderDone, false, "search must reject before lock holder finishes");

		releaseLock();
		await holder;
		assert.equal(fetchCalls, 0);
		assert.equal(existsSync(join(dir, "cache.json")), false);

		// Part B: Abort while setCacheEntry is waiting on withStoreLock.
		let lockHeld2!: () => void;
		const inLock2 = new Promise<void>((resolve) => {
			lockHeld2 = resolve;
		});
		let releaseLock2!: () => void;
		const lockGate2 = new Promise<void>((resolve) => {
			releaseLock2 = resolve;
		});
		let holder2Done = false;
		let holder2!: Promise<void>;
		let fetchReturned!: () => void;
		const afterFetch = new Promise<void>((resolve) => {
			fetchReturned = resolve;
		});

		const ac2 = new AbortController();
		const ctxSet = makeCtx(async () => {
			holder2 = withStoreLock(dir, async () => {
				lockHeld2();
				await lockGate2;
			}).finally(() => {
				holder2Done = true;
			});
			await inLock2;
			queueMicrotask(fetchReturned);
			return {
				ok: true,
				status: 200,
				headers: {},
				bytes: Buffer.from(
					JSON.stringify({
						result: [{ anilist: { id: 42, title: { english: "Cached Show" } }, episode: 1, from: 10, similarity: 0.95 }],
					}),
				),
			};
		});

		const pendingSet = coordinator.search(
			ctxSet,
			mem,
			{ ...REVIEW6_BASE_SETTINGS, cache_hours: 24 },
			{},
			{ runId: "r8_cache_set", attachmentIds: ["att_1"], engines: ["trace_moe"] },
			ac2.signal,
		);
		await afterFetch;
		await new Promise((r) => setTimeout(r, 20));
		ac2.abort(new DOMException("aborted during cache set", "AbortError"));
		await assert.rejects(
			() => pendingSet,
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
		assert.equal(holder2Done, false, "search must reject before setCacheEntry lock holder finishes");

		releaseLock2();
		await holder2;
		assert.equal(existsSync(join(dir, "cache.json")), false);

		const after = await withStoreLock(dir, () => "ok");
		assert.equal(after, "ok");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #9 P1: first implicit search after clearArtifactReferences loads sourceAttachments, regenerates thumbnail, and invokes image provider", async () => {
	const dir = mkdtempSync(join(tmpdir(), "scene-finder-r9-p1-"));
	try {
		const mem = new SceneMemoryManager(dir);
		const coordinator = new SearchCoordinator();
		const bytesA = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("R9_SOURCE_FALLBACK")]);
		const shaA = sha256Hex(bytesA);
		const thumbA = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x09, 0xd9]);

		let readAttachmentCalls = 0;
		let providerCalls = 0;
		let makeThumbRefs: { attachmentId?: string; artifactId?: string }[] = [];
		let abortOnThumb: AbortController | undefined;

		const mockCtx = {
			signal: new AbortController().signal,
			t: (key: string) => key,
			media: {
				dhash: async () => ({ sha256: shaA, dhash: "1111111111111111", lowEntropy: false }),
				readAttachment: async (attachmentId: string) => {
					readAttachmentCalls++;
					return { attachmentId, bytes: bytesA, mimeType: "image/jpeg", sha256: shaA };
				},
				saveArtifact: async () => ({ artifactId: "saved_r9", path: "/tmp/saved_r9.jpg", reviewPath: "/tmp/saved_r9.jpg" }),
				makeThumb: async (ref: { attachmentId?: string; artifactId?: string }) => {
					makeThumbRefs.push({ attachmentId: ref.attachmentId, artifactId: ref.artifactId });
					if (abortOnThumb) {
						abortOnThumb.abort(new DOMException("aborted during source fallback makeThumb", "AbortError"));
						throw new DOMException("aborted during source fallback makeThumb", "AbortError");
					}
					return { bytes: thumbA, mimeType: "image/jpeg" as const };
				},
			},
			http: {
				fetch: async () => {
					providerCalls++;
					return {
						ok: true,
						status: 200,
						headers: {},
						bytes: Buffer.from(
							JSON.stringify({
								result: [{ anilist: { id: 909, title: { english: "Recovered Source Show" } }, episode: 4, from: 99, similarity: 0.96 }],
							}),
						),
					};
				},
			},
		} as unknown as Parameters<SearchCoordinator["search"]>[0];

		// 1. Explicit attachment search.
		const explicitRes = await coordinator.search(
			mockCtx,
			mem,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r9_p1", attachmentIds: ["att_a"], engines: ["trace_moe"] },
		);
		assert.equal(explicitRes.enginesRun[0]?.status, "ok");
		assert.equal(explicitRes.hits[0]?.title, "Recovered Source Show");

		// 2. Clear artifact references (as cache_clear does), keeping sourceAttachments.
		mem.clearArtifactReferences();
		const clearedRun = mem.getRun("r9_p1")!;
		assert.deepEqual(clearedRun.preparedFrames, []);
		assert.equal(clearedRun.lastSearchedFrames, undefined);
		assert.equal(clearedRun.thumbBytes, undefined);
		assert.equal(clearedRun.lastSearchedThumbBytes, undefined);
		assert.deepEqual(clearedRun.sourceAttachments.map((a) => a.attachmentId), ["att_a"]);

		// 3. First implicit search after clearing artifact references.
		readAttachmentCalls = 0;
		providerCalls = 0;
		makeThumbRefs = [];

		const implicitRes = await coordinator.search(
			mockCtx,
			mem,
			REVIEW6_BASE_SETTINGS,
			{},
			{ runId: "r9_p1", engines: ["trace_moe"] },
		);

		// 4. Verify attachment was read, thumbnail regenerated, and provider invoked on the first implicit search.
		assert.ok(readAttachmentCalls >= 1, `expected readAttachment to be called >= 1 time, got ${readAttachmentCalls}`);
		assert.ok(providerCalls >= 1, `expected image provider to be called >= 1 time, got ${providerCalls}`);
		assert.equal(implicitRes.enginesRun[0]?.engineId, "trace_moe");
		assert.equal(implicitRes.enginesRun[0]?.status, "ok");
		assert.equal(implicitRes.hits[0]?.title, "Recovered Source Show");
		assert.deepEqual(makeThumbRefs, [{ attachmentId: "att_a", artifactId: undefined }]);
		assert.deepEqual(implicitRes.stagedSnapshot.thumbBytes, thumbA);
		assert.deepEqual(implicitRes.stagedSnapshot.sourceAttachments.map((a) => a.attachmentId), ["att_a"]);
		assert.equal(implicitRes.stagedSnapshot.images[0]?.sourceAttachmentId, "att_a");
		assert.deepEqual(mem.getRun("r9_p1")?.lastSearchedThumbBytes, thumbA);

		// 5. Abort during source-only thumbnail regeneration rethrows cleanly without calling provider.
		mem.clearArtifactReferences();
		let abortProviderCalls = 0;
		abortOnThumb = new AbortController();
		const abortCtx = {
			...mockCtx,
			http: {
				fetch: async () => {
					abortProviderCalls++;
					throw new Error("provider must not run after abort during makeThumb");
				},
			},
		} as unknown as Parameters<SearchCoordinator["search"]>[0];
		await assert.rejects(
			() =>
				coordinator.search(
					abortCtx,
					mem,
					REVIEW6_BASE_SETTINGS,
					{},
					{ runId: "r9_p1", engines: ["trace_moe"] },
					abortOnThumb!.signal,
				),
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
		assert.equal(abortProviderCalls, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Issue #32: all Scene Finder operation schemas avoid tuple/numeric-union keywords and match expected JSON Schema shapes", async () => {
	const w = await createWorld();
	try {
		const ops = w.app.operations.list().filter((op) => op.plugin === "scene-finder");
		assert.ok(ops.length > 0, "expected registered scene-finder operations");
		const byName = new Map(ops.map((op) => [op.name, op]));
		for (const requiredName of [
			"scene-finder.prepare",
			"scene-finder.search",
			"scene-finder.memory",
			"scene-finder.identify",
			"scene-finder.memory_upsert",
		]) {
			assert.ok(byName.has(requiredName), `missing operation ${requiredName}`);
		}

		const walk = (value: unknown, path: string): void => {
			if (Array.isArray(value)) {
				for (const [i, item] of value.entries()) walk(item, `${path}[${i}]`);
				return;
			}
			if (!value || typeof value !== "object") return;
			const node = value as Record<string, unknown>;
			assert.equal("additionalItems" in node, false, `${path} must not contain additionalItems`);
			assert.equal("prefixItems" in node, false, `${path} must not contain prefixItems`);
			if ("items" in node) {
				assert.equal(Array.isArray(node.items), false, `${path}.items must not be an array`);
			}
			if ("const" in node) {
				assert.notEqual(typeof node.const, "number", `${path}.const must not be numeric`);
			}
			if ("anyOf" in node && Array.isArray(node.anyOf)) {
				for (const [i, branch] of node.anyOf.entries()) {
					if (branch && typeof branch === "object") {
						const b = branch as Record<string, unknown>;
						assert.notEqual(typeof b.const, "number", `${path}.anyOf[${i}].const must not be numeric`);
						assert.notEqual(b.type, "number", `${path}.anyOf[${i}].type must not be number`);
						assert.notEqual(b.type, "integer", `${path}.anyOf[${i}].type must not be integer`);
					}
				}
			}
			for (const [key, child] of Object.entries(node)) {
				walk(child, `${path}.${key}`);
			}
		};

		for (const op of ops) {
			walk(op.input, `${op.name}.input`);
		}

		const asObj = (v: unknown, label: string): Record<string, unknown> => {
			assert.ok(v && typeof v === "object" && !Array.isArray(v), `${label} must be an object`);
			return v as Record<string, unknown>;
		};
		const prop = (schema: unknown, key: string, label: string): Record<string, unknown> => {
			const obj = asObj(schema, label);
			const properties = asObj(obj.properties, `${label}.properties`);
			return asObj(properties[key], `${label}.properties.${key}`);
		};
		const assertScreenQuadSchema = (schema: Record<string, unknown>, label: string): void => {
			assert.equal(schema.type, "array", `${label}.type`);
			assert.equal(schema.minItems, 4, `${label}.minItems`);
			assert.equal(schema.maxItems, 4, `${label}.maxItems`);
			assert.equal("additionalItems" in schema, false, `${label}.additionalItems`);
			assert.equal("prefixItems" in schema, false, `${label}.prefixItems`);
			assert.equal(Array.isArray(schema.items), false, `${label}.items must not be an array`);
			const items = asObj(schema.items, `${label}.items`);
			assert.equal(items.type, "object", `${label}.items.type`);
			assert.deepEqual(items.required, ["x", "y"], `${label}.items.required`);
			const itemProps = asObj(items.properties, `${label}.items.properties`);
			assert.equal(asObj(itemProps.x, `${label}.items.properties.x`).type, "number");
			assert.equal(asObj(itemProps.y, `${label}.items.properties.y`).type, "number");
		};
		const assertEpisodeRangeSchema = (schema: Record<string, unknown>, label: string): void => {
			assert.equal(schema.type, "array", `${label}.type`);
			assert.equal(schema.minItems, 2, `${label}.minItems`);
			assert.equal(schema.maxItems, 2, `${label}.maxItems`);
			assert.equal("additionalItems" in schema, false, `${label}.additionalItems`);
			assert.equal("prefixItems" in schema, false, `${label}.prefixItems`);
			assert.equal(Array.isArray(schema.items), false, `${label}.items must not be an array`);
			const items = asObj(schema.items, `${label}.items`);
			assert.equal(items.type, "integer", `${label}.items.type`);
			assert.equal(items.minimum, 0, `${label}.items.minimum`);
		};

		const prepareInput = byName.get("scene-finder.prepare")!.input;
		const searchInput = byName.get("scene-finder.search")!.input;
		const memoryInput = byName.get("scene-finder.memory")!.input;
		const identifyInput = byName.get("scene-finder.identify")!.input;
		const memoryUpsertInput = byName.get("scene-finder.memory_upsert")!.input;

		assertScreenQuadSchema(prop(prepareInput, "screenQuad", "prepare"), "prepare.screenQuad");
		assertScreenQuadSchema(
			prop(prop(identifyInput, "overrideGeometry", "identify"), "screenQuad", "identify.overrideGeometry"),
			"identify.overrideGeometry.screenQuad",
		);
		assertScreenQuadSchema(
			prop(prop(memoryInput, "preset", "memory"), "screenQuad", "memory.preset"),
			"memory.preset.screenQuad",
		);
		assertScreenQuadSchema(
			prop(prop(memoryUpsertInput, "preset", "memory_upsert"), "screenQuad", "memory_upsert.preset"),
			"memory_upsert.preset.screenQuad",
		);

		assertEpisodeRangeSchema(
			prop(prop(memoryInput, "best", "memory"), "episodeRange", "memory.best"),
			"memory.best.episodeRange",
		);
		const candidatesSchema = prop(memoryInput, "candidates", "memory");
		assertEpisodeRangeSchema(
			prop(asObj(candidatesSchema.items, "memory.candidates.items"), "episodeRange", "memory.candidates.items"),
			"memory.candidates.items.episodeRange",
		);

		const cutBordersSchema = prop(searchInput, "cutBorders", "search");
		assert.equal(cutBordersSchema.type, "number");
		assert.equal(cutBordersSchema.minimum, 1);
		assert.equal(cutBordersSchema.maximum, 2);
		assert.equal(cutBordersSchema.multipleOf, 1);
		assert.equal("anyOf" in cutBordersSchema, false);
		assert.equal("const" in cutBordersSchema, false);
		assert.deepEqual(JSON.parse(JSON.stringify(cutBordersSchema)), {
			type: "number",
			minimum: 1,
			maximum: 2,
			multipleOf: 1,
		});
	} finally {
		await w.close();
	}
});

test("Issue #32: runtime validation accepts valid screenQuad/episodeRange/cutBorders and rejects invalid lengths and values", async () => {
	const w = await createWorld();
	try {
		const isInvalidInput = (err: unknown) => (err as { code?: string })?.code === "invalid_input";
		const validQuad = [
			{ x: 0.05, y: 0.05 },
			{ x: 0.95, y: 0.05 },
			{ x: 0.95, y: 0.95 },
			{ x: 0.05, y: 0.95 },
		];
		const quad3 = validQuad.slice(0, 3);
		const quad5 = [...validQuad, { x: 0.5, y: 0.5 }];
		const quadNonFinite = [{ x: Number.NaN, y: 0.05 }, ...validQuad.slice(1)];

		// Valid payloads via runOperation
		const prepRes = (
			await runOperation(
				w.app,
				"scene-finder.prepare",
				{ runId: "schema_valid_run", attachmentIds: [w.attScene.attachmentId], screenQuad: validQuad },
				{ actor: "owner:web" },
			)
		).output as { items: { screenQuad?: { x: number; y: number }[] }[] };
		assert.deepEqual(prepRes.items[0]?.screenQuad, validQuad);

		for (const cutBorders of [1, 2, "1", "2"]) {
			const searchRes = (
				await runOperation(
					w.app,
					"scene-finder.search",
					{ runId: "schema_valid_run", engines: ["trace_moe"], cutBorders },
					{ actor: "owner:web" },
				)
			).output as { enginesRun: { engineId: string; status: string }[] };
			assert.equal(searchRes.enginesRun[0]?.engineId, "trace_moe");
			assert.equal(searchRes.enginesRun[0]?.status, "ok");
		}

		const recorded = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{
					action: "record",
					runId: "schema_valid_run",
					mediaType: "anime",
					captureKind: "screenshot",
					best: {
						title: "Your Name.",
						kind: "anime",
						episodeRange: [1, 2],
						confidence: "confirmed",
						evidence: ["trace_moe: sim=0.96"],
					},
					candidates: [
						{
							title: "Other Anime",
							kind: "anime",
							episodeRange: [3, 4],
							confidence: "likely",
							evidence: ["trace_moe: sim=0.80"],
						},
					],
				},
				{ actor: "owner:web" },
			)
		).output as { historyId: string };
		const detail = (
			await runOperation(w.app, "scene-finder.history_get", { id: recorded.historyId }, { actor: "owner:web" })
		).output as { best?: { episodeRange?: number[] }; candidates: { episodeRange?: number[] }[] };
		assert.deepEqual(detail.best?.episodeRange, [1, 2]);
		assert.deepEqual(detail.candidates[0]?.episodeRange, [3, 4]);

		const feedbackRes = (
			await runOperation(
				w.app,
				"scene-finder.memory",
				{ action: "feedback", feedback: "confirmed", preset: { key: "fb_quad", screenQuad: validQuad } },
				{ actor: "owner:web" },
			)
		).output as { preset?: { screenQuad?: { x: number; y: number }[] } };
		assert.deepEqual(feedbackRes.preset?.screenQuad, validQuad);

		const upsertRes = (
			await runOperation(
				w.app,
				"scene-finder.memory_upsert",
				{ kind: "preset", preset: { key: "upsert_quad", screenQuad: validQuad } },
				{ actor: "owner:web" },
			)
		).output as { screenQuad?: { x: number; y: number }[] };
		assert.deepEqual(upsertRes.screenQuad, validQuad);

		const identifyRes = (
			await runOperation(
				w.app,
				"scene-finder.identify",
				{
					runId: "schema_valid_id",
					attachmentIds: [w.attBlack.attachmentId],
					skipDiagnosis: true,
					overrideGeometry: { screenQuad: validQuad, aspectHint: "16:9" },
				},
				{ actor: "owner:web" },
			)
		).output as { runId: string };
		assert.equal(identifyRes.runId, "schema_valid_id");

		// Invalid payloads via runOperation
		for (const badQuad of [quad3, quad5]) {
			await assert.rejects(
				() =>
					runOperation(
						w.app,
						"scene-finder.prepare",
						{ runId: "schema_bad_prep", attachmentIds: [w.attScene.attachmentId], screenQuad: badQuad },
						{ actor: "owner:web" },
					),
				isInvalidInput,
			);
			await assert.rejects(
				() =>
					runOperation(
						w.app,
						"scene-finder.identify",
						{
							runId: "schema_bad_id",
							attachmentIds: [w.attBlack.attachmentId],
							skipDiagnosis: true,
							overrideGeometry: { screenQuad: badQuad },
						},
						{ actor: "owner:web" },
					),
				isInvalidInput,
			);
			await assert.rejects(
				() =>
					runOperation(
						w.app,
						"scene-finder.memory_upsert",
						{ kind: "preset", preset: { key: `bad_${badQuad.length}`, screenQuad: badQuad } },
						{ actor: "owner:web" },
					),
				isInvalidInput,
			);
			await assert.rejects(
				() =>
					runOperation(
						w.app,
						"scene-finder.memory",
						{
							action: "feedback",
							feedback: "confirmed",
							preset: { key: `bad_fb_${badQuad.length}`, screenQuad: badQuad },
						},
						{ actor: "owner:web" },
					),
				isInvalidInput,
			);
		}

		for (const badRange of [[1], [1, 2, 3], [-1, 2], [0, Number.MAX_SAFE_INTEGER + 2]]) {
			await assert.rejects(
				() =>
					runOperation(
						w.app,
						"scene-finder.memory",
						{
							action: "record",
							runId: "schema_valid_run",
							mediaType: "anime",
							captureKind: "screenshot",
							best: { title: "Bad Best", kind: "anime", episodeRange: badRange, confidence: "likely" },
							candidates: [],
						},
						{ actor: "owner:web" },
					),
				isInvalidInput,
			);
		}
		for (const badRange of [[1], [1, 2, 3]]) {
			await assert.rejects(
				() =>
					runOperation(
						w.app,
						"scene-finder.memory",
						{
							action: "record",
							runId: "schema_valid_run",
							mediaType: "anime",
							captureKind: "screenshot",
							candidates: [{ title: "Bad Candidate", kind: "anime", episodeRange: badRange, confidence: "likely" }],
						},
						{ actor: "owner:web" },
					),
				isInvalidInput,
			);
		}

		for (const badCutBorders of [0, 3, 1.5, 2.8, "1.5"]) {
			await assert.rejects(
				() =>
					runOperation(
						w.app,
						"scene-finder.search",
						{ runId: "schema_valid_run", engines: ["trace_moe"], cutBorders: badCutBorders },
						{ actor: "owner:web" },
					),
				isInvalidInput,
			);
		}

		// Direct op.run checks bypassing TypeBox prepareInput
		const ctxFor = (name: string) => ({ app: w.app, actor: "owner:web", requestId: `direct_${name}` });
		const prepareOp = w.app.operations.get("scene-finder.prepare")!;
		const identifyOp = w.app.operations.get("scene-finder.identify")!;
		const memoryOp = w.app.operations.get("scene-finder.memory")!;
		const upsertOp = w.app.operations.get("scene-finder.memory_upsert")!;
		const searchOp = w.app.operations.get("scene-finder.search")!;

		for (const [label, badQuad] of [
			["quad3", quad3],
			["quad5", quad5],
			["quadNonFinite", quadNonFinite],
		] as const) {
			await assert.rejects(
				() =>
					prepareOp.run(ctxFor(`prep_${label}`), {
						runId: "schema_direct_prep",
						attachmentIds: [w.attScene.attachmentId],
						screenQuad: badQuad,
					}),
				isInvalidInput,
			);
			await assert.rejects(
				() =>
					identifyOp.run(ctxFor(`id_${label}`), {
						runId: "schema_direct_id",
						attachmentIds: [w.attBlack.attachmentId],
						skipDiagnosis: true,
						overrideGeometry: { screenQuad: badQuad },
					}),
				isInvalidInput,
			);
			await assert.rejects(
				() =>
					memoryOp.run(ctxFor(`fb_${label}`), {
						action: "feedback",
						feedback: "confirmed",
						preset: { key: `direct_fb_${label}`, screenQuad: badQuad },
					}),
				isInvalidInput,
			);
			await assert.rejects(
				() =>
					upsertOp.run(ctxFor(`upsert_${label}`), {
						kind: "preset",
						preset: { key: `direct_upsert_${label}`, screenQuad: badQuad },
					}),
				isInvalidInput,
			);
		}

		for (const [i, badRange] of [
			[1],
			[1, 2, 3],
			[-1, 2],
			[1.5, 2],
		].entries()) {
			await assert.rejects(
				() =>
					memoryOp.run(ctxFor(`rec_best_${i}`), {
						action: "record",
						runId: "schema_valid_run",
						mediaType: "anime",
						captureKind: "screenshot",
						best: { title: "Bad Best", kind: "anime", episodeRange: badRange, confidence: "likely" },
						candidates: [],
					}),
				isInvalidInput,
			);
			await assert.rejects(
				() =>
					memoryOp.run(ctxFor(`rec_cand_${i}`), {
						action: "record",
						runId: "schema_valid_run",
						mediaType: "anime",
						captureKind: "screenshot",
						candidates: [{ title: "Bad Candidate", kind: "anime", episodeRange: badRange, confidence: "likely" }],
					}),
				isInvalidInput,
			);
		}

		for (const badCutBorders of [0, 3, 1.5, 2.8]) {
			await assert.rejects(
				() =>
					searchOp.run(ctxFor(`search_${String(badCutBorders)}`), {
						runId: "schema_valid_run",
						engines: ["trace_moe"],
						cutBorders: badCutBorders,
					}),
				isInvalidInput,
			);
		}
	} finally {
		await w.close();
	}
});
