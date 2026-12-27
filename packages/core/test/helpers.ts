import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startPlugins } from "@reelix/plugin-testing";
import { Reelix } from "../src/app.ts";

export function tempApp(opts: { base?: string } = {}) {
	const root = mkdtempSync(join(opts.base ?? tmpdir(), "reelix-test-"));
	const media = join(root, "media");
	const downloads = join(media, "torrents");
	const library = join(media, "library");
	for (const d of [downloads, join(library, "Movies"), join(library, "Shows"), join(library, "Anime")]) mkdirSync(d, { recursive: true });
	const app = new Reelix(join(root, "data"));
	app.setConfig("downloads", downloads);
	app.setConfig("library", { movies: [{ path: join(library, "Movies") }], shows: [{ path: join(library, "Shows") }], anime: [{ path: join(library, "Anime") }] });
	return { app, root, media, downloads, library };
}

/** The built-in plugins of this repository. */
export const PLUGINS = join(import.meta.dirname, "../../../plugins");

/** Start built-in plugins on this app, through the real loading path. Returns the step that stops them. */
export async function withPlugins(app: Reelix, ids: string[]): Promise<() => Promise<void>> {
	const t = await startPlugins(ids.map((id) => join(PLUGINS, id)), { app });
	return t.close;
}

export function touch(path: string, size = 16): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, Buffer.alloc(size, 7));
	return path;
}

export function insertTitle(app: Reelix, t: { id: string; kind: "movie" | "tv"; tmdb_id?: number; name: string; folder_name?: string; year?: number; media_class?: string; runtime_min?: number }) {
	app.db
		.prepare("INSERT INTO titles (id, kind, tmdb_id, media_class, name, original_name, folder_name, year, runtime_min, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))")
		.run(t.id, t.kind, t.tmdb_id ?? null, t.media_class ?? (t.kind === "movie" ? "movie" : "show"), t.name, t.folder_name ?? t.name, t.folder_name ?? t.name, t.year ?? null, t.runtime_min ?? null);
}

/** Remove tables from recent migrations when a fixture rewinds a new database to before them. */
export function dropRecentTables(db: DatabaseSync): void {
	db.exec(`
		DROP TABLE IF EXISTS library_moves;
		DROP INDEX IF EXISTS handles_provider_ref;
		DROP INDEX IF EXISTS handles_last_used;
		DROP INDEX IF EXISTS downloads_state_added;
		DROP INDEX IF EXISTS inbox_status_created_id;
		ALTER TABLE job_runs DROP COLUMN parked_inbox_id;
		ALTER TABLE job_runs DROP COLUMN resume_text;
		ALTER TABLE follow_episodes DROP COLUMN attempt_gen;
		ALTER TABLE handles DROP COLUMN provider;
		ALTER TABLE handles DROP COLUMN ref;
		ALTER TABLE handles DROP COLUMN last_used_at;
		ALTER TABLE files DROP COLUMN filed_at;
		ALTER TABLE removed DROP COLUMN download_hash;
		ALTER TABLE removed DROP COLUMN version_label;
		ALTER TABLE removed DROP COLUMN episodes_json;
		ALTER TABLE removed DROP COLUMN is_disc;
		ALTER TABLE removed DROP COLUMN original_created_at;
		ALTER TABLE removed DROP COLUMN original_filed_at;
		DROP TABLE IF EXISTS collection_arrival_queue;
		DROP TABLE IF EXISTS collection_exclusions;
		DROP TABLE IF EXISTS collection_items;
		DROP TABLE IF EXISTS collections;
		DROP INDEX IF EXISTS files_title_kind;
		ALTER TABLE titles DROP COLUMN release_date;
		DROP TABLE IF EXISTS strategy_steps;
		DROP TABLE IF EXISTS strategy_torrents;
		DROP TABLE IF EXISTS strategy_plans;
		DROP TABLE IF EXISTS strategy_sites;
		DROP TABLE film_night_attempts;
		DROP TABLE film_night_invites;
		DROP TABLE film_night_candidates;
		DROP TABLE film_nights;
		DROP TABLE mcp_asks;
		DROP TABLE mcp_calls;
		DROP TABLE mcp_clients;
		ALTER TABLE threads DROP COLUMN model_spec;
	`);
}
