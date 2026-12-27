import { existsSync, statfsSync } from "node:fs";
import { basename } from "node:path";
import type { DownloadBefore, Transfer } from "@reelix/plugin";
import type { Reelix } from "./app.ts";
import { json, kvGet, kvSet } from "./db.ts";
import { consumeApproval } from "./approvals.ts";
import { type Downloader, MARK, MARK_FILED, activeDownloader, addTransfer, downloadFolderFor, downloader, downloaderOf, ourPath } from "./downloader.ts";
import { within } from "./library-folders.ts";
import { tr } from "./i18n.ts";
import { tellMediaServer } from "./media-server.ts";
import { type ApplyItemResult, type Plan, applyPlan, plannedByReelix, realOrResolved, titleFolderOf } from "./organiser.ts";
import { probe, runtimeFits } from "./probe.ts";
import { type HandlePayload, activeHidden, fetchRelease, getHandle, hookReleaseOf, hookTitle } from "./releases.ts";
import { type Title, getTitle, requireTitle } from "./titles.ts";
import { resolveAbsolute } from "./anime.ts";
import { looksRarPacked } from "./torrent.ts";
import { assertNotStrategy } from "./strategy.ts";
import { ReelixError, humanBytes, nowIso, sleep } from "./util.ts";

const BEFORE = "download.before@1";

export type DownloadRow = {
	hash: string;
	title_id: string | null;
	name: string;
	episodes_json: string;
	release_json: string;
	reason: string | null;
	state: string;
	content_path: string | null;
	save_path: string | null;
	progress: number;
	size: number | null;
	last_progress_at: string | null;
	added_at: string;
	completed_at: string | null;
	filed_at: string | null;
	note: string | null;
	/** The downloader provider that holds it. */
	downloader: string | null;
};

export function getDownload(app: Reelix, hash: string): DownloadRow | undefined {
	return app.db.prepare("SELECT * FROM downloads WHERE hash = ?").get(hash.toLowerCase()) as DownloadRow | undefined;
}

export function setDownloadState(app: Reelix, hash: string, state: string, note?: string): void {
	app.db.prepare("UPDATE downloads SET state = ?, note = COALESCE(?, note) WHERE hash = ?").run(state, note ?? null, hash);
	app.emit({ type: "download", hash, state });
}

/** Free space at the download folder, from the filesystem itself. */
export function freeSpace(app: Reelix): number | undefined {
	const p = app.config.downloads;
	if (!p || !existsSync(p)) return undefined;
	const s = statfsSync(p);
	return s.bavail * s.bsize;
}

export type AddInput = {
	handle?: string;
	magnet?: string;
	title_id?: string;
	episodes?: { season: number; episode: number }[];
	reason?: string;
	skip_files?: number[];
	only_files?: number[];
	allow_rar?: boolean;
	/** Take a release a plugin hid. Counts for the owner, or with the owner's approval of this release. */
	allow_hidden?: boolean;
};

/** What the owner approves when the agent asks to take a hidden release. */
export const hiddenApprovalInput = (handle: string) => ({ handle, allow_hidden: true });

export type AddOutput = { hash: string; name: string; adopted: boolean; started: boolean; files: number; size?: number; skipped_files: number; warnings: string[] };

/** Plugins may refuse a download once its files are known (docs/plugins.md §8). Their reasons, or nothing. */
async function refusedBefore(app: Reelix, o: { handle?: string; payload: HandlePayload; title?: Title; files: { path: string; size: number }[]; skipped: number[]; episodes: { season: number; episode: number }[] }): Promise<string | undefined> {
	if (!app.plugins || !app.hooks.has(BEFORE)) return undefined;
	const files = o.files.map((f, i) => ({ path: f.path, size: f.size, wanted: !o.skipped.includes(i) }));
	const input: DownloadBefore = {
		release: o.handle ? hookReleaseOf(o.handle, o.payload) : undefined,
		title: o.title && hookTitle(o.title),
		options: { files, size: files.filter((f) => f.wanted).reduce((n, f) => n + f.size, 0), episodes: o.episodes },
	};
	const verdicts = await app.hooks.each(BEFORE, input);
	for (const plugin of app.hooks.plugins(BEFORE)) app.hooks.countGuard(BEFORE, plugin, 1, verdicts.some((v) => v.plugin === plugin) ? 1 : 0);
	return verdicts.length ? verdicts.map((v) => `${v.plugin}: ${v.item.reason}`).join("; ") : undefined;
}

const refusal = (why: string, removed: boolean) => new ReelixError("download_refused", `A plugin refused this download (${why})${removed ? ", so it was removed from the downloader again" : ""}. Choose another release, or ask the owner.`);

