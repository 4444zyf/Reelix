import { EventEmitter } from "node:events";
import type { PluginEvents } from "@reelix/plugin";
import { existsSync, mkdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { TmdbClient } from "./clients/tmdb.ts";
import {
	type Config,
	type DataPaths,
	type MovedOwner,
	type Secrets,
	changedPaths,
	dataPaths,
	ensureDataDirs,
	getPath,
	loadConfig,
	loadSecrets,
	parseConfig,
	recoverSettings,
	saveConfig,
	saveSecrets,
	saveSettingsAndSecrets,
	setPath,
	TMDB_LOCALES,
} from "./config.ts";
import { adoptChannelOwner } from "./channels.ts";
import { type Db, openDb } from "./db.ts";
import { proxyFor } from "./http.ts";
import { addInbox } from "./inbox.ts";
import { HookHub } from "./hooks.ts";
import { tr } from "./i18n.ts";
import { NotificationDispatcher } from "./notify.ts";
import { CORE_OPERATIONS } from "./ops/index.ts";
import type { Check, CheckResult } from "./doctor.ts";
import type { PluginCardKind, PluginControl } from "./plugins.ts";
import { OperationRegistry } from "./registry.ts";
import { SeamHub } from "./seams.ts";
import { boundTrackerSecrets, displacedTrackerSecrets, newTrackerDuplicate, verifiedTrackerSecrets } from "./tracker-settings.ts";
import { ReelixError } from "./util.ts";

export type AppEvent =
	| { type: "plugin-screen"; plugin: string; change: "badge" | "changed" }
	| { type: "action"; action: Record<string, unknown> }
	| { type: "download"; hash: string; state: string; progress?: number }
	| { type: "inbox"; id: string; status: string }
	| { type: "config" }
	| { type: "notice"; level: "info" | "warn" | "error"; text: string }
	| { type: string; [k: string]: unknown };

/** The events plugins can listen to (docs/plugins.md §9). The internal stream above is not one of them. */
export type PluginEventMap = { [E in keyof PluginEvents]: [PluginEvents[E]] };
export const PLUGIN_EVENTS: readonly string[] = ["config.changed", "download.filed", "session.ended"] satisfies (keyof PluginEventMap)[];

type ConfigSnapshot = { exists: boolean; mtimeMs: number; ino: number; size: number };

/**
 * The core's shared state: settings, secrets, database, clients, event bus.
 * No pi, no HTTP server (§3.1).
 */
export class Reelix {
	paths: DataPaths;
	db: Db;
	config: Config;
	secrets: Secrets = {};
	configWarning?: string;
	/** What this process is running on which model right now (set by the agent host; docs/magpie.md). */
	modelsInUse?: () => { actor: string; spec: string; label: string }[];
	/** The running server's plugins; absent when the CLI works without a server. */
	plugins?: PluginControl;
	/** Every operation of this running Reelix (docs/plugins.md §15). */
	operations = new OperationRegistry(CORE_OPERATIONS);
	/** Providers of the seams, registered by plugins. */
	seams = new SeamHub(this);
	/** Hooks plugins take part in. */
	hooks = new HookHub(this);
	/** Sends what needs the owner to every notifier; started with the plugins. */
	notifications = new NotificationDispatcher(this);
	private otherSecrets = new Map<string, string>();
	/** Chat card kinds registered by plugins, as `<plugin>.<kind>` (docs/plugins.md §12.3). */
	cards = new Map<string, PluginCardKind>();
	/** Doctor checks registered by plugins, by check name, with the plugin that registered each. */
	checks = new Map<string, { plugin: string; run: (o: { quick: boolean }) => Promise<CheckResult | undefined> }>();
	/** Each plugin's last check results, until the plugin restarts. */
	lastChecks = new Map<string, { at: string; results: Check[] }>();
	events = new EventEmitter();
	pluginEvents = new EventEmitter<PluginEventMap>();
	private clients = new Map<string, unknown>();
	private watcher?: FSWatcher;
	private configWatchTimer?: ReturnType<typeof setTimeout>;
	private configSnapshot: ConfigSnapshot = { exists: false, mtimeMs: 0, ino: 0, size: 0 };

	constructor(root?: string) {
		this.paths = dataPaths(root);
		ensureDataDirs(this.paths);
		recoverSettings(this.paths);
		this.db = openDb(this.paths.db);
		const { config, warning } = loadConfig(this.paths, this.keepOwner);
		this.config = config;
		this.configWarning = warning;
		this.readSecrets();
		this.events.setMaxListeners(100);
		this.pluginEvents.setMaxListeners(100);
	}

	private readSecrets(): void {
		const { secrets, dropped, migrated } = verifiedTrackerSecrets(this.config, loadSecrets(this.paths));
		this.secrets = secrets;
		if (dropped || migrated) saveSecrets(this.paths, boundTrackerSecrets(this.config, secrets));
		if (dropped) {
			addInbox(this, {
				kind: "notice", title: tr(this, "plugins.trackerLoginTitle"), body: tr(this, "plugins.trackerLoginBody"),
				dedupeKey: "tracker-login-origin", payload: { urgent: true },
			});
		}
	}

	private keepOwner = (o: MovedOwner) => adoptChannelOwner(this.db, o);

	emit(e: AppEvent): void {
		this.events.emit("event", e);
	}

	private readConfigSnapshot(): ConfigSnapshot {
		try {
			const s = statSync(this.paths.config);
			return { exists: true, mtimeMs: s.mtimeMs, ino: s.ino, size: s.size };
		} catch {
			return { exists: false, mtimeMs: 0, ino: 0, size: 0 };
		}
	}

	private sameConfigSnapshot(a: ConfigSnapshot, b: ConfigSnapshot): boolean {
		return a.exists === b.exists && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.size === b.size;
	}

	/** Notice hand edits of config.yaml (§10): validate, keep the last good version if invalid. */
	watchConfig(): void {
		if (this.watcher) return;
		const configName = basename(this.paths.config);
		const dir = dirname(this.paths.config);
		mkdirSync(dir, { recursive: true });
		this.configSnapshot = this.readConfigSnapshot();
		this.watcher = watch(dir, (_event, filename) => {
			if (filename !== null && filename !== undefined) {
				const name = typeof filename === "string" ? filename : Buffer.from(filename).toString("utf8");
				if (name && name !== configName) return;
			}
			if (this.configWatchTimer) clearTimeout(this.configWatchTimer);
			this.configWatchTimer = setTimeout(() => {
				this.configWatchTimer = undefined;
				try {
					const next = this.readConfigSnapshot();
					if (this.sameConfigSnapshot(next, this.configSnapshot)) return;
					this.configSnapshot = next;
					this.reload();
					if (this.configWarning) this.emit({ type: "notice", level: "warn", text: this.configWarning });
				} catch {
					/* file mid-write */
				}
			}, 150);
			this.configWatchTimer.unref?.();
		});
	}

	reload(): void {
		recoverSettings(this.paths);
		const before = this.config;
		const secretsBefore = this.secrets;
		const { config, warning } = loadConfig(this.paths, this.keepOwner);
		this.config = config;
		this.configWarning = warning;
		this.configSnapshot = this.readConfigSnapshot();
		this.readSecrets();
		this.configApplied(before);
		const changed = changedPaths(secretsBefore, this.secrets);
		if (changed.length) this.emit({ type: "secrets", keys: changed });
	}

	private configApplied(before: Config): void {
		this.clients.clear();
		this.emit({ type: "config" });
		const paths = changedPaths(before, this.config);
		if (paths.length) this.pluginEvents.emit("config.changed", { paths });
	}

	getConfig(path: string): unknown {
		return getPath(this.config, path);
	}

	setConfig(path: string, value: unknown): Config {
		const next = structuredClone(this.config) as Record<string, unknown>;
		setPath(next, path, value);
		const parsed = parseConfig(next);
		return this.applySettings(parsed, {});
	}

	/** A validated plugin Settings form or settings update, including its positional secret remaps. */
	applyPluginSettings(id: string, value: unknown, changes: Record<string, string | undefined>): void {
		if (value === undefined) {
			if (Object.keys(changes).length) this.setSecrets(changes, id);
		} else {
			const next = parseConfig({ ...this.config, plugins: { ...this.config.plugins, [id]: value } });
			this.applySettings(next, changes, id);
		}
	}

	private applySettings(parsed: Config, changes: Record<string, string | undefined>, byPlugin?: string): Config {
		this.assertSettingsWritable();
		if (newTrackerDuplicate(this.config.plugins.sites, parsed.plugins.sites)) {
			throw new ReelixError("duplicate_tracker", tr(this, "plugins.trackerDuplicate"));
		}
		const displaced = new Set(displacedTrackerSecrets(this.config, parsed, this.secrets));
		const removals = Object.fromEntries([...displaced].map((key) => [key, undefined]));
		// A remapped or newly entered secret may equal the value previously stored at that index.
		changes = Object.fromEntries(Object.entries({ ...removals, ...changes })
			.filter(([key, value]) => displaced.has(key) || this.secrets[key] !== value));
		const changed = Object.keys(changes).length > 0;
		const nextSecrets = changed ? this.changedSecrets(changes) : this.secrets;
		try {
			if (changed) saveSettingsAndSecrets(this.paths, parsed, boundTrackerSecrets(parsed, nextSecrets));
			else saveConfig(this.paths, parsed);
		} catch (error) {
			if (existsSync(this.paths.settingsRecovery)) throw new ReelixError("outcome_unknown", tr(this, "plugins.settingsRecovery"));
			throw error;
		}
		this.configSnapshot = this.readConfigSnapshot();
		const before = this.config;
		this.config = parsed;
		this.secrets = nextSecrets;
		this.configWarning = undefined;
		this.configApplied(before);
		if (changed) this.emit({ type: "secrets", keys: Object.keys(changes), byPlugin });
		return parsed;
	}

	private assertSettingsWritable(): void {
		if (existsSync(this.paths.settingsRecovery)) throw new ReelixError("settings_recovery", tr(this, "plugins.settingsRecovery"));
	}

	private changedSecrets(changes: Record<string, string | undefined>): Secrets {
		const next = { ...this.secrets };
		for (const [key, value] of Object.entries(changes)) {
			if (value === undefined || value === "") delete next[key];
			else next[key] = value;
		}
		return next;
	}

	/** `byPlugin`: the plugin stored it itself, and need not restart for it. */
	setSecret(key: string, value: string | undefined, byPlugin?: string): void {
		this.setSecrets({ [key]: value }, byPlugin);
	}

	/** Several secrets in one write; undefined or "" removes one. */
	setSecrets(changes: Record<string, string | undefined>, byPlugin?: string): void {
		this.assertSettingsWritable();
		const next = this.changedSecrets(changes);
		saveSecrets(this.paths, boundTrackerSecrets(this.config, next));
		this.secrets = next;
		this.clients.clear();
		this.emit({ type: "secrets", keys: Object.keys(changes), byPlugin });
	}

	/** A secret that lives outside secrets.yaml (the owner's socket token): `redact` blanks it too. */
	addRedaction(name: string, value: string): void {
		this.otherSecrets.set(name, value);
	}

	/** Blank known secret values out of text before it reaches the model (§9). A cheap filter, not a guarantee. */
	redact(text: string): string {
		let out = text;
		for (const [k, v] of [...Object.entries(this.secrets), ...this.otherSecrets]) {
			if (!v || v.length < 6 || k === "web.password_hash") continue;
			if (out.includes(v)) out = out.split(v).join(`[secret:${k}]`);
		}
		// API keys embedded in URLs (Jackett links, passkeys)
		out = out.replace(/([?&](?:apikey|api_key|passkey|token|jackett_apikey)=)[^&\s"']+/gi, "$1[redacted]");
		// Both parts of the configured CDP login are private, including username-only addresses.
		const cdpLogin = /^((?:https?|wss?):\/\/)[^/@\s]+@/i.exec(this.config.browser.cdp);
		if (cdpLogin) out = out.split(cdpLogin[0]).join(cdpLogin[1] + "[redacted]@");
		// Bearer tokens, and a password written into another service address.
		out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, "$1[redacted]").replace(/rxm_[A-Za-z0-9_-]{43}/g, "[redacted]").replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[redacted]@");
		return out;
	}

	private client<T>(name: string, make: () => T): T {
		let c = this.clients.get(name) as T | undefined;
		if (!c) {
			c = make();
			this.clients.set(name, c);
		}
		return c;
	}

	tmdb(): TmdbClient {
		return this.client("tmdb", () => new TmdbClient({ key: this.secrets["tmdb.api_key"] ?? "", baseUrl: this.config.tmdb.base_url, language: TMDB_LOCALES[this.config.language ?? "en"], proxy: proxyFor(this.config, "tmdb") }));
	}

	close(): void {
		if (this.configWatchTimer) {
			clearTimeout(this.configWatchTimer);
			this.configWatchTimer = undefined;
		}
		this.watcher?.close();
		this.watcher = undefined;
		this.db.close();
	}
}
