import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import { json } from "./db.ts";
import { markOutside } from "./outside.ts";
import { defineOperation } from "./registry.ts";
import { fetchTitle, getTitle, normaliseTitleId } from "./titles.ts";
import { ReelixError, newId, nowIso } from "./util.ts";

/*
 * Collections (docs/collections.md): a living, owner + AI co-maintained media memory graph stored in SQLite.
 * Purely logical: never moves, renames, or edits files on disk and never touches hard links or seeding.
 */

export const COLLECTION_NAME_MAX = 120;
export const COLLECTION_NOTES_MAX = 4_000;
export const COLLECTION_ITEM_NOTE_MAX = 300;
export const COLLECTION_PAGE_DEFAULT = 200;
export const COLLECTION_PAGE_MAX = 500;
export const COLLECTION_CARD_PREVIEW_MAX = 12;
export const COLLECTIONS_PROMPT_CAP = 3_000;
export const COLLECTIONS_PROMPT_MAX = 30;
export const COLLECTIONS_TASTE_CAP = 2_000;
export const COLLECTIONS_TASTE_MAX = 25;
export const MAX_NEW_PER_RUN = 10;
export const MAX_ADDITIONS_PER_RUN = 100;

export type Attribution = "owner" | "chat" | "auto";

export type CollectionSummary = {
	id: string;
	name: string;
	notes: string;
	notes_by: Attribution;
	cover_title_id: string | null;
	cover_poster_path: string | null;
	cover_posters: string[];
	locked: boolean;
	created_by: Attribution;
	item_count: number;
	owned_count: number;
	missing_count: number;
	created_at: string;
	updated_at: string;
};

export type CollectionItemView = {
	position: number;
	title_id: string;
	kind: "movie" | "tv";
	media_class: string;
	name: string;
	original_name: string | null;
	year: number | null;
	poster_path: string | null;
	in_library: boolean;
	file_count: number;
	note: string;
	note_by: Attribution;
	added_by: Attribution;
	added_at: string;
};

export type CollectionExclusion = { title_id: string; excluded_at: string };

export type CollectionDetail = {
	id: string;
	name: string;
	notes: string;
	notes_by: Attribution;
	cover_title_id: string | null;
	cover_poster_path: string | null;
	cover_posters: string[];
	locked: boolean;
	created_by: Attribution;
	total_items: number;
	owned_count: number;
	missing_count: number;
	limit: number;
	offset: number;
	created_at: string;
	updated_at: string;
	items: CollectionItemView[];
	exclusions?: CollectionExclusion[];
};

export type CollectionCardSnapshot = {
	id: string;
	name: string;
	notes: string;
	locked: boolean;
	cover_title_id: string | null;
	cover_poster_path: string | null;
	cover_posters: string[];
	total_items: number;
	owned_count: number;
	missing_count: number;
	preview_items: {
		position: number;
		title_id: string;
		name: string;
		year: number | null;
		poster_path: string | null;
		in_library: boolean;
	}[];
};

export type PendingArrival = {
	title_id: string;
	generation: number;
	first_enqueued_at: string;
	last_enqueued_at: string;
};

export type OrganizerPlan = {
	create?: { name: string; notes?: string; items: { title_id: string; note?: string }[] }[];
	add?: { collection_id: string; notes?: string; items: { title_id: string; note?: string }[] }[];
};

export type OrganizerApplyResult = {
	created: number;
	added: number;
	notes_updated: number;
	skipped: number;
	created_ids: string[];
	updated_ids: string[];
	acknowledged: number;
};

type CollectionRow = {
	id: string;
	name: string;
	name_key: string;
	notes: string;
	notes_by: Attribution;
	cover_title_id: string | null;
	cover_poster_path?: string | null;
	locked: number;
	created_by: Attribution;
	created_at: string;
	updated_at: string;
	item_count?: number;
	owned_count?: number;
};

// ------------------------------------------------------------------ normalization & validation

function cleanName(raw: string): string {
	const name = raw.normalize("NFKC").trim().replace(/\s+/g, " ");
	if (!name) throw new ReelixError("invalid_input", "Collection name cannot be empty.");
	if (name.length > COLLECTION_NAME_MAX) throw new ReelixError("invalid_input", `Collection name must be at most ${COLLECTION_NAME_MAX} characters.`);
	return name;
}

/** Unicode-safe uniqueness key (SQLite lower() only folds ASCII). */
export function collectionNameKey(name: string): string {
	return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

function cleanNotes(raw: string | undefined): string {
	if (raw === undefined) return "";
	const s = raw.replace(/\r\n/g, "\n");
	if (s.length > COLLECTION_NOTES_MAX) throw new ReelixError("invalid_input", `Collection notes must be at most ${COLLECTION_NOTES_MAX} characters.`);
	return s;
}

function cleanItemNote(raw: string | undefined): string {
	if (raw === undefined) return "";
	const s = raw.replace(/\r\n/g, "\n").trim();
	if (s.length > COLLECTION_ITEM_NOTE_MAX) throw new ReelixError("invalid_input", `Item note must be at most ${COLLECTION_ITEM_NOTE_MAX} characters.`);
	return s;
}

// ------------------------------------------------------------------ ownership & actor checks

/** Playable library rows (`video` or `disc`) recorded for a title. */
export function playableFileCount(app: Reelix, titleId: string): number {
	return Number((app.db.prepare("SELECT COUNT(*) n FROM files WHERE title_id = ? AND kind IN ('video', 'disc')").get(titleId) as { n: number } | undefined)?.n ?? 0);
}

export function hasPlayableFiles(app: Reelix, titleId: string): boolean {
	return playableFileCount(app, titleId) > 0;
}

export function hasAnyCollectionItem(app: Reelix, titleId: string): boolean {
	return !!app.db.prepare("SELECT 1 FROM collection_items WHERE title_id = ? LIMIT 1").get(titleId);
}

/** Default-deny actor authorization for mutating collection operations (§4.2). */
export function assertCanMutateCollections(actor: string, opName: string): Attribution {
	if (actor.startsWith("owner:")) return "owner";
	if (actor.startsWith("agent:")) return "chat";
	throw new ReelixError("not_allowed", `${opName} is only available to the owner or an interactive chat conversation (got actor "${actor}").`);
}

function assertLockedAllowed(col: { id: string; name: string; locked: number }, actor: string, force?: boolean): void {
	if (!col.locked) return;
	if (actor.startsWith("owner:")) return;
	if (actor.startsWith("agent:") && force === true) return;
	throw new ReelixError("locked", `Collection "${col.name}" (${col.id}) is locked. Pass force: true only if the owner explicitly asked to change this locked collection.`);
}

function mapUniqueError(err: unknown, name: string): never {
	const msg = err instanceof Error ? err.message : String(err);
	if (/UNIQUE constraint failed/i.test(msg)) {
		throw new ReelixError("exists", `A collection named "${name}" already exists.`);
	}
	throw err;
}

// ------------------------------------------------------------------ title resolution (outside SQL transaction)

/**
 * Canonicalize a title ID and ensure its row exists in `titles`.
 * TMDB IDs missing from the local cache are fetched via `fetchTitle()` before any SQL transaction opens.
 * Missing `local:*` or invalid IDs throw `ReelixError("not_found")`.
 */
export async function resolveTitleForCollection(app: Reelix, rawId: string, signal?: AbortSignal): Promise<string> {
	const id = normaliseTitleId(rawId);
	if (!id) throw new ReelixError("not_found", `Unknown title "${rawId}".`);
	if (getTitle(app, id)) return id;
	const m = /^(movie|tv):(\d+)$/.exec(id);
	if (!m) throw new ReelixError("not_found", `Title "${id}" does not exist.`);
	const kind = m[1] as "movie" | "tv";
	const tmdbId = Number(m[2]);
	if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) throw new ReelixError("not_found", `Title "${id}" is not a valid TMDB ID.`);
	try {
		const fetched = await fetchTitle(app, kind, tmdbId, signal);
		return fetched.id;
	} catch (e) {
		if (e instanceof ReelixError && (e.code === "not_found" || e.code === "unknown_title")) {
			throw new ReelixError("not_found", `Title "${id}" was not found on TMDB.`);
		}
		throw e;
	}
}