/**
 * A place outside the download folder, as "<place>, outside the download folder <folder> (<folder> in <downloader>)":
 * both places, named on both sides, so the owner can move it (#24). Undefined when `ours` (as Reelix sees it) is inside.
 */
export function outsideDownloads(app: Reelix, d: Downloader | undefined, ours: string): string | undefined {
	const downloads = app.config.downloads;
	if (!downloads || within(realOrResolved(ours), realOrResolved(downloads))) return undefined;
	let expected: string | undefined;
	try {
		expected = d && downloadFolderFor(app, d);
	} catch {
		/* no line for it in the path map: the folder is named as Reelix sees it */
	}
	return d && expected && expected !== downloads ? tr(app, "folder.outsideThere", { ours, downloads, theirs: expected, downloader: d.label }) : tr(app, "folder.outside", { ours, downloads });
}

/** The downloads row of an add the downloader has taken. */
function recordDownload(app: Reelix, d: Downloader, hash: string, r: { title?: Title; name: string; episodes: { season: number; episode: number }[]; payload: HandlePayload; reason?: string; size?: number; adopted: boolean }): void {
	app.db
		.prepare(
			`INSERT INTO downloads (hash, title_id, name, episodes_json, release_json, reason, state, size, added_at, last_progress_at, downloader)
			 VALUES (?, ?, ?, ?, ?, ?, 'downloading', ?, ?, ?, ?)
			 ON CONFLICT(hash) DO UPDATE SET title_id = COALESCE(excluded.title_id, downloads.title_id), episodes_json = excluded.episodes_json,
			   reason = COALESCE(excluded.reason, downloads.reason), downloader = excluded.downloader,
			   progress = CASE WHEN downloads.state IN ('gone','removed') THEN 0 ELSE downloads.progress END,
			   last_progress_at = CASE WHEN downloads.state IN ('gone','removed') THEN excluded.last_progress_at ELSE downloads.last_progress_at END,
			   added_at = CASE WHEN downloads.state IN ('gone','removed') THEN excluded.added_at ELSE downloads.added_at END,
			   completed_at = CASE WHEN downloads.state IN ('gone','removed') THEN NULL ELSE downloads.completed_at END,
			   filed_at = CASE WHEN downloads.state IN ('gone','removed') THEN NULL ELSE downloads.filed_at END,
			   content_path = CASE WHEN downloads.state IN ('gone','removed') THEN NULL ELSE downloads.content_path END,
			   save_path = CASE WHEN downloads.state IN ('gone','removed') THEN NULL ELSE downloads.save_path END,
			   note = CASE WHEN downloads.state IN ('gone','removed') THEN NULL ELSE downloads.note END,
			   state = CASE WHEN downloads.state IN ('gone','removed') THEN 'downloading' ELSE downloads.state END`,
		)
		.run(hash, r.title?.id ?? null, r.name, JSON.stringify(r.episodes), JSON.stringify({ ...r.payload, ref: undefined, magnet: undefined, key: undefined, adopted: r.adopted }) /* the handle key may be the Jackett link, which carries the API key */, r.reason ?? null, r.size ?? null, nowIso(), nowIso(), d.id);
	app.emit({ type: "download", hash, state: "downloading" });
}

type AddIntent = {
	hash: string;
	phase: "prepared" | "added" | "selected" | "started" | "recorded";
	downloader: string;
	title_id: string | null;
	name: string;
	episodes: { season: number; episode: number }[];
	handle: string | null;
	reason: string | null;
	size: number | null;
	skip_files: number[];
	only_files: number[];
	adopted: boolean;
};

/**
 * Add a chosen release to the active downloader (§5.3, docs/plugins.md §7.5). Fetches the .torrent itself
 * so the hash and file list are known first. Everything is added paused; a magnet is started only to fetch
 * its file list, stopped again, and checked before its selection is applied and it starts for real.
 */
