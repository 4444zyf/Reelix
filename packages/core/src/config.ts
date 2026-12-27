import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import YAML from "yaml";
import { outsideLine } from "@reelix/plugin";
import type { Reelix } from "./app.ts";
import { ReelixError } from "./util.ts";

/** Where Reelix keeps its own state. `/data` in the container; overridable for development. */
export function dataDir(): string {
	return resolve(process.env.REELIX_DATA ?? "/data");
}

export function dataPaths(root = dataDir()) {
	return {
		root,
		config: join(root, "config.yaml"),
		configGood: join(root, ".config.last-good.yaml"),
		secrets: join(root, "secrets.yaml"),
		settingsRecovery: join(root, ".settings-recovery.json"),
		db: join(root, "reelix.db"),
		notes: join(root, "notes"),
		skills: join(root, "skills"),
		/** Plugins the owner installed (docs/plugins.md §13.1). */
		plugins: join(root, "plugins"),
		themes: join(root, "themes"),
		sessions: join(root, "sessions"),
		pi: join(root, "pi"),
		/** Plugins' own folders for larger files, one per plugin id (docs/plugins.md §6). */
		pluginData: join(root, "plugin-data"),
		browser: join(root, "browser"),
		workspace: join(root, "workspace"),
		backups: join(root, "backups"),
		/** The owner's socket: Reelix's user only (docs/plugins.md §11.3). */
		socket: join(root, "reelix.sock"),
		/** The agent's socket: every call needs a session's token, and it never counts as the owner. */
		agentSocket: join(root, "agent.sock"),
		ownerToken: join(root, "owner.token"),
		lock: join(root, "reelix.lock"),
		cache: join(root, "cache"),
	};
}

export type DataPaths = ReturnType<typeof dataPaths>;

export function ensureDataDirs(p: DataPaths): void {
	for (const d of [p.root, p.notes, p.skills, p.themes, p.sessions, p.pi, p.workspace, p.backups, p.cache]) mkdirSync(d, { recursive: true });
	// HOME in the image (the container user has no home of its own)
	mkdirSync(join(p.root, "home"), { recursive: true });
	mkdirSync(p.browser, { recursive: true, mode: 0o700 });
	chmodSync(p.browser, 0o700);
}

const PathMap = Type.Object({ theirs: Type.String(), ours: Type.String() });

/** TMDB facts a library rule matches: a title matches when, for every fact named, it has one of the values (docs/library-folders.md). */
const LibraryWhen = Type.Object(
	{
		original_language: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "ISO 639-1, e.g. zh" })),
		origin_country: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "ISO 3166-1, e.g. CN" })),
		genre: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "TMDB's genre names in English, e.g. Documentary" })),
	},
	{ additionalProperties: false },
);
const LibraryFolder = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		/** Shown in the UI and to the agent; the folder's own name when unset. */
		name: Type.Optional(Type.String()),
		rules: Type.Optional(Type.Array(Type.Object({ when: LibraryWhen, note: Type.Optional(Type.String()) }, { additionalProperties: false }))),
		/** The folder for titles no rule decides. At most one per media type. */
		default: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type LibraryFolder = Static<typeof LibraryFolder>;
export type LibraryWhen = Static<typeof LibraryWhen>;

export const LANGUAGES = ["en", "zh", "fr", "ru"] as const;
export const DEFAULT_SUBTITLE_SOURCES = ["subhd", "assrt", "opensubtitles", "subdl", "gestdown", "jimaku"] as const;
export type Language = (typeof LANGUAGES)[number];
/** Days of the week as the weekly schedules name them, in `Date.getDay()` order. */
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];
/** The owner's language as TMDB asks for it: titles, overviews and posters follow the owner. */
export const TMDB_LOCALES: Record<Language, string> = { en: "en-US", zh: "zh-CN", fr: "fr-FR", ru: "ru-RU" };

const SCHEDULE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** Validate a 24-hour HH:MM schedule time string. */
export function validateScheduleTime(value: string): string {
	if (typeof value !== "string" || !SCHEDULE_TIME_RE.test(value)) {
		throw new ReelixError("invalid_input", `Invalid schedule time "${String(value)}": expected HH:MM (00:00-23:59).`);
	}
	return value;
}

/** Validate an IANA time zone identifier. */
export function validateTimeZone(value: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new ReelixError("invalid_input", `Invalid timezone "${String(value)}": must be a non-empty IANA time zone name.`);
	}
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: value });
	} catch {
		throw new ReelixError("invalid_input", `Invalid timezone "${value}": unknown IANA time zone.`);
	}
	return value;
}

