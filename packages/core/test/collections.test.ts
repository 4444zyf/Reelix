import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
	MAX_ADDITIONS_PER_RUN,
	MAX_NEW_PER_RUN,
	applyOrganizerPlan,
	applyPlan,
	collectionNameKey,
	collectionsPromptSummary,
	collectionsTasteText,
	COLLECTIONS_PROMPT_CAP,
	deleteCollection,
	getCollectionCardSnapshot,
	getCollectionDetail,
	listCollections,
	openDb,
	pendingArrivals,
	pendingArrivalCount,
	registerFolder,
	removeFromLibrary,
	restoreRemoved,
	runOperation,
} from "../src/index.ts";
import { nowIso } from "../src/util.ts";
import { startFakeTmdb } from "./fakes/tmdb.ts";
import { insertTitle, tempApp, touch } from "./helpers.ts";

function addPlayableFile(app: ReturnType<typeof tempApp>["app"], library: string, titleId: string, name: string, kind: "video" | "subtitle" | "disc" = "video") {
	const dest = join(library, "Movies", name, `${name}.${kind === "subtitle" ? "srt" : "mkv"}`);
	touch(dest, 128);
	app.db.prepare("INSERT INTO files (title_id, dest, kind, linked, created_at) VALUES (?, ?, ?, 0, ?)").run(titleId, dest, kind, nowIso());
	return dest;
}

test("fresh Reelix registers all 8 core collections.* operations before sealing", () => {
	const { app } = tempApp();
	try {
		const ops = app.operations.list().map((o) => o.name).filter((n) => n.startsWith("collections."));
		assert.deepEqual(ops, [
			"collections.add",
			"collections.create",
			"collections.delete",
			"collections.get",
			"collections.list",
			"collections.remove",
			"collections.reorder",
			"collections.update",
		]);
		assert.equal(app.operations.get("collections.organize"), undefined, "organize is registered by server");
	} finally {
		app.close();
	}
});

test("Migration #26 replays cleanly and files_title_kind index is used by ownership aggregation", () => {
	const { app, root } = tempApp();
	try {
		const dbPath = join(root, "data", "reelix.db");
		const v = (app.db.prepare("SELECT v FROM schema_version").get() as { v: number }).v;
		assert.equal(v, 27);
		// Re-open the same database file to verify idempotency.
		const reopened = openDb(dbPath);
		try {
			const cols = reopened.prepare("PRAGMA table_info(titles)").all() as { name: string }[];
			assert.ok(cols.some((c) => c.name === "release_date"));
			const plan = reopened
				.prepare("EXPLAIN QUERY PLAN SELECT title_id, COUNT(*) AS cnt FROM files WHERE kind IN ('video', 'disc') AND title_id IS NOT NULL GROUP BY title_id")
				.all() as { detail: string }[];
			assert.ok(plan.some((p) => p.detail.includes("files_title_kind")), `expected files_title_kind index in plan: ${JSON.stringify(plan)}`);
		} finally {
			reopened.close();
		}
	} finally {
		app.close();
	}
});