export async function addDownload(app: Reelix, input: AddInput, call: { actor: string; requestId: string; signal?: AbortSignal; /** Past this time nothing more is asked of the downloader (a film night's cutoff). */ notAfter?: number }): Promise<AddOutput> {
	const { requestId, signal } = call;
	const d = downloader(app);
	const warnings: string[] = [];
	let payload: HandlePayload | undefined;
	if (input.handle) payload = getHandle(app, input.handle);
	else if (input.magnet) payload = { magnet: input.magnet, title: input.magnet, parsed: { confident: false } };
	else throw new ReelixError("invalid_input", "Give a release handle (from release_search) or a magnet link.");
	const hidden = activeHidden(app, payload);
	if (hidden.length && !(input.allow_hidden && (call.actor.startsWith("owner:") || consumeApproval(app, "download.add", hiddenApprovalInput(input.handle!), call.actor)))) {
		const why = hidden.map((h) => `${h.plugin}: ${h.reason}`).join("; ");
		throw new ReelixError("release_hidden", `This release is hidden (${why}). Choose another. Only the owner can take it: they use "Download anyway" under "Show hidden", or tell you to; then call download_add with allow_hidden=true and Reelix asks them to confirm.`);
	}
	const titleId = input.title_id ?? payload.titleId;
	const title = titleId ? requireTitle(app, titleId) : undefined;
	const folder = downloadFolderFor(app, d);

	const fetched = await fetchRelease(app, payload);
	if (!fetched.hash) throw new ReelixError("no_hash", "Could not work out the torrent's ID from the release.");
	const hash = fetched.hash.toLowerCase();
	// A torrent the tracker strategy holds is never media (docs/tracker-strategy.md §3).
	assertNotStrategy(app, { hash });
	const size = payload.size ?? fetched.files?.reduce((a, f) => a + f.size, 0);
	const intent: AddIntent = {
		hash,
		phase: "prepared",
		downloader: d.id,
		title_id: title?.id ?? null,
		name: fetched.name ?? payload.title,
		episodes: input.episodes ?? [],
		handle: input.handle ?? null,
		reason: input.reason ?? null,
		size: size ?? null,
		skip_files: input.skip_files ?? [],
		only_files: input.only_files ?? [],
		adopted: false,
	};
	const saveIntent = () => kvSet(app.db, `req:${requestId}`, JSON.stringify(intent));
	saveIntent(); // lets reconcile find and finish it after a crash

	if (fetched.files && looksRarPacked(fetched.files) && !input.allow_rar) {
		throw new ReelixError("rar_packed", "This release is RAR-packed: it cannot be hard-linked and unpacking doubles the space. Choose another release, or pass allow_rar if the owner agreed.");
	}
	const free = freeSpace(app) ?? (await d.call("freeSpace", []).catch(() => undefined));
	if (size && free !== undefined && size > free * 0.98) throw new ReelixError("no_space", `Not enough free space: the release is ${humanBytes(size)} and ${humanBytes(free)} is free.`);
	if (size && free !== undefined && size > free * 0.8) warnings.push(`After this download only ${humanBytes(free - size)} will be free.`);

	const record = (name: string, adopted: boolean) => recordDownload(app, d, hash, { title, name, episodes: input.episodes ?? [], payload: payload!, reason: input.reason, size, adopted });
	const selection = (count: number): number[] => {
		if (input.only_files?.length) return [...Array(count).keys()].filter((i) => !input.only_files!.includes(i));
		return input.skip_files ?? [];
	};
	const before = (files: { path: string; size: number }[]) => refusedBefore(app, { handle: input.handle, payload: payload!, title, files, skipped: selection(files.length), episodes: input.episodes ?? [] });

	// A .torrent's files are known now: plugins decide before anything reaches the downloader.
	if (fetched.torrent && fetched.files) {
		const why = await before(fetched.files);
		if (why) throw refusal(why, false);
	}
	// The deadline is looked at again before each step that changes the downloader; a transfer this add put there, still stopped, goes again.
	const inTime = async (added?: { deleteFiles: boolean }) => {
		if (call.notAfter === undefined || Date.now() < call.notAfter) return;
		if (added) await d.call("remove", [[hash], added]);
		throw new ReelixError("too_late", `The deadline for this download passed while it was being prepared${added ? `, so it was removed from ${d.label} again` : ""}. Nothing was added.`);
	};
	signal?.throwIfAborted();
	await inTime();
	const added = await addTransfer(d, fetched.torrent ? { torrent: fetched.torrent } : { magnet: fetched.magnet! }, { paused: true, mark: MARK, folder }, signal);
	intent.phase = "added";
	intent.adopted = !!added.duplicate;
	saveIntent();
	if (added.duplicate) {
		// The downloader already had it and ignored the options: adopt it instead of adding a duplicate. Where it is stays
		// as it is; moving it is the owner's call, so the warning names both places. One the strategy marked or saved is not adopted.
		signal?.throwIfAborted();
		const had = await d.call("get", [hash]);
		if (had) assertNotStrategy(app, { path: ourPath(app, d.id, had.folder), marks: had.marks });
		await d.call("addMark", [[hash], MARK]);
		const existing = await d.call("get", [hash]);
		const name = existing?.name ?? fetched.name ?? payload.title;
		intent.name = name;
		intent.adopted = true;
		record(name, true);
		intent.phase = "recorded";
		saveIntent();
		const where = existing && outsideDownloads(app, d, ourPath(app, d.id, existing.folder));
		return { hash, name, adopted: true, started: !!existing && existing.state !== "stopped", files: fetched.files?.length ?? 0, size: existing?.size, skipped_files: 0, warnings: [...warnings, `${d.label} already had this torrent; adopted it.`, ...(where ? [tr(app, "folder.adopted", { where, downloader: d.label })] : [])] };
	}
	// Check where the downloader put it before anything downloads: one that ignores the folder would fill another disk (#24).
	if (folder) {
		const placed = await d.call("get", [hash]);
		if (!placed) throw new ReelixError("outcome_unknown", `${d.label} accepted the transfer, but it is gone.`);
		const misplaced = outsideDownloads(app, d, ourPath(app, d.id, placed.folder));
		if (misplaced) {
			// Never with its files: a folder that already held them (it is not ours) keeps them.
			const removed = await d.call("remove", [[hash], { deleteFiles: false }]).then(() => true, () => false);
			throw new ReelixError("wrong_folder", tr(app, removed ? "folder.wrongRemoved" : "folder.wrongKept", { downloader: d.label, where: misplaced }));
		}
	}

	let files = fetched.files;
	if (!fetched.torrent) {
		// A paused magnet need not fetch metadata (§7.5): start it, wait for the file list, stop it.
		signal?.throwIfAborted();
		await inTime({ deleteFiles: false });
		await d.call("start", [[hash]]);
		let t: Transfer | undefined;
		const deadline = Date.now() + 120_000;
		try {
			while (Date.now() < deadline) {
				t = await d.call("get", [hash]);
				if (!t || t.hasMetadata) break;
				await sleep(1500, signal);
			}
		} finally {
			await d.call("stop", [[hash]]).catch(() => {});
		}
		if (!t) throw new ReelixError("outcome_unknown", `${d.label} accepted the magnet link, but the transfer is gone.`);
		signal?.throwIfAborted();
		if (t.hasMetadata) files = (await d.call("files", [hash])).map((f) => ({ path: f.path, size: f.size }));
		if (!files?.length) {
			await d.call("remove", [[hash], { deleteFiles: true }]);
			throw new ReelixError("no_metadata", "No peer delivered the magnet's file list within two minutes, so it was removed. The release is probably dead; choose another.");
		}
		if (looksRarPacked(files) && !input.allow_rar) {
			await d.call("remove", [[hash], { deleteFiles: true }]);
			throw new ReelixError("rar_packed", "The magnet's file list shows a RAR-packed release, so it was removed. Choose another release, or pass allow_rar if the owner agreed.");
		}
		const why = await before(files);
		if (why) {
			await d.call("remove", [[hash], { deleteFiles: true }]);
			throw refusal(why, true);
		}
	}
	const skipped = files ? selection(files.length) : [];
	signal?.throwIfAborted();
	// A magnet ran for its file list and may have data; a .torrent added paused has none, and files already in its folder are not its own.
	await inTime({ deleteFiles: !fetched.torrent });
	if (skipped.length) await d.call("setWanted", [hash, skipped, false]);
	intent.phase = "selected";
	saveIntent();
	signal?.throwIfAborted();
	await d.call("start", [[hash]]);
	intent.phase = "started";
	saveIntent();
	const t = await d.call("get", [hash]);
	const name = t?.name ?? fetched.name ?? payload.title;
	intent.name = name;
	record(name, false);
	intent.phase = "recorded";
	saveIntent();
	return { hash, name, adopted: false, started: true, files: files?.length ?? 0, size, skipped_files: skipped.length, warnings };
}

