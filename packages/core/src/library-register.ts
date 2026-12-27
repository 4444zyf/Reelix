import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import type { TmdbKind } from "./clients/tmdb.ts";
import { json, kvGet, kvSet } from "./db.ts";
import { tr } from "./i18n.ts";
import { addInbox } from "./inbox.ts";
import { within } from "./library-folders.ts";
import { libraryOverview } from "./library.ts";
import { emitLibraryArrival, hasAnyCollectionItem, playableFileCount, recordPlayableArrivalTx } from "./collections.ts";
import { activeMediaServer, chooseWatchUsers, ourServerPath, serverError } from "./media-server.ts";
import { inExtrasFolder, isSample, listFilesRecursive } from "./organiser.ts";
import { parseReleaseName } from "./parser.ts";
import { defineOperation } from "./registry.ts";
import { type Title, fetchTitle, findTitle, getTitle, requireTitle } from "./titles.ts";
import { VIDEO_EXT, isDiscStructure } from "./torrent.ts";
import { ReelixError, errorMessage, newId, nowIso, sleep } from "./util.ts";

/**
 * Registering existing library folders in place (docs/library-register.md): the folders the Library lists as
 * untracked are matched to titles, reviewed in one table, and recorded on approval. Nothing on disk changes.
 */

export type RegisterFile = { path: string; kind: "video" | "disc"; episodes?: { season: number; episode: number }[]; version?: string };

export type RegisterRow = {
	n: number;
	folder: string;
	name: string;
	title_id?: string;
	title?: string;
	/** What identified the title: the media server's ids, an `.nfo`, a tag in the folder's name, its name and year, or a title set by hand. */
	how?: "media_server" | "nfo" | "tag" | "name_year" | "settled";
	confident: boolean;
	why?: string;
	files: RegisterFile[];
	problems: string[];
	/** Why the row must not be applied: the title or a file is already recorded elsewhere. */
	conflict?: string;
	status: "pending" | "applied" | "failed";
	error?: string;
};

/** `note`: why the media server's ids could not be used, when it is connected but did not answer. */
export type RegisterScan = { id: string; created_at: string; rows: RegisterRow[]; note?: string };

function saveScan(app: Reelix, s: RegisterScan): void {
	kvSet(app.db, `register:${s.id}`, JSON.stringify(s));
	kvSet(app.db, "register:last", s.id);
}

export function getRegisterScan(app: Reelix, id?: string): RegisterScan {
	const sid = id ?? kvGet(app.db, "register:last");
	const raw = sid ? kvGet(app.db, `register:${sid}`) : undefined;
	if (!raw) throw new ReelixError("not_found", "No folder registration scan yet; run library.register.scan.");
	return json(raw, { id: "", created_at: "", rows: [] } as RegisterScan);
}

// ------------------------------------------------------------------ identifying

type Ids = { tmdb?: number; imdb?: string; kind?: TmdbKind };

/** A film or a show, by the type of the library folder it sits in. */
function folderKind(app: Reelix, folder: string): TmdbKind {
	const root = resolve(dirname(folder));
	return app.config.library.movies.some((f) => resolve(f.path) === root) ? "movie" : "tv";
}

