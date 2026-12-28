import { Type } from "typebox";
import { getPath, KNOWN_SECRETS, parseLooseValue, configChange, describeConfig, redactBrowserSetting } from "../config.ts";
import { consumeApproval, hasApproval } from "../approvals.ts";
import { requireCull } from "../curator.ts";
import { checksToText, doctor, folderChecks, folderChecksToText, pluginChecks } from "../doctor.ts";
import { DOWNLOADER, MARK, downloaderOf, ourPath } from "../downloader.ts";
import { addDownload, downloadLine, fileDownload, getDownload, listDownloads, markFiled, planDownload, reconcileAdd, setDownloadState } from "../downloads.ts";
import { MEDIA_SERVER, activeMediaServer, chooseWatchUsers, tellMediaServer } from "../media-server.ts";
import { type EnrichResult, enrichTitle } from "../metadata.ts";
import { type Survey, decidedText, folderLabel, foldersOf, libraryFolderFor, setLibraryChoice, surveyLibraryFolders, whenText } from "../library-folders.ts";
import { mediaClassOf } from "../naming.ts";
import { haveInLibrary, libraryOverview, listRemoved, mediaFolders, removeFromLibrary, restoreRemoved, titleFiles } from "../library.ts";
import { libraryRemovalApproval, libraryRemovalPreview } from "../library-removal-approval.ts";
import { libraryStorage } from "../library-storage.ts";
import { applyPlan, checkWrittenItems, plannedByReelix, planToText, recordTitleFolder, titleFolderOf, type Plan } from "../organiser.ts";
import { grabFrame, probe, probeToText } from "../probe.ts";
import { tr } from "../i18n.ts";
import { defineOperation } from "../registry.ts";
import { describeFiles, fetchRelease, getHandle, searchReleases, searchToText } from "../releases.ts";
import { addTitleNote, createLocalTitle, fetchTitle, findTitle, linkBangumi, linkDouban, requireTitle, titleSummary, type Title } from "../titles.ts";
import { PLAYER, libraryPlayLinks, playOnPlayer, playTarget, playTargetText } from "../playback.ts";
import type { SeamId } from "@reelix/plugin";

const SUBTITLE_SOURCE = "reelix:subtitle.source@1";
import { type SeasonInfo, seasonText, titleSeason } from "../seasons.ts";
import { trendingTitles } from "../trends.ts";
import { attemptOfJob } from "../film-night.ts";
import { assertNotStrategy, heldHash, heldRefusal } from "../strategy.ts";
import { ReelixError, errorMessage, humanBytes } from "../util.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const Episode = Type.Object({ season: Type.Integer({ minimum: 0 }), episode: Type.Integer({ minimum: 0 }) });

// ------------------------------------------------------------------ config & secrets

defineOperation({
	name: "config.show",
	summary: "Show current settings (never secrets)",
	effect: "read",
	input: Type.Object({ path: Type.Optional(Type.String({ description: "dotted path, e.g. limits" })) }),
	positional: ["path"],
	async run(ctx, i) {
		return i.path ? { path: i.path, value: redactBrowserSetting(i.path, getPath(ctx.app.config, i.path)) } : { summary: describeConfig(ctx.app), config: redactBrowserSetting(undefined, ctx.app.config), warning: ctx.app.configWarning };
	},
	toText: (o: any) => (o.summary ? o.summary + (o.warning ? `\nWARNING: ${o.warning}` : "") : `${o.path} = ${JSON.stringify(o.value, null, 1)}`),
});

defineOperation({
	name: "config.set",
	summary: "Change a setting in config.yaml (validated, recorded)",
	effect: "admin",
	agentMay: true,
	recordInput: (i: { path: string; value: unknown }) => ({ ...i, value: redactBrowserSetting(i.path, typeof i.value === "string" && i.path === "browser" ? parseLooseValue(i.value) : i.value) }),
	input: Type.Object({ path: Type.String({ description: "dotted path, e.g. library.movies" }), value: Type.Unknown({ description: "the new value (any JSON); a string is parsed as JSON if it can be; empty string unsets" }) }),
	positional: ["path", "value"],
	async run(ctx, i) {
		const { value, needsOwner } = configChange(ctx.app, i);
		if (needsOwner && !ctx.actor.startsWith("owner:") && !consumeApproval(ctx.app, "config.set", i, ctx.actor)) {
			throw new ReelixError("owner_only", `"${i.path}" is the owner's to change: it decides where Reelix connects, or it is one of your own limits. Use the reelix tool with command=config.set (not the shell): Reelix then asks the owner to confirm. The owner can also change it in Settings.`);
		}
		const before = getPath(ctx.app.config, i.path);
		ctx.app.setConfig(i.path, value);
		return { path: i.path, before: redactBrowserSetting(i.path, before), after: redactBrowserSetting(i.path, getPath(ctx.app.config, i.path)) };
	},
	toText: (o: any) => `${o.path}: ${JSON.stringify(o.before)} → ${JSON.stringify(o.after)}`,
});

defineOperation({
	name: "secret.set",
	summary: "Store a password or API key in secrets.yaml (owner only; the value never enters chat)",
	effect: "admin",
	input: Type.Object({ key: Type.String(), value: Type.String() }),
	positional: ["key"],
	recordInput: (i) => ({ key: i.key, value: "[secret]" }),
	async run(ctx, i) {
		ctx.app.setSecret(i.key, i.value);
		return { key: i.key, set: !!i.value };
	},
	toText: (o: any) => `${o.key} ${o.set ? "stored" : "removed"}.`,
});

defineOperation({
	name: "secret.list",
	summary: "Which secrets are set (names only)",
	effect: "read",
	input: Type.Object({}),
	async run(ctx) {
		// A plugin's secrets are named by the plugin; their labels come from its strings.
		const declared = ctx.app.plugins?.list().flatMap((p) => p.secrets) ?? [];
		const names = new Set([...Object.keys(KNOWN_SECRETS), ...declared, ...Object.keys(ctx.app.secrets)]);
		// A secret a plugin makes itself is listed as such: nobody is asked for it (docs/settings.md, "Credentials").
		const managed = new Set(ctx.app.plugins?.list().flatMap((p) => p.managedSecrets) ?? []);
		return [...names].sort().map((k) => ({ key: k, what: KNOWN_SECRETS[k] ?? ctx.app.plugins?.secretLabel(k) ?? "", set: !!ctx.app.secrets[k], ...(managed.has(k) ? { managed: true } : {}) }));
	},
	toText: (o: any[]) => o.map((s) => `${s.set ? "set    " : "missing"} ${s.key}${s.what ? ` — ${s.what}` : ""}${s.managed ? " (made by its plugin; not asked for)" : ""}`).join("\n"),
});

defineOperation({
	name: "doctor",
	summary: "Check connections, paths, hard links, permissions, space, indexers",
	effect: "read",
	input: Type.Object({ quick: Type.Optional(Type.Boolean()) }),
	async run(ctx, i) {
		return doctor(ctx.app, { quick: i.quick });
	},
	toText: checksToText,
});

defineOperation({
	name: "plugin.check",
	summary: "Run one plugin's own Doctor checks in full (Test connection)",
	description: "qBittorrent's check also sends one login after a refused one.",
	effect: "read",
	input: Type.Object({ plugin: Type.String({ description: "the plugin id" }) }),
	positional: ["plugin"],
	async run(ctx, i) {
		return pluginChecks(ctx.app, i.plugin);
	},
	toText: checksToText,
});