/**
 * Finish an add of a whole film cut off after the downloader took transfer `t` and before Reelix recorded it (a
 * restart), from what the downloader holds. The release's provider is not asked again: it may answer the same
 * reference with another torrent, or not at all. The transfer must be in the download folder and its own file list
 * must pass the checks again; then it is recorded, and one Reelix had added paused is started, but only before
 * `notAfter`. False when it cannot be finished from here; nothing is started or recorded then.
 */
export async function resumeAdd(app: Reelix, d: Downloader, t: Transfer, input: { handle: string; title_id: string; reason: string }, notAfter?: number): Promise<boolean> {
	const hash = t.id;
	const path = ourPath(app, d.id, t.folder);
	assertNotStrategy(app, { hash, path, marks: t.marks });
	if (outsideDownloads(app, d, path) || !t.hasMetadata) return false;
	const files = (await d.call("files", [hash])).map((f) => ({ path: f.path, size: f.size }));
	if (!files.length || looksRarPacked(files)) return false;
	const payload = getHandle(app, input.handle);
	const title = requireTitle(app, input.title_id);
	if (await refusedBefore(app, { handle: input.handle, payload, title, files, skipped: [], episodes: [] })) return false;
	const ours = t.marks.includes(MARK);
	if (ours && t.state === "stopped") {
		if (notAfter !== undefined && Date.now() >= notAfter) return false;
		await d.call("start", [[hash]]);
	} else if (!ours) await d.call("addMark", [[hash], MARK]);
	recordDownload(app, d, hash, { title, name: t.name, episodes: [], payload, reason: input.reason, size: payload.size ?? files.reduce((a, f) => a + f.size, 0), adopted: !ours });
	return true;
}