/** Ids in a Kodi/Jellyfin `.nfo` directly in the folder. */
function nfoIds(folder: string): Ids | undefined {
	let names: string[];
	try {
		names = readdirSync(folder).filter((n) => /\.nfo$/i.test(n));
	} catch {
		return undefined;
	}
	const rank = (n: string) => (/^tvshow\.nfo$/i.test(n) ? 0 : /^movie\.nfo$/i.test(n) ? 1 : 2);
	for (const n of names.sort((a, b) => rank(a) - rank(b))) {
		const p = join(folder, n);
		let text: string;
		try {
			if (statSync(p).size > 1_000_000) continue;
			text = readFileSync(p, "utf8");
		} catch {
			continue;
		}
		const tmdb = /<uniqueid[^>]*type=["']tmdb["'][^>]*>\s*(\d+)\s*</i.exec(text)?.[1] ?? /<tmdbid>\s*(\d+)\s*</i.exec(text)?.[1];
		const imdb = /<uniqueid[^>]*type=["']imdb["'][^>]*>\s*(tt\d+)\s*</i.exec(text)?.[1] ?? /<imdbid>\s*(tt\d+)\s*</i.exec(text)?.[1] ?? /<id>\s*(tt\d+)\s*</i.exec(text)?.[1];
		if (!tmdb && !imdb) continue;
		const kind: TmdbKind | undefined = /^tvshow\.nfo$/i.test(n) || /<tvshow[\s>]/i.test(text) ? "tv" : /<movie[\s>]/i.test(text) ? "movie" : undefined;
		return { tmdb: tmdb ? Number(tmdb) : undefined, imdb, kind };
	}
	return undefined;
}

/** `[tmdbid-123]`, `{tmdb-123}`, `[imdbid-tt…]` and the like in the folder's name. */
function tagIds(name: string): Ids | undefined {
	const tmdb = /[[{]tmdb(?:id)?[-=](\d+)[\]}]/i.exec(name)?.[1];
	const imdb = /[[{]imdb(?:id)?[-=](tt\d+)[\]}]/i.exec(name)?.[1];
	return tmdb || imdb ? { tmdb: tmdb ? Number(tmdb) : undefined, imdb } : undefined;
}

type ServerEntry = Ids & { path: string };

/** The media server's films and shows with their paths, as Reelix sees them; read once per scan. */
async function serverEntries(app: Reelix): Promise<{ entries: ServerEntry[]; error?: string }> {
	const p = activeMediaServer(app);
	if (!p) return { entries: [] };
	try {
		const users = chooseWatchUsers(p, await p.call("users", []));
		if (typeof users === "string") return { entries: [], error: users };
		const items = await p.call("items", [{ userId: users[0]!.id, kinds: ["movie", "show"] }]);
		const entries = items.flatMap((x) => (x.path ? [{ path: ourServerPath(app, p.id, x.path), kind: (x.kind === "show" ? "tv" : "movie") as TmdbKind, tmdb: x.ids.tmdb, imdb: x.ids.imdb }] : []));
		return { entries };
	} catch (e) {
		return { entries: [], error: serverError(app, e) };
	}
}

async function titleByIds(app: Reelix, ids: Ids, kind: TmdbKind): Promise<Title | undefined> {
	if (ids.tmdb) return fetchTitle(app, ids.kind ?? kind, ids.tmdb);
	if (ids.imdb) {
		const f = await app.tmdb().find(ids.imdb, "imdb_id");
		return f ? fetchTitle(app, f.kind, f.id) : undefined;
	}
	return undefined;
}

/** The folder's name without tags, for a search: `Sintel (2010) [tmdbid-45745]` → `Sintel (2010)`. */
const searchName = (name: string) => name.replace(/[[{][^\]}]*[\]}]/g, " ").replace(/\s+/g, " ").trim();

// ------------------------------------------------------------------ files

