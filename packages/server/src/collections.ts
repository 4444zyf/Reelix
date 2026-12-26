import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	type OrganizerPlan,
	type Reelix,
	ReelixError,
	applyOrganizerPlan,
	assertCanMutateCollections,
	errorMessage,
	kvDelete,
	kvGet,
	kvSet,
	markOutside,
	oldestPendingArrivalAt,
	pendingArrivalCount,
	pendingArrivals,
} from "@reelix/core";
import type { AgentHost } from "./agent/host.ts";
import type { JobRunner } from "./jobs.ts";

/*
 * Autonomous background collections organizer (docs/collections.md §4.3):
 * - Coalesces first-arrival titles via a 60s debounce (with a 5 min max-wait anchored to MIN(first_enqueued_at)).
 * - Serializes arrival flushes and manual `collections.organize` passes behind one in-flight promise.
 * - Uses strict TypeBox JSON validation, truncation rejection (`stopReason === "length"`), disjoint allowlists,
 *   `markOutside`-wrapped prompts (≤ 24,000 chars), quiet cap deferral, continuation cursor for full-library
 *   passes, and an async disposer wired into server shutdown before `host.dispose()` and `app.close()`.
 */

export const ARRIVAL_DEBOUNCE_MS = 60_000;
export const ARRIVAL_MAX_WAIT_MS = 5 * 60_000;
export const ARRIVAL_BATCH_SIZE = 50;
export const ORGANIZE_PAGE_SIZE = 100;
export const ORGANIZE_CURSOR_KEY = "collections.organize_cursor";
export const ORGANIZER_PROMPT_CAP = 24_000;
const PAIRING_PEER_LIMIT = 60;
const MUTABLE_COLLECTION_LIMIT = 50;

type CompleteResult = { text: string; model: string; stopReason?: string };
type HostLike = {
	spendToday(): { reached: boolean };
	router: {
		complete(
			role: "background",
			system: string,
			user: string,
			o: { scope: "background"; signal?: AbortSignal },
		): Promise<CompleteResult>;
	};
};

const OrganizerItemSchema = Type.Object(
	{
		title_id: Type.String({ minLength: 1, maxLength: 120 }),
		note: Type.Optional(Type.String({ maxLength: 300 })),
	},
	{ additionalProperties: false },
);

const OrganizerCreateSchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 120 }),
		notes: Type.Optional(Type.String({ maxLength: 4000 })),
		items: Type.Array(OrganizerItemSchema, { minItems: 1, maxItems: 50 }),
	},
	{ additionalProperties: false },
);

const OrganizerAddSchema = Type.Object(
	{
		collection_id: Type.String({ minLength: 1, maxLength: 80 }),
		notes: Type.Optional(Type.String({ maxLength: 4000 })),
		items: Type.Array(OrganizerItemSchema, { maxItems: 50 }),
	},
	{ additionalProperties: false },
);

const OrganizerResponseSchema = Type.Object(
	{
		create: Type.Optional(Type.Array(OrganizerCreateSchema, { maxItems: 20 })),
		add: Type.Optional(Type.Array(OrganizerAddSchema, { maxItems: 40 })),
	},
	{ additionalProperties: false },
);

/** Strictly parse and validate the organizer model's JSON answer; reject truncated responses. */
export function parseOrganizerResponse(text: string, stopReason?: string): OrganizerPlan {
	if (stopReason === "length" || stopReason === "max_tokens") {
		throw new Error(`Organizer response was truncated (stopReason: ${stopReason}).`);
	}
	const trimmed = text.trim();
	const m = /\{[\s\S]*\}/.exec(trimmed);
	if (!m) throw new Error(trimmed.includes("{") ? "Organizer JSON appears truncated or unclosed." : "Organizer response contained no JSON.");
	let parsed: unknown;
	try {
		parsed = JSON.parse(m[0]);
	} catch {
		throw new Error("Organizer response JSON failed to parse.");
	}
	if (!Value.Check(OrganizerResponseSchema, parsed)) {
		throw new Error("Organizer response JSON did not match the expected schema.");
	}
	return parsed as OrganizerPlan;
}