// ------------------------------------------------------------------ internal transaction helpers

function withTx<T>(app: Reelix, fn: () => T): T {
	app.db.exec("BEGIN");
	try {
		const out = fn();
		app.db.exec("COMMIT");
		return out;
	} catch (e) {
		try {
			app.db.exec("ROLLBACK");
		} catch {}
		throw e;
	}
}

function getCollectionRow(app: Reelix, id: string): CollectionRow | undefined {
	return app.db.prepare("SELECT * FROM collections WHERE id = ?").get(id) as CollectionRow | undefined;
}

function requireCollectionRow(app: Reelix, id: string): CollectionRow {
	const row = getCollectionRow(app, id.trim());
	if (!row) throw new ReelixError("not_found", `Collection "${id}" was not found.`);
	return row;
}

function compactPositionsTx(app: Reelix, collectionId: string): void {
	const rows = app.db.prepare("SELECT title_id, position FROM collection_items WHERE collection_id = ? ORDER BY position ASC, added_at ASC, title_id ASC").all(collectionId) as { title_id: string; position: number }[];
	const upd = app.db.prepare("UPDATE collection_items SET position = ? WHERE collection_id = ? AND title_id = ?");
	for (let i = 0; i < rows.length; i++) {
		if (rows[i]!.position !== i) upd.run(i, collectionId, rows[i]!.title_id);
	}
}

function coverPostersFor(app: Reelix, collectionIds: string[]): Map<string, string[]> {
	const out = new Map<string, string[]>();
	if (!collectionIds.length) return out;
	const placeholders = collectionIds.map(() => "?").join(",");
	const rows = app.db
		.prepare(
			`WITH ranked AS (
				SELECT ci.collection_id, t.poster_path,
					ROW_NUMBER() OVER (
						PARTITION BY ci.collection_id
						ORDER BY CASE WHEN c.cover_title_id IS NOT NULL AND ci.title_id = c.cover_title_id THEN 0 ELSE 1 END,
						         ci.position ASC, ci.title_id ASC
					) AS rn
				FROM collection_items ci
				JOIN collections c ON c.id = ci.collection_id
				JOIN titles t ON t.id = ci.title_id
				WHERE ci.collection_id IN (${placeholders}) AND t.poster_path IS NOT NULL
			)
			SELECT collection_id, poster_path FROM ranked WHERE rn <= 4 ORDER BY collection_id, rn`,
		)
		.all(...collectionIds) as { collection_id: string; poster_path: string }[];
	for (const r of rows) {
		let list = out.get(r.collection_id);
		if (!list) {
			list = [];
			out.set(r.collection_id, list);
		}
		list.push(r.poster_path);
	}
	return out;
}

/**
 * Proactively close any open `cull:<title_id>` finding in `curator_findings` once a title enters a collection.
 * Returns true if at least one finding row was closed.
 */
export function closeOpenCullsForTitles(app: Reelix, titleIds: string[]): boolean {
	if (!titleIds.length) return false;
	const unique = [...new Set(titleIds)];
	const sel = app.db.prepare("SELECT key, facts_json FROM curator_findings WHERE key = ? AND kind = 'cull' AND state IN ('candidate', 'shown')");
	const upd = app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ?, facts_json = ? WHERE key = ?");
	const now = nowIso();
	let changed = false;
	for (const tid of unique) {
		const key = `cull:${tid}`;
		const row = sel.get(key) as { key: string; facts_json: string } | undefined;
		if (!row) continue;
		const facts = json<Record<string, unknown>>(row.facts_json, {});
		upd.run(now, JSON.stringify({ ...facts, closed: "in_collection" }), key);
		changed = true;
	}
	return changed;
}

/**
 * When a title is removed from a collection or a collection is deleted, re-home or close any open
 * `user_collection:<title_id>` finding in `curator_findings` without importing `curator.ts`.
 */
function reconcileUserCollectionGapsTx(app: Reelix, titleIds: string[]): boolean {
	if (!titleIds.length) return false;
	const unique = [...new Set(titleIds)];
	const selFinding = app.db.prepare("SELECT key, facts_json, state FROM curator_findings WHERE key = ? AND kind = 'user_collection_gap' AND state IN ('candidate', 'shown')");
	const selMembers = app.db.prepare(
		`SELECT c.id, c.name, c.locked, c.created_at
		 FROM collection_items ci
		 JOIN collections c ON c.id = ci.collection_id
		 LEFT JOIN curator_findings d ON d.key = ('dismiss:user_collection:' || c.id) AND d.state = 'dismissed'
		 WHERE ci.title_id = ? AND d.key IS NULL
		 ORDER BY c.locked DESC, c.created_at ASC, c.id ASC`,
	);
	const close = app.db.prepare("UPDATE curator_findings SET state = 'done', closed_at = ? WHERE key = ?");
	const updateFacts = app.db.prepare("UPDATE curator_findings SET facts_json = ? WHERE key = ?");
	const now = nowIso();
	let changed = false;
	for (const tid of unique) {
		const key = `user_collection:${tid}`;
		const f = selFinding.get(key) as { key: string; facts_json: string; state: string } | undefined;
		if (!f) continue;
		const remaining = selMembers.all(tid) as { id: string; name: string }[];
		if (!remaining.length) {
			close.run(now, key);
			changed = true;
			continue;
		}
		const primary = { id: remaining[0]!.id, name: remaining[0]!.name };
		const also_in = remaining.slice(1).map((r) => ({ id: r.id, name: r.name }));
		const facts = json<Record<string, unknown>>(f.facts_json, {});
		updateFacts.run(JSON.stringify({ ...facts, primary, also_in }), key);
		changed = true;
	}
	return changed;
}

// ------------------------------------------------------------------ reads