export const ConfigSchema = Type.Object({
	/** The owner's language: web UI, the agent's own messages, inbox notices, chat apps. Unset: the browser's. */
	language: Type.Optional(Type.Union(LANGUAGES.map((l) => Type.Literal(l)), { description: "en, zh, fr or ru" })),
	media_root: Type.String({ default: "/media" }),
	downloads: Type.Optional(Type.String()),
	/** Library folders per media type, in order (docs/library-folders.md). Anime with none uses the shows' folders. */
	library: Type.Object(
		{
			movies: Type.Array(LibraryFolder, { default: [] }),
			shows: Type.Array(LibraryFolder, { default: [] }),
			anime: Type.Array(LibraryFolder, { default: [] }),
		},
		{ default: {} },
	),
	path_maps: Type.Object(
		{
			/** Per downloader provider id: how its paths look to Reelix (docs/plugins.md §7.5). */
			downloaders: Type.Record(Type.String(), Type.Array(PathMap), { default: {} }),
			/** Per media server provider id: how Reelix's library paths look to it (docs/plugins.md §7.7). */
			media_servers: Type.Record(Type.String(), Type.Array(PathMap), { default: {} }),
		},
		{ default: { downloaders: {}, media_servers: {} } },
	),
	/** The active downloader, a provider id of reelix:downloader@1. The owner's choice; Reelix never switches by itself. */
	downloader: Type.String({ default: "qbittorrent" }),
	/** The active media server, a provider id of reelix:media.server@1. The owner's choice, like the downloader. */
	media_server: Type.String({ default: "jellyfin" }),
	/** The active translator, a provider id of reelix:translator@1. The owner's choice, like the downloader. */
	translator: Type.String({ default: "model-translator" }),
	/** The active speech service, a provider id of reelix:speech@1 (docs/voice.md). Empty: no voice. The owner's choice, like the translator. */
	speech: Type.String({ default: "" }),
	/** Players (provider ids of reelix:player@1) in the order their links are offered; others follow. */
	players: Type.Array(Type.String(), { default: ["infuse", "swiftfin", "jellyfin"] }),
	tmdb: Type.Object(
		{
			base_url: Type.String({ default: "https://api.themoviedb.org/3" }),
			image_base_url: Type.String({ default: "https://image.tmdb.org/t/p" }),
		},
		{ default: {} },
	),
	proxy: Type.Object(
		{
			default: Type.Optional(Type.String()),
			use_for: Type.Array(Type.String(), { default: [] }),
			per_service: Type.Record(Type.String(), Type.String(), { default: {} }),
			/** Model provider id → `default` (proxy.default) or an address; a provider not listed connects directly (docs/models.md). */
			models: Type.Record(Type.String(), Type.String(), { default: {} }),
		},
		{ default: {} },
	),
	subtitles: Type.Object(
		{
			/** Subtitle sources in order of preference; each is used only for the languages and kinds it covers. */
			sources: Type.Array(Type.String(), { default: [...DEFAULT_SUBTITLE_SOURCES] }),
			/** Wanted subtitle languages in order (zh, en, fr, ru, ja). Unset: from the owner's language. */
			languages: Type.Optional(Type.Array(Type.String())),
		},
		{ default: {} },
	),
	models: Type.Object(
		{
			roles: Type.Object(
				{
					chat: Type.Array(Type.String(), { default: [], description: "provider/model-id[:thinking] as pi knows it, in order of preference" }),
					background: Type.Array(Type.String(), { default: [] }),
					glossary: Type.Array(Type.String(), { default: [] }),
					translate: Type.Array(Type.String(), { default: [] }),
					review: Type.Array(Type.String(), { default: [] }),
				},
				{ default: {} },
			),
		},
		{ default: {} },
	),
	magpie: Type.Object(
		{
			url: Type.Optional(Type.String({ description: "a magpie gateway, e.g. http://127.0.0.1:3425 (optional; its models appear as magpie/…)" })),
		},
		{ default: {} },
	),
	translation: Type.Object(
		{
			chunk_lines: Type.Number({ default: 60, minimum: 10, maximum: 300 }),
			review_sample: Type.Number({ default: 40, minimum: 0, maximum: 400 }),
			call_timeout_s: Type.Number({ default: 300, minimum: 30, maximum: 3600, description: "one model call longer than this counts as failed (a model that keeps thinking)" }),
		},
		{ default: {} },
	),
	limits: Type.Object(
		{
			/** Daily caps on background model use (§4.5); 0 is no cap, and each positive one is checked on its own (#23). */
			background_daily_usd: Type.Number({ default: 0 }),
			background_daily_tokens: Type.Integer({ default: 0, minimum: 0 }),
			/** A plugin's daily model budget unless the owner set its own (docs/plugins.md §10.2); 0 is no cap. */
			plugin_daily_usd: Type.Number({ default: 0, minimum: 0 }),
			/** What making "For you" may spend on the model in a day (docs/trends.md §2); 0 is no cap. */
			suggestions_daily_usd: Type.Number({ default: 0, minimum: 0 }),
			shell_timeout_s: Type.Number({ default: 120 }),
			shell_timeout_max_s: Type.Number({ default: 1800 }),
			stalled_after_h: Type.Number({ default: 12 }),
			trash_days: Type.Number({ default: 14 }),
		},
		{ default: {} },
	),
	chat: Type.Object(
		{
			/** The model writes each step's line in the chat itself (docs/2026-11-17-reelix-design.md §7, "Steps in an answer"). */
			describe_steps: Type.Boolean({ default: true }),
		},
		{ default: {} },
	),
	browser: Type.Object(
		{
			provider: Type.String({ default: "builtin" }),
			chromium: Type.String({ default: "" }),
			headed: Type.Boolean({ default: false }),
			cdp: Type.String({ default: "" }),
			idle_minutes: Type.Integer({ default: 10, minimum: 1, maximum: 240 }),
			max_contexts: Type.Integer({ default: 6, minimum: 1, maximum: 32 }),
			allow_disk_ephemeral_oauth: Type.Boolean({ default: false }),
		},
		{ default: {}, additionalProperties: false },
	),
	web: Type.Object(
		{
			host: Type.String({ default: "0.0.0.0" }),
			port: Type.Number({ default: 7878 }),
			allowed_origins: Type.Array(Type.String(), { default: [] }),
			public_url: Type.Optional(Type.String({ description: "Public HTTP or HTTPS origin" })),
			/** The film night guests' own listener (docs/film-night.md §5.2): its port, and the address invitations carry (empty: the owner's host with this port). */
			guest_port: Type.Integer({ default: 7879, minimum: 1, maximum: 65535 }),
			guest_url: Type.Optional(Type.String({ description: "the address guests reach the vote at, e.g. https://vote.example.com; empty: the host the owner's browser uses, with the guest port" })),
		},
		{ default: {} },
	),
	/**
	 * Reelix as an MCP server (docs/mcp-server.md §4.3): besides this machine, where other agents may connect from. Each
	 * entry is an address or network: an HTTPS reverse proxy (which must say `X-Forwarded-Proto: https`) or an encrypted tunnel.
	 */
	mcp: Type.Object(
		{
			allow_from: Type.Array(Type.Object({ address: Type.String({ minLength: 1 }), via: Type.Union([Type.Literal("proxy"), Type.Literal("tunnel")]) }), { default: [] }),
		},
		{ default: {} },
	),
	/**
	 * The tracker strategy's limits (docs/tracker-strategy.md §4): the owner's alone. It is off until the folder, the budget
	 * and the free space to keep are all set.
	 */
	strategy: Type.Object(
		{
			folder: Type.Optional(Type.String({ description: "where its torrents are saved: inside media_root, outside the download folder and every library folder" })),
			budget_gb: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "most space all its torrents may take, counted at full size from approval" })),
			keep_free_gb: Type.Optional(Type.Number({ minimum: 0, description: "free space that must remain at the folder after a torrent's full size" })),
			max_torrents: Type.Integer({ default: 10, minimum: 1, maximum: 100 }),
			upload_kib: Type.Integer({ default: 0, minimum: 0, description: "most upload speed for all its torrents together, KiB/s; 0 is no limit" }),
		},
		{ default: {} },
	),
	/** Each plugin's own settings, checked against its schema before it starts (docs/plugins.md §12.2). */
	plugins: Type.Record(Type.String(), Type.Unknown(), { default: {} }),
	schedule: Type.Object(
		{
			nightly_at: Type.String({ default: "03:30", pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$" }),
			timezone: Type.Optional(Type.String()),
		},
		{ default: {} },
	),
});