type OwnedTitleRow = {
	id: string;
	name: string;
	original_name: string | null;
	year: number | null;
	media_class: string;
	genres_json: string;
};

type MutableColRow = {
	id: string;
	name: string;
	notes: string;
};

const flat = (s: string, max: number) => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function genresOf(raw: string): string {
	try {
		const arr = JSON.parse(raw);
		return Array.isArray(arr) ? arr.slice(0, 5).map((g) => String(g)).join(", ") : "";
	} catch {
		return "";
	}
}

/**
 * Build the organizer prompt with strictly disjoint allowlists (`eligibleOwnedIds` vs `mutableCollectionIds`).
 * All collection-derived and title-derived text is redacted and wrapped in `markOutside`.
 */
export function buildOrganizerPrompt(
	app: Reelix,
	targetIds: string[],
): { system: string; user: string; eligibleOwnedIds: Set<string>; mutableCollectionIds: Set<string>; omittedOwnedTargetIds: Set<string> } {
	const eligibleOwnedIds = new Set<string>();
	const ownedTargetIds = new Set<string>();
	const mutableCollectionIds = new Set<string>();
	const selTitle = app.db.prepare(
		`SELECT t.id, t.name, t.original_name, t.year, t.media_class, t.genres_json
		 FROM titles t
		 WHERE t.id = ? AND EXISTS (SELECT 1 FROM files f WHERE f.title_id = t.id AND f.kind IN ('video', 'disc'))`,
	);

	const targetRows: OwnedTitleRow[] = [];
	const seenTitles = new Set<string>();
	for (const id of targetIds) {
		if (seenTitles.has(id)) continue;
		const row = selTitle.get(id) as OwnedTitleRow | undefined;
		if (!row) continue;
		seenTitles.add(id);
		ownedTargetIds.add(id);
		eligibleOwnedIds.add(id);
		targetRows.push(row);
	}

	// For smaller arrival batches, include recent/ungrouped owned peers so a new title can pair into a ≥ 2-item set.
	if (targetRows.length > 0 && targetRows.length < ORGANIZE_PAGE_SIZE) {
		const peerBudget = Math.min(PAIRING_PEER_LIMIT, ORGANIZE_PAGE_SIZE - targetRows.length);
		const peers = app.db
			.prepare(
				`SELECT t.id, t.name, t.original_name, t.year, t.media_class, t.genres_json
				 FROM titles t
				 WHERE EXISTS (SELECT 1 FROM files f WHERE f.title_id = t.id AND f.kind IN ('video', 'disc'))
				 ORDER BY EXISTS (SELECT 1 FROM collection_items ci WHERE ci.title_id = t.id) ASC, t.updated_at DESC, t.id ASC
				 LIMIT ?`,
			)
			.all(peerBudget + targetRows.length) as OwnedTitleRow[];
		for (const p of peers) {
			if (targetRows.length >= ORGANIZE_PAGE_SIZE) break;
			if (seenTitles.has(p.id)) continue;
			seenTitles.add(p.id);
			eligibleOwnedIds.add(p.id);
			targetRows.push(p);
		}
	}

	const mutableCols = app.db
		.prepare("SELECT id, name, notes FROM collections WHERE locked = 0 ORDER BY updated_at DESC, id ASC LIMIT ?")
		.all(MUTABLE_COLLECTION_LIMIT) as MutableColRow[];
	const selMembers = app.db.prepare(
		`SELECT t.name, t.year FROM collection_items ci JOIN titles t ON t.id = ci.title_id
		 WHERE ci.collection_id = ? ORDER BY ci.position ASC, ci.title_id ASC LIMIT 8`,
	);

	// Cap each data block so the combined prompt (including markOutside markers) never exceeds ORGANIZER_PROMPT_CAP.
	const titleBudget = 12_500;
	const colBudget = 9_500;

	const titleLines: string[] = [];
	let titleUsed = 0;
	const keptOwnedIds = new Set<string>();
	for (const t of targetRows) {
		const orig = t.original_name && t.original_name !== t.name ? ` / ${flat(t.original_name, 60)}` : "";
		const genres = genresOf(t.genres_json);
		const line = app.redact(`${t.id} | ${flat(t.name, 70)}${orig} | ${t.year ?? "?"} | ${t.media_class}${genres ? ` | ${genres}` : ""}`);
		const next = titleUsed + line.length + (titleLines.length ? 1 : 0);
		if (next > titleBudget) break;
		titleLines.push(line);
		keptOwnedIds.add(t.id);
		titleUsed = next;
	}

	const colLines: string[] = [];
	let colUsed = 0;
	for (const c of mutableCols) {
		const sample = (selMembers.all(c.id) as { name: string; year: number | null }[])
			.map((m) => `${flat(m.name, 50)}${m.year ? ` (${m.year})` : ""}`)
			.join(", ");
		const note = c.notes.trim() ? ` | notes: ${flat(c.notes, 100)}` : "";
		const line = app.redact(`${c.id} | ${flat(c.name, 80)}${note} | members: ${sample || "(empty)"}`);
		const next = colUsed + line.length + (colLines.length ? 1 : 0);
		if (next > colBudget) break;
		colLines.push(line);
		mutableCollectionIds.add(c.id);
		colUsed = next;
	}

	// Only titles actually rendered in the prompt are eligible to be added by this model call.
	const system = [
		"You organize a person's home media library into logical collections (franchises, trilogies, watch-order timelines, directors, strong shared themes).",
		"Rules:",
		"- Strictly additive: NEVER suggest deleting collections or removing items.",
		"- You may ONLY add title_ids listed in the Eligible Owned Titles block, and ONLY target collection_ids listed in the Unlocked Existing Collections block.",
		"- Prefer adding a matching title to an existing unlocked collection rather than creating a duplicate.",
		"- Only propose a NEW collection when grouping AT LEAST 2 distinct eligible titles that clearly belong together. Avoid weak/generic buckets like 'Movies' or '2024'.",
		"- Keep notes short and optional (plain text, no paths/URLs/release info). Empty arrays are a great answer when nothing belongs together.",
		'- Answer with JSON only: {"add":[{"collection_id":"col_...","notes":"optional","items":[{"title_id":"...","note":"optional"}]}],"create":[{"name":"...","notes":"optional","items":[{"title_id":"...","note":"optional"}]}]}.',
	].join("\n");

	const titlesBlock = markOutside("eligible owned titles", titleLines.join("\n") || "(none)", titleBudget);
	const colsBlock = markOutside("unlocked collections", colLines.join("\n") || "(none)", colBudget);
	const user = [
		"Unlocked existing collections (collection_id | name | notes | sample members — NOT valid title_ids):",
		colsBlock,
		"Eligible owned titles (title_id | name | year | class | genres):",
		titlesBlock,
	]
		.join("\n\n")
		.slice(0, ORGANIZER_PROMPT_CAP);

	const omittedOwnedTargetIds = new Set([...ownedTargetIds].filter((id) => !keptOwnedIds.has(id)));
	return { system, user, eligibleOwnedIds: keptOwnedIds, mutableCollectionIds, omittedOwnedTargetIds };
}