/** The files Reelix records for a title in its folder: the films or the episodes, or the disc folder. */
function playableFiles(folder: string, kind: TmdbKind): { files: RegisterFile[]; problems: string[] } {
	let all: { path: string; size: number }[];
	try {
		all = listFilesRecursive(folder);
	} catch (e) {
		return { files: [], problems: [`Cannot read the folder: ${errorMessage(e)}`] };
	}
	if (isDiscStructure(all.map((f) => ({ path: relative(folder, f.path) })))) {
		return kind === "movie" ? { files: [{ path: folder, kind: "disc" }], problems: [] } : { files: [], problems: ["A disc structure in a show's folder."] };
	}
	const videos = all.filter((f) => VIDEO_EXT.test(f.path) && !/\.iso$/i.test(f.path) && !inExtrasFolder(folder, f.path));
	const largest = Math.max(0, ...videos.map((v) => v.size));
	const main = videos.filter((v) => !isSample(v.path, v.size, largest)).sort((a, b) => a.path.localeCompare(b.path));
	const problems: string[] = [];
	const files: RegisterFile[] = [];
	const base = basename(folder);
	for (const v of main) {
		const name = basename(v.path);
		if (kind === "movie") {
			const stem = name.slice(0, name.lastIndexOf("."));
			const version = stem.startsWith(`${base} - `) ? stem.slice(base.length + 3) : undefined;
			files.push({ path: v.path, kind: "video", version });
			continue;
		}
		const p = parseReleaseName(name);
		const season = p.absolute ? undefined : (p.season ?? parseReleaseName(basename(dirname(v.path))).season);
		if (!p.episodes?.length || season === undefined) {
			problems.push(`Cannot tell the episode of ${relative(folder, v.path)}`);
			continue;
		}
		files.push({ path: v.path, kind: "video", episodes: p.episodes.map((episode) => ({ season, episode })) });
	}
	if (!files.length && !problems.length) problems.push("No playable files.");
	return { files, problems };
}

// ------------------------------------------------------------------ conflicts

/** Why registering these files for this title in this folder would contradict a record, if it would. */
function conflictOf(app: Reelix, titleId: string, folder: string, files: RegisterFile[]): string | undefined {
	const t = app.db.prepare("SELECT library_folder FROM titles WHERE id = ?").get(titleId) as { library_folder: string | null } | undefined;
	if (t?.library_folder && t.library_folder !== folder) return `${titleId} is already recorded at ${t.library_folder}.`;
	const elsewhere = (app.db.prepare("SELECT dest FROM files WHERE title_id = ? AND kind IN ('video','disc')").all(titleId) as { dest: string }[]).find((r) => !within(r.dest, folder));
	if (elsewhere) return `${titleId} already has files outside this folder, e.g. ${elsewhere.dest}.`;
	const owner = app.db.prepare("SELECT title_id FROM files WHERE dest = ?");
	for (const f of files) {
		const r = owner.get(f.path) as { title_id: string | null } | undefined;
		if (r?.title_id && r.title_id !== titleId) return `${f.path} is already recorded for ${r.title_id}.`;
	}
	return undefined;
}

/** Fill a row for a title: its files, problems, conflict and whether it can be approved as it is. */
function fillRow(app: Reelix, row: RegisterRow, t: Title): void {
	const kind = folderKind(app, row.folder);
	row.title_id = t.id;
	row.title = `${t.name} (${t.year ?? "?"})`;
	const { files, problems } = playableFiles(row.folder, t.kind);
	row.files = files;
	row.problems = problems;
	if (t.kind !== kind) row.problems.unshift(t.kind === "movie" ? "A film in a shows folder." : "A show in a films folder.");
	row.conflict = conflictOf(app, t.id, row.folder, files);
	row.confident = !!row.how && !row.problems.length && !row.conflict && files.length > 0;
}

// ------------------------------------------------------------------ scan, set, apply