export type Config = Static<typeof ConfigSchema>;

/**
 * Older settings, carried forward: `tmdb.language` (before Reelix had one language for everything)
 * becomes the owner's `language` when that is not set, and is dropped.
 */
export const MODEL_ROLES = ["chat", "background", "glossary", "translate", "review"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
/** A role with no models of its own uses its parent's. */
export const ROLE_PARENT: Record<ModelRole, ModelRole | undefined> = { chat: undefined, background: "chat", glossary: "background", translate: "background", review: "translate" };

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
const THINKING_SET = new Set<string>(THINKING_LEVELS);

/** Split a role entry (`provider/model` or `provider/model:level`) into its base model id and optional reasoning effort. */
export function parseModelSpec(spec: string): { id: string; thinking?: ThinkingLevel } {
	const colon = spec.lastIndexOf(":");
	if (colon > 0) {
		const suffix = spec.slice(colon + 1);
		if (THINKING_SET.has(suffix)) {
			const base = spec.slice(0, colon);
			if (base.includes("/")) return { id: base, thinking: suffix as ThinkingLevel };
		}
	}
	return { id: spec };
}

/** Combine a base model id (`provider/model`) and optional reasoning effort into a role entry (`provider/model[:level]`). */
export function formatModelSpec(id: string, thinking?: ThinkingLevel): string {
	const base = parseModelSpec(id).id;
	return thinking ? `${base}:${thinking}` : base;
}

/** The ordered model list a role uses, after inheritance. Empty: pi's default model. */
export function roleModels(c: Config, role: ModelRole): string[] {
	for (let r: ModelRole | undefined = role; r; r = ROLE_PARENT[r]) if (c.models.roles[r].length) return c.models.roles[r];
	return [];
}

function migrateConfig(raw: any): any {
	if (raw?.tmdb && typeof raw.tmdb === "object" && "language" in raw.tmdb) {
		const l = String(raw.tmdb.language ?? "").slice(0, 2).toLowerCase();
		if (!raw.language && (LANGUAGES as readonly string[]).includes(l)) raw.language = l;
		delete raw.tmdb.language;
	}
	// models.main / models.background became the chat and background roles (ordered lists).
	if (raw?.models && typeof raw.models === "object") {
		const m = raw.models;
		m.roles = m.roles && typeof m.roles === "object" ? m.roles : {};
		if (typeof m.main === "string" && m.main && !m.roles.chat?.length) m.roles.chat = [m.main];
		if (typeof m.background === "string" && m.background && !m.roles.background?.length) m.roles.background = [m.background];
		delete m.main;
		delete m.background;
		// A switch nothing read; whether the model reads images is the model's own (pi's model list).
		delete m.main_reads_images;
		// Global models.thinking moved onto each model entry (`provider/model:level`).
		if (typeof m.thinking === "string" && THINKING_SET.has(m.thinking) && m.thinking !== "low") {
			for (const role of ["chat", "background"] as const) {
				if (Array.isArray(m.roles[role])) {
					m.roles[role] = m.roles[role].map((s: unknown) =>
						typeof s === "string" && !parseModelSpec(s).thinking ? formatModelSpec(s, m.thinking as ThinkingLevel) : s,
					);
				}
			}
		}
		delete m.thinking;
	}
	// A media type had one library folder, a path; it is now a list of folders (docs/library-folders.md).
	if (raw?.library && typeof raw.library === "object") {
		for (const k of ["movies", "shows", "anime"]) {
			const v = raw.library[k];
			if (typeof v === "string") raw.library[k] = v ? [{ path: v }] : [];
			else if (v === null) delete raw.library[k];
		}
	}
	// The old default list (saved out by earlier versions) gains the sources added since.
	const src = raw?.subtitles?.sources;
	if (Array.isArray(src) && src.length === 2 && src[0] === "subhd" && src[1] === "assrt") raw.subtitles.sources = [...DEFAULT_SUBTITLE_SOURCES];
	return raw;
}

/** Settings of services that became plugins: where they lived, and the defaults that need not move. */
const SUBTITLE_SITE_SETTINGS: Record<string, string> = {
	subhd_url: "https://subhd.me",
	assrt_url: "https://api.assrt.net",
	opensubtitles_url: "https://api.opensubtitles.com/api/v1",
	subdl_url: "https://api.subdl.com/api/v1",
	subdl_download_url: "https://dl.subdl.com",
	gestdown_url: "https://api.gestdown.info",
	jimaku_url: "https://jimaku.cc/api",
};

const TELEGRAM_API = "https://api.telegram.org";
const BANGUMI_API = "https://api.bgm.tv";

/** A chat channel's owner found in old settings; pairing now lives in the database (docs/plugins.md §12.2). */
export type MovedOwner = { channel: string; owner: string };

/** One-time move of a config file's old keys under `plugins.<id>` (docs/plugins.md §12.2). True when it changed anything. */
function moveSettingsToPlugins(raw: any, owners: MovedOwner[]): boolean {
	if (typeof raw !== "object" || raw === null) return false;
	let moved = false;
	const plugin = (id: string) => ((raw.plugins ??= {})[id] ??= {});
	if ("jackett" in raw) {
		if (raw.jackett?.url) (plugin("jackett").servers ??= []).push({ url: raw.jackett.url });
		delete raw.jackett;
		moved = true;
	}
	if ("qbittorrent" in raw) {
		if (raw.qbittorrent?.url) plugin("qbittorrent").url = raw.qbittorrent.url;
		if (raw.qbittorrent?.username && raw.qbittorrent.username !== "admin") plugin("qbittorrent").username = raw.qbittorrent.username;
		delete raw.qbittorrent;
		moved = true;
	}
	if ("jellyfin" in raw) {
		const j = raw.jellyfin ?? {};
		for (const key of ["url", "public_url", "watch_users"]) if (j[key] !== undefined && j[key] !== "" && !(Array.isArray(j[key]) && !j[key].length)) plugin("jellyfin")[key] = j[key];
		delete raw.jellyfin;
		moved = true;
	}
	if ("bangumi" in raw) {
		if (raw.bangumi?.base_url && raw.bangumi.base_url !== BANGUMI_API) plugin("bangumi").base_url = raw.bangumi.base_url;
		delete raw.bangumi;
		moved = true;
	}
	// A path map now belongs to a provider, by its id: a downloader's, or a media server's.
	for (const [old, under] of [["qbittorrent", "downloaders"], ["jellyfin", "media_servers"]] as const) {
		if (!raw.path_maps || typeof raw.path_maps !== "object" || !(old in raw.path_maps)) continue;
		const map = raw.path_maps[old];
		if (Array.isArray(map) && map.length) (raw.path_maps[under] ??= {})[old] ??= map;
		delete raw.path_maps[old];
		moved = true;
	}
	if ("telegram" in raw) {
		if (raw.telegram?.api_url && raw.telegram.api_url !== TELEGRAM_API) plugin("telegram").api_url = raw.telegram.api_url;
		if (raw.telegram?.owner_id) owners.push({ channel: "telegram", owner: String(raw.telegram.owner_id) });
		delete raw.telegram;
		moved = true;
	}
	for (const [key, standard] of Object.entries(SUBTITLE_SITE_SETTINGS)) {
		if (!raw.subtitles || !(key in raw.subtitles)) continue;
		if (raw.subtitles[key] !== standard) plugin("subtitle-sites")[key] = raw.subtitles[key];
		delete raw.subtitles[key];
		moved = true;
	}
	return moved;
}

/** Fill defaults and validate. Throws a ReelixError listing every problem. */
export function parseConfig(raw: unknown): Config {
	const v = Value.Default(ConfigSchema, migrateConfig(Value.Clone(raw ?? {})));
	const errors: { instancePath?: string; message: string }[] = [...Value.Errors(ConfigSchema, v)];
	if (!errors.length) {
		const config = v as Config;
		const publicUrl = config.web.public_url;
		if (publicUrl !== undefined) {
			if (!validGuestOrigin(publicUrl) || !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(publicUrl)) {
				errors.push({ instancePath: "/web/public_url", message: "must be an HTTP or HTTPS origin without credentials, path, query or fragment" });
			} else config.web.public_url = new URL(publicUrl).origin;
		}
		if (config.browser.cdp && !validCdpAddress(config.browser.cdp)) {
			errors.push({ instancePath: "/browser/cdp", message: "must be an absolute HTTP, HTTPS, WS or WSS address" });
		}
		const guestUrl = config.web.guest_url?.trim();
		if (guestUrl && !validGuestOrigin(guestUrl)) errors.push({ instancePath: "/web/guest_url", message: "must be an HTTP or HTTPS origin without credentials, path, query or fragment" });
		for (const [k, folders] of Object.entries((v as Config).library)) {
			if (folders.filter((f) => f.default).length > 1) errors.push({ instancePath: `/library/${k}`, message: "has more than one default folder" });
			if (new Set(folders.map((f) => f.path)).size < folders.length) errors.push({ instancePath: `/library/${k}`, message: "lists the same folder twice" });
		}
		const folder = strategyFolderProblem(v as Config);
		if (folder) errors.push({ instancePath: "/strategy/folder", message: folder });
		try {
			validateScheduleTime(config.schedule.nightly_at);
		} catch (e) {
			errors.push({ instancePath: "/schedule/nightly_at", message: (e as Error).message });
		}
		if (config.schedule.timezone !== undefined) {
			try {
				validateTimeZone(config.schedule.timezone);
			} catch (e) {
				errors.push({ instancePath: "/schedule/timezone", message: (e as Error).message });
			}
		}
	}
	if (errors.length) {
		throw new ReelixError(
			"config_invalid",
			"config.yaml is invalid: " + errors.map((e) => `${(e as { instancePath?: string }).instancePath || "/"} ${e.message}`).join("; "),
		);
	}
	return v as Config;
}

/** Inside the folder, or the folder itself, by the paths' names. */
const inside = (child: string, parent: string) => {
	const c = resolve(child);
	const p = resolve(parent);
	return c === p || c.startsWith(p.endsWith("/") ? p : `${p}/`);
};

/**
 * Why the tracker strategy's folder cannot be saved (docs/tracker-strategy.md §3): it must be inside the media folder, and
 * apart from the download folder and every library folder, neither in one nor holding one. Links are followed where it is used.
 */
function strategyFolderProblem(c: Config): string | undefined {
	const f = c.strategy.folder?.trim();
	if (f === undefined) return undefined;
	if (!f.startsWith("/")) return "must be an absolute path";
	if (!inside(f, c.media_root) || resolve(f) === resolve(c.media_root)) return `must be a folder inside the media folder ${c.media_root}`;
	const others = [...(c.downloads ? [c.downloads] : []), ...Object.values(c.library).flatMap((l) => l.map((x) => x.path))];
	const clash = others.find((o) => inside(f, o) || inside(o, f));
	return clash ? `must be apart from the download folder and every library folder (it meets ${clash})` : undefined;
}

function validGuestOrigin(s: string): boolean {
	try {
		const u = new URL(s);
		return (u.protocol === "http:" || u.protocol === "https:") && u.href === `${u.origin}/`;
	} catch {
		return false;
	}
}

function validCdpAddress(address: string): boolean {
	try {
		return /^(?:https?|wss?):\/\//i.test(address) && !/[\s\\]/.test(address) && !!new URL(address).hostname;
	} catch {
		return false;
	}
}

function moveBrowserSettings(raw: Record<string, any>): boolean {
	const legacy = raw?.plugins?.browser;
	if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return false;
	const keys = Object.keys(ConfigSchema.properties.browser.properties).filter((key) => Object.hasOwn(legacy, key));
	if (!keys.length) return false;
	const browser = Object.hasOwn(raw, "browser") ? raw.browser : (raw.browser = {});
	if (!browser || typeof browser !== "object" || Array.isArray(browser)) return false;
	for (const key of keys) {
		if (!Object.hasOwn(browser, key)) browser[key] = legacy[key];
		delete legacy[key];
	}
	if (!Object.keys(legacy).length) delete raw.plugins.browser;
	return true;
}

export function removeLegacyProgrammeSchedule(raw: Record<string, any>): boolean {
	const schedule = raw?.schedule;
	if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) return false;
	const removed = Object.hasOwn(schedule, "programme_day") || Object.hasOwn(schedule, "programme_at");
	delete schedule.programme_day;
	delete schedule.programme_at;
	return removed;
}