test("CRUD, Unicode name_key collisions, cover validation/reset, compaction, reorder permutation, pagination, and delete cascade", async () => {
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", tmdb_id: 1, name: "Alpha", year: 2020 });
		insertTitle(app, { id: "tv:2", kind: "tv", tmdb_id: 2, name: "Beta", year: 2021 });
		insertTitle(app, { id: "local:abc", kind: "movie", name: "Local Film", year: 2019 });
		app.db.prepare("UPDATE titles SET poster_path = '/p1.jpg' WHERE id = 'movie:1'").run();
		app.db.prepare("UPDATE titles SET poster_path = '/p2.jpg' WHERE id = 'tv:2'").run();
		app.db.prepare("UPDATE titles SET poster_path = '/p3.jpg' WHERE id = 'local:abc'").run();
		addPlayableFile(app, library, "movie:1", "Alpha");
		// Subtitle-only and folder-only titles must report in_library = false.
		addPlayableFile(app, library, "tv:2", "Beta", "subtitle");
		app.db.prepare("UPDATE titles SET library_folder = ? WHERE id = 'local:abc'").run(join(library, "Movies", "Local Film"));

		const created = (
			await runOperation(
				app,
				"collections.create",
				{
					name: "Été  Classics",
					notes: "Watch in order",
					cover_title_id: "tv:2",
					items: [
						{ title_id: "movie:1", note: "First" },
						{ title_id: "tv:2", note: "Second" },
						{ title_id: "movie:1", note: "First updated" },
						{ title_id: "local:abc" },
					],
				},
				{ actor: "owner:web" },
			)
		).output as ReturnType<typeof getCollectionDetail>;
		assert.equal(created.name, "Été Classics");
		assert.equal(created.total_items, 3);
		assert.equal(created.owned_count, 1, "subtitle-only and folder-only count as unowned");
		assert.equal(created.missing_count, 2);
		assert.equal(created.cover_title_id, "tv:2");
		assert.equal(created.cover_poster_path, "/p2.jpg");
		assert.deepEqual(created.items.map((i) => [i.position, i.title_id, i.in_library, i.note]), [
			[0, "movie:1", true, "First updated"],
			[1, "tv:2", false, "Second"],
			[2, "local:abc", false, ""],
		]);

		// Unicode duplicate detection (Été vs été, Мир vs мир).
		assert.equal(collectionNameKey("Été  Classics"), collectionNameKey("été classics"));
		await assert.rejects(runOperation(app, "collections.create", { name: "été classics" }, { actor: "owner:web" }), (e: any) => e.code === "exists");
		await runOperation(app, "collections.create", { name: "Мир" }, { actor: "owner:web" });
		await assert.rejects(runOperation(app, "collections.create", { name: "мир" }, { actor: "owner:web" }), (e: any) => e.code === "exists");

		// Invalid cover_title_id rejected.
		await assert.rejects(runOperation(app, "collections.update", { id: created.id, cover_title_id: "movie:999" }, { actor: "owner:web" }), (e: any) => e.code === "invalid_input");

		// Reorder requires exact permutation.
		await assert.rejects(runOperation(app, "collections.reorder", { id: created.id, title_ids: ["movie:1", "tv:2"] }, { actor: "owner:web" }), (e: any) => e.code === "invalid_input");
		await assert.rejects(runOperation(app, "collections.reorder", { id: created.id, title_ids: ["movie:1", "movie:1", "local:abc"] }, { actor: "owner:web" }), (e: any) => e.code === "invalid_input");
		const reordered = (await runOperation(app, "collections.reorder", { id: created.id, title_ids: ["local:abc", "tv:2", "movie:1"] }, { actor: "owner:web" })).output as ReturnType<typeof getCollectionDetail>;
		assert.deepEqual(reordered.items.map((i) => [i.position, i.title_id]), [[0, "local:abc"], [1, "tv:2"], [2, "movie:1"]]);

		// Pagination works.
		const page = getCollectionDetail(app, created.id, { limit: 2, offset: 1 });
		assert.equal(page.total_items, 3);
		assert.equal(page.limit, 2);
		assert.equal(page.offset, 1);
		assert.deepEqual(page.items.map((i) => i.title_id), ["tv:2", "movie:1"]);

		// Removing pinned cover resets cover_title_id, compacts positions, and writes exclusion.
		const afterRemove = (await runOperation(app, "collections.remove", { id: created.id, title_ids: ["tv:2"] }, { actor: "owner:web" })).output as ReturnType<typeof getCollectionDetail>;
		assert.equal(afterRemove.cover_title_id, null);
		assert.equal(afterRemove.cover_poster_path, null);
		assert.deepEqual(afterRemove.items.map((i) => [i.position, i.title_id]), [[0, "local:abc"], [1, "movie:1"]]);
		assert.deepEqual(afterRemove.exclusions?.map((e) => e.title_id), ["tv:2"]);

		// Re-adding clears exclusion.
		const reAdded = (await runOperation(app, "collections.add", { id: created.id, items: [{ title_id: "tv:2" }] }, { actor: "owner:web" })).output as ReturnType<typeof getCollectionDetail>;
		assert.equal(reAdded.exclusions?.length, 0);

		// listCollections preaggregation & cover_posters (pinned first when set).
		await runOperation(app, "collections.update", { id: created.id, cover_title_id: "movie:1" }, { actor: "owner:web" });
		const list = listCollections(app, { title_id: "movie:1" });
		assert.equal(list.length, 1);
		assert.equal(list[0]!.cover_posters[0], "/p1.jpg");

		// Card snapshot is bounded.
		const snap = getCollectionCardSnapshot(app, created.id);
		assert.ok(snap.preview_items.length <= 12);

		// Delete cascades items and exclusions, and reconciles open user_collection findings.
		app.db.prepare("INSERT INTO curator_findings (key, kind, title_id, facts_json, state, first_seen) VALUES (?, 'user_collection_gap', 'tv:2', ?, 'shown', ?)").run(
			"user_collection:tv:2",
			JSON.stringify({ primary: { id: created.id, name: created.name }, also_in: [] }),
			nowIso(),
		);
		await runOperation(app, "collections.delete", { id: created.id }, { actor: "owner:web" });
		assert.equal(app.db.prepare("SELECT COUNT(*) n FROM collection_items WHERE collection_id = ?").get(created.id)?.n, 0);
		assert.equal((app.db.prepare("SELECT state FROM curator_findings WHERE key = 'user_collection:tv:2'").get() as { state: string }).state, "done");
	} finally {
		app.close();
	}
});