export async function registerScan(app: Reelix, opts: { limit?: number } = {}): Promise<RegisterScan> {
	const folders = libraryOverview(app).untracked_folders.slice(0, opts.limit ?? 500);
	const server: { entries: ServerEntry[]; error?: string } = folders.length ? await serverEntries(app) : { entries: [] };
	const rows: RegisterRow[] = [];
	let n = 0;
	for (const folder of folders) {
		const row: RegisterRow = { n: ++n, folder, name: basename(folder), confident: false, files: [], problems: [], status: "pending" };
		const kind = folderKind(app, folder);
		try {
			const hit = server.entries.find((e) => e.path === folder || within(e.path, folder));
			const found: [NonNullable<RegisterRow["how"]>, Ids | undefined][] = [["media_server", hit], ["nfo", nfoIds(folder)], ["tag", tagIds(row.name)]];
			let title: Title | undefined;
			for (const [how, ids] of found) {
				if (!ids || (!ids.tmdb && !ids.imdb)) continue;
				title = await titleByIds(app, ids, kind).catch(() => undefined);
				if (title) {
					row.how = how;
					break;
				}
			}
			if (!title) {
				const r = await findTitle(app, searchName(row.name), { kind });
				if (r.resolved) {
					title = r.resolved;
					row.how = "name_year";
				} else row.why = r.candidates.length ? `${r.candidates.length} candidates: ${r.candidates.slice(0, 3).map((c) => `${c.id} ${c.name} ${c.year ?? ""}`).join("; ")}` : "no TMDB match";
			}
			if (title) fillRow(app, row, title);
			else row.files = playableFiles(folder, kind).files;
		} catch (e) {
			row.why = errorMessage(e);
			if (/network|reach|timeout/i.test(row.why)) await sleep(2000);
		}
		rows.push(row);
		await sleep(150); // TMDB allows ~40 requests/s; stay far below
	}
	markSameTitle(rows);
	const scan: RegisterScan = { id: newId("rg_"), created_at: nowIso(), rows, note: server.error && `The media server's ids were not used: ${server.error}` };
	saveScan(app, scan);
	return scan;
}

/** Two rows of one scan for the same title: neither is applied until one is settled. */
function markSameTitle(rows: RegisterRow[]): void {
	const pending = rows.filter((r) => r.status !== "applied" && r.title_id);
	for (const r of pending) {
		const others = pending.filter((o) => o !== r && o.title_id === r.title_id);
		if (!others.length) continue;
		r.conflict ??= `Rows ${others.map((o) => o.n).join(", ")} are the same title.`;
		r.confident = false;
	}
}

/** The agent (or owner) settles a row: its title. Files and conflicts are found again for it. */
export async function registerSet(app: Reelix, scanId: string | undefined, n: number, titleId: string): Promise<RegisterRow> {
	const scan = getRegisterScan(app, scanId);
	const row = scan.rows.find((r) => r.n === n);
	if (!row) throw new ReelixError("not_found", `No row ${n}`);
	row.how = "settled";
	row.why = undefined;
	row.conflict = undefined;
	fillRow(app, row, requireTitle(app, titleId));
	markSameTitle(scan.rows);
	saveScan(app, scan);
	return row;
}

/**
 * Record a title's files at their own paths and the folder as its library folder, in one transaction.
 * Safe to repeat: what is already recorded stays as it is.
 */
export function registerFolder(app: Reelix, titleId: string, folder: string, files: RegisterFile[]): void {
	const ins = app.db.prepare("INSERT INTO files (title_id, download_hash, source, dest, kind, version_label, linked, created_at) VALUES (?, NULL, NULL, ?, ?, ?, 0, ?) ON CONFLICT(dest) DO NOTHING");
	const fid = app.db.prepare("SELECT id FROM files WHERE dest = ?");
	const ep = app.db.prepare("INSERT OR IGNORE INTO file_episodes (file_id, season, episode) VALUES (?, ?, ?)");
	let arrived = false;
	app.db.exec("BEGIN");
	try {
		const beforePlayable = playableFileCount(app, titleId);
		for (const f of files) {
			ins.run(titleId, f.path, f.kind, f.version ?? null, nowIso());
			const id = (fid.get(f.path) as { id: number }).id;
			for (const e of f.episodes ?? []) ep.run(id, e.season, e.episode);
		}
		app.db.prepare("UPDATE titles SET library_folder = ?, updated_at = ? WHERE id = ?").run(folder, nowIso(), titleId);
		arrived = recordPlayableArrivalTx(app, titleId, beforePlayable);
		app.db.exec("COMMIT");
	} catch (e) {
		app.db.exec("ROLLBACK");
		throw e;
	}
	app.emit({ type: "library" });
	if (arrived) emitLibraryArrival(app, titleId);
	if (hasAnyCollectionItem(app, titleId)) app.emit({ type: "collections" });
}