export function listCollections(app: Reelix, opts: { query?: string; title_id?: string } = {}): CollectionSummary[] {
	const where: string[] = [];
	const params: string[] = [];
	if (opts.title_id) {
		where.push("EXISTS (SELECT 1 FROM collection_items fi WHERE fi.collection_id = c.id AND fi.title_id = ?)");
		params.push(normaliseTitleId(opts.title_id));
	}
	const rows = app.db
		.prepare(
			`WITH playable AS (
				SELECT title_id, COUNT(*) AS cnt
				FROM files
				WHERE kind IN ('video', 'disc') AND title_id IS NOT NULL
				GROUP BY title_id
			),
			counts AS (
				SELECT ci.collection_id,
					COUNT(*) AS item_count,
					SUM(CASE WHEN COALESCE(p.cnt, 0) > 0 THEN 1 ELSE 0 END) AS owned_count
				FROM collection_items ci
				LEFT JOIN playable p ON p.title_id = ci.title_id
				GROUP BY ci.collection_id
			)
			SELECT c.*, ct.poster_path AS cover_poster_path,
				COALESCE(counts.item_count, 0) AS item_count,
				COALESCE(counts.owned_count, 0) AS owned_count
			FROM collections c
			LEFT JOIN counts ON counts.collection_id = c.id
			LEFT JOIN titles ct ON ct.id = c.cover_title_id
			${where.length ? `WHERE ${where.join(" AND ")}` : ""}
			ORDER BY c.updated_at DESC, c.id ASC`,
		)
		.all(...params) as CollectionRow[];
	const needle = opts.query?.trim().toLowerCase() ?? "";
	const filtered = needle ? rows.filter((r) => r.name.toLowerCase().includes(needle) || r.notes.toLowerCase().includes(needle)) : rows;
	const posters = coverPostersFor(app, filtered.map((r) => r.id));
	return filtered.map((r) => {
		const item_count = Number(r.item_count ?? 0);
		const owned_count = Number(r.owned_count ?? 0);
		return {
			id: r.id,
			name: r.name,
			notes: r.notes,
			notes_by: r.notes_by,
			cover_title_id: r.cover_title_id,
			cover_poster_path: r.cover_poster_path ?? null,
			cover_posters: posters.get(r.id) ?? [],
			locked: !!r.locked,
			created_by: r.created_by,
			item_count,
			owned_count,
			missing_count: Math.max(0, item_count - owned_count),
			created_at: r.created_at,
			updated_at: r.updated_at,
		};
	});
}

export function getCollectionDetail(app: Reelix, id: string, opts: { limit?: number; offset?: number; includeExclusions?: boolean } = {}): CollectionDetail {
	const row = app.db
		.prepare(
			`SELECT c.*, ct.poster_path AS cover_poster_path
			 FROM collections c
			 LEFT JOIN titles ct ON ct.id = c.cover_title_id
			 WHERE c.id = ?`,
		)
		.get(id.trim()) as CollectionRow | undefined;
	if (!row) throw new ReelixError("not_found", `Collection "${id}" was not found.`);

	const limit = Math.max(1, Math.min(COLLECTION_PAGE_MAX, Math.floor(opts.limit ?? COLLECTION_PAGE_DEFAULT)));
	const offset = Math.max(0, Math.floor(opts.offset ?? 0));

	const counts = app.db
		.prepare(
			`WITH playable AS (
				SELECT title_id, COUNT(*) AS cnt
				FROM files
				WHERE kind IN ('video', 'disc') AND title_id IS NOT NULL
				GROUP BY title_id
			)
			SELECT COUNT(*) AS total_items,
				COALESCE(SUM(CASE WHEN COALESCE(p.cnt, 0) > 0 THEN 1 ELSE 0 END), 0) AS owned_count
			FROM collection_items ci
			LEFT JOIN playable p ON p.title_id = ci.title_id
			WHERE ci.collection_id = ?`,
		)
		.get(row.id) as { total_items: number; owned_count: number };

	const itemsRaw = app.db
		.prepare(
			`WITH playable AS (
				SELECT title_id, COUNT(*) AS cnt
				FROM files
				WHERE kind IN ('video', 'disc') AND title_id IS NOT NULL
				GROUP BY title_id
			)
			SELECT ci.position, ci.title_id, ci.note, ci.note_by, ci.added_by, ci.added_at,
				t.kind, t.media_class, t.name, t.original_name, t.year, t.poster_path,
				COALESCE(p.cnt, 0) AS file_count
			FROM collection_items ci
			JOIN titles t ON t.id = ci.title_id
			LEFT JOIN playable p ON p.title_id = ci.title_id
			WHERE ci.collection_id = ?
			ORDER BY ci.position ASC, ci.added_at ASC, ci.title_id ASC
			LIMIT ? OFFSET ?`,
		)
		.all(row.id, limit, offset) as {
		position: number;
		title_id: string;
		note: string;
		note_by: Attribution;
		added_by: Attribution;
		added_at: string;
		kind: "movie" | "tv";
		media_class: string;
		name: string;
		original_name: string | null;
		year: number | null;
		poster_path: string | null;
		file_count: number;
	}[];

	const cover_posters = coverPostersFor(app, [row.id]).get(row.id) ?? [];
	const total_items = Number(counts?.total_items ?? 0);
	const owned_count = Number(counts?.owned_count ?? 0);
	const detail: CollectionDetail = {
		id: row.id,
		name: row.name,
		notes: row.notes,
		notes_by: row.notes_by,
		cover_title_id: row.cover_title_id,
		cover_poster_path: row.cover_poster_path ?? null,
		cover_posters,
		locked: !!row.locked,
		created_by: row.created_by,
		total_items,
		owned_count,
		missing_count: Math.max(0, total_items - owned_count),
		limit,
		offset,
		created_at: row.created_at,
		updated_at: row.updated_at,
		items: itemsRaw.map((i) => ({ ...i, file_count: Number(i.file_count), in_library: Number(i.file_count) > 0 })),
	};
	if (opts.includeExclusions) {
		detail.exclusions = app.db.prepare("SELECT title_id, excluded_at FROM collection_exclusions WHERE collection_id = ? ORDER BY excluded_at DESC, title_id ASC").all(row.id) as CollectionExclusion[];
	}
	return detail;
}

/** Bounded snapshot for the chat `show(kind="collection")` card (≤ 12 preview items). */
export function getCollectionCardSnapshot(app: Reelix, id: string): CollectionCardSnapshot {
	const d = getCollectionDetail(app, id, { limit: COLLECTION_CARD_PREVIEW_MAX, offset: 0, includeExclusions: false });
	return {
		id: d.id,
		name: d.name,
		notes: d.notes.slice(0, 300),
		locked: d.locked,
		cover_title_id: d.cover_title_id,
		cover_poster_path: d.cover_poster_path,
		cover_posters: d.cover_posters,
		total_items: d.total_items,
		owned_count: d.owned_count,
		missing_count: d.missing_count,
		preview_items: d.items.map((i) => ({
			position: i.position,
			title_id: i.title_id,
			name: i.name,
			year: i.year,
			poster_path: i.poster_path,
			in_library: i.in_library,
		})),
	};
}

// ------------------------------------------------------------------ mutations

function emitChanged(app: Reelix, id: string, curatorChanged = false): void {
	app.emit({ type: "collections", id });
	if (curatorChanged) app.emit({ type: "collection" });
}