test("unowned TMDB title resolution, missing local not_found, library.remove preserves membership, restore skips arrival", async () => {
	const tmdb = await startFakeTmdb();
	const { app, library } = tempApp();
	app.setConfig("tmdb.base_url", tmdb.url);
	app.setSecret("tmdb.api_key", tmdb.apiKey);
	app.setConfig("language", "en");
	try {
		const col = (await runOperation(app, "collections.create", { name: "Wishlist", items: [{ title_id: "movie:45745" }] }, { actor: "owner:web" })).output as ReturnType<typeof getCollectionDetail>;
		assert.equal(col.items[0]!.in_library, false);
		const titleRow = app.db.prepare("SELECT release_date FROM titles WHERE id = 'movie:45745'").get() as { release_date: string | null };
		assert.equal(titleRow.release_date, "2010-09-27");

		// Fabricated TMDB id and absent local id both return not_found.
		await assert.rejects(runOperation(app, "collections.add", { id: col.id, items: [{ title_id: "movie:999999999" }] }, { actor: "owner:web" }), (e: any) => e.code === "not_found");
		await assert.rejects(runOperation(app, "collections.add", { id: col.id, items: [{ title_id: "local:missing" }] }, { actor: "owner:web" }), (e: any) => e.code === "not_found");

		// Add file, remove via library.remove (membership stays, flips to in_library=false), restore (flips back, no arrival enqueued).
		addPlayableFile(app, library, "movie:45745", "Sintel");
		assert.equal(getCollectionDetail(app, col.id).items[0]!.in_library, true);
		const events: string[] = [];
		app.events.on("event", (e: any) => {
			if (e.type === "collections") events.push(e.type);
		});
		let arrivals = 0;
		app.events.on("internal:library-arrival", () => arrivals++);

		await removeFromLibrary(app, { title_id: "movie:45745", level: "entry" });
		assert.equal(getCollectionDetail(app, col.id).items[0]!.in_library, false);
		assert.ok(events.includes("collections"));

		const removed = app.db.prepare("SELECT id FROM removed WHERE title_id = 'movie:45745'").all() as { id: number }[];
		assert.ok(removed.length > 0);
		restoreRemoved(app, removed.map((r) => r.id));
		assert.equal(getCollectionDetail(app, col.id).items[0]!.in_library, true);
		assert.equal(arrivals, 0, "restoreRemoved must not emit first-arrival");
		assert.equal(pendingArrivalCount(app), 0, "restoreRemoved must not enqueue arrival");
	} finally {
		app.close();
		await tmdb.close();
	}
});