/** `keepOwner` stores an owner found in old settings; it runs before the old file is replaced. */
export function loadConfig(p: DataPaths, keepOwner: (o: MovedOwner) => void): { config: Config; warning?: string } {
	if (!existsSync(p.config)) return { config: parseConfig({}) };
	const text = readFileSync(p.config, "utf8");
	const read = (yaml: string) => {
		const raw = YAML.parse(yaml) ?? {};
		const owners: MovedOwner[] = [];
		const browserMoved = moveBrowserSettings(raw);
		const programmeRemoved = removeLegacyProgrammeSchedule(raw);
		const moved = moveSettingsToPlugins(raw, owners) || browserMoved || programmeRemoved;
		const config = parseConfig(raw);
		owners.forEach(keepOwner);
		return { config, moved };
	};
	try {
		const { config, moved } = read(text);
		if (moved) saveConfig(p, config);
		else writeFileSync(p.configGood, text);
		return { config };
	} catch (e) {
		// Keep the last good version and say what was wrong.
		if (existsSync(p.configGood)) {
			const { config } = read(readFileSync(p.configGood, "utf8"));
			return { config, warning: `config.yaml was edited and is invalid; using the last good version. ${(e as Error).message}` };
		}
		throw e;
	}
}

export function saveConfig(p: DataPaths, config: Config): void {
	parseConfig(config);
	const doc = new YAML.Document(config);
	const text = "# Reelix settings. Edit by hand or with `reelix config set`. Secrets live in secrets.yaml.\n" + doc.toString();
	mkdirSync(dirname(p.config), { recursive: true });
	const tmp = p.config + ".tmp";
	// Reelix's user only, like the rest of the data folder (docs/plugins.md §11.3); the agent has `reelix config`.
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, p.config);
	writeFileSync(p.configGood, text, { mode: 0o600 });
}

