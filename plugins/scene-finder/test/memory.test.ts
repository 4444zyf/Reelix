import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OperationError } from "@reelix/plugin";
import { lookupAniListMapping, mapAniListEpisode, parseAnimeMappingPayload } from "../src/anime-map.ts";
import { MAX_CACHE_ENTRIES, buildCacheKey, getCacheEntry, sanitizeHitsForCache, setCacheEntry } from "../src/cache.ts";
import { enforceProvenance, fuseCandidates } from "../src/grounding.ts";
import { SceneMemoryManager, effectiveBestOf } from "../src/memory.ts";
import {
	MAX_OPEN_PROPOSALS,
	MAX_PLAYBOOK_BYTES,
	MAX_PLAYBOOK_RULES,
	MAX_SNAPSHOTS,
	applyProposal,
	editPlaybook,
	getPlaybook,
	listProposals,
	previewProposalApply,
	proposeRule,
	rollbackPlaybook,
} from "../src/playbook.ts";
import { HISTORY_CORRUPT_LOCK, computeGroupSha256, hammingDistanceHex, isHistoryFile, isHistoryRecord, recoverStore, sha256Hex, withStoreLock } from "../src/store.ts";
import type { EngineHit, HistoryRecord, PlaybookApplyTx } from "../src/types.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "scene-finder-mem-"));
}

