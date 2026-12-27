import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { Reelix } from "./app.ts";
import { json } from "./db.ts";
import { type RemoveSelection, fileBytes, removalFiles } from "./library.ts";
import { requireTitle } from "./titles.ts";
import { ReelixError } from "./util.ts";

export type LibraryRemovalInput = RemoveSelection & { cull?: string; allow_expanded_scope?: boolean };
export type ApprovedDownloadSnapshot = { downloader: string | null; content_path: string | null; save_path: string | null; name: string | null; size: number | null };
export type LibraryRemovalPreview = {
	files: { id: number; dest: string; kind: string; episodes: { season: number; episode: number }[]; bytes: number | null }[];
	affected_episodes: { season: number; episode: number }[];
	extra_episodes: { season: number; episode: number }[];
	downloads: { hash: string; name: string | null; size: number | null; shared_files: number; is_pack: boolean }[];
	expanded_scope: boolean;
	expanded_reasons: string[];
	target_bytes: number;
	download_bytes: number;
	size_unknown: boolean;
};

const epKey = (e: { season: number; episode: number }) => `${e.season}:${e.episode}`;
const sortEpisodes = (eps: { season: number; episode: number }[]) =>
	[...new Map(eps.map((e) => [epKey(e), { season: e.season, episode: e.episode }])).values()].sort((a, b) => a.season - b.season || a.episode - b.episode);

/** Preview the exact files, episodes, downloads, and expanded-scope risks of a removal request. */
export function libraryRemovalPreview(app: Reelix, input: RemoveSelection): LibraryRemovalPreview {
	const title = requireTitle(app, input.title_id);
	if (input.episodes !== undefined && input.episodes.length === 0) throw new ReelixError("invalid_input", "Episode list cannot be empty.");
	const episodes = input.episodes === undefined ? undefined : [...new Set(input.episodes)].sort((a, b) => a - b);
	if (episodes?.length && input.season === undefined) throw new ReelixError("invalid_input", "Specify a season when removing individual episodes.");

	const matched = removalFiles(app, input);
	const matchedIds = new Set(matched.map((f) => f.id));
	const files = matched.map((f) => ({ id: f.id, dest: f.dest, kind: f.kind, episodes: f.episodes, bytes: fileBytes(f.dest) }));
	const affected_episodes = sortEpisodes(matched.flatMap((f) => f.episodes));
	const requestedSet = input.season !== undefined && episodes?.length ? new Set(episodes.map((episode) => `${input.season}:${episode}`)) : undefined;
	const extra_episodes = requestedSet ? affected_episodes.filter((e) => !requestedSet.has(epKey(e))) : [];

	const downloads: LibraryRemovalPreview["downloads"] = [];
	if (input.level !== "entry") {
		const hashes = [...new Set(matched.map((f) => f.download_hash).filter((h): h is string => !!h))].sort();
		const filesByHash = app.db.prepare("SELECT id FROM files WHERE download_hash = ?");
		const dlRow = app.db.prepare("SELECT name, size, episodes_json FROM downloads WHERE hash = ?");
		for (const hash of hashes) {
			const shared_files = (filesByHash.all(hash) as { id: number }[]).filter((r) => !matchedIds.has(r.id)).length;
			const row = dlRow.get(hash) as { name: string | null; size: number | null; episodes_json: string | null } | undefined;
			const dlEps = row?.episodes_json ? json<{ season: number; episode: number }[]>(row.episodes_json, []) : [];
			const is_pack = shared_files > 0 || (title.kind === "tv" && (dlEps.length === 0 || (requestedSet ? dlEps.some((ep) => !requestedSet.has(epKey(ep))) : dlEps.length > 1)));
			downloads.push({ hash, name: row?.name ?? null, size: typeof row?.size === "number" ? row.size : null, shared_files, is_pack });
		}
	}

	const expanded_reasons: string[] = [];
	if (extra_episodes.length > 0) {
		const list = extra_episodes.map((e) => `S${String(e.season).padStart(2, "0")}E${String(e.episode).padStart(2, "0")}`).join(", ");
		expanded_reasons.push(`Matched files also include extra episodes: ${list}.`);
	}
	const riskyDownloads = input.level !== "entry" ? downloads.filter((d) => d.shared_files > 0 || d.is_pack) : [];
	if (requestedSet && riskyDownloads.length > 0) {
		const list = riskyDownloads.map((d) => `${d.name ?? d.hash.slice(0, 10)}${d.shared_files > 0 ? ` (shared by ${d.shared_files} other library file(s))` : " (pack download)"}`).join(", ");
		expanded_reasons.push(`Download-level removal affects shared or pack download(s): ${list}.`);
	}
	const expanded_scope = !!requestedSet && (extra_episodes.length > 0 || riskyDownloads.length > 0);
	const target_bytes = files.reduce((sum, f) => sum + (f.bytes ?? 0), 0);
	const download_bytes = downloads.reduce((sum, d) => sum + (d.size ?? 0), 0);
	const size_unknown = files.some((f) => f.bytes === null) || (input.level === "data" && downloads.some((d) => d.size === null));

	return { files, affected_episodes, extra_episodes, downloads, expanded_scope, expanded_reasons, target_bytes, download_bytes, size_unknown };
}