export function registerApply(app: Reelix, scanId: string | undefined, ns: number[]): RegisterRow[] {
	const scan = getRegisterScan(app, scanId);
	const out: RegisterRow[] = [];
	for (const n of ns) {
		const row = scan.rows.find((r) => r.n === n);
		if (!row || row.status === "applied") continue;
		row.error = undefined;
		// Checked again: records may have changed since the scan. Nothing is written for a conflicting row.
		const twin = scan.rows.find((o) => o !== row && o.status !== "applied" && o.title_id === row.title_id);
		const conflict = row.title_id ? (conflictOf(app, row.title_id, row.folder, row.files) ?? (twin ? `Row ${twin.n} is the same title.` : undefined)) : undefined;
		if (!row.title_id || !row.files.length || conflict) {
			row.status = "failed";
			row.conflict = conflict;
			row.error = conflict ?? (row.title_id ? "no playable files" : "no title");
			out.push(row);
			continue;
		}
		// Verify the folder and its playable files still match the scan before recording anything.
		const title = getTitle(app, row.title_id);
		const staleError = (() => {
			if (!title) return `Title ${row.title_id} no longer exists.`;
			if (!existsSync(row.folder)) return `Folder no longer exists: ${row.folder}. Re-run library.register.scan.`;
			for (const f of row.files) {
				if (!within(f.path, row.folder) || !existsSync(f.path)) {
					return `Scan is stale: ${f.path} is missing. Re-run library.register.scan.`;
				}
			}
			const live = playableFiles(row.folder, title.kind);
			if (live.problems.length) return `Scan is stale: ${live.problems.join("; ")}. Re-run library.register.scan.`;
			const fileKey = (f: RegisterFile) => `${f.kind}\0${f.path}`;
			const expected = row.files.map(fileKey).sort();
			const actual = live.files.map(fileKey).sort();
			if (expected.length !== actual.length || expected.some((key, idx) => key !== actual[idx])) {
				return "Scan is stale: playable files in the folder changed since the scan. Re-run library.register.scan.";
			}
			return undefined;
		})();
		if (staleError) {
			row.status = "failed";
			row.error = staleError;
			out.push(row);
			continue;
		}
		try {
			registerFolder(app, row.title_id, row.folder, row.files);
			row.status = "applied";
		} catch (e) {
			row.status = "failed";
			row.error = errorMessage(e);
		}
		out.push(row);
	}
	saveScan(app, scan);
	return out;
}

// ------------------------------------------------------------------ operations

function scanText(s: RegisterScan): string {
	const conf = s.rows.filter((r) => r.confident && r.status === "pending");
	const unsure = s.rows.filter((r) => !r.confident && r.status === "pending");
	const line = (r: RegisterRow) =>
		`${r.n} | ${r.folder} | ${r.title ? `${r.title_id} ${r.title} (${r.how})` : "?"} | ${r.files.length} files${r.conflict ? ` | CONFLICT: ${r.conflict}` : ""}${r.problems.length ? ` | ${r.problems.join("; ")}` : ""}${r.why && !r.title ? ` | ${r.why}` : ""}`;
	return `Folder registration scan ${s.id}: ${s.rows.length} untracked library folders. ${conf.length} confident, ${unsure.length} uncertain, ${s.rows.filter((r) => r.status === "applied").length} applied. Nothing on disk changes.${s.note ? `\n${s.note}` : ""}\nConfident:\n${conf.map(line).join("\n") || "none"}\nUncertain (settle with library.register.set; a conflict is the owner's decision):\n${unsure.map(line).join("\n") || "none"}`;
}