test("withStoreLock serializes concurrent writes without lost updates", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				mem.upsertMemory({
					kind: "correction",
					mediaType: "anime",
					confusedFrom: `Wrong ${i}`,
					actualTitle: `Right ${i}`,
					visualCues: [`cue${i}`],
				}),
			),
		);
		assert.equal(mem.listMemory().corrections.length, 20);

		const order: string[] = [];
		await Promise.all([
			withStoreLock(dir, async () => {
				order.push("start-1");
				await new Promise((r) => setTimeout(r, 20));
				order.push("end-1");
			}),
			withStoreLock(dir, () => {
				order.push("start-2");
				order.push("end-2");
			}),
		]);
		assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("recoverStore removes stale .tmp.* files and orphan thumbnails", async () => {
	const dir = tempDir();
	try {
		await recoverStore(dir);
		writeFileSync(join(dir, "history.json.tmp.abcdef"), "{}");
		writeFileSync(join(dir, "thumbs", "orphan.jpg"), "junk");
		writeFileSync(join(dir, "thumbs", "keep.jpg.tmp.123456"), "junk");

		const res = await recoverStore(dir);
		assert.equal(res.tempRemoved, 2);
		assert.equal(res.orphanThumbsRemoved, 1);
		assert.deepEqual(readdirSync(join(dir, "thumbs")), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("hammingDistanceHex uses full 64-bit BigInt (bits above 32 are counted)", () => {
	assert.equal(hammingDistanceHex("8000000000000000", "0000000000000000"), 1);
	assert.equal(hammingDistanceHex("ffffffff00000000", "0000000000000000"), 32);
	assert.equal(hammingDistanceHex("ffffffffffffffff", "0000000000000000"), 64);
	assert.throws(() => hammingDistanceHex("1234", "1234"));
});

test("dHash candidate recall skips lowEntropy hashes and enforces distance <= 6", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const run1 = mem.getOrCreateRun("run_detail");
		run1.sourceAttachments.push({
			attachmentId: "a1",
			sha256: sha256Hex("detail-1"),
			dhash: "f000000000000000",
			lowEntropy: false,
		});
		await mem.recordHistory(
			{
				runId: run1.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Detail Show", kind: "anime", confidence: "confirmed" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		const run2 = mem.getOrCreateRun("run_black");
		run2.sourceAttachments.push({
			attachmentId: "a2",
			sha256: sha256Hex("black-1"),
			dhash: "0000000000000000",
			lowEntropy: true,
		});
		await mem.recordHistory(
			{
				runId: run2.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Black Frame", kind: "anime", confidence: "guess" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		// Differ by 2 high bits -> recalled!
		const near = mem.recall({
			hashes: [{ sha256: sha256Hex("probe-near"), dhash: "c000000000000000", lowEntropy: false }],
		});
		assert.equal(near.nearMatches.length, 1);
		assert.equal(near.nearMatches[0]!.distance, 2);
		assert.equal(near.nearMatches[0]!.record.best?.title, "Detail Show");

		// Low entropy probe skips near recall entirely.
		const low = mem.recall({
			hashes: [{ sha256: sha256Hex("probe-black"), dhash: "0000000000000000", lowEntropy: true }],
		});
		assert.equal(low.nearMatches.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("history_limit = 0 writes nothing to disk, keeps 30-min ephemeral ref, and allows direct L2 feedback", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const run = mem.getOrCreateRun("run_ephemeral");
		run.thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
		run.sourceAttachments.push({
			attachmentId: "a1",
			sha256: sha256Hex("eph"),
			dhash: "aaaaaaaaaaaaaaaa",
			lowEntropy: false,
		});
		const rec = await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "movie",
				captureKind: "screenshot",
				best: { title: "Ephemeral Film", kind: "movie", confidence: "likely" },
				candidates: [],
			},
			{ historyLimit: 0 },
		);
		assert.equal(rec.ephemeral, true);
		assert.equal(existsSync(join(dir, "history.json")), false);

		// Idempotent repeat returns same historyId.
		const repeat = await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "movie",
				captureKind: "screenshot",
				best: { title: "Ephemeral Film", kind: "movie", confidence: "likely" },
				candidates: [],
			},
			{ historyLimit: 0 },
		);
		assert.equal(repeat.repeated, true);
		assert.equal(repeat.historyId, rec.historyId);

		// Ephemeral record is readable for detail views.
		assert.equal(mem.getHistory(rec.historyId)?.ephemeral, true);

		// Direct feedback without historyId works cleanly and is idempotent.
		const fb1 = await mem.recordFeedback(
			{
				feedback: "corrected",
				mediaType: "movie",
				confusedFrom: "Wrong Film",
				correctedTo: { title: "Real Film" },
				reason: "poster confusion",
			},
			{ historyLimit: 0, autoPropose: true, minRepeats: 2 },
		);
		assert.equal(fb1.repeated, false);
		assert.equal(fb1.repeatCount, 1);

		const fb2 = await mem.recordFeedback(
			{
				feedback: "corrected",
				mediaType: "movie",
				confusedFrom: "Wrong Film",
				correctedTo: { title: "Real Film" },
				reason: "poster confusion",
			},
			{ historyLimit: 0, autoPropose: true, minRepeats: 2 },
		);
		assert.equal(fb2.repeated, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pinned <= floor(history_limit * 0.5) and cascade delete marks proposal evidenceIds deleted: true", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const ids: string[] = [];
		for (let i = 0; i < 4; i++) {
			const run = mem.getOrCreateRun(`run_p_${i}`);
			run.thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
			run.sourceAttachments.push({
				attachmentId: `a${i}`,
				sha256: sha256Hex(`p${i}`),
				dhash: `00000000000000${i}0`,
				lowEntropy: false,
			});
			const r = await mem.recordHistory(
				{
					runId: run.runId,
					mediaType: "anime",
					captureKind: "screenshot",
					best: { title: `Show ${i}`, kind: "anime", confidence: "confirmed" },
					candidates: [],
				},
				{ historyLimit: 4 },
			);
			ids.push(r.historyId);
		}

		// Max pinned for history_limit=4 is floor(4 * 0.5) = 2.
		await mem.setPinned(ids[0]!, true, 4);
		await mem.setPinned(ids[1]!, true, 4);
		await assert.rejects(() => mem.setPinned(ids[2]!, true, 4), /pin_limit|At most 2/);

		const prop = await proposeRule(dir, {
			title: "Test rule",
			op: "add",
			ruleText: "Check preview frame before confirming borderline trace.moe hits.",
			rationale: "Avoid false positives.",
			evidenceIds: [ids[0]!, ids[1]!],
		});
		assert.equal(prop.proposal.evidenceIds.length, 2);

		const del = await mem.deleteHistory(ids[0]!);
		assert.equal(del.deleted, true);
		assert.equal(del.evidenceMarked, 1);
		assert.equal(existsSync(join(dir, "thumbs", `${ids[0]!}.jpg`)), false);

		const updated = listProposals(dir, "open").proposals[0]!;
		assert.deepEqual(updated.evidenceIds, [{ id: ids[0]!, deleted: true }, { id: ids[1]! }]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cache strips signed preview URLs and enforces LRU cap of 500 entries", async () => {
	const dir = tempDir();
	try {
		const hit: EngineHit = {
			engineId: "trace_moe",
			title: "Your Name.",
			kind: "anime",
			score: 0.95,
			url: "https://media.trace.moe/image/123?token=secret-signed",
			previewArtifactId: "art_tmp",
			previewReviewPath: "/tmp/review.jpg",
		};
		const clean = sanitizeHitsForCache([hit]);
		assert.equal(clean[0]!.url, undefined);
		assert.equal(clean[0]!.previewArtifactId, undefined);
		assert.equal(clean[0]!.previewReviewPath, undefined);

		const key = buildCacheKey({
			engineId: "trace_moe",
			processedSha256: "abc",
			cutBorders: 1,
		});
		await setCacheEntry(dir, { engineId: "trace_moe", processedSha256: "abc", cutBorders: 1 }, [hit], 24);
		const got = await getCacheEntry(dir, key, 24);
		assert.equal(got?.hits[0]?.url, undefined);
		assert.equal(MAX_CACHE_ENTRIES, 500);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("playbook enforces limits, proposal idempotency, hash binding, snapshots (<=20) and rollback", async () => {
	const dir = tempDir();
	try {
		// Limits
		await assert.rejects(() => editPlaybook(dir, "x".repeat(MAX_PLAYBOOK_BYTES + 1)), /4096/);
		const tooManyRules = Array.from({ length: MAX_PLAYBOOK_RULES + 1 }, (_, i) => `- [R${i}] rule`).join("\n");
		await assert.rejects(() => editPlaybook(dir, tooManyRules), /25/);

		// Idempotent propose_rule on ruleFingerprint
		const p1 = await proposeRule(dir, {
			title: "Rule 1",
			op: "add",
			ruleText: "Prefer Google Vision for live-action stills.",
			rationale: "Higher accuracy.",
			evidenceIds: ["h1"],
		});
		const p2 = await proposeRule(dir, {
			title: "Rule 1 dup",
			op: "add",
			ruleText: "Prefer Google Vision for live-action stills.",
			rationale: "Same rule.",
			evidenceIds: ["h2"],
		});
		assert.equal(p2.repeated, true);
		assert.equal(p2.proposal.id, p1.proposal.id);
		assert.equal(p2.proposal.evidenceIds.length, 2);

		// Preview and hash mismatch check
		const preview = await previewProposalApply(dir, p1.proposal.id);
		const target = preview.target as { proposalId: string; baseVersion: number; proposedContentHash: string };
		await assert.rejects(
			() =>
				applyProposal(dir, {
					proposalId: target.proposalId,
					baseVersion: target.baseVersion,
					proposedContentHash: "0000000000000000",
				}),
			/hash/i,
		);

		// Apply with valid binding
		const applied = await applyProposal(dir, target);
		assert.equal(applied.version, 1);
		assert.match(getPlaybook(dir).content, /Prefer Google Vision/);

		// Version conflict check
		const p3 = await proposeRule(dir, {
			title: "Rule 2",
			op: "add",
			ruleText: "Never crop subtitles for trace.moe.",
			rationale: "Preserves 8x8 layout.",
			evidenceIds: [],
		});
		await assert.rejects(
			() => applyProposal(dir, { proposalId: p3.proposal.id, baseVersion: 0 }),
			/changed/i,
		);

		// Open proposal cap = 20
		for (let i = 0; i < MAX_OPEN_PROPOSALS - 1; i++) {
			await proposeRule(dir, {
				title: `Cap ${i}`,
				op: "add",
				ruleText: `Unique rule number ${i}.`,
				rationale: "Testing cap.",
				evidenceIds: [],
			});
		}
		await assert.rejects(
			() =>
				proposeRule(dir, {
					title: "Overflow",
					op: "add",
					ruleText: "One too many rules.",
					rationale: "Testing cap.",
					evidenceIds: [],
				}),
			/20 open/,
		);

		// Snapshots capped at 20 + rollback works
		for (let i = 0; i < 24; i++) {
			await editPlaybook(dir, `- [R001] version ${i}`);
		}
		const state = getPlaybook(dir);
		assert.equal(state.history.length, MAX_SNAPSHOTS);
		const snap = state.history[0]!;
		const rolled = await rollbackPlaybook(dir, snap.version);
		assert.equal(rolled.content, snap.content);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("anime-map parses Fribb and PlexAniBridge entries safely", () => {
	const dir = tempDir();
	try {
		const parsed = parseAnimeMappingPayload([
			{ anilist_id: 21519, themoviedb_id: 372058, type: "MOVIE" },
			{ anilist_id: 11061, tmdb_show_id: 46298, tmdb_season: 2, episode_offset: -12 },
			{ anilist_id: -1, themoviedb_id: 999 },
		]);
		assert.equal(parsed["21519"]?.tmdbId, 372058);
		assert.equal(parsed["21519"]?.kind, "movie");
		assert.deepEqual(mapAniListEpisode(parsed["11061"]!, 15), { reelixId: "tv:46298", season: 2, episode: 3 });
		assert.equal(parsed["-1"], undefined);
		assert.equal(lookupAniListMapping(dir, 21519), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("grounding enforces provenance iron rule (never keeps timestamp or unbacked season/episode)", () => {
	const stripped = enforceProvenance({
		title: "Test",
		kind: "movie",
		timestampS: 42.5,
		season: 1,
		episode: 3,
		confidence: "confirmed",
	});
	assert.equal(stripped.timestampS, undefined);
	assert.equal(stripped.timestampSource, undefined);
	assert.equal(stripped.season, undefined);
	assert.equal(stripped.episode, undefined);
	assert.equal(stripped.confidence, "likely");

	// Backed by owner_correction preserves season/episode only when allowOwnerCorrection is enabled.
	const backed = enforceProvenance(
		{
			title: "Show",
			kind: "tv",
			season: 2,
			episode: 5,
			confidence: "likely",
			evidence: ["owner_correction"],
		},
		{ allowOwnerCorrection: true },
	);
	assert.equal(backed.season, 2);
	assert.equal(backed.episode, 5);
	assert.deepEqual(backed.evidence, ["owner_correction"]);

	// Without allowOwnerCorrection, owner_correction is stripped along with season/episode and confirmed downgrades.
	const unallowedOwner = enforceProvenance({
		title: "Show",
		kind: "tv",
		season: 2,
		episode: 5,
		confidence: "confirmed",
		evidence: ["owner_correction"],
	});
	assert.deepEqual(unallowedOwner.evidence, []);
	assert.equal(unallowedOwner.season, undefined);
	assert.equal(unallowedOwner.episode, undefined);
	assert.equal(unallowedOwner.confidence, "likely");

	const fused = fuseCandidates([], [], { title: "Guess Movie", year: 2001, kind: "movie" });
	assert.equal(fused[0]?.confidence, "guess");
	assert.equal(fused[0]?.timestampS, undefined);
});

test("whole-group SHA-256 exact match vs single-image overlap in nearMatches", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const shaA = sha256Hex("img-a");
		const shaB = sha256Hex("img-b");
		const run = mem.getOrCreateRun("run_pair");
		run.sourceAttachments.push(
			{ attachmentId: "a1", sha256: shaA, dhash: "1111111111111111", lowEntropy: false },
			{ attachmentId: "a2", sha256: shaB, dhash: "2222222222222222", lowEntropy: false },
		);
		await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Pair Show", kind: "anime", confidence: "confirmed" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		// Whole-group match (both images, reversed order) -> exactMatches.
		const exact = mem.recall({
			hashes: [
				{ sha256: shaB, dhash: "2222222222222222", lowEntropy: false },
				{ sha256: shaA, dhash: "1111111111111111", lowEntropy: false },
			],
		});
		assert.equal(exact.exactMatches.length, 1);
		assert.equal(exact.nearMatches.length, 0);

		// Single-image overlap only -> nearMatches with distance 0, NOT exactMatches.
		const partial = mem.recall({
			hashes: [{ sha256: shaA, dhash: "1111111111111111", lowEntropy: false }],
		});
		assert.equal(partial.exactMatches.length, 0);
		assert.equal(partial.nearMatches.length, 1);
		assert.equal(partial.nearMatches[0]!.distance, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tx.json crash recovery replays playbook transaction and corrupt history.json preserves thumbnails", async () => {
	const dir = tempDir();
	try {
		await recoverStore(dir);
		const tx: PlaybookApplyTx = {
			schemaVersion: 1,
			kind: "playbook_apply",
			createdAt: "2026-12-22T00:00:00.000Z",
			snapshot: {
				version: 0,
				content: "",
				contentHash: sha256Hex(""),
				bytes: 0,
				createdAt: "2026-12-22T00:00:00.000Z",
			},
			nextVersion: 1,
			nextUpdatedAt: "2026-12-22T00:00:00.000Z",
			nextPlaybookContent: "- [R001] Replayed rule from tx.json",
			proposalsFile: { schemaVersion: 1, proposals: [] },
		};
		writeFileSync(join(dir, "tx.json"), JSON.stringify(tx));
		writeFileSync(join(dir, "thumbs", "valid_keep.jpg"), "thumb-bytes");
		writeFileSync(join(dir, "history.json"), "{not-valid-json");

		const res = await recoverStore(dir);
		assert.equal(res.txReplayed, true);
		assert.equal(res.historyCorrupt, true);
		assert.equal(res.orphanThumbsRemoved, 0);
		assert.equal(existsSync(join(dir, "tx.json")), false);
		assert.match(getPlaybook(dir).content, /Replayed rule from tx\.json/);
		assert.equal(existsSync(join(dir, "thumbs", "valid_keep.jpg")), true, "valid thumbnails must be kept when history.json is corrupt");
		assert.ok(readdirSync(dir).some((name) => name.startsWith("history.json.corrupt.")));

		// Corrupt memory.json backs up and throws store_corrupt.
		writeFileSync(join(dir, "memory.json"), "[]");
		const mem = new SceneMemoryManager(dir);
		assert.throws(
			() => mem.listMemory(),
			(err: unknown) => err instanceof OperationError && err.code === "store_corrupt",
		);
		assert.ok(readdirSync(dir).some((name) => name.startsWith("memory.json.corrupt.")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("concurrent recordHistory (persisted and ephemeral) dedupes before engineStats and respects pin eviction", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const r1 = mem.getOrCreateRun("conc_persist");
		r1.enginesRun.push({ engineId: "trace_moe", status: "ok", durationMs: 100, cached: false, hitCount: 1 });
		r1.sourceAttachments.push({ attachmentId: "a1", sha256: sha256Hex("c1"), dhash: "1111111111111111", lowEntropy: false });
		const [pA, pB] = await Promise.all([
			mem.recordHistory(
				{
					runId: r1.runId,
					mediaType: "anime",
					captureKind: "screenshot",
					best: { title: "Unbacked", kind: "anime", season: 1, episode: 2, confidence: "confirmed" },
					candidates: [],
				},
				{ historyLimit: 10 },
			),
			mem.recordHistory(
				{
					runId: r1.runId,
					mediaType: "anime",
					captureKind: "screenshot",
					best: { title: "Unbacked", kind: "anime", season: 1, episode: 2, confidence: "confirmed" },
					candidates: [],
				},
				{ historyLimit: 10 },
			),
		]);
		assert.equal(pA.historyId, pB.historyId);
		assert.equal(pA.repeated || pB.repeated, true);
		assert.equal(pA.record.best?.season, undefined, "recordHistory must enforce provenance");
		assert.equal(mem.listMemory().engineStats.find((b) => b.engineId === "trace_moe")?.runs, 1);

		// Concurrent ephemeral (history_limit = 0)
		const r2 = mem.getOrCreateRun("conc_eph");
		r2.enginesRun.push({ engineId: "animetrace", status: "ok", durationMs: 50, cached: false, hitCount: 1 });
		r2.sourceAttachments.push({ attachmentId: "a2", sha256: sha256Hex("c2"), dhash: "2222222222222222", lowEntropy: false });
		const [eA, eB] = await Promise.all([
			mem.recordHistory(
				{ runId: r2.runId, mediaType: "anime", captureKind: "screenshot", candidates: [] },
				{ historyLimit: 0 },
			),
			mem.recordHistory(
				{ runId: r2.runId, mediaType: "anime", captureKind: "screenshot", candidates: [] },
				{ historyLimit: 0 },
			),
		]);
		assert.equal(eA.historyId, eB.historyId);
		assert.equal(eA.repeated || eB.repeated, true);
		assert.equal(mem.listMemory().engineStats.find((b) => b.engineId === "animetrace")?.runs, 1);

		// Ephemeral deleteHistory returns deleted: true and clears run refs.
		r2.identifyCompleted = { inputKey: "test-key", output: { historyId: eA.historyId } };
		const delEph = await mem.deleteHistory(eA.historyId);
		assert.equal(delEph.deleted, true);
		assert.equal(r2.recordedHistoryId, undefined);
		assert.equal(r2.identifyCompleted, undefined);

		// Pin eviction never evicts newly inserted record at index 0 even when history_limit = 1.
		await mem.setPinned(pA.historyId, true, 10);
		const r3 = mem.getOrCreateRun("pin_new");
		r3.sourceAttachments.push({ attachmentId: "a3", sha256: sha256Hex("c3"), dhash: "3333333333333333", lowEntropy: false });
		const inserted = await mem.recordHistory(
			{ runId: r3.runId, mediaType: "movie", captureKind: "screenshot", best: { title: "Newest", kind: "movie", confidence: "likely" }, candidates: [] },
			{ historyLimit: 1 },
		);
		const listed = mem.listHistory({ historyLimit: 1 });
		assert.equal(listed.items.length, 1);
		assert.equal(listed.items[0]!.id, inserted.historyId);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fuseCandidates groups by kind+year and preserves vlmGuess alongside engine hits", () => {
	const hits: EngineHit[] = [
		{ engineId: "google_vision", title: "Dune", kind: "movie", year: 2021, score: 0.7 },
		{ engineId: "serpapi_lens", title: "Dune", kind: "movie", year: 1984, score: 0.6 },
	];
	const fused = fuseCandidates(hits, [], { title: "Blade Runner", year: 1982, kind: "movie" });
	assert.equal(fused.filter((c) => c.title === "Dune").length, 2, "different years must stay separate");
	assert.ok(fused.some((c) => c.title === "Blade Runner" && c.confidence === "guess"), "vlmGuess must be retained");
});

test("engineStats credits confirmed only to ok+hitCount>0 and reconciles feedback switches", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const run = mem.getOrCreateRun("stats_reconcile");
		run.enginesRun.push(
			{ engineId: "trace_moe", status: "ok", durationMs: 80, cached: false, hitCount: 2 },
			{ engineId: "animetrace", status: "ok", durationMs: 40, cached: false, hitCount: 0 },
		);
		run.sourceAttachments.push({ attachmentId: "a1", sha256: sha256Hex("sr"), dhash: "4444444444444444", lowEntropy: false });
		const rec = await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Hit Show", kind: "anime", confidence: "confirmed", evidence: ["trace_moe"] },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		// Confirmed: trace_moe gets +1, animetrace (hitCount: 0) gets 0.
		await mem.recordFeedback({ historyId: rec.historyId, feedback: "confirmed" }, { historyLimit: 10, autoPropose: false, minRepeats: 2 });
		let stats = mem.listMemory().engineStats;
		assert.equal(stats.find((b) => b.engineId === "trace_moe")?.confirmed, 1);
		assert.equal(stats.find((b) => b.engineId === "animetrace")?.confirmed, 0);

		// Switch to wrong: trace_moe confirmed decrements to 0, wrong increments to 1.
		await mem.recordFeedback({ historyId: rec.historyId, feedback: "wrong" }, { historyLimit: 10, autoPropose: false, minRepeats: 2 });
		stats = mem.listMemory().engineStats;
		assert.equal(stats.find((b) => b.engineId === "trace_moe")?.confirmed, 0);
		assert.equal(stats.find((b) => b.engineId === "trace_moe")?.wrong, 1);
		assert.equal(stats.find((b) => b.engineId === "animetrace")?.wrong, 1);

		// Switch back to confirmed: wrong decrements to 0, confirmed increments to 1 on trace_moe only.
		await mem.recordFeedback({ historyId: rec.historyId, feedback: "confirmed" }, { historyLimit: 10, autoPropose: false, minRepeats: 2 });
		stats = mem.listMemory().engineStats;
		assert.equal(stats.find((b) => b.engineId === "trace_moe")?.confirmed, 1);
		assert.equal(stats.find((b) => b.engineId === "trace_moe")?.wrong, 0);
		assert.equal(stats.find((b) => b.engineId === "animetrace")?.wrong, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("two-startup corruption lock keeps thumbnails, blocks recordHistory, validates records, and clears on restore", async () => {
	const dir = tempDir();
	try {
		await recoverStore(dir);
		writeFileSync(join(dir, "thumbs", "keep_me.jpg"), "valid-thumb");
		writeFileSync(join(dir, "history.json"), "{broken");

		// Startup #1: backs up corrupt file, creates durable lock, keeps thumbnail.
		const s1 = await recoverStore(dir);
		assert.equal(s1.historyCorrupt, true);
		assert.equal(s1.orphanThumbsRemoved, 0);
		assert.equal(existsSync(join(dir, HISTORY_CORRUPT_LOCK)), true);
		assert.equal(existsSync(join(dir, "history.json")), false);
		assert.equal(existsSync(join(dir, "thumbs", "keep_me.jpg")), true);

		// Startup #2: history.json is now missing, lock still persists -> still corrupt, 0 thumbs deleted!
		const s2 = await recoverStore(dir);
		assert.equal(s2.historyCorrupt, true);
		assert.equal(s2.orphanThumbsRemoved, 0);
		assert.equal(existsSync(join(dir, HISTORY_CORRUPT_LOCK)), true);
		assert.equal(existsSync(join(dir, "thumbs", "keep_me.jpg")), true);

		// recordHistory must refuse to silently write an empty history over backed-up data.
		const mem = new SceneMemoryManager(dir);
		const run = mem.getOrCreateRun("blocked_write");
		run.sourceAttachments.push({ attachmentId: "a1", sha256: sha256Hex("b"), dhash: "1111111111111111", lowEntropy: false });
		await assert.rejects(
			() =>
				mem.recordHistory(
					{ runId: run.runId, mediaType: "movie", captureKind: "screenshot", candidates: [] },
					{ historyLimit: 10 },
				),
			(err: unknown) => err instanceof OperationError && err.code === "store_corrupt",
		);
		assert.equal(existsSync(join(dir, "history.json")), false);

		// Per-record schema validation rejects malformed record entries.
		assert.equal(isHistoryFile({ schemaVersion: 1, records: [{ id: 123 }] }), false);
		writeFileSync(
			join(dir, "history.json"),
			JSON.stringify({ schemaVersion: 1, records: [{ id: "bad", runId: "r1", mediaType: "movie", captureKind: "screenshot", groupSha256: "abc", images: [], hasThumb: false, feedback: "bogus" }] }),
		);
		const sBad = await recoverStore(dir);
		assert.equal(sBad.historyCorrupt, true);
		assert.equal(sBad.orphanThumbsRemoved, 0);
		assert.equal(existsSync(join(dir, "thumbs", "keep_me.jpg")), true);

		// Restoring valid history.json clears history.corrupt.lock on next recoverStore.
		writeFileSync(
			join(dir, "history.json"),
			JSON.stringify({
				schemaVersion: 1,
				records: [
					{
						id: "keep_me",
						runId: "r_ok",
						createdAt: "2026-12-22T00:00:00.000Z",
						updatedAt: "2026-12-22T00:00:00.000Z",
						mediaType: "movie",
						captureKind: "screenshot",
						groupSha256: computeGroupSha256([]),
						images: [],
						previewArtifactIds: [],
						enginesRun: [],
						candidates: [],
						feedback: "pending",
						pinned: false,
						hasThumb: true,
						appliedFeedbackHashes: [],
					},
				],
			}),
		);
		const sRestored = await recoverStore(dir);
		assert.equal(sRestored.historyCorrupt, false);
		assert.equal(existsSync(join(dir, HISTORY_CORRUPT_LOCK)), false);
		assert.equal(existsSync(join(dir, "thumbs", "keep_me.jpg")), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("strict enforceProvenance strips invalid timestamp before episode check, blocks vision-only episodes, and guards anilistEpisode", () => {
	// Invalid negative timestamp + recognized timestampSource + vision-only evidence
	const negTs = enforceProvenance({
		title: "Bad Timestamp",
		kind: "tv",
		timestampS: -5,
		timestampSource: "trace_moe",
		season: 1,
		episode: 2,
		confidence: "confirmed",
		evidence: ["vision_model"],
	});
	assert.equal(negTs.timestampS, undefined);
	assert.equal(negTs.timestampSource, undefined);
	assert.equal(negTs.season, undefined);
	assert.equal(negTs.episode, undefined);
	assert.equal(negTs.confidence, "likely");

	// google_vision-only evidence cannot back season, episode, or episodeRange
	const gvOnly = enforceProvenance({
		title: "Vision Only",
		kind: "tv",
		season: 1,
		episode: 3,
		episodeRange: [3, 4],
		confidence: "confirmed",
		evidence: ["google_vision (82%)"],
	});
	assert.equal(gvOnly.season, undefined);
	assert.equal(gvOnly.episode, undefined);
	assert.equal(gvOnly.episodeRange, undefined);
	assert.equal(gvOnly.confidence, "likely");

	// Unbacked anilistEpisode stripped; trace_moe-backed anilistEpisode preserved
	const badAnilist = enforceProvenance({
		title: "Anime Guess",
		kind: "anime",
		anilistEpisode: 7,
		confidence: "confirmed",
		evidence: ["animetrace"],
	});
	assert.equal(badAnilist.anilistEpisode, undefined);
	assert.equal(badAnilist.confidence, "likely");

	const goodAnilist = enforceProvenance({
		title: "Anime Match",
		kind: "anime",
		anilistEpisode: 7,
		confidence: "confirmed",
		evidence: ["trace_moe (95%)"],
	});
	assert.equal(goodAnilist.anilistEpisode, 7);

	// saucenao bare strips episode; saucenao:episode preserves episode
	const bareSauce = enforceProvenance({
		title: "Sauce",
		kind: "anime",
		episode: 4,
		confidence: "likely",
		evidence: ["saucenao (90%)"],
	});
	assert.equal(bareSauce.episode, undefined);
	const epSauce = enforceProvenance({
		title: "Sauce Ep",
		kind: "anime",
		episode: 4,
		confidence: "likely",
		evidence: ["saucenao (90%)", "saucenao:episode"],
	});
	assert.equal(epSauce.episode, 4);
});

test("fuseCandidates keeps 1990 movie separate from 2024 TV subtitle match and omits episode on merged ranges", () => {
	const hits: EngineHit[] = [
		{ engineId: "google_vision", title: "Echoes", kind: "movie", year: 1990, score: 0.6 },
		{ engineId: "serpapi_lens", title: "Echoes", kind: "tv", year: 2024, score: 0.72 },
		{ engineId: "google_vision", title: "Echoes", kind: "tv", year: 2024, score: 0.7 },
	];
	const fused = fuseCandidates(hits, [
		{
			titleId: "tv:4242",
			title: "Echoes",
			kind: "tv",
			year: 2024,
			season: 1,
			episodeRange: [1, 2],
			timestampS: 88,
			source: "local_subtitle",
			score: 0.91,
		},
	]);
	const tv2024 = fused.find((c) => c.kind === "tv" && c.year === 2024)!;
	const movie1990 = fused.find((c) => c.kind === "movie" && c.year === 1990)!;
	assert.equal(tv2024.confidence, "confirmed");
	assert.equal(tv2024.reelixId, "tv:4242");
	assert.deepEqual(tv2024.episodeRange, [1, 2]);
	assert.equal(tv2024.episode, undefined);
	assert.equal(tv2024.timestampS, 88);
	assert.equal(movie1990.confidence, "guess");
	assert.equal(movie1990.timestampS, undefined);
	assert.equal(movie1990.episodeRange, undefined);
});

test("preset geometry clears mutually exclusive fields, warnings persist bounded, evictedOrphanRunIds and clearArtifactReferences work", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		await mem.upsertMemory({
			kind: "preset",
			preset: {
				key: "living-room",
				screenQuad: [{ x: 10, y: 10 }, { x: 990, y: 10 }, { x: 990, y: 990 }, { x: 10, y: 990 }],
			},
		});
		let preset = mem.listMemory().capturePresets[0]!;
		assert.ok(preset.screenQuad);
		assert.equal(preset.cropBox, undefined);

		// Update with cropBox only -> screenQuad cleared!
		await mem.upsertMemory({
			kind: "preset",
			preset: { key: "living-room", cropBox: { x: 50, y: 50, w: 800, h: 600 } },
		});
		preset = mem.listMemory().capturePresets[0]!;
		assert.ok(preset.cropBox);
		assert.equal(preset.screenQuad, undefined);

		// Update with screenQuad only -> cropBox cleared!
		await mem.upsertMemory({
			kind: "preset",
			preset: {
				key: "living-room",
				screenQuad: [{ x: 20, y: 20 }, { x: 980, y: 20 }, { x: 980, y: 980 }, { x: 20, y: 980 }],
			},
		});
		preset = mem.listMemory().capturePresets[0]!;
		assert.ok(preset.screenQuad);
		assert.equal(preset.cropBox, undefined);

		// Warnings persisted and capped at 8; evictedOrphanRunIds returned when evicting oldest run.
		const r1 = mem.getOrCreateRun("orphan_1");
		r1.previewArtifactIds.push("art_prev");
		r1.sourceAttachments.push({ attachmentId: "a1", sha256: sha256Hex("o1"), dhash: "1111111111111111", lowEntropy: false });
		const rec1 = await mem.recordHistory(
			{
				runId: r1.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Show 1", kind: "anime", confidence: "confirmed" },
				candidates: [],
				warnings: Array.from({ length: 12 }, (_, i) => `warn ${i}`),
			},
			{ historyLimit: 1 },
		);
		assert.equal(rec1.record.warnings?.length, 8);
		assert.equal(effectiveBestOf(rec1.record)?.title, "Show 1");

		const r2 = mem.getOrCreateRun("orphan_2");
		r2.sourceAttachments.push({ attachmentId: "a2", sha256: sha256Hex("o2"), dhash: "2222222222222222", lowEntropy: false });
		const rec2 = await mem.recordHistory(
			{ runId: r2.runId, mediaType: "movie", captureKind: "screenshot", candidates: [] },
			{ historyLimit: 1 },
		);
		assert.deepEqual(rec2.evictedOrphanRunIds, ["orphan_1"]);

		// clearArtifactReferences wipes active RunState preparedFrames, lastSearchedFrames, thumbnails, identifyCompleted and previewArtifactIds.
		r1.preparedFrames = [{ artifactId: "a" } as never];
		r1.lastSearchedFrames = [{ originalSha256: sha256Hex("x"), originalDhash: "0000000000000000", originalLowEntropy: true, processedSha256: sha256Hex("x"), processedDhash: "0000000000000000", processedLowEntropy: true, width: 0, height: 0, applied: [], aspectHint: "unknown", mirrored: false, denoise: false }];
		r1.thumbBytes = new Uint8Array([1, 2, 3]);
		r1.lastSearchedThumbBytes = new Uint8Array([4, 5, 6]);
		r1.identifyCompleted = { inputKey: "k", output: { historyId: "h" } };
		mem.clearArtifactReferences();
		assert.deepEqual(r1.preparedFrames, []);
		assert.equal(r1.lastSearchedFrames, undefined);
		assert.equal(r1.thumbBytes, undefined);
		assert.equal(r1.lastSearchedThumbBytes, undefined);
		assert.deepEqual(r1.previewArtifactIds, []);
		assert.equal(r1.identifyCompleted, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P0-2: isHistoryFile validates all required/nested fields and lock write failure keeps history.json and thumbnails intact", async () => {
	const baseRecord = {
		id: "hist_1",
		runId: "run_1",
		createdAt: "2026-12-22T00:00:00.000Z",
		updatedAt: "2026-12-22T00:00:00.000Z",
		mediaType: "anime",
		captureKind: "screenshot",
		groupSha256: computeGroupSha256([sha256Hex("orig")]),
		images: [
			{
				width: 640,
				height: 360,
				applied: ["upright"],
				originalSha256: sha256Hex("orig"),
				originalDhash: "0000000000000000",
				originalLowEntropy: false,
				processedSha256: sha256Hex("proc"),
				processedDhash: "0000000000000000",
				processedLowEntropy: false,
				aspectHint: "16:9",
				mirrored: false,
				denoise: false,
			},
		],
		previewArtifactIds: [],
		enginesRun: [{ engineId: "trace_moe", status: "ok", durationMs: 12, cached: false, hitCount: 1 }],
		best: { title: "Your Name.", kind: "anime", confidence: "confirmed" },
		candidates: [{ title: "Your Name.", kind: "anime", confidence: "confirmed" }],
		feedback: "pending",
		pinned: false,
		hasThumb: true,
		appliedFeedbackHashes: [],
	};
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [baseRecord] }), true);

	const badCases: Record<string, unknown>[] = [
		{ ...baseRecord, images: [null] },
		{ ...baseRecord, mediaType: "documentary" },
		{ ...baseRecord, captureKind: "scan" },
		{ ...baseRecord, candidates: undefined },
		{ ...baseRecord, enginesRun: undefined },
		{ ...baseRecord, previewArtifactIds: undefined },
		{ ...baseRecord, appliedFeedbackHashes: undefined },
		{ ...baseRecord, pinned: undefined },
		{ ...baseRecord, enginesRun: [{ engineId: "", status: "ok", durationMs: 1, cached: false, hitCount: 0 }] },
		{ ...baseRecord, enginesRun: [{ engineId: "trace_moe", status: "bogus", durationMs: 1, cached: false, hitCount: 0 }] },
		{ ...baseRecord, candidates: [{ title: "", kind: "anime", confidence: "confirmed" }] },
		{ ...baseRecord, best: { title: "Bad", kind: "unknown", confidence: "confirmed" } },
		{ ...baseRecord, groupSha256: "abc" },
		{ ...baseRecord, images: [{ ...baseRecord.images[0]!, originalSha256: "short" }] },
		{ ...baseRecord, images: [{ ...baseRecord.images[0]!, processedSha256: "short" }] },
		{ ...baseRecord, images: [{ ...baseRecord.images[0]!, originalDhash: "oops" }] },
		{ ...baseRecord, images: [{ ...baseRecord.images[0]!, processedDhash: "oops" }] },
	];
	for (const rec of badCases) {
		assert.equal(isHistoryFile({ schemaVersion: 1, records: [rec] }), false, `should reject ${JSON.stringify(rec)}`);
	}

	const dir = tempDir();
	try {
		await recoverStore(dir);
		writeFileSync(join(dir, "thumbs", "keep.jpg"), "thumb");
		writeFileSync(join(dir, "history.json"), "{corrupt-json");
		// Pre-create a directory at history.corrupt.lock so atomicWriteFile rename fails.
		mkdirSync(join(dir, HISTORY_CORRUPT_LOCK));

		await assert.rejects(() => recoverStore(dir));
		assert.equal(existsSync(join(dir, "history.json")), true, "history.json must stay in place when lock creation fails");
		assert.equal(
			readdirSync(dir).some((name) => name.startsWith("history.json.corrupt.")),
			false,
			"history.json must not be moved when lock creation fails",
		);
		assert.equal(existsSync(join(dir, "thumbs", "keep.jpg")), true, "thumbnails must not be deleted when lock creation fails");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P1-2: fuseCandidates rejects conflicting anilistId and assigns subtitle to exact kind/year over earlier unknown hit", () => {
	const conflicting = fuseCandidates(
		[{ engineId: "trace_moe", title: "Same Name", kind: "anime", anilistId: 1, score: 0.92 }],
		[
			{
				titleId: "tv:2",
				title: "Same Name",
				kind: "anime",
				anilistId: 2,
				season: 1,
				episode: 3,
				timestampS: 45,
				source: "local_subtitle",
				score: 0.9,
			},
		],
	);
	assert.equal(conflicting.length, 2, "different anilistIds with same title must stay separate");
	assert.equal(conflicting.find((c) => c.anilistId === 1)?.reelixId, undefined);
	assert.equal(conflicting.find((c) => c.anilistId === 2)?.reelixId, "tv:2");

	const ranked = fuseCandidates(
		[
			{ engineId: "seam:demo", title: "Horizon", kind: "unknown", score: 0.9 },
			{ engineId: "google_vision", title: "Horizon", kind: "tv", year: 2024, score: 0.7 },
		],
		[
			{
				titleId: "tv:2024",
				title: "Horizon",
				kind: "tv",
				year: 2024,
				season: 1,
				episode: 4,
				timestampS: 120,
				source: "local_subtitle",
				score: 0.88,
			},
		],
	);
	assert.equal(ranked.length, 2, "must not duplicate exact match");
	const exact = ranked.find((c) => c.reelixId === "tv:2024");
	assert.ok(exact);
	assert.equal(exact.kind, "tv");
	assert.equal(exact.year, 2024);
	assert.equal(exact.episode, 4);
	assert.equal(exact.timestampS, 120);
	assert.equal(ranked.find((c) => c.evidence?.includes("seam:demo"))?.timestampS, undefined);
});

test("P1-4: listHistory and recall attach effectiveBest for corrected records and omit it for wrong records", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const shaCorr = sha256Hex("eff-corr");
		const shaWrong = sha256Hex("eff-wrong");

		const r1 = mem.getOrCreateRun("eff_r1");
		r1.sourceAttachments.push({ attachmentId: "a1", sha256: shaCorr, dhash: "1111111111111110", lowEntropy: false });
		const rec1 = await mem.recordHistory(
			{
				runId: r1.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Raw Wrong Guess", kind: "anime", confidence: "confirmed" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		await mem.recordFeedback(
			{ historyId: rec1.historyId, feedback: "corrected", correctedTo: { title: "True Corrected Title", season: 2, episode: 5 } },
			{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
		);

		const r2 = mem.getOrCreateRun("eff_r2");
		r2.sourceAttachments.push({ attachmentId: "a2", sha256: shaWrong, dhash: "1111111111111111", lowEntropy: false });
		const rec2 = await mem.recordHistory(
			{
				runId: r2.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Rejected Raw Title", kind: "anime", confidence: "likely" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		await mem.recordFeedback(
			{ historyId: rec2.historyId, feedback: "wrong" },
			{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
		);

		const listed = mem.listHistory({ historyLimit: 10 });
		const itemCorr = listed.items.find((i) => i.id === rec1.historyId)!;
		const itemWrong = listed.items.find((i) => i.id === rec2.historyId)!;
		assert.equal(itemCorr.effectiveBest?.title, "True Corrected Title");
		assert.equal(itemCorr.effectiveBest?.season, 2);
		assert.equal(itemCorr.effectiveBest?.episode, 5);
		assert.equal(itemWrong.effectiveBest, undefined);

		const exactCorr = mem.recall({ hashes: [{ sha256: shaCorr, dhash: "1111111111111110", lowEntropy: false }] });
		assert.equal(exactCorr.exactMatches[0]?.effectiveBest?.title, "True Corrected Title");
		assert.equal(exactCorr.nearMatches[0]?.record.id, rec2.historyId);
		assert.equal(exactCorr.nearMatches[0]?.record.effectiveBest, undefined);

		const exactWrong = mem.recall({ hashes: [{ sha256: shaWrong, dhash: "1111111111111111", lowEntropy: false }] });
		assert.equal(exactWrong.exactMatches[0]?.effectiveBest, undefined);
		assert.equal(exactWrong.nearMatches[0]?.record.effectiveBest?.title, "True Corrected Title");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P1-5: enforceProvenance decouples episode provenance from ui_ocr timestamp validity", () => {
	const out = enforceProvenance({
		title: "Show",
		kind: "tv",
		confidence: "confirmed",
		evidence: ["vision_model"],
		timestampS: 35,
		timestampSource: "ui_ocr",
		season: 1,
		episode: 7,
		episodeRange: [7, 8],
	});
	assert.equal(out.timestampS, 35);
	assert.equal(out.timestampSource, "ui_ocr");
	assert.equal(out.season, undefined);
	assert.equal(out.episode, undefined);
	assert.equal(out.episodeRange, undefined);
	assert.equal(out.confidence, "likely");
});

test("P2-3: preset rejects specifying both screenQuad and cropBox", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		await assert.rejects(
			() =>
				mem.upsertMemory({
					kind: "preset",
					preset: {
						key: "both-geo",
						screenQuad: [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 1000 }, { x: 0, y: 1000 }],
						cropBox: { x: 10, y: 10, w: 500, h: 500 },
					},
				}),
			(err: unknown) => err instanceof OperationError && err.code === "invalid_input",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Batch 2 P0-2: invalid originalDhash keeps history.corrupt.lock and deletes 0 orphan thumbnails", async () => {
	const dir = tempDir();
	try {
		await recoverStore(dir);
		writeFileSync(join(dir, HISTORY_CORRUPT_LOCK), JSON.stringify({ reason: "prior_corrupt" }));
		writeFileSync(join(dir, "thumbs", "orphan_keep.jpg"), "orphan-bytes");
		const invalidHistory = {
			schemaVersion: 1,
			records: [
				{
					id: "hist_bad_dhash",
					runId: "run_bad",
					createdAt: "2026-12-22T00:00:00.000Z",
					updatedAt: "2026-12-22T00:00:00.000Z",
					mediaType: "anime",
					captureKind: "screenshot",
					groupSha256: sha256Hex("bad-group"),
					images: [
						{
							width: 640,
							height: 360,
							applied: ["upright"],
							originalSha256: sha256Hex("bad-orig"),
							originalDhash: "oops",
							originalLowEntropy: false,
							processedSha256: sha256Hex("bad-proc"),
							processedDhash: "0000000000000000",
							processedLowEntropy: false,
							aspectHint: "16:9",
							mirrored: false,
							denoise: false,
						},
					],
					previewArtifactIds: [],
					enginesRun: [],
					candidates: [],
					feedback: "pending",
					pinned: false,
					hasThumb: false,
					appliedFeedbackHashes: [],
				},
			],
		};
		assert.equal(isHistoryFile(invalidHistory), false);
		writeFileSync(join(dir, "history.json"), JSON.stringify(invalidHistory));

		const recovered = await recoverStore(dir);
		assert.equal(recovered.historyCorrupt, true);
		assert.equal(recovered.orphanThumbsRemoved, 0);
		assert.equal(existsSync(join(dir, HISTORY_CORRUPT_LOCK)), true);
		assert.equal(existsSync(join(dir, "thumbs", "orphan_keep.jpg")), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Batch 2 P1-A: recordHistory and recordFeedback enforce writer/reader schema symmetry", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const runBad = mem.getOrCreateRun("sym_bad");
		runBad.enginesRun.push({ engineId: "trace_moe", status: "ok", durationMs: 10, cached: false, hitCount: 1 });
		runBad.thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
		runBad.sourceAttachments.push({
			attachmentId: "a1",
			sha256: sha256Hex("sym-1"),
			dhash: "1111111111111111",
			lowEntropy: false,
		});

		await assert.rejects(
			() =>
				mem.recordHistory(
					{
						runId: runBad.runId,
						mediaType: "anime",
						captureKind: "screenshot",
						best: { title: "   ", kind: "anime", confidence: "confirmed" },
						candidates: [],
					},
					{ historyLimit: 10 },
				),
			(err: unknown) => err instanceof OperationError && err.code === "invalid_input",
		);
		assert.equal(existsSync(join(dir, "history.json")), false);
		assert.equal(existsSync(join(dir, "memory.json")), false);
		assert.equal(existsSync(join(dir, "thumbs")), false);

		// Sanitizes negative anilistId/season/episode and drops empty-title candidates.
		const sanitized = await mem.recordHistory(
			{
				runId: runBad.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "  Valid Title  ", kind: "anime", anilistId: -5, season: -1, episode: -2, confidence: "confirmed" },
				candidates: [
					{ title: "   ", kind: "anime", confidence: "guess" },
					{ title: "  Kept Candidate ", kind: "anime", anilistId: -9, confidence: "likely" },
				],
			},
			{ historyLimit: 10 },
		);
		assert.equal(isHistoryRecord(sanitized.record), true);
		assert.equal(sanitized.record.best?.title, "Valid Title");
		assert.equal(sanitized.record.best?.anilistId, undefined);
		assert.equal(sanitized.record.best?.season, undefined);
		assert.equal(sanitized.record.best?.episode, undefined);
		assert.equal(sanitized.record.candidates.length, 1);
		assert.equal(sanitized.record.candidates[0]?.title, "Kept Candidate");
		assert.equal(sanitized.record.candidates[0]?.anilistId, undefined);

		// recordFeedback rejects missing/empty correctedTo for "corrected" and negative season/episode.
		await assert.rejects(
			() =>
				mem.recordFeedback(
					{ historyId: sanitized.historyId, feedback: "corrected" },
					{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
				),
			(err: unknown) => err instanceof OperationError && err.code === "invalid_input",
		);
		await assert.rejects(
			() =>
				mem.recordFeedback(
					{ historyId: sanitized.historyId, feedback: "corrected", correctedTo: { title: "   " } },
					{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
				),
			(err: unknown) => err instanceof OperationError && err.code === "invalid_input",
		);
		await assert.rejects(
			() =>
				mem.recordFeedback(
					{ historyId: sanitized.historyId, feedback: "corrected", correctedTo: { title: "Fixed", season: -1 } },
					{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
				),
			(err: unknown) => err instanceof OperationError && err.code === "invalid_input",
		);
		await assert.rejects(
			() =>
				mem.recordFeedback(
					{ historyId: sanitized.historyId, feedback: "corrected", correctedTo: { title: "Fixed", episode: -1 } },
					{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
				),
			(err: unknown) => err instanceof OperationError && err.code === "invalid_input",
		);
		await assert.rejects(
			() =>
				mem.upsertMemory({
					kind: "correction",
					mediaType: "anime",
					confusedFrom: "Old",
					actualTitle: "New",
					season: -1,
				}),
			(err: unknown) => err instanceof OperationError && err.code === "invalid_input",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Batch 2 P1-E: confirming an existing correction keeps correctedTo and does not credit original engines as confirmed", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const run = mem.getOrCreateRun("corr_confirm");
		run.enginesRun.push({ engineId: "trace_moe", status: "ok", durationMs: 55, cached: false, hitCount: 1 });
		run.sourceAttachments.push({
			attachmentId: "a1",
			sha256: sha256Hex("cc-1"),
			dhash: "5555555555555555",
			lowEntropy: false,
		});
		const rec = await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Old", kind: "anime", confidence: "confirmed", evidence: ["trace_moe"] },
				candidates: [],
			},
			{ historyLimit: 10 },
		);

		await mem.recordFeedback(
			{ historyId: rec.historyId, feedback: "corrected", correctedTo: { title: "New" } },
			{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
		);
		await mem.recordFeedback(
			{ historyId: rec.historyId, feedback: "confirmed" },
			{ historyLimit: 10, autoPropose: false, minRepeats: 2 },
		);

		const got = mem.getHistory(rec.historyId)!.record;
		assert.equal(got.feedback, "corrected");
		assert.equal(got.correctedTo?.title, "New");
		assert.equal(effectiveBestOf(got)?.title, "New");
		const traceStats = mem.listMemory().engineStats.find((b) => b.engineId === "trace_moe")!;
		assert.equal(traceStats.confirmed, 0);
		assert.equal(traceStats.wrong, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Batch 2 P2-A: fuseCandidates preserves independently established titleId across higher-scoring ID-less subtitle", () => {
	const fused = fuseCandidates(
		[],
		[
			{
				titleId: "tv:1",
				title: "Shared Title",
				kind: "tv",
				season: 1,
				episode: 1,
				timestampS: 10,
				source: "local_subtitle",
				score: 0.85,
			},
			{
				title: "Shared Title",
				kind: "tv",
				season: 1,
				episode: 2,
				timestampS: 20,
				source: "online_subtitle",
				score: 0.92,
			},
			{
				titleId: "tv:2",
				title: "Shared Title",
				kind: "tv",
				season: 1,
				episode: 3,
				timestampS: 30,
				source: "local_subtitle",
				score: 0.88,
			},
		],
	);
	assert.equal(fused.length, 2, "tv:1 and tv:2 must stay in separate groups even after ID-less 0.92 subtitle replaces bestSub");
	const g1 = fused.find((c) => c.reelixId === "tv:1");
	const g2 = fused.find((c) => c.reelixId === "tv:2");
	assert.ok(g1, "tv:1 reelixId must be preserved");
	assert.ok(g2, "tv:2 reelixId must be preserved");
	assert.equal(g1.timestampS, 20);
	assert.equal(g2.timestampS, 30);
});

test("Review #5 Batch 2 P0-2: missing processedLowEntropy and corrected-without-correctedTo fail validation and preserve lock/thumbs", async () => {
	const baseImage = {
		width: 640,
		height: 360,
		applied: ["upright"],
		originalSha256: sha256Hex("p02-orig"),
		originalDhash: "0000000000000000",
		originalLowEntropy: false,
		processedSha256: sha256Hex("p02-proc"),
		processedDhash: "0000000000000000",
		processedLowEntropy: false,
		aspectHint: "16:9",
		mirrored: false,
		denoise: false,
	};
	const baseRecord = {
		id: "hist_p02",
		runId: "run_p02",
		createdAt: "2026-12-22T00:00:00.000Z",
		updatedAt: "2026-12-22T00:00:00.000Z",
		mediaType: "anime",
		captureKind: "screenshot",
		groupSha256: sha256Hex("p02-group"),
		images: [baseImage],
		previewArtifactIds: [],
		enginesRun: [],
		best: { title: "Valid Best", kind: "anime", confidence: "confirmed" },
		candidates: [],
		feedback: "pending",
		pinned: false,
		hasThumb: false,
		appliedFeedbackHashes: [],
	};

	const { processedLowEntropy: _omit, ...imageMissingProcessedLowEntropy } = baseImage;
	const missingLowEntropyRecord = { ...baseRecord, images: [imageMissingProcessedLowEntropy] };
	const correctedMissingTarget = { ...baseRecord, id: "hist_p02_corr", feedback: "corrected" as const };

	assert.equal(isHistoryFile({ schemaVersion: 1, records: [missingLowEntropyRecord] }), false);
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [correctedMissingTarget] }), false);
	assert.equal(effectiveBestOf(correctedMissingTarget as HistoryRecord), undefined);

	// Additional invariants in isSceneMatchJudgment and isHistoryRecord.
	assert.equal(
		isHistoryFile({
			schemaVersion: 1,
			records: [{ ...baseRecord, best: { title: "Bad Range", kind: "anime", episodeRange: [3, 1], confidence: "likely" } }],
		}),
		false,
	);
	assert.equal(
		isHistoryFile({
			schemaVersion: 1,
			records: [{ ...baseRecord, best: { title: "Only TS", kind: "anime", timestampS: 12, confidence: "likely" } }],
		}),
		false,
	);
	assert.equal(
		isHistoryFile({
			schemaVersion: 1,
			records: [
				{ ...baseRecord, best: { title: "Only Source", kind: "anime", timestampSource: "trace_moe", confidence: "likely" } },
			],
		}),
		false,
	);
	assert.equal(
		isHistoryFile({
			schemaVersion: 1,
			records: [{ ...baseRecord, feedback: "pending", correctedTo: { title: "Unexpected" } }],
		}),
		false,
	);

	for (const [label, badRecord] of [
		["missing processedLowEntropy", missingLowEntropyRecord],
		["corrected without correctedTo", correctedMissingTarget],
	] as const) {
		const dir = tempDir();
		try {
			await recoverStore(dir);
			writeFileSync(join(dir, HISTORY_CORRUPT_LOCK), JSON.stringify({ reason: "prior_corrupt" }));
			writeFileSync(join(dir, "thumbs", "orphan_keep.jpg"), "orphan-bytes");
			writeFileSync(join(dir, "history.json"), JSON.stringify({ schemaVersion: 1, records: [badRecord] }));

			const recovered = await recoverStore(dir);
			assert.equal(recovered.historyCorrupt, true, label);
			assert.equal(recovered.orphanThumbsRemoved, 0, label);
			assert.equal(existsSync(join(dir, HISTORY_CORRUPT_LOCK)), true, label);
			assert.equal(existsSync(join(dir, "thumbs", "orphan_keep.jpg")), true, label);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("Review #5 Batch 2 P1-4: enforceProvenance and recordHistory strip unsupported timestamps without matching evidence or executed engine", async () => {
	// Direct enforceProvenance check with vision_model evidence + trace_moe source.
	const visionClaim = enforceProvenance({
		title: "Unsupported TS",
		kind: "anime",
		evidence: ["vision_model"],
		timestampSource: "trace_moe",
		timestampS: 42,
		confidence: "confirmed",
	});
	assert.equal(visionClaim.timestampS, undefined);
	assert.equal(visionClaim.timestampSource, undefined);
	assert.equal(visionClaim.confidence, "likely");

	// Prepare-only run (zero engines executed) via recordHistory strips both vision_model and claimed trace_moe timestamps.
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const r1 = mem.getOrCreateRun("p14_zero_1");
		r1.sourceAttachments.push({
			attachmentId: "a1",
			sha256: sha256Hex("p14-1"),
			dhash: "1111111111111111",
			lowEntropy: false,
		});
		const rec1 = await mem.recordHistory(
			{
				runId: r1.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: {
					title: "Claimed Vision",
					kind: "anime",
					evidence: ["vision_model"],
					timestampSource: "trace_moe",
					timestampS: 42,
					confidence: "confirmed",
				},
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.equal(rec1.record.best?.timestampS, undefined);
		assert.equal(rec1.record.best?.timestampSource, undefined);
		assert.equal(rec1.record.best?.confidence, "likely");

		const r2 = mem.getOrCreateRun("p14_zero_2");
		r2.sourceAttachments.push({
			attachmentId: "a2",
			sha256: sha256Hex("p14-2"),
			dhash: "2222222222222222",
			lowEntropy: false,
		});
		const rec2 = await mem.recordHistory(
			{
				runId: r2.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: {
					title: "Claimed TraceMoe",
					kind: "anime",
					evidence: ["trace_moe"],
					timestampSource: "trace_moe",
					timestampS: 42,
					confidence: "confirmed",
				},
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.equal(rec2.record.best?.timestampS, undefined);
		assert.equal(rec2.record.best?.timestampSource, undefined);
		assert.equal(rec2.record.best?.confidence, "likely");

		// Positive check: executed trace_moe with status ok + hitCount > 0 preserves timestamp and confirmed confidence.
		const r3 = mem.getOrCreateRun("p14_ok");
		r3.enginesRun.push({ engineId: "trace_moe", status: "ok", durationMs: 25, cached: false, hitCount: 1 });
		r3.sourceAttachments.push({
			attachmentId: "a3",
			sha256: sha256Hex("p14-3"),
			dhash: "3333333333333333",
			lowEntropy: false,
		});
		const rec3 = await mem.recordHistory(
			{
				runId: r3.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: {
					title: "Backed TraceMoe",
					kind: "anime",
					evidence: ["trace_moe (95%)"],
					timestampSource: "trace_moe",
					timestampS: 42,
					confidence: "confirmed",
				},
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.equal(rec3.record.best?.timestampS, 42);
		assert.equal(rec3.record.best?.timestampSource, "trace_moe");
		assert.equal(rec3.record.best?.confidence, "confirmed");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #6 Batch 2 P0-2: duplicate IDs, whitespace-only id, and whitespace-only correctedTo.title fail validation and preserve lock/thumbs", async () => {
	const baseRecord = {
		id: "hist_r6_1",
		runId: "run_r6",
		createdAt: "2026-12-22T00:00:00.000Z",
		updatedAt: "2026-12-22T00:00:00.000Z",
		mediaType: "anime",
		captureKind: "screenshot",
		groupSha256: sha256Hex("r6-group"),
		images: [],
		previewArtifactIds: [],
		enginesRun: [],
		best: { title: "Valid", kind: "anime", confidence: "likely" },
		candidates: [],
		feedback: "pending",
		pinned: false,
		hasThumb: false,
		appliedFeedbackHashes: [],
	};

	const duplicateIds = {
		schemaVersion: 1,
		records: [baseRecord, { ...baseRecord }],
	};
	const blankId = {
		schemaVersion: 1,
		records: [{ ...baseRecord, id: "   " }],
	};
	const blankCorrectedTitle = {
		schemaVersion: 1,
		records: [{ ...baseRecord, feedback: "corrected", correctedTo: { title: "   " } }],
	};

	// Path-traversal and blank-string field guards.
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [{ ...baseRecord, id: "a/b" }] }), false);
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [{ ...baseRecord, id: "a\\b" }] }), false);
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [{ ...baseRecord, id: "a..b" }] }), false);
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [{ ...baseRecord, runId: "   " }] }), false);
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [{ ...baseRecord, createdAt: "   " }] }), false);
	assert.equal(isHistoryFile({ schemaVersion: 1, records: [{ ...baseRecord, updatedAt: "   " }] }), false);
	assert.equal(
		isHistoryFile({
			schemaVersion: 1,
			records: [{ ...baseRecord, enginesRun: [{ engineId: "   ", status: "ok", durationMs: 1, cached: false, hitCount: 0 }] }],
		}),
		false,
	);
	assert.equal(
		isHistoryFile({
			schemaVersion: 1,
			records: [{ ...baseRecord, best: { title: "   ", kind: "anime", confidence: "likely" } }],
		}),
		false,
	);

	for (const [label, badFile] of [
		["duplicate history IDs", duplicateIds],
		["whitespace-only id", blankId],
		["whitespace-only correctedTo.title", blankCorrectedTitle],
	] as const) {
		assert.equal(isHistoryFile(badFile), false, label);
		const dir = tempDir();
		try {
			await recoverStore(dir);
			writeFileSync(join(dir, HISTORY_CORRUPT_LOCK), JSON.stringify({ reason: "prior_corrupt" }));
			writeFileSync(join(dir, "thumbs", "orphan_keep.jpg"), "orphan-bytes");
			writeFileSync(join(dir, "history.json"), JSON.stringify(badFile));

			const recovered = await recoverStore(dir);
			assert.equal(recovered.historyCorrupt, true, label);
			assert.equal(recovered.orphanThumbsRemoved, 0, label);
			assert.equal(existsSync(join(dir, HISTORY_CORRUPT_LOCK)), true, label);
			assert.equal(existsSync(join(dir, "thumbs", "orphan_keep.jpg")), true, label);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("Review #6 Batch 2 P1-4/P1-5 (c): aborting recordHistory while waiting for withStoreLock rejects immediately with zero writes", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const run = mem.getOrCreateRun("lock_abort_run");
		run.thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
		run.enginesRun.push({ engineId: "trace_moe", status: "ok", durationMs: 10, cached: false, hitCount: 1 });
		run.sourceAttachments.push({
			attachmentId: "att_1",
			sha256: sha256Hex("lock-abort"),
			dhash: "1111111111111111",
			lowEntropy: false,
		});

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
		const pendingRecord = mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: { title: "Should Not Commit", kind: "anime", confidence: "confirmed", evidence: ["trace_moe"] },
				candidates: [],
			},
			{ historyLimit: 10, signal: ac.signal },
		);

		await new Promise((r) => setTimeout(r, 20));
		ac.abort(new DOMException("aborted waiting for store lock", "AbortError"));
		await assert.rejects(
			() => pendingRecord,
			(err: unknown) => err instanceof DOMException && err.name === "AbortError",
		);
		assert.equal(holderDone, false, "recordHistory must reject before lock holder finishes");

		releaseLock();
		await holder;

		assert.equal(existsSync(join(dir, "history.json")), false);
		assert.equal(existsSync(join(dir, "memory.json")), false);
		assert.equal(existsSync(join(dir, "thumbs")), false);

		// Lock queue must remain usable after abort.
		const after = await withStoreLock(dir, () => "ok");
		assert.equal(after, "ok");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #6 Batch 2 P1-6: strict per-engine evidence binding across seam spoofing, zero-engine record, and effectiveBestOf", async () => {
	// (a) seam:fake running must NOT authorize seam:other (with or without external_provider in evidence).
	const fakeEngines = [{ engineId: "seam:fake", status: "ok" as const, durationMs: 10, cached: false, hitCount: 1 }];
	for (const evidence of [["seam:other"], ["seam:other", "external_provider"]]) {
		const spoofed = enforceProvenance(
			{
				title: "Spoofed Seam",
				kind: "movie",
				evidence,
				timestampSource: "external_provider",
				timestampS: 10,
				confidence: "confirmed",
			},
			{ executedEngines: fakeEngines },
		);
		assert.equal(spoofed.timestampS, undefined, JSON.stringify(evidence));
		assert.equal(spoofed.timestampSource, undefined, JSON.stringify(evidence));
		assert.equal(spoofed.confidence, "likely", JSON.stringify(evidence));
	}
	const matchingSeam = enforceProvenance(
		{
			title: "Matching Seam",
			kind: "movie",
			evidence: ["seam:fake", "external_provider"],
			timestampSource: "external_provider",
			timestampS: 10,
			confidence: "confirmed",
		},
		{ executedEngines: fakeEngines },
	);
	assert.equal(matchingSeam.timestampS, 10);
	assert.equal(matchingSeam.timestampSource, "external_provider");
	assert.equal(matchingSeam.confidence, "confirmed");

	// (b) Prepare-only zero-engine record strips timestampS, timestampSource, season, episode, episodeRange, AND anilistEpisode.
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const run = mem.getOrCreateRun("p16_zero");
		run.sourceAttachments.push({
			attachmentId: "a1",
			sha256: sha256Hex("p16-zero"),
			dhash: "1111111111111111",
			lowEntropy: false,
		});
		const rec = await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: {
					title: "Unbacked TraceMoe",
					kind: "anime",
					evidence: ["trace_moe"],
					season: 1,
					episode: 3,
					episodeRange: [3, 4],
					anilistEpisode: 3,
					timestampSource: "trace_moe",
					timestampS: 42,
					confidence: "confirmed",
				},
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.equal(rec.record.best?.timestampS, undefined);
		assert.equal(rec.record.best?.timestampSource, undefined);
		assert.equal(rec.record.best?.season, undefined);
		assert.equal(rec.record.best?.episode, undefined);
		assert.equal(rec.record.best?.episodeRange, undefined);
		assert.equal(rec.record.best?.anilistEpisode, undefined);
		assert.equal(rec.record.best?.confidence, "likely");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// (c) Previously persisted unsupported trace_moe timestamp is stripped by effectiveBestOf().
	const persisted: HistoryRecord = {
		id: "hist_legacy",
		runId: "run_legacy",
		createdAt: "2026-12-22T00:00:00.000Z",
		updatedAt: "2026-12-22T00:00:00.000Z",
		mediaType: "anime",
		captureKind: "screenshot",
		groupSha256: sha256Hex("legacy"),
		images: [],
		previewArtifactIds: [],
		enginesRun: [],
		best: {
			title: "Legacy Anime",
			kind: "anime",
			evidence: ["trace_moe (95%)"],
			season: 1,
			episode: 3,
			anilistEpisode: 3,
			timestampSource: "trace_moe",
			timestampS: 42,
			confidence: "confirmed",
		},
		candidates: [],
		feedback: "pending",
		pinned: false,
		hasThumb: false,
		appliedFeedbackHashes: [],
	};
	const eff = effectiveBestOf(persisted)!;
	assert.equal(eff.timestampS, undefined);
	assert.equal(eff.timestampSource, undefined);
	assert.equal(eff.season, undefined);
	assert.equal(eff.episode, undefined);
	assert.equal(eff.anilistEpisode, undefined);
	assert.equal(eff.confidence, "likely");
});

test("Review #6 Batch 2 P1-7 (a): same-title movies from 1984 and 2021 without reelixId do not deduplicate", async () => {
	const dir = tempDir();
	try {
		const mem = new SceneMemoryManager(dir);
		const run = mem.getOrCreateRun("same_title_years");
		run.sourceAttachments.push({
			attachmentId: "a1",
			sha256: sha256Hex("dune"),
			dhash: "1111111111111111",
			lowEntropy: false,
		});
		const r1984 = await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "movie",
				captureKind: "screenshot",
				best: { title: "Dune", year: 1984, kind: "movie", confidence: "likely" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		const r2021 = await mem.recordHistory(
			{
				runId: run.runId,
				mediaType: "movie",
				captureKind: "screenshot",
				best: { title: "Dune", year: 2021, kind: "movie", confidence: "likely" },
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.equal(r2021.repeated, false);
		assert.notEqual(r2021.historyId, r1984.historyId);
		assert.equal(mem.getHistory(r1984.historyId)?.record.best?.year, 1984);
		assert.equal(mem.getHistory(r2021.historyId)?.record.best?.year, 2021);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review #8 P1-3: repeated recordHistory sanitizes legacy unsupported candidates and best in persisted and ephemeral modes", async () => {
	const sha = sha256Hex("r8-legacy-repeat");
	const makeLegacyRecord = (id: string, runId: string, best: HistoryRecord["best"]): HistoryRecord => ({
		id,
		runId,
		createdAt: "2026-12-22T00:00:00.000Z",
		updatedAt: "2026-12-22T00:00:00.000Z",
		mediaType: "anime",
		captureKind: "screenshot",
		groupSha256: computeGroupSha256([sha]),
		images: [
			{
				sourceAttachmentId: "att_legacy",
				width: 640,
				height: 360,
				applied: [],
				originalSha256: sha,
				originalDhash: "1111111111111111",
				originalLowEntropy: false,
				processedSha256: sha,
				processedDhash: "1111111111111111",
				processedLowEntropy: false,
				aspectHint: "16:9",
				mirrored: false,
				denoise: false,
			},
		],
		previewArtifactIds: [],
		enginesRun: [],
		best,
		candidates: [
			{
				title: "Unsupported Candidate",
				kind: "anime",
				evidence: ["trace_moe (95%)"],
				season: 2,
				episode: 4,
				timestampSource: "trace_moe",
				timestampS: 35,
				confidence: "confirmed",
			},
		],
		feedback: "pending",
		pinned: false,
		hasThumb: false,
		appliedFeedbackHashes: [],
	});

	const cleanBest = { title: "Clean Best", kind: "anime" as const, confidence: "likely" as const };
	const legacyCandidateRecord = makeLegacyRecord("hist_r8_persisted", "run_r8_persisted", cleanBest);
	assert.equal(isHistoryRecord(legacyCandidateRecord), true);

	const legacyUnsanitizedBestRecord = makeLegacyRecord("hist_r8_best", "run_r8_best", {
		title: "Clean Best",
		kind: "anime",
		evidence: ["trace_moe (95%)"],
		season: 2,
		episode: 4,
		timestampSource: "trace_moe",
		timestampS: 35,
		confidence: "confirmed",
	});
	assert.equal(isHistoryRecord(legacyUnsanitizedBestRecord), true);

	const assertCandidateSanitized = (rec: HistoryRecord, label: string) => {
		const cand = rec.candidates[0]!;
		assert.equal(cand.confidence, "likely", label);
		assert.equal(cand.timestampS, undefined, label);
		assert.equal(cand.timestampSource, undefined, label);
		assert.equal(cand.season, undefined, label);
		assert.equal(cand.episode, undefined, label);
	};

	// Persisted mode (historyLimit: 10)
	const dirPersist = tempDir();
	try {
		writeFileSync(
			join(dirPersist, "history.json"),
			JSON.stringify({ schemaVersion: 1, records: [legacyCandidateRecord, legacyUnsanitizedBestRecord] }),
		);
		const mem = new SceneMemoryManager(dirPersist);
		const run1 = mem.getOrCreateRun(legacyCandidateRecord.runId);
		run1.sourceAttachments.push({ attachmentId: "att_legacy", sha256: sha, dhash: "1111111111111111", lowEntropy: false });

		const repeat1 = await mem.recordHistory(
			{
				runId: run1.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: cleanBest,
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.equal(repeat1.repeated, true);
		assert.equal(repeat1.ephemeral, false);
		assert.equal(repeat1.historyId, legacyCandidateRecord.id);
		assertCandidateSanitized(repeat1.record, "persisted candidate");

		// isMatchingRepeat compares against sanitizeRecordForView(existing).best
		const run2 = mem.getOrCreateRun(legacyUnsanitizedBestRecord.runId);
		run2.sourceAttachments.push({ attachmentId: "att_legacy", sha256: sha, dhash: "1111111111111111", lowEntropy: false });
		const repeat2 = await mem.recordHistory(
			{
				runId: run2.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: cleanBest,
				candidates: [],
			},
			{ historyLimit: 10 },
		);
		assert.equal(repeat2.repeated, true);
		assert.equal(repeat2.ephemeral, false);
		assert.equal(repeat2.historyId, legacyUnsanitizedBestRecord.id);
		assert.equal(repeat2.record.best?.confidence, "likely");
		assert.equal(repeat2.record.best?.timestampS, undefined);
		assert.equal(repeat2.record.best?.timestampSource, undefined);
		assert.equal(repeat2.record.best?.season, undefined);
		assert.equal(repeat2.record.best?.episode, undefined);
		assertCandidateSanitized(repeat2.record, "persisted unsanitized best record candidate");
	} finally {
		rmSync(dirPersist, { recursive: true, force: true });
	}

	// Ephemeral mode (historyLimit: 0)
	const dirEph = tempDir();
	try {
		const memEph = new SceneMemoryManager(dirEph);
		(
			memEph as unknown as {
				ephemeral: Map<string, { record: HistoryRecord; thumbDataUrl?: string; expiresAt: number }>;
			}
		).ephemeral.set(legacyCandidateRecord.id, {
			record: structuredClone(legacyCandidateRecord),
			expiresAt: Date.now() + 60_000,
		});
		const runEph = memEph.getOrCreateRun(legacyCandidateRecord.runId);
		runEph.sourceAttachments.push({ attachmentId: "att_legacy", sha256: sha, dhash: "1111111111111111", lowEntropy: false });

		const repeatEph = await memEph.recordHistory(
			{
				runId: runEph.runId,
				mediaType: "anime",
				captureKind: "screenshot",
				best: cleanBest,
				candidates: [],
			},
			{ historyLimit: 0 },
		);
		assert.equal(repeatEph.repeated, true);
		assert.equal(repeatEph.ephemeral, true);
		assert.equal(repeatEph.historyId, legacyCandidateRecord.id);
		assertCandidateSanitized(repeatEph.record, "ephemeral candidate");
	} finally {
		rmSync(dirEph, { recursive: true, force: true });
	}
});