/** The web app's own address, or one the owner listed: the only pages that may talk to this Reelix. */
export function originAllowed(app: { config: Config }, origin: string, host: string | undefined): boolean {
	try {
		return new URL(origin).host === host || app.config.web.allowed_origins.includes(origin) || app.config.web.public_url === origin;
	} catch {
		return false;
	}
}

/** Path segments that would walk into an object's prototype instead of its data. */
const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const isUnsafePath = (keys: string[]) => keys.some((k) => UNSAFE_SEGMENTS.has(k));

/** Whether a dotted path names a real setting (records accept any key below them). */
export function isKnownConfigPath(path: string): boolean {
	return configSchemaAt(path) !== undefined;
}

/** The schema of a setting: `"open"` inside a map whose keys are free (a plugin's settings), `undefined` when there is none. */
function configSchemaAt(path: string): { type?: string } | "open" | undefined {
	const keys = path.split(".");
	if (isUnsafePath(keys)) return undefined;
	let s: any = ConfigSchema;
	for (const k of keys) {
		if (s?.type === "object" && s.properties && Object.hasOwn(s.properties, k)) s = s.properties[k];
		else if (s?.patternProperties || (s?.type === "object" && s.additionalProperties && typeof s.additionalProperties === "object")) return "open";
		else if (s?.type === "array" && /^\d+$/.test(k)) s = s.items;
		else return undefined;
	}
	return s;
}