defineOperation({
	name: "media.folder_checks",
	summary: "For the downloads folder and each library folder: exists, writable, hard link from the downloads, seen by the media server",
	effect: "read",
	input: Type.Object({ path: Type.Optional(Type.String({ description: "only this folder (one not in the settings must be inside media_root)" })) }),
	positional: ["path"],
	async run(ctx, i) {
		return folderChecks(ctx.app, i.path);
	},
	toText: folderChecksToText,
});

// ------------------------------------------------------------------ titles

defineOperation({
	name: "title.find",
	summary: "Resolve a name, link (TMDB/IMDb/Douban/Bangumi), magnet or release name to a title",
	description: "IDs settle it; an exact name+year match is accepted; otherwise candidates are returned to weigh. Pass id=movie:123 to pick one.",
	effect: "read",
	tool: "title_find",
	input: Type.Object({
		query: Type.Optional(Type.String({ description: "name, link, ID, magnet or release name" })),
		id: Type.Optional(Type.String({ description: "pick a candidate: movie:123 or tv:456" })),
		kind: Type.Optional(Type.Union([Type.Literal("movie"), Type.Literal("tv")])),
		year: Type.Optional(Type.Integer()),
	}),
	positional: ["query"],
	async run(ctx, i) {
		if (i.id) {
			const m = /^(movie|tv)[:/](\d+)$/.exec(i.id.trim());
			if (!m) return { resolved: requireTitle(ctx.app, i.id), how: "known title", candidates: [] };
			return { input: i.id, resolved: await fetchTitle(ctx.app, m[1] as "movie" | "tv", Number(m[2]), ctx.signal), how: "chosen ID", candidates: [] };
		}
		if (!i.query) throw new ReelixError("invalid_input", "Give a query or an id.");
		return findTitle(ctx.app, i.query, { kind: i.kind, year: i.year, signal: ctx.signal });
	},
	toText(o: any) {
		if (o.resolved) {
			const t = o.resolved as Title;
			return `Resolved (${o.how}): ${titleSummary(t)}${o.note ? `\n${o.note}` : ""}`;
		}
		const c = (o.candidates ?? []).map((x: any) => `${x.id} | ${x.name}${x.original_name && x.original_name !== x.name ? ` / ${x.original_name}` : ""} | ${x.year ?? "?"} | ${x.overview ?? ""}`);
		return `${o.parsed ? `Parsed: ${JSON.stringify(o.parsed)}\n` : ""}${c.length ? `Candidates:\n${c.join("\n")}` : "No candidates."}${o.note ? `\n${o.note}` : ""}`;
	},
	titleOf: (_i, o: any) => o?.resolved?.id,
});

defineOperation({
	name: "title.trending",
	summary: "What is trending on TMDB today or this week (films, shows or both), marking titles already in the library",
	effect: "read",
	tool: "title_trending",
	input: Type.Object({
		kind: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("movie"), Type.Literal("tv")])),
		window: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("week")], { description: "default week" })),
	}),
	async run(ctx, i) {
		return { items: await trendingTitles(ctx.app, i.kind ?? "all", i.window ?? "week") };
	},
	toText: (o: any) => o.items.map((x: any) => `${x.id} | ${x.name} | ${x.year ?? "?"}${x.rating ? ` | ${x.rating.toFixed(1)}` : ""}${x.in_library ? " | in library" : ""}`).join("\n") || "Nothing trending.",
});

defineOperation({
	name: "title.play",
	summary: "Links that open a library title in the owner's player (Infuse, Swiftfin, Jellyfin): the next episode to watch unless a season or episode is given",
	description: "When the owner says they want to watch something that is in the library, put it in front of them with the show tool, kind=play. Nothing starts on its own: the owner taps.",
	effect: "read",
	tool: "title_play",
	input: Type.Object({ id: Type.String(), season: Type.Optional(Type.Integer({ minimum: 0 })), episode: Type.Optional(Type.Integer({ minimum: 0 })) }),
	positional: ["id"],
	run: (ctx, i) => playTarget(ctx.app, i.id, { season: i.season, episode: i.episode }),
	toText: (o: any) => playTargetText(o),
});

defineOperation({
	name: "title.play_on",
	summary: "Start playback directly in a configured desktop CLI player (such as NetEase Popcorn)",
	description: "Only when the owner explicitly asks to start playing right now on their desktop player. Otherwise use show with kind=play.",
	effect: "write",
	tool: "title_play_on",
	input: Type.Object({ id: Type.String(), app: Type.Optional(Type.String()), season: Type.Optional(Type.Integer({ minimum: 0 })), episode: Type.Optional(Type.Integer({ minimum: 0 })) }),
	positional: ["id"],
	run: (ctx, i) => playOnPlayer(ctx.app, i.id, { app: i.app, season: i.season, episode: i.episode }),
	toText: (o: { name: string; label: string; season?: number; episode?: number; message?: string }) => {
		const ep = o.episode !== undefined && o.season !== undefined ? ` S${String(o.season).padStart(2, "0")}E${String(o.episode).padStart(2, "0")}` : "";
		return `Started playing ${o.name}${ep} in ${o.label}.${o.message ? ` ${o.message}` : ""}`;
	},
	titleOf: (i) => i.id,
});

defineOperation({
	name: "library.play_links",
	summary: "Player links for every title in the library",
	effect: "read",
	input: Type.Object({}),
	run: (ctx) => libraryPlayLinks(ctx.app),
	toText: (o: any) => `${Object.keys(o.targets).length} titles`,
});

defineOperation({
	name: "title.show",
	summary: "A known title: identity, notes, library files, downloads",
	effect: "read",
	input: Type.Object({ id: Type.String() }),
	positional: ["id"],
	async run(ctx, i) {
		const t = requireTitle(ctx.app, i.id);
		const files = titleFiles(ctx.app, t.id);
		const downloads = ctx.app.db.prepare("SELECT hash, name, state, progress, reason, added_at FROM downloads WHERE title_id = ? ORDER BY added_at DESC").all(t.id);
		const follows = ctx.app.db.prepare("SELECT * FROM follows WHERE title_id = ?").all(t.id);
		const folders = foldersOf(ctx.app, mediaClassOf(t));
		const decided = folders.length ? libraryFolderFor(ctx.app, t) : undefined;
		const library = { folders: folders.map((f) => ({ path: f.path, name: folderLabel(f), default: !!f.default })), choice: t.library_choice, decided: decided && "folder" in decided ? { path: decided.folder.path, how: decided.how, rule: decided.rule, text: decidedText(decided) } : null };
		return { title: t, have: haveInLibrary(ctx.app, t), files, downloads, follows, library };
	},
	toText(o: any) {
		const f = o.files.map((x: any) => `  ${x.kind}${x.exists ? "" : " (MISSING)"}: ${x.dest}`).join("\n");
		const d = o.downloads.map((x: any) => `  ${x.hash.slice(0, 10)} ${x.state} ${Math.round(x.progress * 100)}% ${x.name}${x.reason ? ` — why: ${x.reason}` : ""}`).join("\n");
		return `${titleSummary(o.title)}\nlibrary folder: ${o.have.folder ?? "none"}\nfiles:\n${f || "  none"}\ndownloads:\n${d || "  none"}${o.follows.length ? `\nfollows: ${o.follows.map((x: any) => `${x.id}: "${x.instruction}"`).join("; ")}` : ""}`;
	},
	titleOf: (i) => i.id,
});

defineOperation({
	name: "title.season",
	summary: "One season of a show from TMDB: its name, poster and each episode's name, air date, runtime, synopsis and still",
	effect: "read",
	input: Type.Object({ id: Type.String(), season: Type.Integer({ minimum: 0 }) }),
	positional: ["id", "season"],
	async run(ctx, i) {
		return titleSeason(ctx.app, requireTitle(ctx.app, i.id), i.season, { signal: ctx.signal });
	},
	toText: (o: SeasonInfo) => seasonText(o),
	titleOf: (i) => i.id,
});