export type OrganizeSummary = {
	created: number;
	added: number;
	notes_updated: number;
	skipped: number;
	deferred: boolean;
	reason?: "cap" | "busy" | "empty" | "error";
	remaining: number;
	text: string;
};

/**
 * Register the debounced arrival organizer, daily `04:45` catch-up job, and `collections.organize` operation.
 * Returns an async disposer to invoke during shutdown before `host.dispose()` and `app.close()`.
 */
export function registerCollections(
	app: Reelix,
	jobs: JobRunner,
	host: HostLike,
	opts: { debounceMs?: number; maxWaitMs?: number } = {},
): () => Promise<void> {
	const debounceMs = opts.debounceMs ?? ARRIVAL_DEBOUNCE_MS;
	const maxWaitMs = opts.maxWaitMs ?? ARRIVAL_MAX_WAIT_MS;
	let organizing: Promise<void> | undefined;
	let activeAbort: AbortController | undefined;
	let timer: NodeJS.Timeout | undefined;
	let stopping = false;

	const clearTimer = () => {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
	};

	const scheduleDebounce = () => {
		if (stopping || organizing) return;
		const oldest = oldestPendingArrivalAt(app);
		if (!oldest) return;
		const anchored = Date.parse(oldest) + maxWaitMs - Date.now();
		const delay = Math.max(0, Math.min(debounceMs, Number.isNaN(anchored) ? debounceMs : anchored));
		clearTimer();
		timer = setTimeout(() => {
			timer = undefined;
			void flushArrivals("debounce");
		}, delay);
		timer.unref?.();
	};

	async function runBatch(
		targetIds: string[],
		ackBatch: { title_id: string; generation: number }[] | undefined,
		cursorSpec?: { slice: string[]; hasMore: boolean },
	): Promise<OrganizeSummary> {
		if (stopping) return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: true, reason: "busy", remaining: pendingArrivalCount(app), text: "Stopping." };
		if (host.spendToday().reached) {
			return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: true, reason: "cap", remaining: pendingArrivalCount(app), text: "The background spending cap is reached; organization is deferred quietly." };
		}
		const { system, user, eligibleOwnedIds, mutableCollectionIds, omittedOwnedTargetIds } = buildOrganizerPrompt(app, targetIds);
		const effectiveAckBatch = ackBatch?.filter((entry) => !omittedOwnedTargetIds.has(entry.title_id));
		const applyCursor = () => {
			if (!cursorSpec) return;
			if (omittedOwnedTargetIds.size > 0) {
				const lastIncluded = [...cursorSpec.slice].reverse().find((id) => eligibleOwnedIds.has(id));
				if (lastIncluded) kvSet(app.db, ORGANIZE_CURSOR_KEY, lastIncluded);
				return;
			}
			if (cursorSpec.hasMore) {
				const last = cursorSpec.slice.at(-1);
				if (last) kvSet(app.db, ORGANIZE_CURSOR_KEY, last);
			} else {
				kvDelete(app.db, ORGANIZE_CURSOR_KEY);
			}
		};
		if (!eligibleOwnedIds.size) {
			if (effectiveAckBatch?.length) {
				applyOrganizerPlan(app, { plan: {}, eligibleOwnedIds, mutableCollectionIds, ackBatch: effectiveAckBatch });
			}
			applyCursor();
			if (!stopping && effectiveAckBatch?.length && pendingArrivalCount(app) > 0) scheduleDebounce();
			return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: false, reason: "empty", remaining: pendingArrivalCount(app), text: "No eligible owned titles to organize." };
		}

		const abort = new AbortController();
		activeAbort = abort;
		let succeeded = false;
		const runPromise = (async (): Promise<OrganizeSummary> => {
			try {
				const answer = await host.router.complete("background", system, user, { scope: "background", signal: abort.signal });
				if (stopping || abort.signal.aborted) {
					return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: true, reason: "busy", remaining: pendingArrivalCount(app), text: "Stopping." };
				}
				const plan = parseOrganizerResponse(answer.text, answer.stopReason);
				const applied = applyOrganizerPlan(app, { plan, eligibleOwnedIds, mutableCollectionIds, ackBatch: effectiveAckBatch });
				applyCursor();
				succeeded = true;
				const text = `Created ${applied.created} collection(s), added ${applied.added} item(s), updated ${applied.notes_updated} note(s)${applied.skipped ? `, skipped ${applied.skipped}` : ""}.`;
				return { created: applied.created, added: applied.added, notes_updated: applied.notes_updated, skipped: applied.skipped, deferred: false, remaining: pendingArrivalCount(app), text };
			} catch (e) {
				const msg = app.redact(errorMessage(e)).slice(0, 200);
				if (!stopping) console.warn(`Collections organizer deferred: ${msg}`);
				return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: true, reason: "error", remaining: pendingArrivalCount(app), text: `Collections organizer deferred: ${msg}` };
			}
		})();

		const tracked = runPromise.then(() => undefined);
		organizing = tracked;
		try {
			return await runPromise;
		} finally {
			if (organizing === tracked) organizing = undefined;
			if (activeAbort === abort) activeAbort = undefined;
			if (!stopping && succeeded && pendingArrivalCount(app) > 0) scheduleDebounce();
		}
	}

	async function flushArrivals(_trigger: "debounce" | "catchup"): Promise<OrganizeSummary> {
		clearTimer();
		if (stopping) return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: true, reason: "busy", remaining: pendingArrivalCount(app), text: "Stopping." };
		if (organizing) return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: true, reason: "busy", remaining: pendingArrivalCount(app), text: "Collections organization is already running." };
		const batch = pendingArrivals(app, ARRIVAL_BATCH_SIZE);
		if (!batch.length) return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: false, reason: "empty", remaining: 0, text: "No pending library arrivals." };
		return runBatch(
			batch.map((b) => b.title_id),
			batch.map((b) => ({ title_id: b.title_id, generation: b.generation })),
		);
	}

	async function organizeLibrary(actor: string): Promise<OrganizeSummary> {
		assertCanMutateCollections(actor, "collections.organize");
		if (organizing) throw new ReelixError("busy", "Collections organization is already running.");
		if (host.spendToday().reached) {
			return { created: 0, added: 0, notes_updated: 0, skipped: 0, deferred: true, reason: "cap", remaining: pendingArrivalCount(app), text: "The background spending cap is reached; try again tomorrow." };
		}
		const cursor = kvGet(app.db, ORGANIZE_CURSOR_KEY) ?? "";
		let page = app.db
			.prepare(
				`SELECT t.id FROM titles t
				 WHERE EXISTS (SELECT 1 FROM files f WHERE f.title_id = t.id AND f.kind IN ('video', 'disc'))
				   AND (? = '' OR t.id > ?)
				 ORDER BY t.id ASC
				 LIMIT ?`,
			)
			.all(cursor, cursor, ORGANIZE_PAGE_SIZE + 1) as { id: string }[];
		// Wrap around to the beginning if the saved cursor sits past the current end.
		if (!page.length && cursor) {
			page = app.db
				.prepare(
					`SELECT t.id FROM titles t
					 WHERE EXISTS (SELECT 1 FROM files f WHERE f.title_id = t.id AND f.kind IN ('video', 'disc'))
					 ORDER BY t.id ASC
					 LIMIT ?`,
				)
				.all(ORGANIZE_PAGE_SIZE + 1) as { id: string }[];
		}
		const hasMore = page.length > ORGANIZE_PAGE_SIZE;
		const slice = page.slice(0, ORGANIZE_PAGE_SIZE).map((r) => r.id);
		// Also acknowledge any pending arrival rows whose IDs are inside this manual batch.
		const pendingRows = pendingArrivals(app, 500).filter((p) => slice.includes(p.title_id));
		return runBatch(
			slice,
			pendingRows.length ? pendingRows.map((p) => ({ title_id: p.title_id, generation: p.generation })) : undefined,
			{ slice, hasMore },
		);
	}

	const onArrival = () => scheduleDebounce();
	app.events.on("internal:library-arrival", onArrival);

	jobs.schedule("collections-catchup", "collections-catchup", "daily 04:45");
	jobs.register("collections-catchup", async () => {
		const res = await flushArrivals("catchup");
		return { state: "succeeded", summary: res.text };
	});

	const removeOp = app.operations.add({
		name: "collections.organize",
		tool: "collections_organize",
		summary: "Run one bounded AI organization pass over the library (strictly additive; respects locks, exclusions, and owner/chat notes)",
		effect: "write",
		input: Type.Object({}),
		async run(ctx) {
			return organizeLibrary(ctx.actor);
		},
		toText: (o: OrganizeSummary) => o.text,
	});

	if (pendingArrivalCount(app) > 0) scheduleDebounce();

	return async function stopCollections(): Promise<void> {
		stopping = true;
		clearTimer();
		app.events.off("internal:library-arrival", onArrival);
		removeOp();
		activeAbort?.abort();
		if (organizing) {
			await organizing.catch(() => undefined);
		}
	};
}