/** Get a value by dotted path, e.g. "limits.shell_timeout_s". */
export function getPath(obj: unknown, path: string): unknown {
	const keys = path.split(".");
	if (isUnsafePath(keys)) return undefined;
	let cur: unknown = obj;
	for (const k of keys) {
		if (cur == null || typeof cur !== "object") return undefined;
		cur = (cur as Record<string, unknown>)[k];
	}
	return cur;
}

/** The dotted paths whose value differs between two settings objects. */
export function changedPaths(before: unknown, after: unknown, prefix = ""): string[] {
	const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
	if (isObject(before) && isObject(after)) return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((k) => changedPaths(before[k], after[k], prefix ? `${prefix}.${k}` : k));
	return JSON.stringify(before) === JSON.stringify(after) ? [] : [prefix];
}

export function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
	const keys = path.split(".");
	if (isUnsafePath(keys)) throw new ReelixError("invalid_path", `"${path}" is not a usable name.`);
	let cur: Record<string, unknown> = obj;
	keys.slice(0, -1).forEach((k, i) => {
		// A number as the next key means a list: plugins.jackett.servers.0.url
		if (cur[k] == null || typeof cur[k] !== "object") cur[k] = /^\d+$/.test(keys[i + 1]!) ? [] : {};
		cur = cur[k] as Record<string, unknown>;
	});
	const last = keys[keys.length - 1]!;
	if (value === undefined) delete cur[last];
	else cur[last] = value;
}

type ConfigAndSecrets = { config: Config; secrets: Secrets };

/**
 * Settings that are the owner's even within `config.set`: where Reelix and its plugins connect (changing
 * one can send a secret elsewhere), and the agent's own spending and time limits.
 */
const OWNER_SETTINGS = new Set(["plugins", "proxy", "browser", "web", "mcp", "limits", "downloader", "media_server", "translator", "speech", "library", "strategy"]);
/** A service's address, and the secrets Reelix sends to it. */
const SERVICE_SECRETS: [url: string, secrets: string[]][] = [
	["magpie.url", ["magpie.api_key", "magpie.admin_key", "magpie.new_provider_key"]],
	["tmdb.base_url", ["tmdb.api_key"]],
];

/** Whether this change is the owner's alone (docs/plugins.md §11.2). An address no secret goes to yet is not. */
function settingNeedsOwner(c: ConfigAndSecrets, path: string, value: unknown): boolean {
	if (OWNER_SETTINGS.has(path.split(".")[0]!)) return true;
	const next = structuredClone(c.config) as Record<string, unknown>;
	setPath(next, path, value);
	return SERVICE_SECRETS.some(([url, secrets]) => secrets.some((s) => c.secrets[s]) && getPath(c.config, url) !== getPath(next, url));
}

/** What a `config.set` would do, after refusing what it can never do. */
export function configChange(c: ConfigAndSecrets & { plugins?: { list(): { secrets: string[]; managedSecrets: string[] }[] } }, i: { path: string; value?: unknown }): { value: unknown; needsOwner: boolean } {
	if (i.path.startsWith("secrets") || Object.hasOwn(KNOWN_SECRETS, i.path) || c.plugins?.list().some((p) => p.secrets.includes(i.path) || p.managedSecrets.includes(i.path))) throw new ReelixError("use_secret", `"${i.path}" is a secret; use secret.set (the secret field), not config.`);
	if (!isKnownConfigPath(i.path)) throw new ReelixError("unknown_setting", `There is no setting "${i.path}". See \`reelix config show\`.`);
	const schema = configSchemaAt(i.path);
	const numeric = typeof schema === "object" && (schema.type === "number" || schema.type === "integer");
	// A number typed as text must be a plain one: "100.000", "100,000" or "1e3" would otherwise parse as some other number.
	if (numeric && typeof i.value === "string" && i.value.trim() && !(schema.type === "integer" ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/).test(i.value.trim())) throw new ReelixError("bad_value", `"${i.value}" is not a ${schema.type === "integer" ? "whole number" : "number"} for "${i.path}".`);
	const value = i.value === "" || i.value === null ? undefined : typeof i.value === "string" ? parseLooseValue(i.value) : i.value;
	if (i.path === "proxy.models" || i.path.startsWith("proxy.models.")) {
		const entries = i.path === "proxy.models" ? Object.entries((value ?? {}) as Record<string, unknown>) : value === undefined ? [] : [[i.path.slice(13), value] as const];
		for (const [provider, v] of entries) if (v !== "default" && v !== "none" && !isProxyAddress(v)) throw new ReelixError("bad_value", `The proxy for model provider "${provider}" must be "default", "none", or an address such as http://192.168.1.2:7890.`);
	}
	if (i.path === "schedule.nightly_at" && value !== undefined) validateScheduleTime(value as string);
	if (i.path === "schedule.timezone" && value !== undefined) validateTimeZone(value as string);
	if (i.path === "schedule" && value !== undefined && typeof value === "object" && !Array.isArray(value)) {
		const schedule = value as Record<string, unknown>;
		if (schedule.nightly_at !== undefined) validateScheduleTime(schedule.nightly_at as string);
		if (schedule.timezone !== undefined) validateTimeZone(schedule.timezone as string);
	}
	return { value, needsOwner: settingNeedsOwner(c, i.path, value) };
}