defineOperation({
	name: "title.note",
	summary: "Add a lasting correction or note to one title (e.g. 'episode 13 is S2E1')",
	effect: "write",
	input: Type.Object({ id: Type.String(), note: Type.String() }),
	positional: ["id", "note"],
	async run(ctx, i) {
		return addTitleNote(ctx.app, i.id, i.note);
	},
	toText: (t: any) => `Noted on ${t.id}:\n${t.notes}`,
	titleOf: (i) => i.id,
});

defineOperation({
	name: "title.set",
	summary: "Correct a title's media class (movie/show/anime), folder name, or linked Douban/Bangumi IDs",
	effect: "write",
	input: Type.Object({
		id: Type.String(),
		media_class: Type.Optional(Type.Union([Type.Literal("movie"), Type.Literal("show"), Type.Literal("anime")])),
		folder_name: Type.Optional(Type.String()),
		douban_id: Type.Optional(Type.String()),
		bangumi_id: Type.Optional(Type.Integer()),
	}),
	positional: ["id"],
	async run(ctx, i) {
		const t = requireTitle(ctx.app, i.id);
		if (i.media_class) ctx.app.db.prepare("UPDATE titles SET media_class = ? WHERE id = ?").run(i.media_class, t.id);
		if (i.folder_name) ctx.app.db.prepare("UPDATE titles SET folder_name = ? WHERE id = ?").run(i.folder_name, t.id);
		if (i.douban_id) linkDouban(ctx.app, t.id, i.douban_id);
		if (i.bangumi_id) linkBangumi(ctx.app, t.id, i.bangumi_id);
		return requireTitle(ctx.app, t.id);
	},
	toText: (t: any) => titleSummary(t),
	titleOf: (i) => i.id,
});

defineOperation({
	name: "title.library_folder.set",
	summary: "Choose the library folder a title goes to, before it is filed (when its media type has several folders)",
	description: "folder: a folder's path or name from Settings → Folders; empty clears the choice. A title already in the library stays where it is.",
	effect: "write",
	input: Type.Object({ id: Type.String(), folder: Type.String() }),
	positional: ["id", "folder"],
	async run(ctx, i) {
		return setLibraryChoice(ctx.app, requireTitle(ctx.app, i.id), i.folder);
	},
	toText: (o: any) => (o.folder ? `${o.title} goes to ${o.folder}` : `${o.title}: choice cleared`),
	titleOf: (i) => i.id,
});

defineOperation({
	name: "title.enrich",
	summary: "Ask the metadata sources (such as Douban) for a title's ratings and record them; TMDB stays the title's identity",
	effect: "write",
	input: Type.Object({ id: Type.String(), sources: Type.Optional(Type.Array(Type.String(), { description: "only these sources (provider ids)" })) }),
	positional: ["id"],
	run: (ctx, i) => enrichTitle(ctx.app, i.id, i.sources),
	toText: (o: EnrichResult) => `${o.title}\n${o.results.map((r) => `${r.label}: ${r.rating ? `${r.rating.value}/${r.rating.scale}` : r.note}`).join("\n") || "No metadata source is running."}`,
	titleOf: (i) => i.id,
});

defineOperation({
	name: "title.local",
	summary: "Create a local-only title for something not on TMDB (no ID tag in its folder)",
	effect: "write",
	input: Type.Object({ name: Type.String(), kind: Type.Union([Type.Literal("movie"), Type.Literal("tv")]), year: Type.Optional(Type.Integer()), media_class: Type.Optional(Type.String()), folder_name: Type.Optional(Type.String()) }),
	positional: ["name"],
	async run(ctx, i) {
		return createLocalTitle(ctx.app, i);
	},
	toText: (t: any) => `Created ${titleSummary(t)}`,
});

// ------------------------------------------------------------------ releases

defineOperation({
	name: "release.search",
	summary: "Search the indexers for a title; a compact paged list with handles",
	description: "Each indexer is queried separately; errors are reported per indexer. If nothing is found, check indexer health before saying it is unavailable.",
	effect: "read",
	tool: "release_search",
	input: Type.Object({
		title_id: Type.Optional(Type.String({ description: "movie:123 / tv:456 from title_find" })),
		query: Type.Optional(Type.String({ description: "free-text query instead of (or overriding) the title's names" })),
		season: Type.Optional(Type.Integer()),
		episode: Type.Optional(Type.Integer()),
		sort: Type.Optional(Type.Union([Type.Literal("seeders"), Type.Literal("size"), Type.Literal("date")])),
		limit: Type.Optional(Type.Integer({ default: 15, maximum: 50 })),
		offset: Type.Optional(Type.Integer({ default: 0 })),
	}),
	positional: ["title_id"],
	async run(ctx, i) {
		const title = i.title_id ? requireTitle(ctx.app, i.title_id) : undefined;
		const r = await searchReleases(ctx.app, { title, query: i.query, season: i.season, episode: i.episode, sort: i.sort, limit: i.limit, offset: i.offset });
		const cap = i.limit ?? 30;
		const hidden = r.hidden.slice(0, cap);
		return { ...r, hidden, all: [...r.releases, ...hidden] };
	},
	toText: searchToText,
});

defineOperation({
	name: "release.files",
	summary: "The real file list of a release (packs, RAR, disc images) before committing",
	description: "For a .torrent it is immediate. For a magnet-only release the list is only known after adding (download_add checks it).",
	effect: "read",
	tool: "release_files",
	input: Type.Object({ handle: Type.String() }),
	positional: ["handle"],
	async run(ctx, i) {
		const h = getHandle(ctx.app, i.handle);
		const f = await fetchRelease(ctx.app, h);
		return { handle: i.handle, name: f.name ?? h.title, hash: f.hash, private: f.private, files: f.files, magnetOnly: !f.files };
	},
	toText: (o: any) => (o.magnetOnly ? `${o.handle}: magnet link only; the file list becomes available after adding (download_add checks it before starting).` : `${o.handle}: ${o.name}${o.private ? " (private tracker)" : ""}\n${describeFiles(o.files)}`),
});

// ------------------------------------------------------------------ downloads

defineOperation({
	name: "download.add",
	summary: "Add a chosen release to the downloader for a known title, recording why",
	description: "Fetches the .torrent itself (hash and file list known at once); a magnet is added stopped and checked first. Adopts an existing identical torrent. Use skip_files/only_files (indexes from release_files) for partial packs.",
	effect: "write",
	tool: "download_add",
	input: Type.Object({
		handle: Type.Optional(Type.String({ description: "release handle from release_search" })),
		magnet: Type.Optional(Type.String()),
		title_id: Type.Optional(Type.String()),
		episodes: Type.Optional(Type.Array(Episode, { description: "episodes wanted from this release; omit for a film or a whole pack" })),
		reason: Type.Optional(Type.String({ description: "one sentence: why this release" })),
		skip_files: Type.Optional(Type.Array(Type.Integer())),
		only_files: Type.Optional(Type.Array(Type.Integer())),
		allow_rar: Type.Optional(Type.Boolean()),
		allow_hidden: Type.Optional(Type.Boolean({ description: "take a release a plugin hid; only when the owner said so: Reelix asks them to confirm" })),
	}),
	positional: ["handle"],
	async run(ctx, i) {
		// A film night's job adds its film only through film_night.fetch, which checks the plan first (docs/film-night.md §6.1).
		if (attemptOfJob(ctx.app, ctx.actor)) throw new ReelixError("refused", "This job fetches a film night's film: add it with film_night_fetch, not download_add.");
		return addDownload(ctx.app, i, ctx);
	},
	reconcile: (ctx) => reconcileAdd(ctx.app, ctx.requestId),
	toText: (o: any) => `${o.adopted ? "Adopted existing" : "Added and started"}: ${o.name} (${o.hash.slice(0, 10)}), ${o.files} files${o.size ? `, ${humanBytes(o.size)}` : ""}${o.skipped_files ? `, ${o.skipped_files} files skipped` : ""}. Added is not downloaded: check download_status later.${o.warnings?.length ? `\nNote: ${o.warnings.join(" ")}` : ""}`,
	titleOf: (i) => i.title_id,
});

