import { resolve } from "node:path";
import type { Reelix } from "./app.ts";
import { downloaderFreeSpace } from "./downloader.ts";
import { freeSpace } from "./downloads.ts";
import { RECENT_LIBRARY_DAYS, availableRemoval, expiringTrash, fileBytes, filedSince } from "./library.ts";
import { json } from "./db.ts";
import type { CullFacts } from "./curator.ts";

export const LOW_DOWNLOAD_SPACE = 50 * 1024 ** 3;

export type CleanupEstimate = { count: number; data_bytes: number; entry_bytes: number; unknown_count: number };
export type LibraryStorage = {
	as_of: string;
	free_bytes?: number;
	free_scope: "downloads" | "downloader" | "unknown";
	trash_count: number;
	trash_bytes: number;
	trash_unknown_count: number;
	trash_retention_days: number;
	restorable_unlinked_count: number;
	expiring_soon_count: number;
	expiring_soon_bytes: number;
	recent_7d_count: number;
	cull_count: number;
	cull_data_bytes: number;
	cull_entry_bytes: number;
	cull_unknown_count: number;
};

export async function downloadFreeSpace(app: Reelix): Promise<Pick<LibraryStorage, "free_bytes" | "free_scope">> {
	let local: number | undefined;
	try {
		local = freeSpace(app);
	} catch {
		// A local filesystem can disappear between the configured path check and statfs.
	}
	if (local !== undefined) return { free_bytes: local, free_scope: "downloads" };
	const remote = await downloaderFreeSpace(app);
	return remote === undefined ? { free_scope: "unknown" } : { free_bytes: remote, free_scope: "downloader" };
}

export function cleanupEstimate(app: Reelix): CleanupEstimate {
	const shown = app.db.prepare("SELECT title_id, facts_json FROM curator_findings WHERE kind = 'cull' AND state = 'shown' AND key NOT LIKE 'dismiss:%'")
		.all() as { title_id: string; facts_json: string }[];
	const result: CleanupEstimate = { count: shown.length, data_bytes: 0, entry_bytes: 0, unknown_count: 0 };
	if (!shown.length) return result;

	const seenHashes = new Set<string>();
	const seenPaths = new Set<string>();
	const downloads = app.db.prepare(`
		SELECT DISTINCT f.download_hash AS hash, d.content_path, d.save_path, d.name, d.size
		FROM files f LEFT JOIN downloads d ON d.hash = f.download_hash
		WHERE f.title_id = ? AND (f.download_hash IS NOT NULL OR f.kind IN ('video','disc'))
	`);
	for (const row of shown) {
		const facts = json<Partial<CullFacts>>(row.facts_json, {});
		result.entry_bytes += facts.entry?.bytes ?? 0;
		let unknown = !facts.entry || facts.entry.unknown || !facts.data || facts.data.unknown;
		const items = downloads.all(row.title_id) as { hash: string | null; content_path: string | null; save_path: string | null; name: string | null; size: number | null }[];
		for (const item of items) {
			if (!item.hash || item.size === null) {
				unknown = true;
				continue;
			}
			const path = item.content_path ? resolve(item.content_path) : item.save_path && item.name ? resolve(item.save_path, item.name) : undefined;
			const seen = seenHashes.has(item.hash) || (path !== undefined && seenPaths.has(path));
			seenHashes.add(item.hash);
			if (path) seenPaths.add(path);
			if (!seen) result.data_bytes += item.size;
		}
		if (unknown || !items.length) result.unknown_count++;
	}
	return result;
}

export async function libraryStorage(app: Reelix, { free_only = false }: { free_only?: boolean } = {}): Promise<LibraryStorage> {
	const free = await downloadFreeSpace(app);
	const now = Date.now();
	const result: LibraryStorage = {
		as_of: new Date(now).toISOString(), ...free, trash_count: 0, trash_bytes: 0, trash_unknown_count: 0,
		trash_retention_days: app.config.limits.trash_days, restorable_unlinked_count: 0,
		expiring_soon_count: 0, expiring_soon_bytes: 0, recent_7d_count: 0,
		cull_count: 0, cull_data_bytes: 0, cull_entry_bytes: 0, cull_unknown_count: 0,
	};
	if (free_only) return result;

	const expiring = expiringTrash(app, undefined, now);
	const expiringById = new Map(expiring.map((r) => [r.id, r.bytes]));
	const rows = app.db.prepare("SELECT id, trash_path, source, expires_at FROM removed WHERE restored_at IS NULL")
		.all() as { id: number; trash_path: string | null; source: string | null; expires_at: string | null }[];
	for (const row of rows) {
		if (row.trash_path) {
			if (!availableRemoval(row, now)) continue;
			result.trash_count++;
			const bytes = expiringById.has(row.id) ? expiringById.get(row.id)! : fileBytes(row.trash_path);
			if (bytes === null) result.trash_unknown_count++;
			else result.trash_bytes += bytes;
		} else if (row.source && availableRemoval(row, now)) result.restorable_unlinked_count++;
	}
	result.expiring_soon_count = expiring.length;
	result.expiring_soon_bytes = expiring.reduce((bytes, r) => bytes + (r.bytes ?? 0), 0);
	const { n } = app.db.prepare("SELECT COUNT(DISTINCT title_id) AS n FROM files WHERE kind IN ('video','disc') AND filed_at >= ?")
		.get(filedSince(RECENT_LIBRARY_DAYS)) as { n: number };
	result.recent_7d_count = n;
	const cleanup = cleanupEstimate(app);
	result.cull_count = cleanup.count;
	result.cull_data_bytes = cleanup.data_bytes;
	result.cull_entry_bytes = cleanup.entry_bytes;
	result.cull_unknown_count = cleanup.unknown_count;
	return result;
}