export function requestIntentHash(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	if (!raw.trimStart().startsWith("{")) return raw;
	const parsed = json<Partial<AddIntent> | undefined>(raw, undefined);
	return typeof parsed?.hash === "string" && parsed.hash ? parsed.hash : undefined;
}

export async function reconcileAdd(app: Reelix, requestId: string): Promise<{ status: "succeeded" | "failed"; output?: unknown } | undefined> {
	const raw = kvGet(app.db, `req:${requestId}`);
	if (!raw) return undefined;
	let intent: AddIntent | undefined;
	let hash: string;
	if (raw.trimStart().startsWith("{")) {
		const parsed = json<Partial<AddIntent> | undefined>(raw, undefined);
		if (!parsed?.hash) return undefined;
		intent = {
			hash: parsed.hash,
			phase: parsed.phase ?? "prepared",
			downloader: parsed.downloader ?? "",
			title_id: parsed.title_id ?? null,
			name: parsed.name ?? parsed.hash,
			episodes: parsed.episodes ?? [],
			handle: parsed.handle ?? null,
			reason: parsed.reason ?? null,
			size: parsed.size ?? null,
			skip_files: parsed.skip_files ?? [],
			only_files: parsed.only_files ?? [],
			adopted: !!parsed.adopted,
		};
		hash = intent.hash;
	} else {
		hash = raw;
	}
	const d = intent?.downloader ? downloaderOf(app, { hash, downloader: intent.downloader }) : downloader(app);
	const t = await d.call("get", [hash]);
	// An add cut off before its placement check: a transfer outside the download folder is not a success (#24).
	if (!t || outsideDownloads(app, d, ourPath(app, d.id, t.folder))) return { status: "failed" };
	if (intent && (!getDownload(app, hash) || intent.phase !== "recorded")) {
		if (!intent.adopted && intent.phase !== "selected" && intent.phase !== "started" && t.hasMetadata && (intent.skip_files.length || intent.only_files.length)) {
			const files = await d.call("files", [hash]);
			const skipped = intent.only_files.length
				? [...Array(files.length).keys()].filter((i) => !intent!.only_files.includes(i))
				: intent.skip_files;
			if (skipped.length) await d.call("setWanted", [hash, skipped, false]);
			intent.phase = "selected";
			kvSet(app.db, `req:${requestId}`, JSON.stringify(intent));
		}
		if (!intent.adopted && t.state === "stopped" && t.marks.includes(MARK)) {
			await d.call("start", [[hash]]);
			intent.phase = "started";
			kvSet(app.db, `req:${requestId}`, JSON.stringify(intent));
		}
		let payload: HandlePayload = { title: t.name || intent.name, parsed: { confident: false } };
		if (intent.handle) {
			try {
				payload = getHandle(app, intent.handle);
			} catch {
				/* handle may be gone; keep minimal payload */
			}
		}
		const title = intent.title_id ? getTitle(app, intent.title_id) : undefined;
		recordDownload(app, d, hash, {
			title,
			name: t.name || intent.name,
			episodes: intent.episodes,
			payload,
			reason: intent.reason ?? undefined,
			size: intent.size ?? t.size ?? undefined,
			adopted: intent.adopted,
		});
		intent.name = t.name || intent.name;
		intent.phase = "recorded";
		kvSet(app.db, `req:${requestId}`, JSON.stringify(intent));
	}
	return { status: "succeeded", output: { hash, name: t.name, reconciled: true } };
}

// ------------------------------------------------------------------ status

export type DownloadView = DownloadRow & { live?: Transfer; title_name?: string };

const ACTIVE_STATES = "state IN ('added','downloading','stalled','needs_agent','complete')";