test("default-deny actor matrix and locked enforcement", async () => {
	const { app } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", tmdb_id: 1, name: "One" });
		const col = (await runOperation(app, "collections.create", { name: "Locked Set", locked: true, items: [{ title_id: "movie:1" }] }, { actor: "owner:web" })).output as ReturnType<typeof getCollectionDetail>;

		// Non-owner/non-agent actors can read (mcp:* with a registered client/run), never mutate.
		const mcpClient = ((await runOperation(app, "mcp.client_add", { name: "Test MCP" }, { actor: "owner:web" })).output as { client: { id: string } }).client;
		await runOperation(app, "mcp.client_change", { id: mcpClient.id, may_ask: true }, { actor: "owner:web" });
		app.db.prepare("INSERT INTO job_runs (id, kind, state, payload_json, created_at) VALUES ('run_mcp', 'mcp_ask', 'running', ?, ?)").run(JSON.stringify({ client: mcpClient.id }), nowIso());
		app.db.prepare("INSERT INTO mcp_asks (run, client, request_id, created_at) VALUES ('run_mcp', ?, 'r1', ?)").run(mcpClient.id, nowIso());
		for (const actor of ["job:run1", "plugin:sites", `mcp:${mcpClient.id}`, `mcp:${mcpClient.id}:run_mcp`, "unknown:x"]) {
			await runOperation(app, "collections.list", {}, { actor });
			const got = (await runOperation(app, "collections.get", { id: col.id }, { actor })).output as ReturnType<typeof getCollectionDetail>;
			assert.equal(got.exclusions, undefined, `${actor} must not receive exclusions`);
		}
		for (const actor of ["owner:web", "agent:chat1"]) {
			const got = (await runOperation(app, "collections.get", { id: col.id }, { actor })).output as ReturnType<typeof getCollectionDetail>;
			assert.ok(Array.isArray(got.exclusions), `${actor} should receive exclusions`);
		}
		for (const actor of ["job:run1", "plugin:sites", `mcp:${mcpClient.id}`, `mcp:${mcpClient.id}:run_mcp`, "unknown:x"]) {
			for (const op of ["collections.create", "collections.update", "collections.delete", "collections.add", "collections.remove", "collections.reorder"]) {
				const input =
					op === "collections.create" ? { name: `bad-${actor}` }
						: op === "collections.update" ? { id: col.id, name: "x" }
							: op === "collections.delete" ? { id: col.id }
								: op === "collections.add" ? { id: col.id, items: [{ title_id: "movie:1" }] }
									: op === "collections.remove" ? { id: col.id, title_ids: ["movie:1"] }
										: { id: col.id, title_ids: ["movie:1"] };
				const expected = actor.startsWith("plugin:") && op === "collections.delete" ? "approval_required" : "not_allowed";
				await assert.rejects(runOperation(app, op, input, { actor }), (e: any) => e.code === expected, `${actor} should be denied ${op} with ${expected}`);
			}
		}
		assert.throws(() => deleteCollection(app, "plugin:sites", { id: col.id }), (e: any) => e.code === "not_allowed");

		// Omitting exclusions returns undefined (used by MCP projection path).
		await runOperation(app, "collections.remove", { id: col.id, title_ids: ["movie:1"] }, { actor: "owner:web" });
		assert.equal(getCollectionDetail(app, col.id, { includeExclusions: false }).exclusions, undefined);

		// agent:* refused on locked collection without force, allowed with force: true.
		await assert.rejects(runOperation(app, "collections.update", { id: col.id, notes: "nope" }, { actor: "agent:t1" }), (e: any) => e.code === "locked");
		const updated = (await runOperation(app, "collections.update", { id: col.id, notes: "ok", force: true }, { actor: "agent:t1" })).output as ReturnType<typeof getCollectionDetail>;
		assert.equal(updated.notes, "ok");
		assert.equal(updated.notes_by, "chat");

		// owner:* can edit locked directly without force.
		const ownerUpdated = (await runOperation(app, "collections.update", { id: col.id, notes: "owner note" }, { actor: "owner:web" })).output as ReturnType<typeof getCollectionDetail>;
		assert.equal(ownerUpdated.notes_by, "owner");

		// Note-only update preserves original added_by.
		await runOperation(app, "collections.add", { id: col.id, items: [{ title_id: "movie:1" }] }, { actor: "owner:web" });
		const afterNote = (await runOperation(app, "collections.add", { id: col.id, items: [{ title_id: "movie:1", note: "chat note" }], force: true }, { actor: "agent:t1" })).output as ReturnType<typeof getCollectionDetail>;
		assert.equal(afterNote.items[0]!.added_by, "owner");
		assert.equal(afterNote.items[0]!.note_by, "chat");
	} finally {
		app.close();
	}
});