function isProxyAddress(v: unknown): boolean {
	if (typeof v !== "string") return false;
	try {
		return ["http:", "https:", "socks:", "socks5:"].includes(new URL(v).protocol);
	} catch {
		return false;
	}
}

/** Parse a CLI value: JSON if it parses, otherwise a plain string. */
export function parseLooseValue(s: string): unknown {
	try {
		return JSON.parse(s);
	} catch {
		return s;
	}
}

// ---------------------------------------------------------------- secrets

export type Secrets = Record<string, string>;

export const KNOWN_SECRETS: Record<string, string> = {
	"tmdb.api_key": "TMDB API key (v3) or read access token",
	"magpie.api_key": "magpie gateway key (optional: a model router; set a spending limit on this key in magpie)",
	"magpie.admin_key": "a second magpie gateway key the owner allowed to manage magpie (lets Reelix change routing groups and providers, carefully)",
	"magpie.new_provider_key": "a provider's API key waiting to be added to magpie (used once, then deleted)",
	"web.password_hash": "Web UI password hash",
	"web.session_secret": "Web UI session signing secret",
};

/** Secrets of services that became plugins (docs/plugins.md §12.2). */
const MOVED_SECRETS: Record<string, string> = {
	"jackett.api_key": "plugins.jackett.servers.0.api_key",
	// Jackett's keys became one per server (docs/settings.md, "Jackett").
	"plugins.jackett.api_key": "plugins.jackett.servers.0.api_key",
	"plugins.jackett.api_key_2": "plugins.jackett.servers.1.api_key",
	"plugins.jackett.api_key_3": "plugins.jackett.servers.2.api_key",
	"qbittorrent.password": "plugins.qbittorrent.password",
	"jellyfin.api_key": "plugins.jellyfin.api_key",
	"assrt.token": "plugins.subtitle-sites.assrt_token",
	"opensubtitles.api_key": "plugins.subtitle-sites.opensubtitles_api_key",
	"opensubtitles.username": "plugins.subtitle-sites.opensubtitles_username",
	"opensubtitles.password": "plugins.subtitle-sites.opensubtitles_password",
	"subdl.api_key": "plugins.subtitle-sites.subdl_api_key",
	"jimaku.api_key": "plugins.subtitle-sites.jimaku_api_key",
	"telegram.bot_token": "plugins.telegram.bot_token",
	"push.vapid_private": "plugins.push.vapid_private",
};

export function loadSecrets(p: DataPaths): Secrets {
	if (!existsSync(p.secrets)) return {};
	const raw = YAML.parse(readFileSync(p.secrets, "utf8")) ?? {};
	const out: Secrets = {};
	const walk = (o: unknown, prefix: string) => {
		if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) walk(v, prefix ? `${prefix}.${k}` : k);
		else if (o != null && prefix) out[prefix] = String(o);
	};
	walk(raw, "");
	let moved = false;
	for (const [from, to] of Object.entries(MOVED_SECRETS)) {
		if (out[from] === undefined) continue;
		out[to] ??= out[from]!;
		delete out[from];
		moved = true;
	}
	if (moved) saveSecrets(p, out);
	return out;
}

export function saveSecrets(p: DataPaths, secrets: Secrets): void {
	const nested: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(secrets).sort()) setPath(nested, k, v);
	const tmp = p.secrets + ".tmp";
	writeFileSync(tmp, "# Reelix secrets. Readable only by Reelix's user. Do not paste into chat.\n" + YAML.stringify(nested), { mode: 0o600 });
	renameSync(tmp, p.secrets);
	chmodSync(p.secrets, 0o600);
}

/** Commit settings and secrets together. After interruption, finish before either file is loaded. */
export function saveSettingsAndSecrets(paths: DataPaths, config: Config, secrets: Secrets): void {
	const tmp = paths.settingsRecovery + ".tmp";
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, JSON.stringify({ config, secrets }), { flush: true });
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, paths.settingsRecovery);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
	recoverSettings(paths);
}

export function recoverSettings(paths: DataPaths): void {
	rmSync(paths.settingsRecovery + ".tmp", { force: true });
	if (!existsSync(paths.settingsRecovery)) return;
	let config: Config;
	let secrets: Secrets;
	try {
		const journal = JSON.parse(readFileSync(paths.settingsRecovery, "utf8"));
		if (!journal.config || typeof journal.config !== "object" || Array.isArray(journal.config) ||
			!journal.secrets || typeof journal.secrets !== "object" || Array.isArray(journal.secrets) ||
			Object.entries(journal.secrets).some(([key, value]) => isUnsafePath(key.split(".")) || typeof value !== "string")) {
			throw new Error();
		}
		config = parseConfig(journal.config);
		secrets = journal.secrets;
	} catch {
		throw new ReelixError("settings_recovery", "The settings recovery file is invalid.");
	}
	saveConfig(paths, config);
	saveSecrets(paths, secrets);
	unlinkSync(paths.settingsRecovery);
}

// ---------------------------------------------------------------- path maps

export type PathMapEntry = { theirs: string; ours: string };