type ItemInput = { title_id: string; note?: string; position?: number };

async function resolveItems(app: Reelix, items: ItemInput[] | undefined, signal?: AbortSignal): Promise<{ title_id: string; note?: string; position?: number }[]> {
	if (!items?.length) return [];
	const resolved: { title_id: string; note?: string; position?: number }[] = [];
	const seen = new Map<string, number>();
	for (const raw of items) {
		const tid = await resolveTitleForCollection(app, raw.title_id, signal);
		const note = raw.note !== undefined ? cleanItemNote(raw.note) : undefined;
		const existingIdx = seen.get(tid);
		if (existingIdx !== undefined) {
			if (note !== undefined) resolved[existingIdx]!.note = note;
			if (raw.position !== undefined) resolved[existingIdx]!.position = raw.position;
			continue;
		}
		seen.set(tid, resolved.length);
		resolved.push({ title_id: tid, ...(note !== undefined ? { note } : {}), ...(raw.position !== undefined ? { position: raw.position } : {}) });
	}
	return resolved;
}

export async function createCollection(
	app: Reelix,
	actor: string,
	input: { name: string; notes?: string; locked?: boolean; cover_title_id?: string | null; items?: ItemInput[] },
	signal?: AbortSignal,
): Promise<CollectionDetail> {
	const attr = assertCanMutateCollections(actor, "collections.create");
	const name = cleanName(input.name);
	const key = collectionNameKey(name);
	const notes = cleanNotes(input.notes);
	const resolvedItems = await resolveItems(app, input.items, signal);
	const coverId = input.cover_title_id?.trim() ? normaliseTitleId(input.cover_title_id) : null;
	if (coverId && !resolvedItems.some((i) => i.title_id === coverId)) {
		throw new ReelixError("invalid_input", `cover_title_id "${coverId}" must be one of the collection's items.`);
	}
	if (app.db.prepare("SELECT 1 FROM collections WHERE name_key = ?").get(key)) {
		throw new ReelixError("exists", `A collection named "${name}" already exists.`);
	}
	const id = newId("col_");
	const now = nowIso();
	let curatorChanged = false;
	try {
		withTx(app, () => {
			app.db
				.prepare("INSERT INTO collections (id, name, name_key, notes, notes_by, cover_title_id, locked, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.run(id, name, key, notes, attr, coverId, input.locked ? 1 : 0, attr, now, now);
			const ins = app.db.prepare("INSERT INTO collection_items (collection_id, title_id, position, note, note_by, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
			for (let i = 0; i < resolvedItems.length; i++) {
				const it = resolvedItems[i]!;
				const note = it.note ?? "";
				ins.run(id, it.title_id, i, note, attr, attr, now);
			}
			curatorChanged = closeOpenCullsForTitles(app, resolvedItems.map((i) => i.title_id));
		});
	} catch (e) {
		mapUniqueError(e, name);
	}
	emitChanged(app, id, curatorChanged);
	return getCollectionDetail(app, id, { includeExclusions: true });
}

export function updateCollection(
	app: Reelix,
	actor: string,
	input: { id: string; name?: string; notes?: string; locked?: boolean; cover_title_id?: string | null; force?: boolean },
): CollectionDetail {
	const attr = assertCanMutateCollections(actor, "collections.update");
	const col = requireCollectionRow(app, input.id);
	assertLockedAllowed(col, actor, input.force);

	const name = input.name !== undefined ? cleanName(input.name) : col.name;
	const nameKey = input.name !== undefined ? collectionNameKey(name) : col.name_key;
	const notes = input.notes !== undefined ? cleanNotes(input.notes) : col.notes;
	const notesBy: Attribution = input.notes !== undefined && notes !== col.notes ? attr : col.notes_by;
	const locked = input.locked !== undefined ? (input.locked ? 1 : 0) : col.locked;
	let coverId = col.cover_title_id;
	if (input.cover_title_id !== undefined) {
		if (input.cover_title_id === null || !input.cover_title_id.trim()) {
			coverId = null;
		} else {
			const normalized = normaliseTitleId(input.cover_title_id);
			const exists = app.db.prepare("SELECT 1 FROM collection_items WHERE collection_id = ? AND title_id = ?").get(col.id, normalized);
			if (!exists) throw new ReelixError("invalid_input", `cover_title_id "${normalized}" is not a member of collection "${col.name}".`);
			coverId = normalized;
		}
	}
	if (nameKey !== col.name_key && app.db.prepare("SELECT 1 FROM collections WHERE name_key = ? AND id != ?").get(nameKey, col.id)) {
		throw new ReelixError("exists", `A collection named "${name}" already exists.`);
	}
	try {
		withTx(app, () => {
			app.db
				.prepare("UPDATE collections SET name = ?, name_key = ?, notes = ?, notes_by = ?, cover_title_id = ?, locked = ?, updated_at = ? WHERE id = ?")
				.run(name, nameKey, notes, notesBy, coverId, locked, nowIso(), col.id);
		});
	} catch (e) {
		mapUniqueError(e, name);
	}
	emitChanged(app, col.id);
	return getCollectionDetail(app, col.id, { includeExclusions: true });
}

export function deleteCollection(app: Reelix, actor: string, input: { id: string; force?: boolean }): { deleted: string; name: string } {
	assertCanMutateCollections(actor, "collections.delete");
	const col = requireCollectionRow(app, input.id);
	assertLockedAllowed(col, actor, input.force);
	let curatorChanged = false;
	withTx(app, () => {
		const members = (app.db.prepare("SELECT title_id FROM collection_items WHERE collection_id = ?").all(col.id) as { title_id: string }[]).map((r) => r.title_id);
		app.db.prepare("DELETE FROM collections WHERE id = ?").run(col.id);
		const delDismiss = app.db.prepare("DELETE FROM curator_findings WHERE key = ?").run(`dismiss:user_collection:${col.id}`);
		curatorChanged = reconcileUserCollectionGapsTx(app, members) || Number(delDismiss.changes) > 0;
	});
	emitChanged(app, col.id, curatorChanged);
	return { deleted: col.id, name: col.name };
}

export async function addCollectionItems(
	app: Reelix,
	actor: string,
	input: { id: string; items: ItemInput[]; force?: boolean },
	signal?: AbortSignal,
): Promise<CollectionDetail> {
	const attr = assertCanMutateCollections(actor, "collections.add");
	const col = requireCollectionRow(app, input.id);
	assertLockedAllowed(col, actor, input.force);
	const resolvedItems = await resolveItems(app, input.items, signal);
	if (!resolvedItems.length) return getCollectionDetail(app, col.id, { includeExclusions: true });

	const now = nowIso();
	let curatorChanged = false;
	withTx(app, () => {
		// Re-check inside transaction in case lock state changed during TMDB resolution.
		const live = requireCollectionRow(app, col.id);
		assertLockedAllowed(live, actor, input.force);
		const currentOrder = (app.db.prepare("SELECT title_id FROM collection_items WHERE collection_id = ? ORDER BY position ASC, added_at ASC, title_id ASC").all(col.id) as { title_id: string }[]).map((r) => r.title_id);
		const order = [...currentOrder];
		const existingSet = new Set(currentOrder);
		const ins = app.db.prepare("INSERT INTO collection_items (collection_id, title_id, position, note, note_by, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
		const updNote = app.db.prepare("UPDATE collection_items SET note = ?, note_by = ? WHERE collection_id = ? AND title_id = ?");
		const clearExcl = app.db.prepare("DELETE FROM collection_exclusions WHERE collection_id = ? AND title_id = ?");
		const addedIds: string[] = [];

		for (const it of resolvedItems) {
			clearExcl.run(col.id, it.title_id);
			if (existingSet.has(it.title_id)) {
				// Preserve original `added_by` on note-only updates.
				if (it.note !== undefined) updNote.run(it.note, attr, col.id, it.title_id);
				if (it.position !== undefined) {
					const oldIdx = order.indexOf(it.title_id);
					if (oldIdx !== -1) order.splice(oldIdx, 1);
					const target = Math.max(0, Math.min(order.length, Math.floor(it.position)));
					order.splice(target, 0, it.title_id);
				}
				continue;
			}
			const target = it.position !== undefined ? Math.max(0, Math.min(order.length, Math.floor(it.position))) : order.length;
			ins.run(col.id, it.title_id, target, it.note ?? "", attr, attr, now);
			order.splice(target, 0, it.title_id);
			existingSet.add(it.title_id);
			addedIds.push(it.title_id);
		}
		const updPos = app.db.prepare("UPDATE collection_items SET position = ? WHERE collection_id = ? AND title_id = ?");
		for (let i = 0; i < order.length; i++) updPos.run(i, col.id, order[i]!);
		app.db.prepare("UPDATE collections SET updated_at = ? WHERE id = ?").run(now, col.id);
		curatorChanged = closeOpenCullsForTitles(app, addedIds);
	});
	emitChanged(app, col.id, curatorChanged);
	return getCollectionDetail(app, col.id, { includeExclusions: true });
}

export function removeCollectionItems(
	app: Reelix,
	actor: string,
	input: { id: string; title_ids: string[]; force?: boolean },
): CollectionDetail {
	assertCanMutateCollections(actor, "collections.remove");
	const col = requireCollectionRow(app, input.id);
	assertLockedAllowed(col, actor, input.force);
	const ids = [...new Set(input.title_ids.map(normaliseTitleId).filter(Boolean))];
	if (!ids.length) return getCollectionDetail(app, col.id, { includeExclusions: true });

	const now = nowIso();
	let curatorChanged = false;
	withTx(app, () => {
		const del = app.db.prepare("DELETE FROM collection_items WHERE collection_id = ? AND title_id = ?");
		const excl = app.db.prepare("INSERT INTO collection_exclusions (collection_id, title_id, excluded_at) VALUES (?, ?, ?) ON CONFLICT(collection_id, title_id) DO UPDATE SET excluded_at = excluded.excluded_at");
		let coverRemoved = false;
		const removedIds: string[] = [];
		for (const tid of ids) {
			const res = del.run(col.id, tid);
			if (Number(res.changes) > 0) {
				removedIds.push(tid);
				if (col.cover_title_id === tid) coverRemoved = true;
			}
			// Always record exclusion so background AI respects explicit removals.
			if (getTitle(app, tid)) excl.run(col.id, tid, now);
		}
		if (coverRemoved) app.db.prepare("UPDATE collections SET cover_title_id = NULL WHERE id = ?").run(col.id);
		compactPositionsTx(app, col.id);
		app.db.prepare("UPDATE collections SET updated_at = ? WHERE id = ?").run(now, col.id);
		curatorChanged = reconcileUserCollectionGapsTx(app, removedIds);
	});
	emitChanged(app, col.id, curatorChanged);
	return getCollectionDetail(app, col.id, { includeExclusions: true });
}

export function reorderCollectionItems(
	app: Reelix,
	actor: string,
	input: { id: string; title_ids: string[]; force?: boolean },
): CollectionDetail {
	assertCanMutateCollections(actor, "collections.reorder");
	const col = requireCollectionRow(app, input.id);
	assertLockedAllowed(col, actor, input.force);
	const next = input.title_ids.map(normaliseTitleId);
	const current = (app.db.prepare("SELECT title_id FROM collection_items WHERE collection_id = ? ORDER BY position ASC, title_id ASC").all(col.id) as { title_id: string }[]).map((r) => r.title_id);
	const curSet = new Set(current);
	const nextSet = new Set(next);
	if (next.length !== current.length || nextSet.size !== next.length || next.some((tid) => !curSet.has(tid))) {
		throw new ReelixError("invalid_input", "title_ids must be an exact permutation of the collection's current items.");
	}
	withTx(app, () => {
		const upd = app.db.prepare("UPDATE collection_items SET position = ? WHERE collection_id = ? AND title_id = ?");
		for (let i = 0; i < next.length; i++) upd.run(i, col.id, next[i]!);
		app.db.prepare("UPDATE collections SET updated_at = ? WHERE id = ?").run(nowIso(), col.id);
	});
	emitChanged(app, col.id);
	return getCollectionDetail(app, col.id, { includeExclusions: true });
}

// ------------------------------------------------------------------ narrow internal organizer applier (§4.2)

/**
 * Strictly additive, transactionally revalidated applier for the background organizer.
 * Never deletes collections, never removes items, never modifies locked collections,
 * never overwrites owner/chat non-empty notes, and never re-adds exclusions.
 */
export function applyOrganizerPlan(
	app: Reelix,
	input: {
		plan: OrganizerPlan;
		eligibleOwnedIds: ReadonlySet<string>;
		mutableCollectionIds: ReadonlySet<string>;
		ackBatch?: { title_id: string; generation: number }[];
	},
): OrganizerApplyResult {
	const result: OrganizerApplyResult = { created: 0, added: 0, notes_updated: 0, skipped: 0, created_ids: [], updated_ids: [], acknowledged: 0 };
	const touched = new Set<string>();
	const addedTitles: string[] = [];
	const now = nowIso();
	let curatorChanged = false;

	withTx(app, () => {
		const isExcluded = (collectionId: string, titleId: string) => !!app.db.prepare("SELECT 1 FROM collection_exclusions WHERE collection_id = ? AND title_id = ?").get(collectionId, titleId);
		const isEligibleOwned = (titleId: string) => input.eligibleOwnedIds.has(titleId) && !!getTitle(app, titleId) && playableFileCount(app, titleId) > 0;
		const insItem = app.db.prepare("INSERT INTO collection_items (collection_id, title_id, position, note, note_by, added_by, added_at) VALUES (?, ?, ?, ?, 'auto', 'auto', ?)");
		const updItemNote = app.db.prepare("UPDATE collection_items SET note = ?, note_by = 'auto' WHERE collection_id = ? AND title_id = ?");
		const nextPos = (collectionId: string) => Number((app.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM collection_items WHERE collection_id = ?").get(collectionId) as { p: number }).p);

		// 1. Apply additions to existing mutable collections first.
		for (const group of input.plan.add ?? []) {
			if (!group || typeof group.collection_id !== "string") {
				result.skipped++;
				continue;
			}
			const col = getCollectionRow(app, group.collection_id);
			if (!col || !input.mutableCollectionIds.has(col.id) || col.locked) {
				result.skipped += (group.items?.length ?? 0) || 1;
				continue;
			}
			let colTouched = false;
			if (typeof group.notes === "string" && group.notes.trim()) {
				const canWriteNotes = col.notes_by === "auto" || !col.notes.trim();
				if (canWriteNotes) {
					try {
						const safeNotes = cleanNotes(group.notes.trim());
						if (safeNotes !== col.notes) {
							app.db.prepare("UPDATE collections SET notes = ?, notes_by = 'auto', updated_at = ? WHERE id = ?").run(safeNotes, now, col.id);
							result.notes_updated++;
							colTouched = true;
						}
					} catch {
						result.skipped++;
					}
				}
			}
			const seenInGroup = new Set<string>();
			for (const rawItem of group.items ?? []) {
				if (!rawItem || typeof rawItem.title_id !== "string") {
					result.skipped++;
					continue;
				}
				const tid = normaliseTitleId(rawItem.title_id);
				if (seenInGroup.has(tid)) continue;
				seenInGroup.add(tid);
				if (!isEligibleOwned(tid) || isExcluded(col.id, tid)) {
					result.skipped++;
					continue;
				}
				let safeNote = "";
				if (typeof rawItem.note === "string" && rawItem.note.trim()) {
					try {
						safeNote = cleanItemNote(rawItem.note);
					} catch {
						safeNote = rawItem.note.trim().slice(0, COLLECTION_ITEM_NOTE_MAX);
					}
				}
				const existing = app.db.prepare("SELECT note, note_by FROM collection_items WHERE collection_id = ? AND title_id = ?").get(col.id, tid) as { note: string; note_by: Attribution } | undefined;
				if (existing) {
					if (safeNote && (existing.note_by === "auto" || !existing.note.trim()) && safeNote !== existing.note) {
						updItemNote.run(safeNote, col.id, tid);
						result.notes_updated++;
						colTouched = true;
					}
					continue;
				}
				if (result.added >= MAX_ADDITIONS_PER_RUN) {
					result.skipped++;
					continue;
				}
				insItem.run(col.id, tid, nextPos(col.id), safeNote, now);
				result.added++;
				addedTitles.push(tid);
				colTouched = true;
			}
			if (colTouched) {
				app.db.prepare("UPDATE collections SET updated_at = ? WHERE id = ?").run(now, col.id);
				touched.add(col.id);
				if (!result.updated_ids.includes(col.id)) result.updated_ids.push(col.id);
			}
		}

		// 2. Create new collections (≥ 2 distinct eligible owned titles; Unicode name_key collision merges into unlocked or skips locked).
		for (const rawCreate of input.plan.create ?? []) {
			if (result.created >= MAX_NEW_PER_RUN) {
				result.skipped++;
				continue;
			}
			if (!rawCreate || typeof rawCreate.name !== "string") {
				result.skipped++;
				continue;
			}
			let name: string;
			try {
				name = cleanName(rawCreate.name);
			} catch {
				result.skipped++;
				continue;
			}
			const key = collectionNameKey(name);
			const existingCol = app.db.prepare("SELECT * FROM collections WHERE name_key = ?").get(key) as CollectionRow | undefined;

			// Deduplicate and validate items against eligibleOwnedIds + live DB ownership.
			const validItems: { title_id: string; note: string }[] = [];
			const seen = new Set<string>();
			for (const rawItem of rawCreate.items ?? []) {
				if (!rawItem || typeof rawItem.title_id !== "string") {
					result.skipped++;
					continue;
				}
				const tid = normaliseTitleId(rawItem.title_id);
				if (seen.has(tid)) continue;
				seen.add(tid);
				if (!isEligibleOwned(tid)) {
					result.skipped++;
					continue;
				}
				const safeNote = typeof rawItem.note === "string" ? rawItem.note.trim().slice(0, COLLECTION_ITEM_NOTE_MAX) : "";
				validItems.push({ title_id: tid, note: safeNote });
			}

			if (existingCol) {
				if (existingCol.locked || !input.mutableCollectionIds.has(existingCol.id)) {
					result.skipped += validItems.length || 1;
					continue;
				}
				let merged = false;
				for (const it of validItems) {
					if (isExcluded(existingCol.id, it.title_id)) {
						result.skipped++;
						continue;
					}
					const present = app.db.prepare("SELECT note, note_by FROM collection_items WHERE collection_id = ? AND title_id = ?").get(existingCol.id, it.title_id) as { note: string; note_by: Attribution } | undefined;
					if (present) {
						if (it.note && (present.note_by === "auto" || !present.note.trim()) && it.note !== present.note) {
							updItemNote.run(it.note, existingCol.id, it.title_id);
							result.notes_updated++;
							merged = true;
						}
						continue;
					}
					if (result.added >= MAX_ADDITIONS_PER_RUN) {
						result.skipped++;
						continue;
					}
					insItem.run(existingCol.id, it.title_id, nextPos(existingCol.id), it.note, now);
					result.added++;
					addedTitles.push(it.title_id);
					merged = true;
				}
				if (merged) {
					app.db.prepare("UPDATE collections SET updated_at = ? WHERE id = ?").run(now, existingCol.id);
					touched.add(existingCol.id);
					if (!result.updated_ids.includes(existingCol.id)) result.updated_ids.push(existingCol.id);
				}
				continue;
			}

			// New collection must group at least 2 distinct eligible owned titles.
			const roomLeft = MAX_ADDITIONS_PER_RUN - result.added;
			const toInsert = validItems.slice(0, Math.max(0, roomLeft));
			if (toInsert.length < 2) {
				result.skipped += validItems.length || 1;
				continue;
			}
			result.skipped += validItems.length - toInsert.length;
			const id = newId("col_");
			const safeNotes = typeof rawCreate.notes === "string" ? rawCreate.notes.trim().slice(0, COLLECTION_NOTES_MAX) : "";
			app.db
				.prepare("INSERT INTO collections (id, name, name_key, notes, notes_by, cover_title_id, locked, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'auto', NULL, 0, 'auto', ?, ?)")
				.run(id, name, key, safeNotes, now, now);
			for (let i = 0; i < toInsert.length; i++) {
				const it = toInsert[i]!;
				insItem.run(id, it.title_id, i, it.note, now);
				result.added++;
				addedTitles.push(it.title_id);
			}
			result.created++;
			result.created_ids.push(id);
			touched.add(id);
		}

		curatorChanged = closeOpenCullsForTitles(app, addedTitles);

		// 3. Atomically acknowledge processed arrival queue generations.
		if (input.ackBatch?.length) {
			const del = app.db.prepare("DELETE FROM collection_arrival_queue WHERE title_id = ? AND generation = ?");
			for (const entry of input.ackBatch) {
				result.acknowledged += Number(del.run(entry.title_id, entry.generation).changes);
			}
		}
	});

	for (const id of touched) app.emit({ type: "collections", id });
	if (curatorChanged) app.emit({ type: "collection" });
	return result;
}

// ------------------------------------------------------------------ atomic arrival queue (§4.3)

/**
 * Call inside the caller's SQL transaction after writing `files` rows.
 * Enqueues `titleId` only when playable count transitioned from 0 → ≥ 1.
 */
export function recordPlayableArrivalTx(app: Reelix, titleId: string, beforePlayable: number): boolean {
	if (beforePlayable > 0) return false;
	if (playableFileCount(app, titleId) <= 0) return false;
	const now = nowIso();
	app.db
		.prepare(
			`INSERT INTO collection_arrival_queue (title_id, generation, first_enqueued_at, last_enqueued_at)
			 VALUES (?, 1, ?, ?)
			 ON CONFLICT(title_id) DO UPDATE SET generation = generation + 1, last_enqueued_at = excluded.last_enqueued_at`,
		)
		.run(titleId, now, now);
	return true;
}

/** Emit an internal arrival notification (never forwarded to SSE `"event"` listeners). */
export function emitLibraryArrival(app: Reelix, titleId: string): void {
	app.events.emit("internal:library-arrival", titleId);
}

export function pendingArrivals(app: Reelix, limit = 50): PendingArrival[] {
	return app.db
		.prepare("SELECT title_id, generation, first_enqueued_at, last_enqueued_at FROM collection_arrival_queue ORDER BY first_enqueued_at ASC, title_id ASC LIMIT ?")
		.all(Math.max(1, limit)) as PendingArrival[];
}

export function pendingArrivalCount(app: Reelix): number {
	return Number((app.db.prepare("SELECT COUNT(*) n FROM collection_arrival_queue").get() as { n: number } | undefined)?.n ?? 0);
}

export function oldestPendingArrivalAt(app: Reelix): string | undefined {
	return (app.db.prepare("SELECT MIN(first_enqueued_at) AS oldest FROM collection_arrival_queue").get() as { oldest: string | null } | undefined)?.oldest ?? undefined;
}

// ------------------------------------------------------------------ prompt & taste summaries (§5.1, §6.2)

const oneLine = (s: string, max: number) => {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Deterministic, plain structured summary of the owner's collections for "For you" recommendations.
 * Capped at `COLLECTIONS_TASTE_CAP` (2,000 chars); callers hash this exact text in `suggestionBasis()`
 * and wrap it in `markOutside()` when building prompts.
 */
export function collectionsTasteText(app: Reelix): string {
	const cols = app.db.prepare("SELECT id, name, notes FROM collections ORDER BY updated_at DESC, id ASC LIMIT ?").all(COLLECTIONS_TASTE_MAX) as { id: string; name: string; notes: string }[];
	if (!cols.length) return "";
	const selMembers = app.db.prepare(
		`SELECT t.name, t.year FROM collection_items ci JOIN titles t ON t.id = ci.title_id
		 WHERE ci.collection_id = ? ORDER BY ci.position ASC, ci.title_id ASC LIMIT 8`,
	);
	const lines: string[] = [];
	let used = 0;
	for (const c of cols) {
		const members = (selMembers.all(c.id) as { name: string; year: number | null }[]).map((m) => `${oneLine(m.name, 60)}${m.year ? ` (${m.year})` : ""}`);
		const note = c.notes ? ` (${oneLine(c.notes, 100)})` : "";
		const line = app.redact(`- ${oneLine(c.name, 80)}${note}: ${members.join(", ") || "(empty)"}`);
		const next = used + line.length + (lines.length ? 1 : 0);
		if (next > COLLECTIONS_TASTE_CAP) break;
		lines.push(line);
		used = next;
	}
	return lines.join("\n");
}

/**
 * Bounded, redacted, `markOutside`-wrapped block for Chat `systemPrompt()`.
 * Total length (including delimiters and overflow line) never exceeds `COLLECTIONS_PROMPT_CAP` (3,000 chars).
 */
export function collectionsPromptSummary(app: Reelix): string {
	const total = Number((app.db.prepare("SELECT COUNT(*) n FROM collections").get() as { n: number }).n);
	if (!total) return "(none yet — create one with collections_create when the owner asks to group titles)";
	const cols = app.db
		.prepare(
			`WITH playable AS (
				SELECT title_id, COUNT(*) AS cnt FROM files WHERE kind IN ('video', 'disc') AND title_id IS NOT NULL GROUP BY title_id
			),
			counts AS (
				SELECT ci.collection_id, COUNT(*) AS item_count, SUM(CASE WHEN COALESCE(p.cnt, 0) > 0 THEN 1 ELSE 0 END) AS owned_count
				FROM collection_items ci LEFT JOIN playable p ON p.title_id = ci.title_id GROUP BY ci.collection_id
			)
			SELECT c.id, c.name, c.notes, c.locked, COALESCE(counts.item_count, 0) AS item_count, COALESCE(counts.owned_count, 0) AS owned_count
			FROM collections c LEFT JOIN counts ON counts.collection_id = c.id
			ORDER BY c.updated_at DESC, c.id ASC LIMIT ?`,
		)
		.all(COLLECTIONS_PROMPT_MAX) as { id: string; name: string; notes: string; locked: number; item_count: number; owned_count: number }[];
	const selMembers = app.db.prepare(
		`SELECT t.name, t.year, EXISTS (SELECT 1 FROM files f WHERE f.title_id = ci.title_id AND f.kind IN ('video', 'disc')) AS owned
		 FROM collection_items ci JOIN titles t ON t.id = ci.title_id
		 WHERE ci.collection_id = ? ORDER BY ci.position ASC, ci.title_id ASC LIMIT 5`,
	);
	const overhead = markOutside("owner's collections", "", 1).length;
	const overflowReserve = `\n…(${total} more collections; call collections_list)`.length;
	const bodyCap = Math.max(200, COLLECTIONS_PROMPT_CAP - overhead - overflowReserve);
	const lines: string[] = [];
	let used = 0;
	let shown = 0;
	for (const c of cols) {
		const members = (selMembers.all(c.id) as { name: string; year: number | null; owned: number }[]).map((m) => `${m.owned ? "" : "[missing] "}${oneLine(m.name, 60)}${m.year ? ` (${m.year})` : ""}`);
		const moreMembers = Number(c.item_count) > members.length ? ", ..." : "";
		const notePart = c.notes.trim() ? ` — ${oneLine(c.notes, 120)}` : "";
		const head = `- ${c.id} "${oneLine(c.name, 80)}"${c.locked ? " [locked]" : ""} (${Number(c.owned_count)}/${Number(c.item_count)})${notePart}`;
		const tail = members.length ? `\n  Members: ${members.join(", ")}${moreMembers}` : "";
		const block = app.redact(`${head}${tail}`);
		const next = used + block.length + (lines.length ? 1 : 0);
		if (next > bodyCap) break;
		lines.push(block);
		used = next;
		shown++;
	}
	const remaining = Math.max(0, total - shown);
	if (remaining > 0) lines.push(`…(${remaining} more collections; call collections_list)`);
	return markOutside("owner's collections", lines.join("\n"), Math.max(1, COLLECTIONS_PROMPT_CAP - overhead));
}

// ------------------------------------------------------------------ core operations (8 ops; imported by ops/index.ts before sealing)

const ItemSchema = Type.Object({
	title_id: Type.String({ description: "title id (movie:123, tv:456, or local:...)" }),
	note: Type.Optional(Type.String({ maxLength: COLLECTION_ITEM_NOTE_MAX })),
	position: Type.Optional(Type.Integer({ minimum: 0 })),
});

defineOperation({
	name: "collections.list",
	summary: "List the owner's collections (living groupings of films, shows and anime, including unowned titles)",
	effect: "read",
	tool: "collections_list",
	input: Type.Object({
		query: Type.Optional(Type.String({ description: "filter by collection name or notes" })),
		title_id: Type.Optional(Type.String({ description: "only collections containing this title" })),
	}),
	async run(ctx, i) {
		return { collections: listCollections(ctx.app, i) };
	},
	toText: (o: { collections: CollectionSummary[] }) =>
		o.collections.map((c) => `${c.id} | ${c.name}${c.locked ? " [locked]" : ""} | ${c.owned_count}/${c.item_count} owned${c.notes ? ` | ${oneLine(c.notes, 80)}` : ""}`).join("\n") || "No collections yet.",
});

defineOperation({
	name: "collections.get",
	summary: "Read one collection's notes, order, members and ownership status",
	effect: "read",
	tool: "collections_get",
	input: Type.Object({
		id: Type.String({ description: "collection id (col_...)" }),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: COLLECTION_PAGE_MAX })),
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
	}),
	positional: ["id"],
	async run(ctx, i) {
		return getCollectionDetail(ctx.app, i.id, {
			limit: i.limit,
			offset: i.offset,
			includeExclusions: ctx.actor.startsWith("owner:") || ctx.actor.startsWith("agent:"),
		});
	},
	toText: (d: CollectionDetail) => {
		const head = `${d.id} | ${d.name}${d.locked ? " [locked]" : ""} | ${d.owned_count}/${d.total_items} owned${d.notes ? `\nNotes: ${d.notes}` : ""}`;
		const items = d.items.map((it) => `  #${it.position + 1} ${it.title_id} | ${it.name}${it.year ? ` (${it.year})` : ""} [${it.media_class}] ${it.in_library ? `in library (${it.file_count})` : "MISSING"}${it.note ? ` — ${it.note}` : ""}`);
		return [head, ...items, d.total_items > d.offset + d.items.length ? `  …(${d.total_items - (d.offset + d.items.length)} more items; use offset=${d.offset + d.items.length})` : ""].filter(Boolean).join("\n");
	},
});

defineOperation({
	name: "collections.create",
	summary: "Create a new collection with optional notes, locked flag and initial items",
	effect: "write",
	tool: "collections_create",
	input: Type.Object({
		name: Type.String({ minLength: 1, maxLength: COLLECTION_NAME_MAX }),
		notes: Type.Optional(Type.String({ maxLength: COLLECTION_NOTES_MAX })),
		locked: Type.Optional(Type.Boolean()),
		cover_title_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
		items: Type.Optional(Type.Array(Type.Object({ title_id: Type.String(), note: Type.Optional(Type.String({ maxLength: COLLECTION_ITEM_NOTE_MAX })) }))),
	}),
	positional: ["name"],
	async run(ctx, i) {
		return createCollection(ctx.app, ctx.actor, i, ctx.signal);
	},
	toText: (d: CollectionDetail) => `Created collection ${d.id} "${d.name}" (${d.total_items} items).`,
});

defineOperation({
	name: "collections.update",
	summary: "Update a collection's name, notes, locked state, or pinned cover poster (null restores auto 2x2 collage)",
	effect: "write",
	tool: "collections_update",
	input: Type.Object({
		id: Type.String(),
		name: Type.Optional(Type.String({ minLength: 1, maxLength: COLLECTION_NAME_MAX })),
		notes: Type.Optional(Type.String({ maxLength: COLLECTION_NOTES_MAX })),
		locked: Type.Optional(Type.Boolean()),
		cover_title_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
		force: Type.Optional(Type.Boolean({ description: "only when the owner explicitly named this locked collection and asked to modify it" })),
	}),
	positional: ["id"],
	async run(ctx, i) {
		return updateCollection(ctx.app, ctx.actor, i);
	},
	toText: (d: CollectionDetail) => `Updated collection ${d.id} "${d.name}"${d.locked ? " [locked]" : ""}.`,
});

defineOperation({
	name: "collections.delete",
	summary: "Delete a collection (never deletes files or library entries)",
	effect: "destructive",
	input: Type.Object({
		id: Type.String(),
		force: Type.Optional(Type.Boolean({ description: "only when the owner explicitly named this locked collection and asked to delete it" })),
	}),
	positional: ["id"],
	async run(ctx, i) {
		return deleteCollection(ctx.app, ctx.actor, i);
	},
	toText: (o: { deleted: string; name: string }) => `Deleted collection "${o.name}" (${o.deleted}). Library files are untouched.`,
});

defineOperation({
	name: "collections.add",
	summary: "Add titles (owned or unowned TMDB ids) to a collection, or update an existing item's note/position",
	effect: "write",
	tool: "collections_add",
	input: Type.Object({
		id: Type.String(),
		items: Type.Array(ItemSchema, { minItems: 1 }),
		force: Type.Optional(Type.Boolean({ description: "only when the owner explicitly named this locked collection and asked to modify it" })),
	}),
	positional: ["id"],
	async run(ctx, i) {
		return addCollectionItems(ctx.app, ctx.actor, i, ctx.signal);
	},
	toText: (d: CollectionDetail) => `Collection "${d.name}" now has ${d.total_items} items (${d.owned_count} owned).`,
});

defineOperation({
	name: "collections.remove",
	summary: "Remove titles from a collection (records exclusion so background AI does not re-add them)",
	effect: "write",
	tool: "collections_remove",
	input: Type.Object({
		id: Type.String(),
		title_ids: Type.Array(Type.String(), { minItems: 1 }),
		force: Type.Optional(Type.Boolean({ description: "only when the owner explicitly named this locked collection and asked to modify it" })),
	}),
	positional: ["id"],
	async run(ctx, i) {
		return removeCollectionItems(ctx.app, ctx.actor, i);
	},
	toText: (d: CollectionDetail) => `Collection "${d.name}" now has ${d.total_items} items.`,
});

defineOperation({
	name: "collections.reorder",
	summary: "Set a collection's custom watch order (exact permutation of all current title ids)",
	effect: "write",
	tool: "collections_reorder",
	input: Type.Object({
		id: Type.String(),
		title_ids: Type.Array(Type.String()),
		force: Type.Optional(Type.Boolean({ description: "only when the owner explicitly named this locked collection and asked to modify it" })),
	}),
	positional: ["id"],
	async run(ctx, i) {
		return reorderCollectionItems(ctx.app, ctx.actor, i);
	},
	toText: (d: CollectionDetail) => `Reordered ${d.total_items} items in "${d.name}".`,
});
