import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Reelix } from "./app.ts";
import { json } from "./db.ts";
import { tr } from "./i18n.ts";
import { addInbox, dismissInbox, getInbox } from "./inbox.ts";
import { downloaderOf } from "./downloader.ts";
import { getDownload, setDownloadState } from "./downloads.ts";
import { tellMediaServer } from "./media-server.ts";
import { allLibraryFolders, within } from "./library-folders.ts";
import { hasAnyCollectionItem } from "./collections.ts";
import { ignoredName, realOrResolved, recordTitleFolder } from "./organiser.ts";
import { parseReleaseName } from "./parser.ts";
import { type Title, requireTitle, rowToTitle } from "./titles.ts";
import { ReelixError, errorMessage, newId, nowIso } from "./util.ts";

export type FileRow = { id: number; title_id: string | null; download_hash: string | null; source: string | null; dest: string; kind: string; version_label: string | null; linked: number; created_at: string; filed_at: string | null };

export function titleFiles(app: Reelix, titleId: string): (FileRow & { episodes: { season: number; episode: number }[]; exists: boolean })[] {
	const rows = app.db.prepare("SELECT * FROM files WHERE title_id = ? ORDER BY dest").all(titleId) as FileRow[];
	const eps = app.db.prepare("SELECT season, episode FROM file_episodes WHERE file_id = ? ORDER BY season, episode");
	return rows.map((r) => ({ ...r, episodes: eps.all(r.id) as { season: number; episode: number }[], exists: existsSync(r.dest) }));
}

/** Which library root holds a path, including after following any parent symlinks. */
function rootOf(app: Reelix, p: string): string | undefined {
	const path = resolve(p);
	const realParent = realOrResolved(dirname(path));
	return allLibraryFolders(app).find((folder) => {
		const root = resolve(folder);
		const realRoot = realOrResolved(root);
		return path !== root && within(path, root) && within(realParent, realRoot);
	});
}

function trashDir(root: string): string {
	const d = join(root, ".reelix-trash");
	if (!existsSync(d)) {
		mkdirSync(d, { recursive: true });
		// Jellyfin skips folders containing a .ignore file.
		writeFileSync(join(d, ".ignore"), "");
	}
	return d;
}

export type RemoveLevel = "entry" | "torrent" | "data";

export type RemoveDownloadOutcome = { hash: string; status: "removed" | "failed" | "aborted" | "changed"; error?: string };
export type RemoveOutput = {
	unlinked: string[];
	trashed: string[];
	restorable_ids: number[];
	failed_files: number;
	failed_downloads: number;
	downloads: RemoveDownloadOutcome[];
	torrent?: string;
	data_deleted?: boolean;
	notes: string[];
};
export type RemoveOptions = {
	signal?: AbortSignal;
	approvedDownloads?: Map<string, { downloader: string | null; content_path: string | null; save_path: string | null; name: string | null; size: number | null }>;
};

export type RemoveSelection = { title_id: string; level: RemoveLevel; season?: number; episodes?: number[]; paths?: string[] };
type TitleFile = ReturnType<typeof titleFiles>[number];

export function removalFiles(app: Reelix, input: RemoveSelection): TitleFile[] {
	const { season, episodes, paths } = input;
	return titleFiles(app, input.title_id).filter((file) => {
		if ((!file.exists && file.kind !== "disc") || !rootOf(app, file.dest)) return false;
		if (paths?.length && !paths.includes(file.dest)) return false;
		if (season === undefined) return true;
		const matches = (entry: { season: number; episode: number }) =>
			entry.season === season && (!episodes?.length || episodes.includes(entry.episode));
		if (file.episodes.some(matches)) return true;
		if (file.kind !== "subtitle") return false;
		const named = parseReleaseName(basename(file.dest));
		return named.season === season && !!named.episodes?.some((episode) => matches({ season, episode }));
	});
}

