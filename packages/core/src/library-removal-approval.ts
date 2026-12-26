import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { Reelix } from "./app.ts";
import { type RemoveSelection, fileBytes, removalFiles } from "./library.ts";
import { requireTitle } from "./titles.ts";
import { ReelixError } from "./util.ts";

export type LibraryRemovalInput = RemoveSelection & { cull?: string };
export type ApprovedDownloadSnapshot = { downloader: string | null; content_path: string | null; save_path: string | null; name: string | null; size: number | null };

/** Snapshot the exact removal scope and size without storing paths in approval requests. */
export function libraryRemovalApproval(app: Reelix, request: LibraryRemovalInput) {
	const { title_id, level, season, cull } = request;
	const title = requireTitle(app, title_id);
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