export async function listDownloads(
	app: Reelix,
	opts: { all?: boolean; active_only?: boolean; hash?: string; title_id?: string; limit?: number; offset?: number } = {},
): Promise<DownloadView[]> {
	const offset = Math.max(0, opts.offset ?? 0);
	let rows: DownloadRow[];
	if (opts.hash) {
		rows = app.db.prepare("SELECT * FROM downloads WHERE hash = ?").all(opts.hash.toLowerCase()) as DownloadRow[];
	} else if (opts.active_only) {
		const limit = Math.min(500, Math.max(1, opts.limit ?? 500));
		rows = (opts.title_id
			? app.db.prepare(`SELECT * FROM downloads WHERE title_id = ? AND ${ACTIVE_STATES} ORDER BY added_at DESC LIMIT ? OFFSET ?`).all(opts.title_id, limit, offset)
			: app.db.prepare(`SELECT * FROM downloads WHERE ${ACTIVE_STATES} ORDER BY added_at DESC LIMIT ? OFFSET ?`).all(limit, offset)) as DownloadRow[];
	} else {
		const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
		const recent = opts.all ? "1" : "(state NOT IN ('removed','gone') OR added_at > datetime('now','-3 days'))";
		const order = `ORDER BY CASE WHEN ${ACTIVE_STATES} THEN 0 ELSE 1 END, added_at DESC LIMIT ? OFFSET ?`;
		rows = (opts.title_id
			? app.db.prepare(`SELECT * FROM downloads WHERE title_id = ? AND ${recent} ${order}`).all(opts.title_id, limit, offset)
			: app.db.prepare(`SELECT * FROM downloads WHERE ${recent} ${order}`).all(limit, offset)) as DownloadRow[];
	}
	let live: Transfer[] = [];
	const d = activeDownloader(app);
	try {
		if (d) live = await d.call("list", [opts.hash ? { ids: [opts.hash.toLowerCase()] } : { mark: MARK }]);
	} catch {
		/* the downloader is unreachable: show what we know */
	}
	const byHash = new Map(live.map((t) => [t.id, t]));
	return rows.map((r) => ({ ...r, title_name: r.title_id ? getTitle(app, r.title_id)?.name : undefined, live: !r.downloader || r.downloader === d?.id ? byHash.get(r.hash) : undefined }));
}

export function downloadLine(d: DownloadView): string {
	const l = d.live;
	const pct = Math.round((l?.progress ?? d.progress) * 100);
	const speed = l?.downSpeed ? ` ${humanBytes(l.downSpeed)}/s` : "";
	const eta = l?.etaSeconds !== undefined && pct < 100 ? ` eta ${Math.round(l.etaSeconds / 60)}m` : "";
	const problem = l?.problem ? ` | ${l.problem.kind === "tracker" ? "tracker says" : "error"}: ${l.problem.message}` : "";
	return `${d.hash.slice(0, 10)} | ${d.state}${l ? ` (${l.state})` : ""} | ${pct}%${speed}${eta} | ${d.title_name ?? d.title_id ?? "?"} | ${d.name}${d.note ? ` | ${d.note}` : ""}${problem}`;
}

// ------------------------------------------------------------------ watcher tick (ordinary code, no model)

export type WatchEvent =
	| { kind: "completed"; hash: string }
	| { kind: "removed_outside"; hash: string; filed: boolean }
	| { kind: "stalled"; hash: string; hours: number }
	| { kind: "unreachable"; error: string };

/** What the watcher knows between ticks, for one downloader. */
export type WatchState = { provider?: string; cursor?: string; known: Map<string, Transfer> };

/**
 * One look at the active downloader (§5.3, docs/plugins.md §7.5): its change feed when it has one, else
 * a list of Reelix's own transfers. Updates the downloads table and returns what happened; the server
 * decides what to do about it (file, notify, start a job).
 */