function sameFile(source: string, dest: string): boolean {
	try {
		const a = lstatSync(source);
		const b = lstatSync(dest);
		return a.isFile() && b.isFile() && b.nlink > 1 && a.dev === b.dev && a.ino === b.ino && realOrResolved(source) !== realOrResolved(dest);
	} catch {
		return false;
	}
}

function canUnlink(f: TitleFile, disc: boolean): boolean {
	if (!f.linked || !f.source) return false;
	if (!disc) return sameFile(f.source, f.dest);
	const paths = walkFiles(f.dest).map((p) => relative(f.dest, p));
	try {
		const sourcePaths = walkFiles(f.source, true).map((p) => relative(f.source!, p));
		const linkedPaths = new Set(paths);
		return paths.length > 0 && paths.length === sourcePaths.length && sourcePaths.every((p) => linkedPaths.has(p) && sameFile(join(f.source!, p), join(f.dest, p)));
	} catch {
		return false;
	}
}

/**
 * Remove a title from the library at one of three explicit levels (§5.8):
 *   entry  — the library entry only;
 *   torrent — plus the torrent in the downloader (data stays on disk);
 *   data    — plus the downloaded data.
 * A link whose data still exists elsewhere is just unlinked (restorable by re-linking); a last
 * remaining copy moves to a 14-day trash inside the same library folder (decision E).
 */