defineOperation({
	name: "download.status",
	summary: "Progress and state of Reelix's downloads: one by hash, one title's, or every title's",
	description: "When the owner asks about one title (an \"Ask about this\" names it, e.g. [tv:213375]), pass its title_id so only its downloads are listed. In a conversation about one title that is the default; pass all_titles=true when the owner asks about downloads in general.",
	effect: "read",
	tool: "download_status",
	input: Type.Object({
		hash: Type.Optional(Type.String()),
		title_id: Type.Optional(Type.String({ description: "only this title's downloads" })),
		all_titles: Type.Optional(Type.Boolean({ description: "every title's downloads, also in a conversation about one title" })),
		all: Type.Optional(Type.Boolean({ description: "include removed and gone downloads older than three days" })),
		active_only: Type.Optional(Type.Boolean({ description: "only active (non-terminal) downloads" })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
	}),
	positional: ["hash"],
	async run(ctx, i) {
		let hash = i.hash;
		if (hash && hash.length < 40) hash = (ctx.app.db.prepare("SELECT hash FROM downloads WHERE hash LIKE ?").get(hash.toLowerCase() + "%") as { hash: string } | undefined)?.hash ?? hash;
		return listDownloads(ctx.app, { hash, all: i.all, active_only: i.active_only, limit: i.limit, offset: i.offset, title_id: hash || i.all_titles ? undefined : i.title_id?.trim() || undefined });
	},
	toText: (o: any[]) => (o.length ? `hash | state | progress | title | name\n${o.map(downloadLine).join("\n")}` : "No downloads."),
});

/**
 * A download's hash from the hash or its start: at least 6 hex characters (so nothing in it is a LIKE wildcard), matching one
 * download. A torrent the tracker strategy holds is refused here, for every operation that takes a hash (docs/tracker-strategy.md §3).
 */
function resolveHash(ctx: { app: import("../app.ts").Reelix }, h: string): string {
	const given = h.toLowerCase();
	if (!/^[0-9a-f]{6,64}$/.test(given)) throw new ReelixError("invalid_input", `"${h}" is not a hash: give at least its first 6 characters (0-9, a-f).`);
	if (heldHash(ctx.app, given)) throw heldRefusal(ctx.app);
	const rows = ctx.app.db.prepare("SELECT hash FROM downloads WHERE hash LIKE ? LIMIT 2").all(`${given}%`) as { hash: string }[];
	if (rows.length > 1) throw new ReelixError("invalid_input", `More than one download starts with "${h}": give more of the hash.`);
	return rows[0]?.hash ?? given;
}

/**
 * The downloader of a download and the transfer as it shows it now. The record of the strategy is not the only fence: a
 * transfer with the strategy's mark, or in its folder, is refused too, so one whose record was lost is still not paused,
 * resumed or removed as a download (docs/tracker-strategy.md §3).
 */
async function liveDownload(ctx: { app: import("../app.ts").Reelix }, h: string) {
	const d = downloaderOf(ctx.app, getDownload(ctx.app, h));
	const live = await d.call("get", [h]);
	if (live) assertNotStrategy(ctx.app, { path: ourPath(ctx.app, d.id, live.folder), marks: live.marks });
	return { d, live };
}

defineOperation({
	name: "download.pause",
	summary: "Pause a download",
	effect: "write",
	input: Type.Object({ hash: Type.String() }),
	positional: ["hash"],
	async run(ctx, i) {
		const h = resolveHash(ctx, i.hash);
		await (await liveDownload(ctx, h)).d.call("stop", [[h]]);
		return { hash: h, paused: true };
	},
	toText: (o: any) => `Paused ${o.hash.slice(0, 10)}.`,
});

defineOperation({
	name: "download.resume",
	summary: "Resume a download",
	effect: "write",
	input: Type.Object({ hash: Type.String() }),
	positional: ["hash"],
	async run(ctx, i) {
		const h = resolveHash(ctx, i.hash);
		await (await liveDownload(ctx, h)).d.call("start", [[h]]);
		return { hash: h, resumed: true };
	},
	toText: (o: any) => `Resumed ${o.hash.slice(0, 10)}.`,
});

defineOperation({
	name: "download.remove",
	summary: "Remove a torrent from the downloader, optionally with its data",
	effect: "destructive",
	input: Type.Object({ hash: Type.String(), delete_data: Type.Boolean({ default: false }) }),
	positional: ["hash"],
	async preview(ctx, i) {
		const h = resolveHash(ctx, i.hash);
		const row = getDownload(ctx.app, h);
		const { live } = await liveDownload(ctx, h);
		const name = live?.name ?? row?.name ?? h;
		const size = live?.size ?? row?.size ?? undefined;
		const torrent = size ? `${name} (${humanBytes(size)})` : name;
		return {
			text: tr(ctx.app, i.delete_data ? "download.removePreview.deleteFiles" : "download.removePreview.keepFiles", { torrent }),
			// Gone from the downloader, or a different torrent under the same name: the step no longer applies.
			target: { hash: h, present: !!live, name, size: size ?? null, delete_data: i.delete_data },
			counts: { downloads: 1, ...(i.delete_data && size ? { bytes: size } : {}) },
		};
	},
	async run(ctx, i) {
		const h = resolveHash(ctx, i.hash);
		const { d } = await liveDownload(ctx, h);
		try {
			await d.call("remove", [[h], { deleteFiles: i.delete_data }]);
		} catch (e) {
			// The downloader may have removed it and the answer was lost: look before calling it a failure (docs/standing-approvals.md §6.2). Still
			// there after a refusal: it failed. After no answer in time it may yet go, and unread it may be gone: unknown.
			const late = e instanceof ReelixError && (e.code === "provider_timeout" || e.code === "network_timeout");
			const left = await d.call("get", [h]).then((t) => (t ? "there" : "gone"), () => "unread");
			if (left === "there" && !late) throw e;
			if (left !== "gone") throw new ReelixError("outcome_unknown", `${errorMessage(e)} Whether ${d.label} removed the torrent is not known.`);
		}
		setDownloadState(ctx.app, h, "removed", i.delete_data ? "removed with data" : "removed, data kept");
		return { hash: h, data_deleted: i.delete_data };
	},
	reconcile: async (ctx, i) => {
		const h = resolveHash(ctx, i.hash);
		return (await downloaderOf(ctx.app, getDownload(ctx.app, h)).call("get", [h])) ? { status: "failed" } : { status: "succeeded" };
	},
	toText: (o: any) => `Removed torrent ${o.hash.slice(0, 10)}${o.data_deleted ? " and deleted its data" : "; its data is still on disk"}.`,
});

defineOperation({
	name: "download.adopt",
	summary: "Take an existing torrent in the downloader under Reelix's care for a title",
	effect: "write",
	input: Type.Object({ hash: Type.String(), title_id: Type.String(), episodes: Type.Optional(Type.Array(Episode)), reason: Type.Optional(Type.String()) }),
	positional: ["hash", "title_id"],
	async run(ctx, i) {
		const d = downloaderOf(ctx.app, undefined);
		assertNotStrategy(ctx.app, { hash: i.hash });
		const t = await d.call("get", [i.hash.toLowerCase()]);
		if (!t) throw new ReelixError("not_found", `${d.label} has no torrent ${i.hash}.`);
		assertNotStrategy(ctx.app, { hash: t.id, path: ourPath(ctx.app, d.id, t.folder), marks: t.marks });
		const title = requireTitle(ctx.app, i.title_id);
		await d.call("addMark", [[t.id], MARK]);
		ctx.app.db
			.prepare(`INSERT INTO downloads (hash, title_id, name, episodes_json, release_json, reason, state, progress, size, added_at, last_progress_at, downloader) VALUES (?, ?, ?, ?, ?, ?, 'downloading', ?, ?, datetime('now'), datetime('now'), ?)
			 ON CONFLICT(hash) DO UPDATE SET title_id = excluded.title_id, episodes_json = excluded.episodes_json, downloader = excluded.downloader, state = CASE WHEN downloads.state = 'filed' THEN 'filed' ELSE 'downloading' END`)
			.run(t.id, title.id, t.name, JSON.stringify(i.episodes ?? []), JSON.stringify({ title: t.name, adopted: true }), i.reason ?? "adopted", t.progress, t.size, d.id);
		return { hash: t.id, name: t.name, title: title.id, progress: t.progress };
	},
	toText: (o: any) => `Adopted ${o.name} (${o.hash.slice(0, 10)}) for ${o.title}, ${Math.round(o.progress * 100)}% done. It is filed when complete.`,
	titleOf: (i) => i.title_id,
});

// ------------------------------------------------------------------ organising

const PlanItemSchema = Type.Object({
	source: Type.String(),
	dest: Type.String(),
	kind: Type.Union([Type.Literal("video"), Type.Literal("subtitle"), Type.Literal("extra"), Type.Literal("audio"), Type.Literal("disc")]),
	reason: Type.Optional(Type.String()),
	episodes: Type.Optional(Type.Array(Episode)),
	version: Type.Optional(Type.String()),
});

defineOperation({
	name: "organise",
	summary: "Plan or apply filing a download into the Jellyfin library by hard link",
	description:
		"mode=plan: code plans a routine download (by hash, or title_id + path) and lists problems. mode=apply: apply a plan (the code plan by hash, or your own items). Apply only creates hard links inside the library, never replaces files, and is safe to repeat.",
	effect: "write",
	tool: "organise",
	input: Type.Object({
		mode: Type.Union([Type.Literal("plan"), Type.Literal("apply")]),
		hash: Type.Optional(Type.String({ description: "a Reelix download" })),
		title_id: Type.Optional(Type.String()),
		path: Type.Optional(Type.String({ description: "a file or folder in the download folder (for things not downloaded by Reelix)" })),
		items: Type.Optional(Type.Array(PlanItemSchema, { description: "your own plan items (apply mode)" })),
		version: Type.Optional(Type.String({ description: "version label for a second copy of a film, e.g. 2160p" })),
		season: Type.Optional(Type.Integer({ description: "season for files numbered without one" })),
	}),
	async run(ctx, i) {
		const app = ctx.app;
		const hash = i.hash ? resolveHash(ctx, i.hash) : undefined;
		const d = hash ? getDownload(app, hash) : undefined;
		const titleId = i.title_id ?? d?.title_id ?? undefined;
		let plan: Plan;
		let problems: string[] = [];
		if (i.path) assertNotStrategy(app, { path: i.path });
		const autoPlanned = !i.items?.length;
		if (i.items?.length) {
			for (const it of i.items) assertNotStrategy(app, { path: it.source });
			checkWrittenItems(app, titleId ? requireTitle(app, titleId) : undefined, i.items);
			plan = { title_id: titleId, download_hash: hash, items: i.items };
		} else if (hash && !i.path) {
			const r = await planDownload(app, hash, { version: i.version, seasonHint: i.season });
			plan = r.plan;
			problems = r.problems;
		} else {
			if (!titleId) throw new ReelixError("invalid_input", "Give a hash of a Reelix download, or title_id with path.");
			const title = requireTitle(app, titleId);
			const path = i.path ?? d?.content_path;
			if (!path) throw new ReelixError("invalid_input", "No path: give path=, or a hash of a completed download.");
			const r = await plannedByReelix(app, title, path, { hash, version: i.version, seasonHint: i.season, wanted: d ? JSON.parse(d.episodes_json) : undefined });
			plan = r.plan;
			problems = r.problems;
		}
		if (i.mode === "plan") return { mode: "plan", plan, problems };
		if (autoPlanned && problems.length > 0) {
			throw new ReelixError("plan_problems", `Cannot auto-apply plan with unresolved problems: ${problems.join("; ")}. Pass explicit items to override.`);
		}
		if (!plan.items.length) throw new ReelixError("empty_plan", `Nothing to apply.${problems.length ? ` Problems: ${problems.join("; ")}` : ""}`);
		const results = applyPlan(app, plan);
		const ok = results.every((r) => r.status === "linked" || r.status === "already");
		let folderConflict: string | undefined;
		if (ok && hash) await markFiled(app, hash, titleId, plan, "download");
		else if (ok && titleId) {
			// Filed by hand: the folder filed into is the title's, unless it already has another (docs/library-register.md).
			const folder = titleFolderOf(plan);
			if (folder) folderConflict = recordTitleFolder(app, titleId, folder).conflict;
			await tellMediaServer(app, plan.items.map((x) => x.dest)).catch(() => {});
			app.pluginEvents.emit("download.filed", { titleId, paths: plan.items.map((x) => x.dest), via: "organise" });
		}
		return { mode: "apply", plan, results, ok, folder_conflict: folderConflict };
	},
	reconcile: async (ctx, i) => {
		if (i.mode === "plan") return { status: "succeeded" };
		if (i.items?.length) {
			const hasFile = ctx.app.db.prepare("SELECT 1 FROM files WHERE dest = ?");
			const present = i.items.filter((item) => existsSync(item.dest) && !!hasFile.get(item.dest)).length;
			if (present === i.items.length) return { status: "succeeded" };
			if (present === 0) return { status: "failed" };
			return { status: "unknown" };
		}
		if (i.hash) {
			try {
				return getDownload(ctx.app, resolveHash(ctx, i.hash))?.state === "filed" ? { status: "succeeded" } : { status: "unknown" };
			} catch {
				return { status: "unknown" };
			}
		}
		return { status: "unknown" };
	},
	toText: (o: any) => (o.mode === "plan" ? `Plan (${o.plan.items.length} items):\n${planToText(o.plan)}${o.problems.length ? `\nProblems:\n- ${o.problems.join("\n- ")}` : "\nNo problems: safe to apply."}` : `${o.ok ? "Applied" : "Applied with failures"}:\n${planToText(o.plan, o.results)}${o.folder_conflict ? `\nFolder not recorded: ${o.folder_conflict} Tell the owner; they decide which folder stays.` : ""}`),
	titleOf: (i) => i.title_id,
});

// ------------------------------------------------------------------ library

defineOperation({
	name: "media.folders",
	summary: "List the folders directly inside a folder of the media folder (for choosing the download and library folders)",
	effect: "read",
	input: Type.Object({ path: Type.Optional(Type.String({ description: "a folder inside media_root; default media_root itself" })) }),
	positional: ["path"],
	async run(ctx, i) {
		return mediaFolders(ctx.app, i.path);
	},
	toText: (o: any) => `${o.path}${o.parent ? ` (up: ${o.parent})` : ""}\n${o.folders.map((f: any) => `  ${f.name}/`).join("\n") || "  (no folders)"}${o.truncated ? "\n  …" : ""}`,
});

defineOperation({
	name: "library.folders.survey",
	summary: "What each library folder holds, with the language, countries and genres of its titles, and the titles the current rules would put elsewhere",
	description: "For learning how the owner sorts titles into folders (skill library-folders). Reads TMDB for titles it does not know yet, up to 200 per call; call again for the rest.",
	effect: "read",
	input: Type.Object({ type: Type.Optional(Type.Union([Type.Literal("movies"), Type.Literal("shows"), Type.Literal("anime")])) }),
	positional: ["type"],
	async run(ctx, i) {
		return surveyLibraryFolders(ctx.app, i.type);
	},
	toText: (o: Survey) => {
		const top = (m: Record<string, number>) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k} ${n}`).join(", ") || "-";
		const folders = o.folders.map((f) => `${f.type}: ${f.name}${f.default ? " [default]" : ""} — ${f.path}\n  ${f.titles.length} titles, ${f.untagged.length} untagged\n  languages: ${top(f.counts.original_language)}\n  countries: ${top(f.counts.origin_country)}\n  genres: ${top(f.counts.genre)}${f.rules.length ? `\n  rules: ${f.rules.map((r) => whenText(r.when)).join("; ")}` : ""}`);
		const misfits = o.misfits.length ? `\nThe rules would put elsewhere (${o.misfits.length}):\n${o.misfits.slice(0, 40).map((m) => `  ${m.name}: in ${m.in}, rules say ${m.rules_say ?? "nothing"}`).join("\n")}` : "\nThe rules put every identified title where it is.";
		return `${folders.join("\n") || "No library folders."}${misfits}${o.unread ? `\n${o.unread} titles not read from TMDB yet; call again.` : ""}`;
	},
});

defineOperation({
	name: "library.list",
	summary: "Titles in the library with filing times and recent episodes, and folders Reelix does not track",
	effect: "read",
	tool: "library_list",
	input: Type.Object({
		sort: Type.Optional(Type.Union([Type.Literal("recent"), Type.Literal("name"), Type.Literal("year")])),
		recent_days: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000_000, description: "Only titles with a playable item filed within this many days" })),
	}),
	async run(ctx, i) {
		return libraryOverview(ctx.app, i);
	},
	toText: (o) => {
		const lines = o.titles.map((t) => {
			const episodes = t.recent_episodes?.map((e) => `S${e.season}E${e.episode} (${e.filed_at})`).join(", ");
			return `${t.id} | ${t.name} (${t.year ?? "?"}) | ${t.media_class} | ${t.file_count} files${t.last_filed_at ? ` | last filed ${t.last_filed_at}` : ""}${episodes ? ` | recent episodes: ${episodes}` : ""}`;
		});
		const untracked = o.untracked_folders.length ? [`Untracked folders (${o.untracked_folders.length}):`, ...o.untracked_folders.slice(0, 50)] : [];
		return [`${o.titles.length} titles:`, ...lines, ...untracked].join("\n");
	},
});

defineOperation({
	name: "library.storage",
	summary: "Download free space, measured trash, recent arrivals and estimated cleanup savings",
	description: "Entry-only savings are delayed until trash expires. Use free_only for a free-space check without measuring the library.",
	effect: "read",
	tool: "library_storage",
	input: Type.Object({ free_only: Type.Optional(Type.Boolean()) }),
	async run(ctx, i) {
		return libraryStorage(ctx.app, i);
	},
	toText: (o, i) => JSON.stringify(i.free_only ? { as_of: o.as_of, free_bytes: o.free_bytes, free_scope: o.free_scope } : o, null, 1),
});

defineOperation({
	name: "library.remove.preview",
	summary: "Preview which files, episodes, and downloads a library removal would affect without removing anything",
	effect: "read",
	input: Type.Object({
		title_id: Type.String(),
		level: Type.Union([Type.Literal("entry"), Type.Literal("torrent"), Type.Literal("data")]),
		season: Type.Optional(Type.Integer({ minimum: 0 })),
		episodes: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 1 })),
		paths: Type.Optional(Type.Array(Type.String())),
	}),
	positional: ["title_id", "level"],
	async run(ctx, i) {
		return libraryRemovalPreview(ctx.app, i);
	},
	toText: (o) => [
		`${o.files.length} file(s), ${o.affected_episodes.length} episode(s)${o.downloads.length ? `, ${o.downloads.length} download(s)` : ""}`,
		...(o.expanded_scope ? [`Expanded scope: ${o.expanded_reasons.join(" ")}`] : []),
	].join("\n"),
	titleOf: (i) => i.title_id,
});

defineOperation({
	name: "library.remove",
	summary: "Remove a title (or season/episodes) at one of three levels: entry | torrent | data",
	description: "entry: library link only (restorable while the download exists). torrent: also remove the torrent, data stays. data: also delete the downloaded data. A last remaining library copy goes to trash. Agent and job requests require single-use owner approval.",
	effect: "destructive",
	tool: "library_remove",
	input: Type.Object({
		title_id: Type.String(),
		level: Type.Union([Type.Literal("entry"), Type.Literal("torrent"), Type.Literal("data")]),
		season: Type.Optional(Type.Integer({ minimum: 0 })),
		episodes: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 1 })),
		paths: Type.Optional(Type.Array(Type.String())),
		allow_expanded_scope: Type.Optional(Type.Boolean()),
		cull: Type.Optional(Type.String({ description: "The finding key when acting on a cleanup suggestion. Reelix checks it at execution." })),
	}),
	positional: ["title_id", "level"],
	async run(ctx, request) {
		if (ctx.actor.startsWith("mcp:")) throw new ReelixError("not_allowed", "library.remove is not available to other agents.");
		const { cull, allow_expanded_scope, ...i } = request;
		if (i.episodes !== undefined && i.episodes.length === 0) throw new ReelixError("invalid_input", "Episode list cannot be empty.");
		if (i.episodes?.length && i.season === undefined) throw new ReelixError("invalid_input", "Specify a season when removing individual episodes.");
		if (i.season !== undefined && i.episodes?.length && !allow_expanded_scope) {
			const preview = libraryRemovalPreview(ctx.app, i);
			if (preview.expanded_scope) {
				throw new ReelixError("expanded_scope", `${preview.expanded_reasons.join(" ")} Pass allow_expanded_scope=true to confirm removing the expanded scope.`);
			}
		}
		const approvalInput = { ...i, cull };
		const needsApproval = ctx.actor.startsWith("agent:") || ctx.actor.startsWith("job:");
		const refusal = () => new ReelixError("approval_required", "library.remove needs the owner's approval for the current title, level, files and size. Use the library_remove tool to request approval.");
		if (needsApproval && cull) {
			const { input, target } = libraryRemovalApproval(ctx.app, approvalInput);
			if (!hasApproval(ctx.app, "library.remove", input, ctx.actor, target)) throw refusal();
		}
		if (cull) await requireCull(ctx.app, cull, i.title_id);
		ctx.signal?.throwIfAborted();
		let approvedDownloads: ReturnType<typeof libraryRemovalApproval>["approvedDownloads"] | undefined;
		if (needsApproval) {
			const snapshot = libraryRemovalApproval(ctx.app, approvalInput);
			if (!consumeApproval(ctx.app, "library.remove", snapshot.input, ctx.actor, snapshot.target)) throw refusal();
			approvedDownloads = snapshot.approvedDownloads;
		}
		return removeFromLibrary(ctx.app, i, { signal: ctx.signal, approvedDownloads });
	},
	toText: (o, i) => {
		const torrent = !o.torrent ? "" : i.level === "data"
			? o.data_deleted ? " Removed the torrents and their data." : " Some torrent data could not be removed."
			: " Removed torrents and kept their downloaded data.";
		return [`Unlinked ${o.unlinked.length} entries and moved ${o.trashed.length} entries to trash.${torrent}`, ...o.notes].join("\n");
	},
	titleOf: (i) => i.title_id,
});

defineOperation({
	name: "library.removed",
	summary: "Removed library entries, including expiring trash and restorable downloads",
	effect: "read",
	tool: "library_removed",
	input: Type.Object({
		title_id: Type.Optional(Type.String()),
		only_expiring: Type.Optional(Type.Boolean({ description: "Only restorable trash expiring in the next seven days, earliest expiry first" })),
		only_restorable: Type.Optional(Type.Boolean({ description: "Only entries whose trash or download source is still available and unexpired" })),
		ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 200, description: "Look up specific removed entry IDs" })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
		before_removed_at: Type.Optional(Type.String({ description: "Cursor: only entries removed before this timestamp (paired with before_id)" })),
		before_id: Type.Optional(Type.Integer({ minimum: 1, description: "Cursor: only entries with id below this value at before_removed_at" })),
	}),
	async run(ctx, i) {
		return listRemoved(ctx.app, i);
	},
	toText: (o) => o.map((r) => `${r.id} | ${r.title_name ?? r.title_id ?? "Unknown title"} | ${r.kind === "trash" ? `trash until ${r.expires_at?.slice(0, 10) ?? "unknown"}` : "unlinked"} | ${r.restorable ? "restorable" : "unavailable"} | ${r.bytes === null ? "size unknown" : humanBytes(r.bytes)}`).join("\n") || "Nothing removed.",
});

defineOperation({
	name: "library.restore",
	summary: "Restore up to 50 removed library entries by id (re-link or move back from trash)",
	effect: "write",
	tool: "library_restore",
	input: Type.Object({ ids: Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, maxItems: 50 }) }),
	async run(ctx, i) {
		return restoreRemoved(ctx.app, i.ids);
	},
	toText: (o) => [`Restored ${o.restored.length}.`, ...o.outcomes.map((r) => `${r.id}: ${r.status}`)].join("\n"),
});

// ------------------------------------------------------------------ media

defineOperation({
	name: "media.probe",
	summary: "A video's running time, tracks and embedded subtitles; optionally grab a frame",
	effect: "read",
	tool: "media_probe",
	input: Type.Object({ path: Type.String(), frame_at_s: Type.Optional(Type.Number({ description: "grab a frame at this second; returned as an image" })) }),
	positional: ["path"],
	async run(ctx, i) {
		if (!existsSync(i.path)) throw new ReelixError("not_found", `No such file: ${i.path}`);
		const p = await probe(i.path);
		let frame: string | undefined;
		if (i.frame_at_s !== undefined) frame = await grabFrame(i.path, i.frame_at_s, join(ctx.app.paths.workspace, `frame-${Date.now()}.png`));
		return { ...p, frame };
	},
	toText: (o: any) => probeToText(o) + (o.frame ? `\nframe saved: ${o.frame}` : ""),
});

// ------------------------------------------------------------------ the downloader (docs/plugins.md §7.5)

/** The providers of a seam of the kind "one of several", and the owner's choice among them. */
type ProviderChoice = { active: string; running: boolean; providers: { id: string; label: string; plugin: string }[] };

defineOperation({
	name: "download.downloaders",
	summary: "The downloaders this Reelix can use and the active one, which only the owner chooses (config downloader)",
	effect: "read",
	input: Type.Object({}),
	async run(ctx): Promise<ProviderChoice> {
		const providers = ctx.app.seams.providers(DOWNLOADER).map((p) => ({ id: p.id, label: p.label, plugin: p.plugin }));
		return { active: ctx.app.config.downloader, running: providers.some((p) => p.id === ctx.app.config.downloader), providers };
	},
	toText: (o: ProviderChoice) => `Active: ${o.active}${o.running ? "" : " (not running)"}\n${o.providers.map((p) => `${p.id} | ${p.label} | plugin ${p.plugin}`).join("\n") || "No downloader is running."}`,
});

// ------------------------------------------------------------------ the media server (docs/plugins.md §7.7)

defineOperation({
	name: "library.media_servers",
	summary: "The media servers this Reelix can use and the active one, which only the owner chooses (config media_server)",
	effect: "read",
	input: Type.Object({}),
	async run(ctx): Promise<ProviderChoice> {
		const providers = ctx.app.seams.providers(MEDIA_SERVER).map((p) => ({ id: p.id, label: p.label, plugin: p.plugin }));
		return { active: ctx.app.config.media_server, running: providers.some((p) => p.id === ctx.app.config.media_server), providers };
	},
	toText: (o: ProviderChoice) => `Active: ${o.active}${o.running ? "" : " (not running or not set up)"}\n${o.providers.map((p) => `${p.id} | ${p.label} | plugin ${p.plugin}`).join("\n") || "No media server is running."}`,
});

function safePublicUrl(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		const h = parsed.hostname;
		return /^(localhost|127\.|\[?::1|0\.0\.0\.0|host\.docker\.internal)/i.test(h) || !h.includes(".") ? undefined : url.replace(/\/+$/, "");
	} catch {
		return undefined;
	}
}

defineOperation({
	name: "library.media_server_share",
	summary: "Public connection details (never passwords or API keys) for importing the active media server into an external player app",
	effect: "read",
	input: Type.Object({}),
	async run(ctx) {
		const active = ctx.app.config.media_server;
		const supported = active === "jellyfin" || active === "emby";
		const saved = ((ctx.app.config.plugins as Record<string, Record<string, unknown>> | undefined)?.[active]) ?? {};
		const savedPublic = typeof saved.public_url === "string" && saved.public_url.trim() ? saved.public_url.trim().replace(/\/+$/, "") : undefined;
		const savedUrl = typeof saved.url === "string" && saved.url.trim() ? saved.url.trim() : undefined;
		const savedWatch = Array.isArray(saved.watch_users) ? saved.watch_users.filter((u): u is string => typeof u === "string" && u.trim().length > 0) : [];
		const server = activeMediaServer(ctx.app);
		let info: { name?: string; publicUrl?: string } | undefined;
		let serverUsers: { id: string; name: string; admin: boolean; active: boolean }[] | undefined;
		if (server) {
			const [infoRes, usersRes] = await Promise.allSettled([server.call("info", []), server.call("users", [])]);
			if (infoRes.status === "fulfilled") info = infoRes.value;
			if (usersRes.status === "fulfilled") serverUsers = usersRes.value;
		}
		const publicUrl = info?.publicUrl?.replace(/\/+$/, "") || savedPublic || safePublicUrl(savedUrl);
		const users = serverUsers ? serverUsers.filter((u) => u.active && u.name.trim()).map((u) => u.name.trim()) : savedWatch;
		let defaultUser: string | undefined;
		if (server && serverUsers) {
			const chosen = chooseWatchUsers(server, serverUsers);
			if (typeof chosen !== "string" && chosen.length) defaultUser = chosen[0]!.name.trim() || undefined;
		}
		if (!defaultUser) defaultUser = users[0];
		return {
			active,
			supported,
			...(info?.name ? { name: info.name } : {}),
			...(publicUrl ? { public_url: publicUrl } : {}),
			users,
			...(defaultUser ? { default_user: defaultUser } : {}),
		};
	},
	toText: (o: { active: string; supported: boolean; public_url?: string; default_user?: string }) => (o.supported ? `${o.active}: ${o.public_url ?? "no public URL"}${o.default_user ? ` (${o.default_user})` : ""}` : `${o.active}: import link not supported`),
});

// ------------------------------------------------------------------ players and the proxy, for Settings

defineOperation({
	name: "library.players",
	summary: "The players that make play links, in the owner's order (config players), and which need the media server",
	effect: "read",
	input: Type.Object({}),
	async run(ctx) {
		const order = ctx.app.config.players;
		const place = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
		const server = !!activeMediaServer(ctx.app);
		return ctx.app.seams
			.providers(PLAYER)
			.map((p) => ({ id: p.id, label: p.label, plugin: p.plugin, needs_media_server: !!p.impl.needsMediaServer, works: server || !p.impl.needsMediaServer, mode: p.has("play") ? "action" : "link" }))
			.sort((a, b) => place(a.id) - place(b.id));
	},
	toText: (o: { id: string; label: string; needs_media_server: boolean; works: boolean }[]) => o.map((p) => `${p.id} | ${p.label}${p.needs_media_server ? ` | needs the media server${p.works ? "" : " (none connected)"}` : ""}`).join("\n") || "No player is running.",
});

type ProxyService = { id: string; label: string; group: "metadata" | "services" | "subtitles" | "messaging" | "other" };

function proxyGroup(p: { category?: string; provides: string[] }): ProxyService["group"] {
	if (p.category === "library") return "metadata";
	if (p.category === "notifications" || p.provides.some((s) => s.startsWith("reelix:chat.channel@") || s.startsWith("reelix:notifier@"))) return "messaging";
	if (p.category === "connections") return "services";
	return "other";
}

defineOperation({
	name: "proxy.services",
	summary: "The outside services the proxy can be used for (config proxy.use_for and proxy.per_service), by name",
	effect: "read",
	input: Type.Object({}),
	async run(ctx) {
		// Each with the group Settings lists it under (docs/settings.md, "Settings in groups").
		const out = new Map<string, ProxyService>([["tmdb", { id: "tmdb", label: "TMDB", group: "metadata" }], ["browser", { id: "browser", label: "Browser", group: "other" }]]);
		for (const p of ctx.app.plugins?.list() ?? []) {
			if (p.state === "disabled" || !p.network) continue;
			// A plugin's requests go by its id, a subtitle site's by the site's id.
			const own = p.provides.flatMap((seam) => ctx.app.seams.providers(seam as SeamId).filter((x) => x.plugin === p.id));
			if (p.provides.includes(SUBTITLE_SOURCE)) for (const x of own) out.set(x.id, { id: x.id, label: x.label, group: "subtitles" });
			else out.set(p.id, { id: p.id, label: own[0]?.label ?? p.name, group: proxyGroup(p) });
		}
		return [...out.values()];
	},
	toText: (o: ProxyService[]) => o.map((s) => `${s.id} | ${s.label} | ${s.group}`).join("\n"),
});

// ------------------------------------------------------------------ the owner's preferences note (Settings → Assistant)

const PREFERENCES_LIMIT = 20_000;

defineOperation({
	name: "preferences.show",
	summary: "The owner's preferences note (notes/preferences.md), as the agent reads it",
	effect: "read",
	input: Type.Object({}),
	async run(ctx) {
		const f = join(ctx.app.paths.notes, "preferences.md");
		return { text: existsSync(f) ? readFileSync(f, "utf8") : "" };
	},
	toText: (o: { text: string }) => o.text || "(empty)",
});

defineOperation({
	name: "preferences.set",
	summary: "Replace the owner's preferences note (notes/preferences.md); the agent reads it from its next conversation",
	effect: "write",
	input: Type.Object({ text: Type.String({ maxLength: PREFERENCES_LIMIT }) }),
	async run(ctx, i) {
		mkdirSync(ctx.app.paths.notes, { recursive: true });
		writeFileSync(join(ctx.app.paths.notes, "preferences.md"), i.text.trim() ? `${i.text.trim()}\n` : "");
		return { saved: true };
	},
	toText: () => "Preferences saved.",
});

// ------------------------------------------------------------------ the ledger (Activity)

defineOperation({
	name: "activity",
	summary: "The ledger: what was done, by whom, with what result (newest first)",
	effect: "read",
	input: Type.Object({ limit: Type.Optional(Type.Integer({ default: 30 })), title_id: Type.Optional(Type.String()), status: Type.Optional(Type.String()), standing: Type.Optional(Type.String({ description: "only the uses of this standing approval" })), action_id: Type.Optional(Type.Integer({ minimum: 1 })) }),
	async run(ctx, i) {
		const where: string[] = [];
		const args: (string | number)[] = [];
		if (i.title_id) (where.push("a.title_id = ?"), args.push(i.title_id));
		if (i.status) (where.push("a.status = ?"), args.push(i.status));
		if (i.standing) (where.push("u.rule = ?"), args.push(i.standing));
		if (i.action_id) (where.push("a.id = ?"), args.push(i.action_id));
		// The title's name too, so a screen can show it rather than its id; the standing approval an action ran under; the other agent that did it.
		return ctx.app.db
			.prepare(`SELECT a.id, a.op, a.actor, a.status, a.error, a.title_id, t.name AS title_name, a.started_at, a.finished_at, a.input_json, s.id AS standing_id, s.words AS standing_words, c.name AS client_name FROM actions a LEFT JOIN titles t ON t.id = a.title_id LEFT JOIN standing_uses u ON u.action = a.id LEFT JOIN standing_approvals s ON s.id = u.rule LEFT JOIN mcp_clients c ON a.actor = 'mcp:' || c.id OR a.actor LIKE 'mcp:' || c.id || ':%' ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY a.id DESC LIMIT ?`)
			.all(...args, i.limit ?? 30);
	},
	toText: (o: any[]) => o.map((a) => `${a.id} | ${a.started_at.slice(0, 16)} | ${a.status} | ${a.op} | ${a.actor}${a.client_name ? ` (${a.client_name})` : ""}${a.title_id ? ` | ${a.title_id}` : ""}${a.standing_id ? ` | standing approval ${a.standing_id} "${a.standing_words}"` : ""}${a.error ? ` | ${a.error}` : ""}`).join("\n") || "No activity yet.",
});

defineOperation({
	name: "download.file",
	summary: "File a completed download now (code plan; problems are reported, not guessed)",
	effect: "write",
	input: Type.Object({ hash: Type.String() }),
	positional: ["hash"],
	async run(ctx, i) {
		return fileDownload(ctx.app, resolveHash(ctx, i.hash));
	},
	toText: (o: any) => (o.filed ? `Filed:\n${planToText(o.plan, o.results)}` : `Not filed. Problems:\n- ${o.problems.join("\n- ")}${o.plan.items.length ? `\nPartial plan:\n${planToText(o.plan, o.results)}` : ""}`),
});

defineOperation({
	name: "config.get",
	summary: "Read one setting by dotted path (or all settings)",
	effect: "read",
	input: Type.Object({ path: Type.Optional(Type.String()) }),
	positional: ["path"],
	async run(ctx, i) {
		return { path: i.path ?? "(all)", value: redactBrowserSetting(i.path, i.path ? getPath(ctx.app.config, i.path) : ctx.app.config) };
	},
	toText: (o: any) => `${o.path} = ${JSON.stringify(o.value, null, 1)}`,
});