/** Snapshot the exact removal scope and size without storing paths in approval requests. */
export function libraryRemovalApproval(app: Reelix, request: LibraryRemovalInput) {
	const { title_id, level, season, cull } = request;
	const title = requireTitle(app, title_id);
	if (request.episodes !== undefined && request.episodes.length === 0) throw new ReelixError("invalid_input", "Episode list cannot be empty.");
	const episodes = [...new Set(request.episodes)].sort((a, b) => a - b);
	if (episodes.length && season === undefined) throw new ReelixError("invalid_input", "Specify a season when removing individual episodes.");
	const paths = [...new Set(request.paths)].sort();
	const input = { title_id, level, season, episodes: episodes.length ? episodes : undefined, cull };
	const files = removalFiles(app, request).map((f) => {
		const stat = lstatSync(f.dest, { throwIfNoEntry: false });
		return { id: f.id, download_hash: f.download_hash, dest: f.dest, kind: f.kind,
			device: stat?.dev, inode: stat?.ino, bytes: fileBytes(f.dest) };
	});
	const downloads = level === "entry" ? [] : [...new Set(files.map((f) => f.download_hash).filter((h): h is string => !!h))].sort().map((hash) => {
		const row = app.db.prepare("SELECT hash, downloader, content_path, save_path, name, size FROM downloads WHERE hash = ?").get(hash) as ({ hash: string } & ApprovedDownloadSnapshot) | undefined;
		return row ?? { hash, downloader: null, content_path: null, save_path: null, name: null, size: null };
	});
	const approvedDownloads = new Map<string, ApprovedDownloadSnapshot>(
		downloads.map((d) => [d.hash, { downloader: d.downloader, content_path: d.content_path, save_path: d.save_path, name: d.name, size: d.size }]),
	);
	const target_bytes = files.reduce((sum, f) => sum + (f.bytes ?? 0), 0);
	const downloadBytes = downloads.reduce((sum, d) => sum + (typeof d.size === "number" ? d.size : 0), 0);
	const downloader = level === "entry" ? undefined : app.config.downloader;
	const scope = createHash("sha256").update(JSON.stringify({ paths, files, downloads, downloader })).digest("hex");
	return {
		title: title.name, input, target: { scope, target_bytes, download_bytes: downloadBytes },
		approvedDownloads,
		fileCount: files.length, downloadCount: downloads.length,
		sizeUnknown: files.some((f) => f.bytes === null) || (level === "data" && downloads.some((d) => d.size === null)),
	};
}