export async function removeFromLibrary(app: Reelix, input: RemoveSelection, opts: RemoveOptions = {}): Promise<RemoveOutput> {
	const title = requireTitle(app, input.title_id);
	const files = removalFiles(app, input);
	const out: RemoveOutput = { unlinked: [], trashed: [], restorable_ids: [], failed_files: 0, failed_downloads: 0, downloads: [], notes: [] };
	const hashes = new Set<string>();
	const removedIds: number[] = [];
	const unlinkedForData = new Map<string, (number | bigint)[]>();
	let allDataDeleted = true;
	let deletedRows = 0;
	const expires = new Date(Date.now() + app.config.limits.trash_days * DAY).toISOString();
	const willDeleteData = input.level === "data";
	const insert = app.db.prepare(`
		INSERT INTO removed (title_id, source, dest, kind, trash_path, removed_at, expires_at, restored_at,
			download_hash, version_label, episodes_json, is_disc, original_created_at, original_filed_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	for (const f of files) {
		const root = rootOf(app, f.dest)!;
		const disc = f.exists && f.kind === "disc" && lstatSync(f.dest).isDirectory();
		const unlink = f.exists && canUnlink(f, disc);
		const deleteSource = !!(willDeleteData && unlink && f.download_hash);
		let staged: string | undefined;
		let removedId: number | bigint | undefined;
		app.db.exec("SAVEPOINT remove_file");
		try {
			if (f.exists) {
				// A temporary move makes the filesystem change reversible until the database commits.
				const path = unlink ? join(dirname(f.dest), newId(".reelix-unlink-")) : join(trashDir(root), newId("removed_"));
				renameSync(f.dest, path);
				staged = path;
				removedId = insert.run(title.id, f.source, f.dest, f.kind, unlink ? null : staged, nowIso(), unlink ? null : expires,
					deleteSource ? "never" : null, f.download_hash, f.version_label,
					JSON.stringify(f.episodes), Number(f.kind === "disc"), f.created_at, f.filed_at).lastInsertRowid;
			}
			app.db.prepare("DELETE FROM file_episodes WHERE file_id = ?").run(f.id);
			app.db.prepare("DELETE FROM files WHERE id = ?").run(f.id);
			app.db.exec("RELEASE remove_file");
		} catch (error) {
			app.db.exec("ROLLBACK TO remove_file; RELEASE remove_file");
			if (staged) renameSync(staged, f.dest);
			out.failed_files++;
			out.notes.push(`Could not remove ${f.dest}: ${(error as Error).message}`);
			continue;
		}
		deletedRows++;
		if (removedId !== undefined) removedIds.push(Number(removedId));
		if (f.download_hash) hashes.add(f.download_hash);
		if (!staged || removedId === undefined) continue;
		if (unlink) {
			try {
				rmSync(staged, { recursive: disc });
				out.unlinked.push(f.dest);
				if (deleteSource && f.download_hash) {
					const ids = unlinkedForData.get(f.download_hash) ?? [];
					ids.push(removedId);
					unlinkedForData.set(f.download_hash, ids);
				}
			} catch {
				// If the staged link could not be discarded, retain it as a restorable trash entry.
				app.db.prepare("UPDATE removed SET trash_path = ?, expires_at = ?, restored_at = NULL WHERE id = ?").run(staged, expires, removedId);
				out.trashed.push(f.dest);
			}
		} else out.trashed.push(f.dest);
		pruneEmptyDirs(dirname(f.dest), root);
	}
	if (out.unlinked.length || out.trashed.length || deletedRows) {
		if (!titleFiles(app, title.id).length) app.db.prepare("UPDATE titles SET library_folder = NULL WHERE id = ?").run(title.id);
		app.emit({ type: "library" });
		if (hasAnyCollectionItem(app, title.id)) app.emit({ type: "collections" });
	}

	if (input.level !== "entry") {
		const markUnrestored = (h: string) => {
			for (const id of unlinkedForData.get(h) ?? []) {
				app.db.prepare("UPDATE removed SET restored_at = NULL WHERE id = ?").run(id);
			}
		};
		const remainingHashes = [...hashes];
		for (let i = 0; i < remainingHashes.length; i++) {
			const h = remainingHashes[i]!;
			if (opts.signal?.aborted) {
				allDataDeleted = false;
				for (const pending of remainingHashes.slice(i)) {
					markUnrestored(pending);
					out.failed_downloads++;
					out.downloads.push({ hash: pending, status: "aborted", error: "Cancelled before removing torrent." });
					out.notes.push(`Cancelled before removing torrent ${pending.slice(0, 10)}.`);
				}
				break;
			}
			const approved = opts.approvedDownloads?.get(h);
			if (opts.approvedDownloads) {
				const live = app.db.prepare("SELECT downloader, content_path, save_path, name, size FROM downloads WHERE hash = ?").get(h) as { downloader: string | null; content_path: string | null; save_path: string | null; name: string | null; size: number | null } | undefined;
				const current = live ?? { downloader: null, content_path: null, save_path: null, name: null, size: null };
				if (!approved || current.downloader !== approved.downloader || current.content_path !== approved.content_path || current.save_path !== approved.save_path || current.name !== approved.name || current.size !== approved.size) {
					allDataDeleted = false;
					markUnrestored(h);
					out.failed_downloads++;
					out.downloads.push({ hash: h, status: "changed", error: "Download changed after approval." });
					out.notes.push(`Skipped torrent ${h.slice(0, 10)}: download changed after approval.`);
					continue;
				}
			}
			try {
				await downloaderOf(app, getDownload(app, h)).call("remove", [[h], { deleteFiles: input.level === "data" }]);
				setDownloadState(app, h, "removed", willDeleteData ? "removed with data" : "torrent removed, data kept");
				out.torrent = h;
				out.downloads.push({ hash: h, status: "removed" });
			} catch (e) {
				allDataDeleted = false;
				markUnrestored(h);
				out.failed_downloads++;
				const msg = errorMessage(e);
				out.downloads.push({ hash: h, status: "failed", error: msg });
				out.notes.push(`Could not remove torrent ${h.slice(0, 10)}: ${msg}`);
			}
		}
		out.data_deleted = willDeleteData && !!hashes.size && allDataDeleted;
	}
	if (removedIds.length) {
		const rows = app.db.prepare("SELECT id FROM removed WHERE restored_at IS NULL AND id IN (SELECT value FROM json_each(?)) ORDER BY id")
			.all(JSON.stringify(removedIds)) as { id: number }[];
		out.restorable_ids = rows.map((r) => r.id);
	}
	if (!files.length) out.notes.push("No library files matched.");
	if (out.unlinked.length || out.trashed.length) {
		await tellMediaServer(app, [...out.unlinked, ...out.trashed], "deleted").catch(() => {});
	}
	return out;
}

function walkFiles(dir: string, ignore = false): string[] {
	const out: string[] = [];
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (ignore && ignoredName(e.name)) continue;
		const p = join(dir, e.name);
		if (e.isDirectory()) out.push(...walkFiles(p, ignore));
		else out.push(p);
	}
	return out;
}

function pruneEmptyDirs(dir: string, stopAt: string): void {
	let d = dir;
	while (d.startsWith(stopAt.replace(/\/+$/, "") + "/") && d !== stopAt) {
		try {
			const left = readdirSync(d).filter((n) => n !== "@eaDir" && n !== ".DS_Store");
			if (left.length) return;
			rmSync(join(d, "@eaDir"), { recursive: true, force: true });
			rmdirSync(d);
		} catch {
			return;
		}
		d = dirname(d);
	}
}

const DAY = 86_400_000;
export const RECENT_LIBRARY_DAYS = 7;
export const TRASH_EXPIRING_DAYS = 7;
const TRASH_EXPIRING_KEY = "trash-expiring:active";

type RemovedRow = {
	id: number; title_id: string | null; title_name: string | null; dest: string; source: string | null;
	file_kind: string | null; trash_path: string | null; removed_at: string; expires_at: string | null;
	restored_at: string | null; download_hash: string | null; version_label: string | null; episodes_json: string | null;
	is_disc: number; original_created_at: string | null; original_filed_at: string | null;
};
export type RemovedEntry = Omit<RemovedRow, "file_kind" | "episodes_json"> & {
	kind: "trash" | "unlinked"; restorable: boolean; bytes: number | null; days_until_expiry: number | null;
};
export type RemovedQuery = { title_id?: string; only_expiring?: boolean; only_restorable?: boolean; ids?: number[]; limit?: number; offset?: number };

const REMOVED_SELECT = "SELECT r.*, r.kind AS file_kind, t.name AS title_name FROM removed r LEFT JOIN titles t ON t.id = r.title_id";
const EXPIRING_WHERE = "r.trash_path IS NOT NULL AND r.expires_at > ? AND r.expires_at <= ?";
const expiresWithin = (now: number, days: number) => [new Date(now).toISOString(), new Date(now + days * DAY).toISOString()];

export function availableRemoval(r: Pick<RemovedRow, "trash_path" | "source" | "expires_at">, now: number): string | undefined {
	const path = r.trash_path ?? r.source;
	if (!path || (r.expires_at && Date.parse(r.expires_at) <= now) || !existsSync(path)) return;
	return path;
}

/** Logical bytes at a file or disc path. An unreadable tree has an unknown size. */
export function fileBytes(path: string): number | null {
	try {
		const stat = lstatSync(path);
		if (!stat.isDirectory()) return stat.size;
		return walkFiles(path).reduce((bytes, p) => bytes + lstatSync(p).size, 0);
	} catch {
		return null;
	}
}

function removedEntry(r: RemovedRow, now: number): RemovedEntry {
	const { file_kind, episodes_json, ...row } = r;
	const path = availableRemoval(r, now);
	return {
		...row, kind: r.trash_path || r.expires_at ? "trash" : "unlinked", restorable: !!path, bytes: path ? fileBytes(path) : null,
		days_until_expiry: r.expires_at ? Math.max(0, Math.ceil((Date.parse(r.expires_at) - now) / DAY)) : null,
	};
}

export function listRemoved(app: Reelix, query: RemovedQuery | string = {}): RemovedEntry[] {
	const { title_id, only_expiring, only_restorable, ids, limit = 50, offset = 0 } = typeof query === "string" ? { title_id: query } : query;
	const now = Date.now();
	const filterAvailability = !!(only_expiring || only_restorable);
	const rows = app.db.prepare(`
		${REMOVED_SELECT} WHERE r.restored_at IS NULL AND (? IS NULL OR r.title_id = ?)
		${ids ? "AND r.id IN (SELECT value FROM json_each(?))" : ""}
		${only_expiring ? `AND ${EXPIRING_WHERE} ORDER BY r.expires_at, r.id` : "ORDER BY r.removed_at DESC, r.id DESC"}
		${filterAvailability ? "" : "LIMIT ? OFFSET ?"}
	`).all(title_id ?? null, title_id ?? null, ...(ids ? [JSON.stringify(ids)] : []), ...(only_expiring ? expiresWithin(now, TRASH_EXPIRING_DAYS) : filterAvailability ? [] : [Math.min(200, limit), offset])) as RemovedRow[];
	// Missing or expired files do not occupy a page of results when querying for restorable entries.
	const page = filterAvailability ? rows.filter((r) => availableRemoval(r, now)).slice(offset, offset + Math.min(200, limit)) : rows;
	return page.map((r) => removedEntry(r, now));
}

/** All restorable trash due to expire within the window, in expiry order. */
export function expiringTrash(app: Reelix, withinDays = TRASH_EXPIRING_DAYS, now = Date.now()): RemovedEntry[] {
	return (app.db.prepare(`${REMOVED_SELECT} WHERE r.restored_at IS NULL AND ${EXPIRING_WHERE} ORDER BY r.expires_at, r.id`)
		.all(...expiresWithin(now, withinDays)) as RemovedRow[])
		.filter((r) => availableRemoval(r, now)).map((r) => removedEntry(r, now));
}

export type TrashExpiring = { ids: number[]; count: number; bytes: number; unknown_count: number };
export function reconcileExpiringTrash(app: Reelix, { create = true }: { create?: boolean } = {}): void {
	const existing = app.db.prepare("SELECT id FROM inbox WHERE status = 'open' AND json_extract(payload_json, '$.dedupeKey') = ?").get(TRASH_EXPIRING_KEY) as { id: string } | undefined;
	if (!existing && !create) return;
	const before = existing && getInbox(app, existing.id);
	const rows = expiringTrash(app);
	if (!rows.length) {
		if (before) dismissInbox(app, before.id);
		return;
	}

	const trashExpiring: TrashExpiring = {
		ids: rows.map((r) => r.id), count: rows.length,
		bytes: rows.reduce((bytes, r) => bytes + (r.bytes ?? 0), 0), unknown_count: rows.filter((r) => r.bytes === null).length,
	};
	const previous = before?.payload?.trashExpiring as TrashExpiring | undefined;
	if (JSON.stringify(previous) === JSON.stringify(trashExpiring)) return;
	const previousIds = new Set(previous?.ids);
	const urgent = trashExpiring.ids.some((id) => !previousIds.has(id));
	const title = tr(app, "trashExpiring.title");
	const body = tr(app, "trashExpiring.body", { count: trashExpiring.count });
	const payload = { trashExpiring, urgent };
	if (!before) {
		addInbox(app, { kind: "notice", title, body, payload, dedupeKey: TRASH_EXPIRING_KEY });
		return;
	}
	app.db.prepare("UPDATE inbox SET title = ?, body = ?, payload_json = ? WHERE id = ?")
		.run(title, body, JSON.stringify({ ...payload, dedupeKey: TRASH_EXPIRING_KEY }), before.id);
	app.emit({ type: "inbox", id: before.id, status: "open", item: getInbox(app, before.id)! });
}

export type RestoreOutcome = { id: number; dest: string; status: "restored" | "already_restored" | "unavailable" | "conflict" | "failed"; error?: string };
export type RestoreResult = { restored: string[]; failed: { dest: string; error: string }[]; outcomes: RestoreOutcome[] };

function restoreEntry(app: Reelix, id: number): RestoreOutcome {
	const r = app.db.prepare(`${REMOVED_SELECT} WHERE r.id = ?`).get(id) as RemovedRow | undefined;
	const dest = r?.dest ?? "";
	if (r?.restored_at && r.restored_at !== "never") return { id, dest, status: "already_restored" };
	const path = r && !r.restored_at ? availableRemoval(r, Date.now()) : undefined;
	if (!r || !path) return { id, dest, status: "unavailable", error: "The removed file is no longer available." };
	const root = rootOf(app, dest);
	if (!root) return { id, dest, status: "unavailable", error: "The original library folder is unavailable." };
	const existing = app.db.prepare("SELECT 1 FROM files WHERE dest = ?").get(dest);
	if (existing) return { id, dest, status: "conflict", error: "A library entry already uses that destination." };

	const episodes = json<{ season: number; episode: number }[]>(r.episodes_json, []);
	const kind = r.is_disc ? "disc" : r.file_kind ?? "video";
	let undo: (() => void) | undefined;
	try {
		if (lstatSync(dest, { throwIfNoEntry: false })) return { id, dest, status: "conflict", error: "Something already exists at the destination." };
		mkdirSync(dirname(dest), { recursive: true });
		app.db.exec("SAVEPOINT restore_file");
		try {
			if (r.trash_path) {
				renameSync(path, dest);
				undo = () => renameSync(dest, path);
			} else if (r.is_disc && lstatSync(path).isDirectory()) {
				const paths = walkFiles(path, true);
				if (!paths.length) throw new ReelixError("unavailable", "The disc source is empty.");
				mkdirSync(dest);
				undo = () => rmSync(dest, { recursive: true, force: true });
				for (const source of paths) {
					const target = join(dest, relative(path, source));
					mkdirSync(dirname(target), { recursive: true });
					linkSync(source, target);
				}
			} else {
				linkSync(path, dest);
				undo = () => rmSync(dest);
			}
			const { lastInsertRowid } = app.db.prepare(`
				INSERT INTO files (title_id, download_hash, source, dest, kind, version_label, linked, created_at, filed_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(r.title_id, r.download_hash, r.source, dest, kind, r.version_label, r.trash_path ? 0 : 1,
				r.original_created_at ?? r.removed_at, r.original_filed_at);
			const insert = app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, ?, ?)");
			for (const e of episodes) insert.run(lastInsertRowid, e.season, e.episode);
			if (r.title_id && (kind === "video" || kind === "disc")) {
				const parts = relative(root, dest).split(sep);
				if (parts.length > 1 || (r.is_disc && lstatSync(dest).isDirectory())) recordTitleFolder(app, r.title_id, join(root, parts[0]!));
			}
			app.db.prepare("UPDATE removed SET restored_at = ? WHERE id = ?").run(nowIso(), id);
			app.db.exec("RELEASE restore_file");
		} catch (error) {
			app.db.exec("ROLLBACK TO restore_file; RELEASE restore_file");
			undo?.();
			throw error;
		}
		return { id, dest, status: "restored" };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		const status = code === "ENOENT" || code === "unavailable" ? "unavailable" : (code === "EEXIST" || code === "ENOTDIR") ? "conflict" : "failed";
		const safeMessage = error instanceof ReelixError
			? error.message
			: code === "ENOENT" || code === "unavailable"
				? "The removed file is no longer available."
				: code === "EEXIST" || code === "ENOTDIR"
					? "Something already exists at the destination."
					: code === "EACCES" || code === "EPERM"
						? "Permission denied."
						: code === "ENOSPC"
							? "Not enough disk space."
							: code === "EXDEV"
								? "Cannot link across filesystems."
								: "Could not restore the file.";
		return { id, dest, status, error: safeMessage };
	}
}

