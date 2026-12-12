import type { Reelix } from "./app.ts";
import { json } from "./db.ts";
import { nowIso } from "./util.ts";

/*
 * Answers of outside services kept in the `lookups` table, each row with its own expiry. A key names the
 * endpoint, the ids and the language ("tmdb:collection:10:zh-CN"), so features keep their answers side by side
 * for as long as each needs (docs/collection-curator.md §4.1, docs/watch-along.md §4.2).
 */

/** A kept answer that has not expired, or undefined. */
export function keptLookup<T>(app: Reelix, key: string): { value: T } | undefined {
	const row = app.db.prepare("SELECT result_json FROM lookups WHERE key = ? AND expires_at > ?").get(key, nowIso()) as { result_json: string | null } | undefined;
	return row ? { value: json<T>(row.result_json, null as T) } : undefined;
}

function keepLookup(app: Reelix, key: string, value: unknown, days: number): void {
	app.db
		.prepare("INSERT INTO lookups (key, result_json, found, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET result_json = excluded.result_json, found = excluded.found, expires_at = excluded.expires_at")
		.run(key, JSON.stringify(value), value === null ? 0 : 1, new Date(Date.now() + days * 86_400_000).toISOString());
}

/** The kept answer, else `fetch`'s, kept for `days`. */
export async function lookup<T>(app: Reelix, key: string, days: number, fetch: () => Promise<T>): Promise<T> {
	const kept = keptLookup<T>(app, key);
	if (kept) return kept.value;
	const value = await fetch();
	keepLookup(app, key, value, days);
	return value;
}