defineOperation({
	name: "library.register.scan",
	summary: "Match the library's untracked folders to titles, to register them where they are (nothing on disk changes; nothing is recorded until approved)",
	effect: "write",
	input: Type.Object({ limit: Type.Optional(Type.Integer()), notify: Type.Optional(Type.Boolean({ default: true })) }),
	async run(ctx, i) {
		const s = await registerScan(ctx.app, { limit: i.limit });
		if (i.notify !== false && s.rows.length) {
			addInbox(ctx.app, { kind: "plan", title: tr(ctx.app, "register.title", { count: s.rows.length }), body: tr(ctx.app, "register.body", { confident: s.rows.filter((r) => r.confident).length, unsure: s.rows.filter((r) => !r.confident).length }), payload: { registerScan: s.id }, options: [...(s.rows.some((r) => r.confident) ? [tr(ctx.app, "register.approveAll")] : []), tr(ctx.app, "register.reviewInChat")], dedupeKey: `register:${s.id}` });
		}
		return s;
	},
	toText: scanText,
});

defineOperation({
	name: "library.register.show",
	summary: "The last folder registration scan (or one by id), with each folder's title, files and conflicts",
	effect: "read",
	input: Type.Object({ id: Type.Optional(Type.String()) }),
	async run(ctx, i) {
		return getRegisterScan(ctx.app, i.id);
	},
	toText: scanText,
});

defineOperation({
	name: "library.register.set",
	summary: "Settle an uncertain folder registration row: its title",
	effect: "write",
	input: Type.Object({ n: Type.Integer(), title_id: Type.String(), id: Type.Optional(Type.String()) }),
	positional: ["n", "title_id"],
	async run(ctx, i) {
		return registerSet(ctx.app, i.id, i.n, i.title_id);
	},
	toText: (r: RegisterRow) => `${r.n}: ${r.title} — ${r.conflict ? `conflict: ${r.conflict}` : r.confident ? "ready" : `problems: ${r.problems.join("; ")}`}\n${r.files.map((f) => `  ${f.kind}: ${f.path}`).join("\n")}`,
	titleOf: (i) => i.title_id,
});

defineOperation({
	name: "library.register.apply",
	summary: "Register approved folder rows in place (by number, or all confident ones): records only, nothing on disk changes",
	effect: "write",
	input: Type.Object({ rows: Type.Optional(Type.Array(Type.Integer())), all_confident: Type.Optional(Type.Boolean()), id: Type.Optional(Type.String()) }),
	async run(ctx, i) {
		const scan = getRegisterScan(ctx.app, i.id);
		const ns = i.all_confident ? scan.rows.filter((r) => r.confident && r.status === "pending").map((r) => r.n) : (i.rows ?? []);
		if (!ns.length) throw new ReelixError("invalid_input", "No rows given (rows=[…] or all_confident=true).");
		return registerApply(ctx.app, i.id, ns);
	},
	reconcile: async (ctx, i) => {
		let scan: RegisterScan;
		try {
			scan = getRegisterScan(ctx.app, i.id);
		} catch {
			return { status: "unknown" };
		}
		const targets = i.all_confident
			? scan.rows.filter((r) => r.confident)
			: (i.rows ?? []).map((n) => scan.rows.find((r) => r.n === n));
		if (!targets.length || targets.some((r) => !r)) return { status: "unknown" };
		const hasFile = ctx.app.db.prepare("SELECT 1 FROM files WHERE dest = ?");
		const allVerified = targets.every((row) =>
			row!.status === "applied" && row!.files.length > 0 && row!.files.every((f) => !!hasFile.get(f.path)),
		);
		return { status: allVerified ? "succeeded" : "unknown" };
	},
	toText: (o: RegisterRow[]) => o.map((r) => `${r.n} ${r.folder}: ${r.status}${r.error ? ` — ${r.error}` : ""}`).join("\n") || "Nothing to do.",
});