/** Restore removed library entries: re-link from the download, or move back from the trash. */
export function restoreRemoved(app: Reelix, ids: number[]): RestoreResult {
	const out: RestoreResult = { restored: [], failed: [], outcomes: [] };
	const touchedTitles = new Set<string>();
	for (const id of ids) {
		let outcome: RestoreOutcome;
		try {
			outcome = restoreEntry(app, id);
		} catch (error) {
			outcome = { id, dest: "", status: "failed", error: (error as Error).message };
		}
		out.outcomes.push(outcome);
		if (outcome.status === "restored") {
			out.restored.push(outcome.dest);
			const row = app.db.prepare("SELECT title_id FROM removed WHERE id = ?").get(id) as { title_id: string | null };
			if (row.title_id) touchedTitles.add(row.title_id);
		} else if (outcome.error) out.failed.push({ dest: outcome.dest, error: outcome.error });
	}
	if (out.restored.length) app.emit({ type: "library" });
	if ([...touchedTitles].some((tid) => hasAnyCollectionItem(app, tid))) app.emit({ type: "collections" });
	reconcileExpiringTrash(app, { create: false });
	return out;
}

/** Empty expired trash (nightly). */
export function emptyExpiredTrash(app: Reelix): { deleted: number; bytes: number } {
	const rows = app.db.prepare("SELECT id, trash_path FROM removed WHERE trash_path IS NOT NULL AND restored_at IS NULL AND expires_at <= ?")
		.all(nowIso()) as { id: number; trash_path: string }[];
	let bytes = 0;
	let deleted = 0;
	for (const r of rows) {
		try {
			if (existsSync(r.trash_path)) {
				const size = fileBytes(r.trash_path);
				rmSync(r.trash_path, { recursive: true, force: true });
				bytes += size ?? 0;
				deleted++;
			}
			app.db.prepare("UPDATE removed SET trash_path = NULL, restored_at = 'never' WHERE id = ?").run(r.id);
		} catch {
			/* retry tomorrow */
		}
	}
	return { deleted, bytes };
}