export async function watchTick(app: Reelix, state: WatchState): Promise<WatchEvent[]> {
	const d = downloader(app);
	if (state.provider !== d.id) {
		state.provider = d.id;
		state.cursor = undefined;
		state.known.clear();
	}
	const ours = app.db.prepare("SELECT * FROM downloads WHERE state IN ('downloading','added','stalled','complete') AND (downloader IS NULL OR downloader = ?)").all(d.id) as DownloadRow[];
	/** Transfers proven gone: only a full answer, `removed`, or an id missing from a successful list proves it. */
	const gone = new Set<string>();
	if (d.has("changes")) {
		const c = await d.call("changes", [state.cursor]);
		state.cursor = c.cursor;
		if (c.full) {
			state.known.clear();
			for (const r of ours) if (!c.changed.some((t) => t.id === r.hash)) gone.add(r.hash);
		}
		for (const t of c.changed) state.known.set(t.id, t);
		for (const h of c.removed) {
			state.known.delete(h);
			gone.add(h);
		}
	} else {
		const ids = ours.map((r) => r.hash);
		const found = ids.length ? await d.call("list", [{ ids }]) : [];
		state.known.clear();
		for (const t of found) state.known.set(t.id, t);
		for (const h of ids) if (!state.known.has(h)) gone.add(h);
	}
	const events: WatchEvent[] = [];
	const stalledAfterMs = app.config.limits.stalled_after_h * 3600_000;
	const setStateIf = app.db.prepare("UPDATE downloads SET state = ?, note = COALESCE(?, note) WHERE hash = ? AND state = ?");
	const progressIf = app.db.prepare(
		"UPDATE downloads SET progress = ?, last_progress_at = ?, state = CASE WHEN state = 'stalled' THEN 'downloading' ELSE state END WHERE hash = ? AND state = ?",
	);
	const completeIf = app.db.prepare(
		"UPDATE downloads SET state = 'complete', progress = 1, content_path = ?, save_path = ?, completed_at = ? WHERE hash = ? AND state = ?",
	);
	const resetGrabbed = app.db.prepare(
		"UPDATE follow_episodes SET state = 'wanted', download_hash = NULL, next_check_at = ? WHERE state = 'grabbed' AND download_hash = ?",
	);
	for (const r of ours) {
		const t = state.known.get(r.hash);
		let expectedState = r.state;
		if (!t) {
			if (gone.has(r.hash)) {
				const res = setStateIf.run("gone", `removed from ${d.label} outside Reelix`, r.hash, expectedState);
				if (Number(res.changes) === 1) {
					const reset = resetGrabbed.run(nowIso(), r.hash);
					if (Number(reset.changes) > 0) app.emit({ type: "follows" });
					app.emit({ type: "download", hash: r.hash, state: "gone" });
					events.push({ kind: "removed_outside", hash: r.hash, filed: !!r.filed_at });
				}
			}
			continue;
		}
		let effectiveState = r.state;
		let progressed = false;
		if (t.progress > r.progress + 0.0001) {
			const res = progressIf.run(t.progress, nowIso(), r.hash, expectedState);
			if (Number(res.changes) !== 1) continue;
			progressed = true;
			if (r.state === "stalled") {
				effectiveState = "downloading";
				expectedState = "downloading";
			}
			app.emit({ type: "download", hash: r.hash, state: effectiveState, progress: t.progress });
		}
		if (effectiveState !== "complete" && t.done) {
			const contentPath = t.contentPath ? ourPath(app, d.id, t.contentPath) : null;
			const savePath = t.folder ? ourPath(app, d.id, t.folder) : null;
			const res = completeIf.run(contentPath, savePath, nowIso(), r.hash, expectedState);
			if (Number(res.changes) === 1) {
				app.emit({ type: "download", hash: r.hash, state: "complete", progress: 1 });
				events.push({ kind: "completed", hash: r.hash });
			}
			continue;
		}
		if (!progressed && effectiveState === "downloading" && !t.done && t.state !== "stopped") {
			const last = Date.parse(r.last_progress_at ?? r.added_at);
			if (Date.now() - last > stalledAfterMs) {
				const res = setStateIf.run("stalled", `no progress for ${app.config.limits.stalled_after_h}h`, r.hash, expectedState);
				if (Number(res.changes) === 1) {
					app.emit({ type: "download", hash: r.hash, state: "stalled" });
					events.push({ kind: "stalled", hash: r.hash, hours: Math.round((Date.now() - last) / 3600_000) });
				}
			}
		}
	}
	return events;
}

export function unfiledCompleteDownloads(app: Reelix): string[] {
	const rows = app.db
		.prepare(
			`SELECT d.hash FROM downloads d
			 WHERE d.state = 'complete'
			   AND NOT EXISTS (
			     SELECT 1 FROM job_runs j
			     WHERE j.kind = 'file_download'
			       AND j.state IN ('queued','running','parked')
			       AND json_extract(j.payload_json, '$.dedupe') = 'file:' || d.hash
			   )`,
		)
		.all() as { hash: string }[];
	return rows.map((r) => r.hash);
}

// ------------------------------------------------------------------ filing a finished download

export type FileOutcome = { hash: string; filed: boolean; plan: Plan; results?: ApplyItemResult[]; problems: string[] };

/** Read where the files are now (not at add time: the downloader may have moved them). */
export async function currentContentPath(app: Reelix, row: DownloadRow): Promise<string | undefined> {
	const d = downloaderOf(app, row);
	const t = await d.call("get", [row.hash]);
	if (!t?.done || !t.contentPath) return undefined;
	return ourPath(app, d.id, t.contentPath);
}

/**
 * Build a filing plan for a download without mutating the database or filesystem.
 */
