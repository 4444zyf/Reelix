import { useQuery } from "@tanstack/react-query";
import { endpoints } from "./api";
import type { RemovedEntry, RestoreOutcome, RestoreResult, RestoreStatus } from "./types";

/** The shared "New" window (docs/ui-rearchitecture.md §5.1): 7 days, the former weekly window. */
export const NEW_WINDOW_MS = 7 * 86_400_000;
/** Below this, free space reads as low everywhere: nightly, Downloads and Settings (docs/ui-rearchitecture.md §5.5). */
export const LOW_SPACE_BYTES = 50 * 1024 ** 3;

/** Filed in the last 7 days. Only `last_filed_at` counts: never `updated_at`, a registration or a restore. */
export function isNewlyFiled(lastFiledAt: string | null | undefined, now = Date.now()): boolean {
	if (!lastFiledAt) return false;
	const t = Date.parse(lastFiledAt);
	return Number.isFinite(t) && now - t >= 0 && now - t < NEW_WINDOW_MS;
}

/** The full storage snapshot (trash sizes walked on demand): only while Settings → Overview, the cleanup sheet or Maintenance is open. */
export function useStorageSnapshot(enabled: boolean) {
	return useQuery({ queryKey: ["storage", "full"], queryFn: () => endpoints.libraryStorage(), enabled, staleTime: 60_000, retry: false });
}

/** Free space only, for Downloads' subtitle: no trash walk, cached a minute. Omitted when the place is unknown. */
export function useFreeSpace(enabled = true) {
	return useQuery({ queryKey: ["storage", "free"], queryFn: () => endpoints.libraryStorage(true), staleTime: 60_000, enabled, retry: false });
}

export const RESTORE_STATUSES: RestoreStatus[] = ["restored", "already_restored", "unavailable", "conflict", "failed"];
export type RestoreCounts = Record<RestoreStatus, number>;

/**
 * Restores by id in chunks of at most 50 and returns one outcome per id asked for. A server that answers without
 * per-id outcomes is read honestly: an id it did not report on counts as failed, never as restored.
 */
export async function restoreByIds(ids: number[]): Promise<RestoreOutcome[]> {
	const out: RestoreOutcome[] = [];
	for (let i = 0; i < ids.length; i += 50) {
		const chunk = ids.slice(i, i + 50);
		let r: RestoreResult;
		try {
			r = await endpoints.restoreRemoved(chunk);
		} catch (e) {
			const error = e instanceof Error ? e.message : String(e);
			for (const id of chunk) out.push({ id, dest: "", status: "failed", error });
			continue;
		}
		const byId = new Map((r.outcomes ?? []).map((o) => [o.id, o]));
		const legacyOk = !r.outcomes && chunk.length === r.restored.length && !r.failed.length;
		for (const id of chunk) out.push(byId.get(id) ?? (legacyOk ? { id, dest: "", status: "restored" } : { id, dest: "", status: "failed", error: r.failed[0]?.error }));
	}
	return out;
}

/** Read all restorable removed entries across pages using cursor pagination (availability filtered server-side), capped at 2,000 rows. */
export async function fetchAllRestorableRemoved(input: { title_id?: string } = {}): Promise<RemovedEntry[]> {
	const out: RemovedEntry[] = [];
	const seen = new Set<number>();
	const PAGE = 200;
	let cursor: { before_removed_at: string; before_id: number } | undefined;
	while (out.length < 2000) {
		const page = await endpoints.removed({ ...input, only_restorable: true, limit: PAGE, ...(cursor ?? {}) });
		let added = 0;
		for (const row of page) {
			if (seen.has(row.id)) continue;
			seen.add(row.id);
			out.push(row);
			added++;
			if (out.length >= 2000) break;
		}
		if (page.length < PAGE || added === 0) break;
		const last = page.at(-1);
		if (!last) break;
		cursor = { before_removed_at: last.removed_at, before_id: last.id };
	}
	return out;
}

export function countOutcomes(outcomes: RestoreOutcome[]): RestoreCounts {
	const c: RestoreCounts = { restored: 0, already_restored: 0, unavailable: 0, conflict: 0, failed: 0 };
	for (const o of outcomes) c[o.status]++;
	return c;
}