export type LibraryQuery = { sort?: "recent" | "name" | "year"; recent_days?: number };
type RecentEpisode = { season: number; episode: number; filed_at: string };
export type LibraryTitle = Title & { file_count: number; last_filed_at: string | null; recent_episodes?: RecentEpisode[] };

const LIBRARY_ORDERS = {
	recent: "last_filed_at IS NULL ASC, last_filed_at DESC, updated_at DESC, id ASC",
	name: "name COLLATE NOCASE ASC, id ASC",
	year: "year IS NULL ASC, year DESC, name COLLATE NOCASE ASC, id ASC",
};

export const filedSince = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/** Titles in the library and folders Reelix does not track. */
export function libraryOverview(app: Reelix, { sort = "recent", recent_days }: LibraryQuery = {}): { titles: LibraryTitle[]; untracked_folders: string[] } {
	const cutoff = recent_days === undefined ? null : filedSince(recent_days);
	const titles = app.db.prepare(`
		WITH shelf AS (
			SELECT t.*,
				(SELECT COUNT(*) FROM files f WHERE f.title_id = t.id AND f.kind IN ('video','disc')) AS file_count,
				(SELECT MAX(f.filed_at) FROM files f WHERE f.title_id = t.id AND f.kind IN ('video','disc')) AS last_filed_at
			FROM titles t WHERE t.library_folder IS NOT NULL OR EXISTS (SELECT 1 FROM files f WHERE f.title_id = t.id)
		)
		SELECT * FROM shelf WHERE (? IS NULL OR last_filed_at >= ?) ORDER BY ${LIBRARY_ORDERS[sort]}
	`).all(cutoff, cutoff) as unknown as (Parameters<typeof rowToTitle>[0] & Pick<LibraryTitle, "file_count" | "last_filed_at">)[];
	const recentEpisodes = app.db.prepare(`
		SELECT e.season, e.episode, MAX(f.filed_at) AS filed_at
		FROM files f JOIN file_episodes e ON e.file_id = f.id
		WHERE f.title_id = ? AND f.kind IN ('video','disc') AND f.filed_at >= ?
		GROUP BY e.season, e.episode ORDER BY filed_at DESC, e.season DESC, e.episode DESC LIMIT 10
	`);
	const week = filedSince(RECENT_LIBRARY_DAYS);
	const known = new Set(app.db.prepare("SELECT library_folder FROM titles WHERE library_folder IS NOT NULL").all().map((t) => t.library_folder));
	const untracked: string[] = [];
	for (const root of allLibraryFolders(app)) {
		if (!existsSync(root)) continue;
		for (const e of readdirSync(root, { withFileTypes: true })) {
			if (e.isDirectory() && !e.name.startsWith(".") && !known.has(join(root, e.name))) untracked.push(join(root, e.name));
		}
	}
	return {
		titles: titles.map((t) => ({
			...rowToTitle(t), file_count: t.file_count, last_filed_at: t.last_filed_at,
			...(t.kind === "tv" ? { recent_episodes: (recentEpisodes.all(t.id, week) as RecentEpisode[]).map((episode) => ({ ...episode })) } : {}),
		})),
		untracked_folders: untracked.slice(0, 500),
	};
}