export function underPrefix(path: string, prefix: string): string | undefined {
	const pre = prefix.replace(/\/+$/, "");
	if (path === pre) return "";
	if (path.startsWith(pre + "/")) return path.slice(pre.length);
	return undefined;
}

/** Translate a path as another service reports it into one Reelix can open. Longest prefix wins. */
export function toOurs(maps: PathMapEntry[], theirs: string): string {
	let best: { rest: string; m: PathMapEntry } | undefined;
	for (const m of maps) {
		const rest = underPrefix(theirs, m.theirs);
		if (rest !== undefined && (!best || m.theirs.length > best.m.theirs.length)) best = { rest, m };
	}
	return best ? (best.m.ours.replace(/\/+$/, "") + best.rest || "/") : theirs;
}

export function toTheirs(maps: PathMapEntry[], ours: string): string {
	let best: { rest: string; m: PathMapEntry } | undefined;
	for (const m of maps) {
		const rest = underPrefix(ours, m.ours);
		if (rest !== undefined && (!best || m.ours.length > best.m.ours.length)) best = { rest, m };
	}
	return best ? (best.m.theirs.replace(/\/+$/, "") + best.rest || "/") : ours;
}

/** A proxy address as the summary shows it: a name and password written into it (`http://name:password@host`) are left out. */
const withoutLogin = (address: string) => address.replace(/\/\/[^/@\s]*@/, "//[login]@");

/** Project settings for read responses and ledger entries without exposing CDP credentials. */
export function redactBrowserSetting(path: string | undefined, value: unknown): unknown {
	if (path === "browser.cdp") return typeof value === "string" ? withoutLogin(value) : value;
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	if (path === "browser") {
		const browser = value as Record<string, unknown>;
		return Object.hasOwn(browser, "cdp") ? { ...browser, cdp: redactBrowserSetting("browser.cdp", browser.cdp) } : value;
	}
	if (path === undefined && Object.hasOwn(value, "browser")) {
		const config = value as Record<string, unknown>;
		return { ...config, browser: redactBrowserSetting("browser", config.browser) };
	}
	return value;
}

/**
 * Summary of settings for the system prompt and `reelix config show`. Never includes secrets. Each running
 * plugin describes itself in one line (its manifest's `describe`), marked as outside text (docs/plugins.md §10.7).
 */
export function describeConfig(app: Reelix): string {
	const c = app.config;
	const has = (k: string) => (app.secrets[k] ? "set" : "missing");
	return [
		`downloads: ${c.downloads ?? "(not set)"}`,
		...((["movies", "shows", "anime"] as const).map((k) => `library ${k}: ${c.library[k].map((f) => `${f.path}${f.name ? ` (${f.name})` : ""}${f.default ? " [default]" : ""}${f.rules?.length ? ` rules ${JSON.stringify(f.rules.map((r) => r.when))}` : ""}`).join("; ") || (k === "anime" && c.library.shows.length ? "(the shows' folders)" : "-")}`)),
		`downloader: ${c.downloader}; path map ${JSON.stringify(c.path_maps.downloaders[c.downloader] ?? [])}`,
		`media server: ${c.media_server}; path map ${JSON.stringify(c.path_maps.media_servers[c.media_server] ?? [])}`,
		`players: ${c.players.join(" > ")}`,
		`language: ${c.language ?? "not set (English for messages; the web UI follows the browser)"}; TMDB metadata in ${TMDB_LOCALES[c.language ?? "en"]}`,
		`tmdb: key ${has("tmdb.api_key")}`,
		`proxy: ${c.proxy.default ? withoutLogin(c.proxy.default) : "none"} for [${c.proxy.use_for.join(", ")}]${Object.keys(c.proxy.models).length ? `; models: ${Object.entries(c.proxy.models).map(([p, v]) => `${p} → ${withoutLogin(v)}`).join(", ")}` : ""}`,
		`subtitles: sources ${c.subtitles.sources.join(" > ")}; languages ${(c.subtitles.languages?.length ? c.subtitles.languages : ["(from the owner's language)"]).join(" > ")}`,
		`models: ${MODEL_ROLES.map((r) => `${r}=${c.models.roles[r].length ? c.models.roles[r].join(" > ") : ROLE_PARENT[r] ? `(as ${ROLE_PARENT[r]})` : "(pi default)"}`).join("; ")}${c.magpie.url ? `; magpie at ${c.magpie.url} (key ${has("magpie.api_key")}, admin key ${has("magpie.admin_key")})` : ""}`,
		`browser: ${c.browser.provider || "builtin"}${c.browser.cdp ? ` (owner CDP: ${withoutLogin(c.browser.cdp)})` : ""}`,
		`translator: ${c.translator}`,
		`speech (listening to the owner's voice): ${c.speech || "none"}`,
		`tracker strategy: ${c.strategy.folder && c.strategy.budget_gb && c.strategy.keep_free_gb !== undefined ? `folder ${c.strategy.folder}, budget ${c.strategy.budget_gb} GB, keep ${c.strategy.keep_free_gb} GB free, at most ${c.strategy.max_torrents} torrents, upload ${c.strategy.upload_kib ? `${c.strategy.upload_kib} KiB/s` : "unlimited"}` : "off (the owner sets its folder, budget and free space in Settings)"}`,
		`limits: background $${c.limits.background_daily_usd}/day and ${c.limits.background_daily_tokens} tokens/day; plugins $${c.limits.plugin_daily_usd}/day each unless set on their page; "For you" $${c.limits.suggestions_daily_usd}/day; shell ${c.limits.shell_timeout_s}s default`,
		...(app.plugins?.describe() ?? []).map((d) => `plugin ${d.plugin}: ${outsideLine(d.line, 300)}`),
	].join("\n");
}