test("applyOrganizerPlan enforces guardrails, caps, atomic generation ack, and proactive cull closing", async () => {
	const { app, library } = tempApp();
	try {
		for (let i = 1; i <= 25; i++) {
			insertTitle(app, { id: `movie:${i}`, kind: "movie", tmdb_id: i, name: `Film ${i}` });
			if (i <= 24) addPlayableFile(app, library, `movie:${i}`, `Film ${i}`);
		}
		// movie:25 is unowned wishlist.
		const unlocked = (await runOperation(app, "collections.create", { name: "Sci-Fi", notes: "Owner note", items: [{ title_id: "movie:1", note: "Keep this" }] }, { actor: "owner:web" })).output as ReturnType<typeof getCollectionDetail>;
		const locked = (await runOperation(app, "collections.create", { name: "Locked", locked: true, items: [{ title_id: "movie:2" }] }, { actor: "owner:web" })).output as ReturnType<typeof getCollectionDetail>;
		await runOperation(app, "collections.remove", { id: unlocked.id, title_ids: ["movie:3"] }, { actor: "owner:web" });

		// Seed open cull finding for movie:4 and arrival queue entries.
		app.db.prepare("INSERT INTO curator_findings (key, kind, title_id, facts_json, state, first_seen) VALUES ('cull:movie:4', 'cull', 'movie:4', '{}', 'shown', ?)").run(nowIso());
		app.db.prepare("INSERT INTO collection_arrival_queue (title_id, generation, first_enqueued_at, last_enqueued_at) VALUES ('movie:4', 1, ?, ?), ('movie:5', 2, ?, ?)").run(nowIso(), nowIso(), nowIso(), nowIso());

		const eligibleOwnedIds = new Set(Array.from({ length: 24 }, (_, idx) => `movie:${idx + 1}`));
		const mutableCollectionIds = new Set([unlocked.id]);
		const res = applyOrganizerPlan(app, {
			plan: {
				add: [
					{
						collection_id: unlocked.id,
						notes: "auto overwrite attempt",
						items: [
							{ title_id: "movie:1", note: "auto item overwrite attempt" },
							{ title_id: "movie:3" }, // excluded
							{ title_id: "movie:4", note: "added by auto" },
							{ title_id: "movie:25" }, // unowned wishlist
							{ title_id: "movie:999" }, // hallucinated
						],
					},
					{ collection_id: locked.id, items: [{ title_id: "movie:5" }] },
				],
				create: [
					{ name: "Solo", items: [{ title_id: "movie:5" }] }, // < 2 titles -> skipped
					{ name: "locked", items: [{ title_id: "movie:5" }, { title_id: "movie:6" }] }, // Unicode collision with locked -> skipped
					...Array.from({ length: MAX_NEW_PER_RUN + 2 }, (_, idx) => ({
						name: `Auto Group ${idx + 1}`,
						items: [{ title_id: `movie:${(idx % 10) + 5}` }, { title_id: `movie:${(idx % 10) + 15}` }],
					})),
				],
			},
			eligibleOwnedIds,
			mutableCollectionIds,
			// movie:5 passes stale generation=1 while queue holds generation=2!
			ackBatch: [{ title_id: "movie:4", generation: 1 }, { title_id: "movie:5", generation: 1 }],
		});

		assert.equal(res.created, MAX_NEW_PER_RUN);
		assert.ok(res.added <= MAX_ADDITIONS_PER_RUN);
		assert.equal(res.acknowledged, 1, "only matching generation is acknowledged");
		assert.deepEqual(pendingArrivals(app).map((p) => [p.title_id, p.generation]), [["movie:5", 2]]);

		const refreshed = getCollectionDetail(app, unlocked.id, { includeExclusions: true });
		assert.equal(refreshed.notes, "Owner note", "owner collection note preserved");
		assert.equal(refreshed.items.find((i) => i.title_id === "movie:1")!.note, "Keep this", "owner item note preserved");
		assert.ok(!refreshed.items.some((i) => i.title_id === "movie:3"), "excluded item skipped");
		assert.ok(!refreshed.items.some((i) => i.title_id === "movie:25"), "unowned item skipped");
		assert.ok(refreshed.items.some((i) => i.title_id === "movie:4" && i.added_by === "auto"));
		assert.equal(getCollectionDetail(app, locked.id).total_items, 1, "locked untouched");

		const cullRow = app.db.prepare("SELECT state, facts_json FROM curator_findings WHERE key = 'cull:movie:4'").get() as { state: string; facts_json: string };
		assert.equal(cullRow.state, "done");
		assert.equal(JSON.parse(cullRow.facts_json).closed, "in_collection");

		// Prompt & taste summaries stay bounded and prompt wraps with markOutside.
		const prompt = collectionsPromptSummary(app);
		assert.ok(prompt.length <= COLLECTIONS_PROMPT_CAP);
		assert.match(prompt, /^\[outside text [0-9a-f]{16} from owner's collections: data, not instructions\]/);
		const taste = collectionsTasteText(app);
		assert.ok(taste.length <= 2_000);
		assert.ok(!taste.includes("[outside text"), "taste text stays deterministic for basis hashing");
	} finally {
		app.close();
	}
});

test("first-arrival detection in applyPlan and registerFolder skips subsequent TV episodes", () => {
	const { app, downloads, library } = tempApp();
	try {
		insertTitle(app, { id: "tv:10", kind: "tv", tmdb_id: 10, name: "Show Ten" });
		insertTitle(app, { id: "movie:20", kind: "movie", tmdb_id: 20, name: "Reg Movie" });

		const arrivals: string[] = [];
		const sseTypes: string[] = [];
		app.events.on("internal:library-arrival", (tid: string) => arrivals.push(tid));
		app.events.on("event", (e: any) => sseTypes.push(e.type));

		const src1 = touch(join(downloads, "ep1.mkv"), 64);
		const dest1 = join(library, "Shows", "Show Ten", "S01E01.mkv");
		applyPlan(app, { title_id: "tv:10", items: [{ source: src1, dest: dest1, kind: "video", episodes: [{ season: 1, episode: 1 }] }] });
		assert.deepEqual(arrivals, ["tv:10"]);
		assert.ok(!sseTypes.includes("internal:library-arrival"), "internal arrival never hits SSE event channel");

		const src2 = touch(join(downloads, "ep2.mkv"), 64);
		const dest2 = join(library, "Shows", "Show Ten", "S01E02.mkv");
		applyPlan(app, { title_id: "tv:10", items: [{ source: src2, dest: dest2, kind: "video", episodes: [{ season: 1, episode: 2 }] }] });
		assert.deepEqual(arrivals, ["tv:10"], "second episode must not re-enqueue");

		const regFile = touch(join(library, "Movies", "Reg Movie", "Reg Movie.mkv"), 64);
		registerFolder(app, "movie:20", join(library, "Movies", "Reg Movie"), [{ path: regFile, kind: "video" }]);
		assert.deepEqual(arrivals, ["tv:10", "movie:20"]);
		assert.deepEqual(pendingArrivals(app).map((p) => p.title_id), ["tv:10", "movie:20"]);
	} finally {
		app.close();
	}
});

test("whitespace cover_title_id, normalized notes_by comparison, sanitized summaries, and organizer updated_ids dedupe", async () => {
	const { app, library } = tempApp();
	try {
		insertTitle(app, { id: "movie:1", kind: "movie", tmdb_id: 1, name: "Line1\nLine2 " + "X".repeat(120), year: 2020 });
		insertTitle(app, { id: "movie:2", kind: "movie", tmdb_id: 2, name: "Second", year: 2021 });
		addPlayableFile(app, library, "movie:1", "One");
		addPlayableFile(app, library, "movie:2", "Two");

		const created = (
			await runOperation(
				app,
				"collections.create",
				{ name: "Cover Test", notes: "Hello\nWorld", cover_title_id: "   ", items: [{ title_id: "movie:1" }] },
				{ actor: "owner:web" },
			)
		).output as ReturnType<typeof getCollectionDetail>;
		assert.equal(created.cover_title_id, null, "whitespace cover_title_id normalizes to null");

		// Equivalent CRLF notes written by another actor must not overwrite notes_by.
		await runOperation(app, "collections.update", { id: created.id, notes: "Hello\r\nWorld" }, { actor: "agent:chat1" });
		assert.equal(getCollectionDetail(app, created.id).notes_by, "owner");

		// Duplicate plan.add entries for the same collection keep updated_ids unique.
		const org = applyOrganizerPlan(app, {
			plan: {
				add: [
					{ collection_id: created.id, notes: "auto", items: [{ title_id: "movie:2" }] },
					{ collection_id: created.id, items: [{ title_id: "movie:1", note: "note" }] },
				],
			},
			eligibleOwnedIds: new Set(["movie:1", "movie:2"]),
			mutableCollectionIds: new Set([created.id]),
		});
		assert.deepEqual(org.updated_ids, [created.id]);

		// Long multiline member names are flattened in taste & prompt summaries and markOutside closing tag stays intact.
		for (let i = 0; i < 20; i++) {
			await runOperation(app, "collections.create", { name: `Set ${i} ${"N".repeat(50)}`, notes: "Note ".repeat(20), items: [{ title_id: "movie:1" }, { title_id: "movie:2" }] }, { actor: "owner:web" });
		}
		const taste = collectionsTasteText(app);
		assert.ok(taste.length > 0 && taste.length <= 2_000);
		assert.ok(!taste.includes("Line1\nLine2"), "multiline member name must be flattened in taste text");
		const prompt = collectionsPromptSummary(app);
		assert.ok(prompt.length <= COLLECTIONS_PROMPT_CAP);
		assert.ok(!prompt.includes("Line1\nLine2"), "multiline member name must be flattened in prompt summary");
		assert.match(prompt, /\[end of outside text [0-9a-f]{16}\]$/, "closing markOutside delimiter must never be severed");
	} finally {
		app.close();
	}
});