/** Does the library already have this title (and these episodes)? The folder with [tmdbid-N] is the truth (§5.2). */
export function haveInLibrary(app: Reelix, title: Title): { folder?: string; episodes: { season: number; episode: number }[]; files: string[] } {
	const files = titleFiles(app, title.id).filter((f) => f.exists && (f.kind === "video" || f.kind === "disc"));
	const episodes = files.flatMap((f) => f.episodes);
	let folder = title.library_folder ?? undefined;
	if (!files.length && title.tmdb_id) {
		for (const root of allLibraryFolders(app)) {
			if (!existsSync(root)) continue;
			const hit = readdirSync(root).find((n) => n.includes(`[tmdbid-${title.tmdb_id}]`));
			if (hit) {
				folder = join(root, hit);
				break;
			}
		}
	}
	return { folder, episodes, files: files.map((f) => f.dest) };
}

const FOLDER_LIMIT = 1000;

export type FolderListing = { root: string; path: string; parent: string | null; folders: { name: string; path: string }[]; truncated: boolean };

/** The folders directly inside `path`, for the folder picker. Only inside `media_root`, after following links. */
export function mediaFolders(app: Reelix, path?: string): FolderListing {
	const root = app.config.media_root;
	let rootReal: string;
	try {
		rootReal = realpathSync(root);
	} catch {
		throw new ReelixError("not_found", `The media folder ${root} does not exist (setting media_root).`);
	}
	const wanted = resolve(path || root);
	let real: string;
	try {
		real = realpathSync(wanted);
	} catch {
		throw new ReelixError("not_found", `${wanted} does not exist.`);
	}
	if (real !== rootReal && !real.startsWith(rootReal + sep)) throw new ReelixError("invalid_input", `${wanted} is outside the media folder ${root}; only folders inside it can be chosen.`);
	if (!statSync(real).isDirectory()) throw new ReelixError("invalid_input", `${wanted} is not a folder.`);
	const shown = (p: string) => join(root, relative(rootReal, p)); // paths as the settings write them: under media_root
	const folders = readdirSync(real, { withFileTypes: true })
		.filter((e) => !e.name.startsWith(".") && !ignoredName(e.name))
		.filter((e) => {
			if (e.isDirectory()) return true;
			if (!e.isSymbolicLink()) return false;
			try {
				const target = realpathSync(join(real, e.name));
				return (target === rootReal || target.startsWith(rootReal + sep)) && statSync(target).isDirectory();
			} catch {
				return false;
			}
		})
		.map((e) => e.name)
		.sort((a, b) => a.localeCompare(b));
	const here = shown(real);
	return {
		root,
		path: here,
		parent: real === rootReal ? null : dirname(here),
		folders: folders.slice(0, FOLDER_LIMIT).map((name) => ({ name, path: join(here, name) })),
		truncated: folders.length > FOLDER_LIMIT,
	};
}