export async function planDownload(
	app: Reelix,
	hash: string,
	opts: { version?: string; seasonHint?: number } = {},
): Promise<{ hash: string; title?: Title; contentPath?: string; plan: Plan; problems: string[] }> {
	const d = getDownload(app, hash);
	if (!d) throw new ReelixError("unknown_download", `Reelix does not track download ${hash}.`);
	if (!d.title_id) return { hash, plan: { items: [] }, problems: ["The download has no title recorded; identify it first."] };
	const title = requireTitle(app, d.title_id);
	const contentPath = (await currentContentPath(app, d).catch(() => undefined)) ?? d.content_path ?? undefined;
	if (!contentPath) return { hash, title, plan: { items: [] }, problems: ["The downloader does not report where the files are."] };
	// Files outside the download folder are never filed (§5.4): say so once, with both places, before planning (#24).
	const active = activeDownloader(app);
	const outside = outsideDownloads(app, active && (!d.downloader || d.downloader === active.id) ? active : undefined, contentPath);
	if (outside) return { hash, title, contentPath, plan: { items: [] }, problems: [tr(app, "folder.filing", { where: outside })] };
	const wanted = json<{ season: number; episode: number }[]>(d.episodes_json, []);
	const release = json<HandlePayload>(d.release_json, { title: d.name, parsed: { confident: false } });
	const { plan, problems } = await plannedByReelix(app, title, contentPath, {
		wanted,
		hash,
		seasonHint: opts.seasonHint ?? release.parsed?.season ?? wanted[0]?.season,
		version: opts.version ?? (title.kind === "movie" ? release.parsed?.resolution : undefined),
		resolveAbsolute: title.media_class === "anime" ? (n, hint) => resolveAbsolute(app, title, n, hint) : undefined,
	});

	// Cheap content check: running time against TMDB's.
	for (const item of plan.items.filter((i) => i.kind === "video")) {
		try {
			const p = await probe(item.source);
			const fit = runtimeFits(p.durationS, title.runtime_min, title.kind);
			if (!fit.ok) problems.push(`Content check failed for ${basename(item.source)}: ${fit.why}`);
		} catch {
			/* no ffprobe: skip the check */
		}
	}
	return { hash, title, contentPath, plan, problems };
}

/**
 * File a completed download by code when it is routine; otherwise mark it for the agent (§5.4).
 */
export async function fileDownload(app: Reelix, hash: string, opts: { apply?: boolean } = {}): Promise<FileOutcome> {
	const planned = await planDownload(app, hash);
	if (opts.apply === false) return { hash, filed: false, plan: planned.plan, problems: planned.problems };
	const d = getDownload(app, hash);
	if (!d || d.state === "removed" || d.state === "filed") {
		return { hash, filed: d?.state === "filed", plan: { items: [] }, problems: d ? [] : ["Download not found."] };
	}
	if (planned.contentPath && planned.contentPath !== d.content_path) {
		app.db.prepare("UPDATE downloads SET content_path = ? WHERE hash = ? AND state NOT IN ('removed','filed')").run(planned.contentPath, d.hash);
	}
	if (!planned.title || !planned.contentPath) {
		return { hash, filed: false, plan: planned.plan, problems: planned.problems };
	}
	if (planned.problems.length) {
		setDownloadState(app, d.hash, "needs_agent", planned.problems.join("; "));
		return { hash, filed: false, plan: planned.plan, problems: planned.problems };
	}
	const results = applyPlan(app, planned.plan);
	const bad = results.filter((r) => r.status === "failed" || r.status === "conflict");
	if (bad.length) {
		// One line per distinct reason: twelve files refused for the same reason are one problem.
		const problems = [...new Set(bad.map((b) => b.error ?? b.status))];
		setDownloadState(app, d.hash, "needs_agent", problems.join("; "));
		return { hash, filed: false, plan: planned.plan, results, problems };
	}
	await markFiled(app, d.hash, planned.title.id, planned.plan, "download");
	return { hash, filed: true, plan: planned.plan, results, problems: [] };
}

export async function markFiled(app: Reelix, hash: string, titleId: string | undefined, plan: Plan, via: "download" | "adopt"): Promise<void> {
	app.db.prepare("UPDATE downloads SET state = 'filed', filed_at = ?, note = NULL WHERE hash = ?").run(nowIso(), hash);
	app.emit({ type: "download", hash, state: "filed" });
	try {
		await downloaderOf(app, getDownload(app, hash)).call("addMark", [[hash], MARK_FILED]);
	} catch {
		/* the mark is a convenience */
	}
	const folder = titleFolderOf(plan);
	if (titleId && folder) app.db.prepare("UPDATE titles SET library_folder = ? WHERE id = ?").run(folder, titleId);
	// Follow calendars change as soon as a download has filed its episodes.
	const updateFollow = app.db.prepare("UPDATE follow_episodes SET state = 'filed' WHERE season = ? AND episode = ? AND state != 'filed' AND follow_id IN (SELECT id FROM follows WHERE title_id = ?)");
	let followsChanged = false;
	if (titleId) {
		for (const e of plan.items.flatMap((i) => i.episodes ?? [])) {
			if (updateFollow.run(e.season, e.episode, titleId).changes) followsChanged = true;
		}
	}
	if (followsChanged) app.emit({ type: "follows" });
	await tellMediaServer(app, plan.items.map((i) => i.dest)).catch(() => {});
	app.pluginEvents.emit("download.filed", { hash, titleId, paths: plan.items.map((i) => i.dest), via });
}
