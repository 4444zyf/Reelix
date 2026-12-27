import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type AppEvent, type ProviderOwner, type Reelix, ReelixError, errorMessage, getInbox, newId } from "@reelix/core";
import type { BrowserAction, BrowserGrant, BrowserTarget } from "@reelix/plugin";
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request } from "playwright-core";
import { abortable, act, click, documentInput, fill, withDownload, goto, locate, navigationUrl, settle, snapshot, snapshotText, waitOnPage } from "./actions.ts";
import { type AccessTab, type BrowserActor, BrowserAuthorization, type TabOwner } from "./auth.ts";
import { findChromium } from "./chromium.ts";
import { type EphemeralLauncher, launchEphemeral, sweepEphemeralRoots } from "./ephemeral-launcher.ts";
import { type Profile, atomicBrowserJson, migrateBrowserProfile, privateDirectory, profilePaths } from "./migration.ts";
import { LOOPBACK_BYPASS, browserProxy } from "./proxy.ts";

let chromiumPromise: Promise<typeof import("playwright-core")["chromium"]> | undefined;
function getChromium() {
	return (chromiumPromise ??= import("playwright-core").then((m) => m.chromium));
}

export const BROWSER = "reelix:browser@1" as const;
export const PLATFORM_BROWSER_OWNER = "reelix:browser";
const BUILTIN = "builtin";
const MAX_HOLD_MS = 35 * 60_000;
const CONTEXT_OPTIONS = { viewport: { width: 1280, height: 860 }, locale: "zh-CN", acceptDownloads: true } as const;

export type InternalBrowserGrant = BrowserGrant & { secret(name: string): { value: string; origin: string } | undefined };

export function publicBrowserGrant(grant: BrowserGrant | undefined): BrowserGrant | undefined {
	return grant && { plugin: grant.plugin, profile: grant.profile, secrets: [...grant.secrets] };
}

export function resolveBrowserProvider(app: Reelix) {
	const id = app.config.browser.provider || BUILTIN;
	const provider = app.seams.provider(BROWSER, id);
	if (!provider?.isOpen()) throw new ReelixError("no_browser", `Browser provider "${id}" is unavailable.`);
	return provider;
}

type ContextSlot = {
	key: string;
	context: BrowserContext;
	folder?: string;
	generation: number;
	proxyKey: string;
	remote?: Browser;
	ephemeral?: EphemeralLauncher;
	ephemeralToken?: symbol | number;
	stop: AbortController;
	closing: boolean;
	timer?: NodeJS.Timeout;
	lastUsedAt: number;
	inFlightPin: number;
	creatingPage: number;
	idle?: () => void;
	tabs: Set<BrowserTab>;
	redactions: Set<string>;
};

type Lease = { expires: number; release(): void };

export type BrowserTab = AccessTab & {
	page: Page;
	slot: ContextSlot;
	leasedAt: number;
	viewers: number;
	holds: Set<Lease>;
	actions: { tail: Promise<unknown> };
	stop: AbortController;
	openerTabId?: string;
	isPopup?: boolean;
	viewportMode: "desktop" | "mobile" | "auto";
	title: string;
	navigationRequest?: Request;
};

type TabView = { id: string; url: string };
type Mouse = { action: "move" | "scroll" | "drag"; x: number; y: number; dx?: number; dy?: number; to_x?: number; to_y?: number };
type TypeTarget = BrowserTarget & { submit?: boolean };
type Screenshot = { path: string; image: { data: string; mimeType: string } };

export interface AgentBrowserCapability {
	tabFor(signal?: AbortSignal): Promise<TabView>;
	newTab(signal?: AbortSignal): Promise<TabView>;
	tabsOf(): TabView[];
	release(): Promise<void>;
	close(tab: string, signal?: AbortSignal): Promise<void>;
	switch(tab: string, signal?: AbortSignal): Promise<void>;
	back(tab: string, signal?: AbortSignal): Promise<string>;
	snapshot(tab: string, signal?: AbortSignal): Promise<string>;
	goto(tab: string, url: string, signal?: AbortSignal): Promise<string>;
	click(tab: string, target: BrowserTarget, options: { double?: boolean; right?: boolean }, signal?: AbortSignal): Promise<string>;
	mouse(tab: string, gesture: Mouse, signal?: AbortSignal): Promise<string>;
	pressKey(tab: string, key: string, signal?: AbortSignal): Promise<string>;
	wait(tab: string, options: { text?: string; seconds?: number }, signal?: AbortSignal): Promise<string>;
	eval(tab: string, expression: string, signal?: AbortSignal): Promise<string>;
	typeText(tab: string, target: TypeTarget, text: string, signal?: AbortSignal): Promise<void>;
	typeSecret(tab: string, target: TypeTarget, name: string, signal?: AbortSignal): Promise<void>;
	screenshotToCwd(tab: string, cwd: string, options: { full?: boolean; ref?: string }, signal?: AbortSignal): Promise<Screenshot>;
	downloadToCwd(tab: string, target: BrowserTarget, cwd: string, signal?: AbortSignal): Promise<string>;
	uploadFromCwd(tab: string, target: BrowserTarget, path: string, cwd: string, signal?: AbortSignal): Promise<string>;
	waitForAnswer(tab: string, inboxId: string, minutes: number, signal?: AbortSignal): Promise<string | undefined>;
}

async function contained(cwd: string, path: string): Promise<string> {
	const base = await realpath(cwd);
	const file = await realpath(join(base, path));
	const rel = relative(base, file);
	if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new ReelixError("refused", "Use a file inside the working folder.");
	return file;
}

async function outputDirectory(cwd: string, name: string): Promise<string> {
	const base = await realpath(cwd);
	const path = join(base, name);
	await mkdir(path, { mode: 0o770 }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EEXIST") throw error;
	});
	return contained(base, name);
}

async function outputFile(path: string, bytes: Buffer): Promise<void> {
	const file = await open(path, "wx", 0o640);
	try { await file.writeFile(bytes); } finally { await file.close(); }
}

export class BrowserService {
	private tabs = new Map<string, BrowserTab>();
	private tabListeners = new Set<(tab: BrowserTab, closed: boolean) => void>();
	readonly authorization = new BrowserAuthorization((id) => {
		const tab = this.tabs.get(id);
		return tab && !tab.page.isClosed() && !tab.slot.closing ? tab : undefined;
	});
	private slots = new Map<string, ContextSlot>();
	private profileLocks = new Map<string, Promise<unknown>>();
	private profileGenerations = new Map<string, number>();
	private reserved = 0;
	private localReservations = 0;
	private local?: Promise<Browser>;
	private closingLocal?: Promise<void>;
	private stop = new AbortController();
	private unregister?: () => void;
	private calls = new Set<Promise<unknown>>();
	private inboxHolds = new Map<string, Set<Lease>>();
	private nextTab = 1;
	private idleTimer?: NodeJS.Timeout;
	private shutdown?: Promise<void>;
	private builtinGeneration = {};

	readonly app: Reelix;
	private grantOf: (thread: string) => InternalBrowserGrant | undefined;

	constructor(app: Reelix, grantOf: (thread: string) => InternalBrowserGrant | undefined = () => undefined) {
		this.app = app;
		this.grantOf = grantOf;
	}

	async start(): Promise<void> {
		await sweepEphemeralRoots();
		const owner: ProviderOwner = {
			plugin: PLATFORM_BROWSER_OWNER,
			builtIn: true,
			order: 0,
			isOpen: () => !this.stop.signal.aborted,
			signal: this.stop.signal,
			track: (fn) => this.track(fn),
			onFailure: (registration, failure) => {
				if (failure.timedOutSince) this.warn(`${registration} timed out.`);
			},
		};
		this.unregister = this.app.seams.register(BROWSER, {
			id: BUILTIN,
			label: "Chromium",
			external: false,
			open: async ({ plugin, profile }, { signal }) => ({ page: (await this.newTab({ kind: "plugin", plugin, profile, generation: this.builtinGeneration }, { kind: "plugin", plugin, profile }, signal)).id }),
			act: (id, action, { signal }) => this.pluginAction(id, action, signal),
			close: async (id) => { const tab = this.pluginTab(id); await this.closeTab(tab); },
			removeProfile: ({ plugin, profile }) => this.removeProfile({ kind: "plugin", plugin, profile }),
		}, owner);
		this.app.events.on("event", this.onEvent);
		this.idleTimer = setInterval(() => void this.evictIdle().catch((error) => this.warn(errorMessage(error))), 5000);
		this.idleTimer.unref();
	}

	private onEvent = (event: AppEvent) => {
		if (event.type === "inbox" && typeof event.id === "string" && event.status !== "open") this.releaseInbox(event.id);
		if (event.type === "secrets" && Array.isArray(event.keys) && event.keys.some((key) => key === "web.password_hash" || key === "web.session_secret")) this.authorization.clear();
	};

	private warn(message: string): void {
		console.warn(`Browser: ${this.app.redact(message)}`);
	}

	private track<T>(fn: () => Promise<T>): Promise<T> {
		this.stop.signal.throwIfAborted();
		const work = fn();
		this.calls.add(work);
		return work.finally(() => this.calls.delete(work));
	}

	private lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const work = (this.profileLocks.get(key)?.catch(() => undefined) ?? Promise.resolve()).then(fn);
		this.profileLocks.set(key, work);
		return work.finally(() => { if (this.profileLocks.get(key) === work) this.profileLocks.delete(key); });
	}

	private generation(key: string): number {
		return this.profileGenerations.get(key) ?? 0;
	}

	private executable(): string {
		const configured = this.app.config.browser.chromium;
		const path = findChromium(configured);
		if (!path) throw new ReelixError("no_browser", configured ? "The configured browser.chromium must name an executable file." : "Install Chromium or configure browser.chromium.");
		return path;
	}

	private async sharedBrowser(): Promise<Browser> {
		while (this.closingLocal) await this.closingLocal;
		this.stop.signal.throwIfAborted();
		if (this.local) return this.local;
		const pending = Promise.resolve().then(async () => {
			const chromium = await getChromium();
			this.stop.signal.throwIfAborted();
			const browser = await chromium.launch({
				executablePath: this.executable(),
				headless: !this.app.config.browser.headed,
				args: [
					"--no-first-run",
					"--no-default-browser-check",
					"--disable-dev-shm-usage",
					"--disable-extensions",
					"--disable-background-networking",
					"--disable-default-apps",
					"--disable-sync",
					"--disable-translate",
					"--metrics-recording-only",
					"--mute-audio",
					"--disk-cache-size=33554432",
					"--media-cache-size=16777216",
					"--renderer-process-limit=4",
					"--js-flags=--max-old-space-size=256",
					...(!this.app.config.browser.headed ? ["--disable-gpu"] : []),
				],
				timeout: 15_000,
			});
			browser.once("disconnected", () => {
				if (this.local === pending) this.local = undefined;
			});
			return browser;
		});
		this.local = pending;
		pending.catch(() => {
			if (this.local === pending) this.local = undefined;
		});
		return pending;
	}

	private closeLocalIfIdle(): Promise<void> | undefined {
		if (!this.local || this.reserved || this.localReservations || [...this.slots.values()].some((slot) => !slot.remote && !slot.ephemeral)) return;
		const pending = this.local;
		this.local = undefined;
		const closing = pending.then((browser) => browser.close(), () => undefined).catch(() => undefined);
		this.closingLocal = closing;
		void closing.finally(() => {
			if (this.closingLocal === closing) this.closingLocal = undefined;
		});
		return closing;
	}

	private evictable(slot: ContextSlot, now: number): boolean {
		return !slot.closing && !slot.inFlightPin && !this.profileLocks.has(slot.key) &&
			![...slot.tabs].some((tab) => [...tab.holds].some((lease) => lease.expires > now));
	}

	private async reserve(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		const max = this.app.config.browser.max_contexts;
		const need = this.slots.size + this.reserved - max + 1;
		const now = Date.now();
		const candidates = need > 0
			? [...this.slots.values()].filter((slot) => this.evictable(slot, now)).sort((a, b) => a.lastUsedAt - b.lastUsedAt).slice(0, need)
			: [];
		if (candidates.length < need) throw new ReelixError("busy", "All browser contexts are in use. Close a page or wait for an active session to finish.");
		this.reserved++;
		try {
			await Promise.all(candidates.map((slot) => this.evict(slot, true)));
			signal.throwIfAborted();
		} catch (error) {
			this.reserved--;
			throw error;
		}
	}

	private evict(slot: ContextSlot, replacing = false): Promise<void> {
		// A replacement holds the retiring context's slot and waits for its close. Idle eviction
		// holds that capacity itself until Chromium acknowledges the close.
		slot.closing = true;
		this.slots.delete(slot.key);
		if (!replacing) this.reserved++;
		return this.lock(slot.key, () => this.disposeSlot(slot, true)).finally(() => {
			if (!replacing) this.reserved--;
			void this.closeLocalIfIdle();
		});
	}

	async evictIdle(now = Date.now()): Promise<void> {
		const idle = this.app.config.browser.idle_minutes * 60_000;
		const emptyIdle = Math.min(idle, 60_000);
		const candidates = [...this.slots.values()].filter((slot) => {
			const limit = slot.tabs.size === 0 ? emptyIdle : idle;
			return now - slot.lastUsedAt >= limit && this.evictable(slot, now);
		});
		await Promise.all(candidates.map((slot) => this.evict(slot)));
		await this.closeLocalIfIdle();
	}

	private async contextFor(profile: Profile, signal: AbortSignal): Promise<ContextSlot> {
		const { key, folder, legacy } = profilePaths(this.app.paths, profile);
		const generation = this.generation(key);
		const cdp = profile.kind === "system" ? this.app.config.browser.cdp : "";
		const proxy = cdp ? undefined : browserProxy(this.app.config, { plugin: profile.kind === "plugin" ? profile.plugin : undefined, bypass: LOOPBACK_BYPASS });
		const proxyKey = JSON.stringify([cdp, proxy]);
		const current = this.slots.get(key);
		if (current?.proxyKey === proxyKey && current.generation === generation) return current;
		if (current) {
			current.closing = true;
			await this.disposeSlot(current, current.generation === generation);
			if (this.slots.get(key) === current) this.slots.delete(key);
		}
		if (!cdp) this.localReservations++;
		let reserved = false;
		let context: BrowserContext | undefined;
		let remote: Browser | undefined;
		try {
			await this.reserve(signal);
			reserved = true;
			if (cdp) {
				try {
					const chromium = await getChromium();
					remote = await chromium.connectOverCDP(cdp, { timeout: 8000 });
					context = remote.contexts()[0];
					if (!context) throw new Error();
				} catch {
					signal.throwIfAborted();
					throw new ReelixError("no_browser", "The configured external CDP browser did not answer.");
				}
			} else {
				await privateDirectory(folder);
				const browser = await this.sharedBrowser();
				await migrateBrowserProfile({ folder, legacy, executablePath: this.executable(), newContext: (options) => browser.newContext(options), signal, warn: (message) => this.warn(message) });
				const file = join(folder, "storageState.json");
				const storageState = await readFile(file, "utf8").then(JSON.parse, (error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
					return undefined;
				});
				context = await browser.newContext({ ...CONTEXT_OPTIONS, proxy, storageState });
			}
			signal.throwIfAborted();
			if (this.generation(key) !== generation) throw new ReelixError("changed", "The browser profile was removed.");
			return this.registerSlot({ key, generation, proxyKey, context, folder: cdp ? undefined : folder, remote });
		} catch (error) {
			if (remote) await remote.close().catch(() => undefined);
			else await context?.close().catch(() => undefined);
			throw error;
		} finally {
			if (reserved) this.reserved--;
			if (!cdp) this.localReservations--;
			void this.closeLocalIfIdle();
		}
	}

	private registerSlot(options: Pick<ContextSlot, "key" | "generation" | "proxyKey" | "context" | "remote" | "folder" | "ephemeral" | "ephemeralToken">): ContextSlot {
		const slot: ContextSlot = { ...options, stop: new AbortController(), lastUsedAt: Date.now(), inFlightPin: 0, creatingPage: 0, closing: false, tabs: new Set(), redactions: new Set() };
		this.slots.set(slot.key, slot);
		slot.context.once("close", () => {
			slot.stop.abort();
			clearTimeout(slot.timer);
			if (this.slots.get(slot.key) === slot && !slot.closing) this.slots.delete(slot.key);
			for (const tab of slot.tabs) this.forgetTab(tab);
			if (slot.ephemeral) void slot.ephemeral.close().catch(() => undefined);
		});
		slot.context.on("page", (page) => {
			const allowFallback = !slot.remote && slot.creatingPage === 0;
			void page.opener().then((opener) => {
				if (slot.closing || page.isClosed()) return;
				const tabs = [...slot.tabs].filter((tab) => !tab.page.isClosed());
				let from = tabs.find((tab) => tab.page === opener);
				if (!opener && allowFallback) {
					const [active, ...others] = tabs.filter((tab) => tab.viewers > 0);
					// A local slot can also hold several agent threads. Only attribute
					// an opener-less page when every known tab has the same owner.
					if (active && !others.length && tabs.every((tab) => this.sameOwner(tab, active))) from = active;
				}
				if (!from) return;
				const parent = from;
				return this.withTab(from, async () => {
					if (!page.isClosed()) this.adopt(slot, page, parent.owner, parent);
				});
			}).catch(() => undefined);
		});
		return slot;
	}

	private sameOwner(a: BrowserTab, b: BrowserTab): boolean {
		const left = a.owner;
		const right = b.owner;
		if (left.kind === "owner") return right.kind === "owner";
		if (left.kind === "agent") return right.kind === "agent" && left.threadId === right.threadId;
		if (left.kind === "plugin") return right.kind === "plugin" && left.plugin === right.plugin && left.generation === right.generation;
		return right.kind === "ephemeral" && left.handoffId === right.handoffId && left.attemptGen === right.attemptGen;
	}

	private async createPage(slot: ContextSlot): Promise<Page> {
		slot.creatingPage++;
		try {
			return await slot.context.newPage();
		} finally {
			slot.creatingPage--;
		}
	}

	onTabChange(listener: (tab: BrowserTab, closed: boolean) => void): () => void {
		this.tabListeners.add(listener);
		return () => this.tabListeners.delete(listener);
	}

	private tabChanged(tab: BrowserTab, closed = false): void {
		for (const listener of this.tabListeners) listener(tab, closed);
	}

	private adopt(slot: ContextSlot, page: Page, owner: TabOwner, opener?: BrowserTab): BrowserTab {
		const id = `tab${this.nextTab++}`;
		const tab: BrowserTab = {
			id, page, owner, rootTabId: opener?.rootTabId ?? id, slot, leasedAt: Date.now(), viewers: 0,
			holds: new Set(), actions: opener?.actions ?? { tail: Promise.resolve() }, stop: new AbortController(),
			openerTabId: opener?.id, isPopup: opener ? true : undefined,
			viewportMode: opener?.viewportMode ?? (slot.remote ? "auto" : "desktop"), title: "",
		};
		this.tabs.set(id, tab);
		slot.tabs.add(tab);
		page.once("close", () => {
			this.forgetTab(tab);
			this.markDirty(slot);
		});
		page.on("request", (request) => {
			if (!request.isNavigationRequest()) return;
			try { if (request.frame() !== page.mainFrame()) return; } catch { return; }
			tab.navigationRequest = request;
			this.tabChanged(tab);
		});
		const navigationEnded = (request?: Request) => {
			if (request && request !== tab.navigationRequest) return;
			tab.navigationRequest = undefined;
			this.tabChanged(tab);
		};
		page.on("requestfinished", navigationEnded);
		page.on("requestfailed", navigationEnded);
		let titleRead = 0;
		const refreshTitle = () => {
			const read = ++titleRead;
			void page.title().then((title) => {
				if (read !== titleRead || tab.stop.signal.aborted || title === tab.title) return;
				tab.title = title;
				this.tabChanged(tab);
			}).catch(() => undefined);
		};
		page.on("framenavigated", (frame) => {
			this.markDirty(slot);
			if (frame !== page.mainFrame()) return;
			refreshTitle();
			this.tabChanged(tab);
		});
		page.on("domcontentloaded", refreshTitle);
		page.on("load", () => { this.markDirty(slot); navigationEnded(); });
		page.on("crash", () => this.forgetTab(tab));
		page.on("response", (response) => { void response.headerValue("set-cookie").then((value) => { if (value) this.markDirty(slot); }, () => undefined); });
		this.renew(tab);
		refreshTitle();
		this.tabChanged(tab);
		return tab;
	}

	private forgetTab(tab: BrowserTab): void {
		if (!this.tabs.delete(tab.id)) return;
		tab.slot.tabs.delete(tab);
		tab.stop.abort();
		for (const hold of tab.holds) hold.release();
		this.tabChanged(tab, true);
		if (tab.owner.kind === "ephemeral" && tab.id === tab.rootTabId) this.authorization.revokeHandoff(tab.owner.handoffId);
	}

	private async newTab(owner: TabOwner, profile: Profile, signal?: AbortSignal, reuse = false): Promise<BrowserTab> {
		const stop = AbortSignal.any([this.stop.signal, ...(signal ? [signal] : [])]);
		const { key } = profilePaths(this.app.paths, profile);
		const generation = this.generation(key);
		return this.lock(key, async () => {
			stop.throwIfAborted();
			if (this.generation(key) !== generation) throw new ReelixError("changed", "The browser profile was removed.");
			const slot = await this.contextFor(profile, stop);
			if (reuse) {
				const existing = [...slot.tabs].filter((tab) => !tab.page.isClosed() && (owner.kind === "owner" ? tab.owner.kind === "owner" :
					owner.kind === "agent" && tab.owner.kind === "agent" && owner.threadId === tab.owner.threadId))
					.sort((a, b) => b.leasedAt - a.leasedAt || Number(b.id.slice(3)) - Number(a.id.slice(3)))[0];
				if (existing) {
					this.renew(existing);
					return existing;
				}
			}
			const page = await this.createPage(slot);
			if (stop.aborted || this.generation(key) !== generation) {
				await page.close().catch(() => undefined);
				stop.throwIfAborted();
				throw new ReelixError("changed", "The browser profile was removed.");
			}
			return this.adopt(slot, page, owner);
		});
	}

	async openEphemeral(owner: Extract<TabOwner, { kind: "ephemeral" }>, options: { model?: string; proxy?: BrowserContextOptions["proxy"] | null; signal?: AbortSignal } = {}): Promise<BrowserTab> {
		const key = `ephemeral:${owner.handoffId}`;
		const token = Symbol("ephemeral");
		const signal = AbortSignal.any([this.stop.signal, ...(options.signal ? [options.signal] : [])]);
		const proxy = options.proxy === null ? undefined : options.proxy ?? browserProxy(this.app.config, { model: options.model, bypass: LOOPBACK_BYPASS });
		return this.lock(key, async () => {
			signal.throwIfAborted();
			const current = this.slots.get(key);
			if (current) {
				current.closing = true;
				await this.disposeSlot(current, false);
				this.slots.delete(key);
			}
			await this.reserve(signal);
			let launcher: EphemeralLauncher | undefined;
			try {
				launcher = await launchEphemeral({ executablePath: this.executable(), allowDisk: this.app.config.browser.allow_disk_ephemeral_oauth, signal });
				const context = await launcher.browser.newContext({ ...CONTEXT_OPTIONS, acceptDownloads: false, proxy });
				const page = await context.newPage();
				signal.throwIfAborted();
				return this.adopt(this.registerSlot({ key, generation: owner.attemptGen, proxyKey: "", context, ephemeral: launcher, ephemeralToken: token }), page, owner);
			} catch (error) {
				await launcher?.close();
				throw error;
			} finally {
				this.reserved--;
				void this.closeLocalIfIdle();
			}
		});
	}

	async closeEphemeral(handoffId: string, token?: symbol | number): Promise<void> {
		const key = `ephemeral:${handoffId}`;
		if (token === undefined) this.authorization.revokeHandoff(handoffId);
		await this.lock(key, async () => {
			const slot = this.slots.get(key);
			if (!slot) return;
			if (token !== undefined && slot.ephemeralToken !== token) return;
			if (token !== undefined) this.authorization.revokeHandoff(handoffId);
			slot.closing = true;
			await this.disposeSlot(slot, false);
			this.slots.delete(key);
		});
	}

	private markDirty(slot: ContextSlot): void {
		if (!slot.folder || slot.closing || this.stop.signal.aborted || slot.stop.signal.aborted) return;
		clearTimeout(slot.timer);
		slot.timer = setTimeout(() => {
			slot.timer = undefined;
			void this.lock(slot.key, () => this.save(slot));
		}, 10_000);
		slot.timer.unref();
	}

	private async save(slot: ContextSlot): Promise<void> {
		const current = () => slot.generation === this.generation(slot.key) && !slot.stop.signal.aborted;
		if (!slot.folder || !current()) return;
		try {
			const state = await slot.context.storageState({ indexedDB: true });
			if (current()) await atomicBrowserJson(join(slot.folder, "storageState.json"), state, current);
		} catch (error) {
			this.warn(`Could not save a browser profile: ${errorMessage(error)}`);
		}
	}

	private async disposeSlot(slot: ContextSlot, save: boolean): Promise<void> {
		clearTimeout(slot.timer);
		if (!save) slot.stop.abort();
		if (slot.inFlightPin) await new Promise<void>((done) => { slot.idle = done; });
		if (save) await this.save(slot);
		slot.stop.abort();
		try {
			if (slot.remote) {
				await Promise.allSettled([...slot.tabs].map((tab) => tab.page.close()));
				await slot.remote.close();
			} else if (slot.ephemeral) await slot.ephemeral.close();
			else await slot.context.close();
		} catch (error) {
			this.warn(`Could not close a browser context: ${errorMessage(error)}`);
		} finally {
			for (const tab of slot.tabs) this.forgetTab(tab);
		}
	}

	async removeProfile(profile: Profile): Promise<void> {
		const { key, folder, legacy } = profilePaths(this.app.paths, profile);
		const generation = this.generation(key) + 1;
		this.profileGenerations.set(key, generation);
		const slot = this.slots.get(key);
		if (slot) {
			clearTimeout(slot.timer);
			slot.stop.abort();
		}
		await this.lock(key, async () => {
			const current = this.slots.get(key);
			if (current) {
				current.closing = true;
				await this.disposeSlot(current, false);
				this.slots.delete(key);
			}
			if (this.generation(key) === generation) {
				for (const path of [folder, ...legacy.flatMap((path) => [path, path + ".migrated"])]) await rm(path, { recursive: true, force: true });
			}
			await this.closeLocalIfIdle();
		});
	}

	shutdownService(): Promise<void> {
		return this.shutdown ??= (async () => {
			this.unregister?.();
			clearInterval(this.idleTimer);
			this.stop.abort();
			this.app.events.off("event", this.onEvent);
			this.authorization.clear();
			await Promise.allSettled([...this.calls, ...this.profileLocks.values()]);
			await Promise.all([...this.slots.values()].map(async (slot) => {
				slot.closing = true;
				await this.disposeSlot(slot, true);
				this.slots.delete(slot.key);
			}));
			await this.closeLocalIfIdle();
			await this.closingLocal;
		})();
	}

	renew(tab: BrowserTab): void {
		tab.leasedAt = tab.slot.lastUsedAt = Date.now();
	}

	attachHandoff(tab: BrowserTab, handoffId: string): void {
		tab.handoff = { id: handoffId, active: true };
		this.tabChanged(tab);
	}

	detachHandoff(tab: BrowserTab, handoffId: string): void {
		if (tab.handoff?.id !== handoffId) return;
		tab.handoff = undefined;
		this.tabChanged(tab);
	}

	private createLease(tab: BrowserTab, milliseconds = MAX_HOLD_MS, signal?: AbortSignal, onRelease?: () => void): Lease | undefined {
		if (signal?.aborted || tab.stop.signal.aborted || tab.slot.closing) return undefined;
		const duration = Math.max(1, Math.min(MAX_HOLD_MS, milliseconds));
		this.renew(tab);
		let released = false;
		const onAbort = () => release();
		const release = () => {
			if (released) return;
			released = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			tab.stop.signal.removeEventListener("abort", onAbort);
			tab.holds.delete(lease);
			onRelease?.();
		};
		const timer = setTimeout(release, duration);
		timer.unref();
		const lease: Lease = { expires: Date.now() + duration, release };
		tab.holds.add(lease);
		signal?.addEventListener("abort", onAbort, { once: true });
		tab.stop.signal.addEventListener("abort", onAbort, { once: true });
		return lease;
	}

	holdTab(tab: BrowserTab, milliseconds = MAX_HOLD_MS, signal?: AbortSignal): () => void {
		return this.createLease(tab, milliseconds, signal)?.release ?? (() => {});
	}

	holdInbox(tab: BrowserTab, id: string, milliseconds = MAX_HOLD_MS, signal?: AbortSignal): () => void {
		if (signal?.aborted || tab.stop.signal.aborted || tab.slot.closing || getInbox(this.app, id)?.status !== "open") return () => {};
		const leases = this.inboxHolds.get(id) ?? new Set<Lease>();
		this.inboxHolds.set(id, leases);
		const lease = this.createLease(tab, milliseconds, signal, () => {
			if (lease) leases.delete(lease);
			if (!leases.size && this.inboxHolds.get(id) === leases) this.inboxHolds.delete(id);
		});
		if (!lease) {
			if (!leases.size && this.inboxHolds.get(id) === leases) this.inboxHolds.delete(id);
			return () => {};
		}
		leases.add(lease);
		return lease.release;
	}

	private releaseInbox(id: string): void {
		for (const lease of [...(this.inboxHolds.get(id) ?? [])]) lease.release();
	}

	builtinTabForPlugin(plugin: string, page: string): BrowserTab {
		return this.authorization.authorizeTabAccess({ kind: "plugin", plugin, generation: this.builtinGeneration }, page);
	}

	private pluginTab(id: string): BrowserTab {
		const tab = this.tabs.get(id);
		if (tab?.owner.kind !== "plugin") throw new ReelixError("not_found", "no such tab");
		return this.builtinTabForPlugin(tab.owner.plugin, id);
	}

	private async pluginAction(id: string, action: BrowserAction, signal: AbortSignal) {
		const tab = this.pluginTab(id);
		return this.withTab(tab, async (page, stop) => {
			const result = await act(page, action, stop);
			if (!["snapshot", "screenshot", "wait"].includes(action.do)) this.markDirty(tab.slot);
			return result;
		}, signal);
	}

	withTab<T>(tab: BrowserTab, fn: (page: Page, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
		const { slot } = tab;
		if (slot.closing || tab.page.isClosed()) return Promise.reject(new ReelixError("not_found", "no such tab"));
		const stop = AbortSignal.any([this.stop.signal, slot.stop.signal, tab.stop.signal, ...(signal ? [signal] : [])]);
		slot.inFlightPin++;
		this.renew(tab);
		const pending = tab.actions.tail.then(() => {
			stop.throwIfAborted();
			return fn(tab.page, stop);
		});
		tab.actions.tail = pending.catch(() => undefined);
		void pending.finally(() => {
			this.renew(tab);
			if (--slot.inFlightPin === 0) {
				slot.idle?.();
				slot.idle = undefined;
			}
		}).catch(() => undefined);
		return abortable(stop, () => pending);
	}

	async closeTab(tab: BrowserTab, signal?: AbortSignal): Promise<void> {
		try {
			await this.withTab(tab, async (page) => {
				await page.close();
			}, signal);
		} catch (error) {
			if (!tab.page.isClosed()) throw error;
		}
		await this.lock(tab.slot.key, () => this.save(tab.slot));
	}

	async releaseAgentTabs(threadId?: string): Promise<void> {
		const tabs = [...this.tabs.values()].filter((tab) => tab.owner.kind === "agent" && (threadId === undefined || tab.owner.threadId === threadId));
		await Promise.allSettled(tabs.map((tab) => this.closeTab(tab)));
	}

	private view(tab: BrowserTab): TabView {
		return { id: tab.id, url: this.safeText(tab, tab.page.url()) };
	}

	private safeText(tab: BrowserTab, value: string): string {
		for (const secret of tab.slot.redactions) if (value.includes(secret)) value = value.split(secret).join("[redacted]");
		return this.app.redact(value);
	}

	tabSummary(tab: BrowserTab) {
		return {
			...this.view(tab),
			title: this.safeText(tab, tab.title),
			owner: tab.owner.kind === "agent" ? tab.owner.threadId : tab.owner.kind === "plugin" ? `plugin:${tab.owner.plugin}` : tab.owner.kind,
			viewers: tab.viewers,
			loading: !!tab.navigationRequest,
			openerTabId: tab.openerTabId,
			isPopup: tab.isPopup,
		};
	}

	visibleTabs(actor: BrowserActor): BrowserTab[] {
		return [...this.tabs.values()].filter((tab) => !tab.slot.closing && !tab.page.isClosed() && this.authorization.listVisible(tab, actor));
	}

	list(actor: BrowserActor) {
		return this.visibleTabs(actor).map((tab) => this.tabSummary(tab));
	}

	viewportLocked(tab: BrowserTab): boolean {
		return tab.owner.kind === "agent" || tab.owner.kind === "plugin";
	}

	setTabViewportMode(tab: BrowserTab, mode: "desktop" | "mobile"): void {
		tab.viewportMode = mode;
		this.tabChanged(tab);
	}

	async openInteractiveTab(from: BrowserTab, url: string | undefined, signal: AbortSignal): Promise<BrowserTab> {
		if (this.viewportLocked(from)) throw new ReelixError("owner_only", "This tab is locked.");
		const destination = url === undefined ? undefined : navigationUrl(url);
		const page = await this.createPage(from.slot);
		if (signal.aborted) {
			await page.close().catch(() => undefined);
			signal.throwIfAborted();
		}
		const tab = this.adopt(from.slot, page, from.owner, from.owner.kind === "ephemeral" ? from : undefined);
		if (destination) await page.goto(destination, { waitUntil: "commit", signal });
		return tab;
	}

	ownerUsesCdp(): boolean {
		return !!this.app.config.browser.cdp;
	}

	async openOwner(url: string, signal?: AbortSignal, { reuse = true } = {}): Promise<TabView> {
		navigationUrl(url);
		const tab = await this.newTab({ kind: "owner" }, { kind: "system" }, signal, reuse);
		await this.withTab(tab, (page, stop) => goto(page, url, stop).catch(() => stop.throwIfAborted()), signal);
		return this.view(tab);
	}

	async openOwnerHandoffTab(handoffId: string, url: string, signal?: AbortSignal): Promise<BrowserTab> {
		navigationUrl(url);
		const tab = await this.newTab({ kind: "owner" }, { kind: "system" }, signal, false);
		this.attachHandoff(tab, handoffId);
		await this.withTab(tab, (page, stop) => goto(page, url, stop).catch(() => stop.throwIfAborted()), signal);
		return tab;
	}

	async openPluginHandoffTab(plugin: string, profile: string, handoffId: string, url: string, signal?: AbortSignal): Promise<BrowserTab> {
		navigationUrl(url);
		const tab = await this.newTab({ kind: "plugin", plugin, profile, generation: this.builtinGeneration }, { kind: "plugin", plugin, profile }, signal, false);
		this.attachHandoff(tab, handoffId);
		await this.withTab(tab, (page, stop) => goto(page, url, stop).catch(() => stop.throwIfAborted()), signal);
		return tab;
	}

	tabUrl(tab: BrowserTab): string {
		return this.view(tab).url;
	}

	async legacyInput(tab: BrowserTab, input: Record<string, unknown>, signal?: AbortSignal) {
		return this.withTab(tab, async (page, stop) => {
			if (input.type === "click") await page.mouse.click(Number(input.x), Number(input.y));
			else if (input.type === "scroll") await page.mouse.wheel(0, Number(input.dy ?? 300));
			else if (input.type === "text") await page.keyboard.insertText(String(input.text ?? ""));
			else if (input.type === "key") await page.keyboard.press(String(input.key));
			else if (input.type === "goto") await goto(page, String(input.url), stop);
			else if (input.type === "back") await page.goBack({ timeout: 15_000, signal: stop });
			return { ok: true, url: this.view(tab).url };
		}, signal);
	}

	agentCapability(threadId: string, lifetime: AbortSignal): AgentBrowserCapability {
		const actor = (): BrowserActor & { kind: "agent" } => {
			const grant = this.grantOf(threadId);
			return { kind: "agent", threadId, profile: grant && { plugin: grant.plugin, profile: grant.profile } };
		};
		const access = (id: string) => this.authorization.authorizeTabAccess(actor(), id);
		const signalFor = (signal?: AbortSignal) => signal ? AbortSignal.any([lifetime, signal]) : lifetime;
		const run = async <T>(id: string, signal: AbortSignal | undefined, work: (page: Page, stop: AbortSignal, tab: BrowserTab) => Promise<T>) => {
			const tab = access(id);
			return this.withTab(tab, (page, stop) => {
				if (access(id) !== tab) throw new ReelixError("not_found", "no such tab");
				return work(page, stop, tab);
			}, signalFor(signal));
		};
		const mine = () => {
			const current = actor();
			return [...this.tabs.values()].filter((tab) => tab.owner.kind === "agent" && tab.owner.threadId === threadId
				&& tab.owner.profile?.plugin === current.profile?.plugin && tab.owner.profile?.profile === current.profile?.profile
				&& !tab.slot.closing && !tab.page.isClosed()).sort((a, b) => b.leasedAt - a.leasedAt || Number(b.id.slice(3)) - Number(a.id.slice(3)));
		};
		const newTab = async (signal?: AbortSignal, reuse = false) => {
			const current = actor();
			const profile: Profile = current.profile ? { kind: "plugin", ...current.profile } : { kind: "system" };
			const stop = signalFor(signal);
			return this.view(await abortable(stop, () => this.newTab(current, profile, stop, reuse)));
		};
		const type = async (page: Page, target: TypeTarget, value: string, signal: AbortSignal) => {
			if (target.ref || target.selector || (target.x !== undefined && target.y !== undefined)) await fill(page, target, value, undefined, signal);
			else await page.keyboard.insertText(value);
			signal.throwIfAborted();
			if (target.submit) await page.keyboard.press("Enter");
		};
		return {
			tabFor: (signal) => newTab(signal, true),
			newTab,
			tabsOf: () => mine().map((tab) => this.view(tab)),
			release: () => this.releaseAgentTabs(threadId),
			close: async (id, signal) => {
				signalFor(signal).throwIfAborted();
				const tab = access(id);
				if (tab.owner.kind !== "agent") throw new ReelixError("refused", "Only your own tabs can be closed.");
				return this.closeTab(tab);
			},
			switch: (id, signal) => run(id, signal, async (page) => { await page.bringToFront(); }),
			back: (id, signal) => run(id, signal, async (page, stop, tab) => {
				await page.goBack({ timeout: 15_000, signal: stop }).catch(() => stop.throwIfAborted());
				return this.view(tab).url;
			}),
			snapshot: (id, signal) => run(id, signal, async (page, stop, tab) => this.safeText(tab, snapshotText(await snapshot(page, stop)))),
			goto: (id, url, signal) => run(id, signal, async (page, stop, tab) => { await goto(page, url, stop); return this.view(tab).url; }),
			click: (id, target, opts, signal) => run(id, signal, async (page, stop, tab) => { await click(page, target, opts, stop); return this.view(tab).url; }),
			mouse: (id, gesture, signal) => run(id, signal, async (page, stop, tab) => {
				await settle(page, async () => {
					await page.mouse.move(gesture.x, gesture.y);
					stop.throwIfAborted();
					if (gesture.action === "drag") {
						if (gesture.to_x === undefined || gesture.to_y === undefined) throw new Error("A drag needs to_x and to_y.");
						await page.mouse.down();
						try { await page.mouse.move(gesture.to_x, gesture.to_y, { steps: 25 }); }
						finally { await page.mouse.up(); }
					} else if (gesture.action === "scroll") await page.mouse.wheel(gesture.dx ?? 0, gesture.dy ?? 300);
				}, stop);
				return this.view(tab).url;
			}),
			pressKey: (id, key, signal) => run(id, signal, async (page, stop, tab) => {
				await settle(page, () => page.keyboard.press(key), stop);
				return this.view(tab).url;
			}),
			wait: (id, options, signal) => run(id, signal, async (page, stop, tab) => {
				await waitOnPage(page, options, stop);
				return this.safeText(tab, `URL: ${page.url()}, title: ${await page.title()}`);
			}),
			eval: (id, expression, signal) => run(id, signal, async (page, stop, tab) => this.safeText(tab, JSON.stringify(await abortable(stop, () => page.evaluate(expression)), null, 1) ?? "undefined").slice(0, 8000)),
			typeText: (id, target, value, signal) => run(id, signal, (page, stop) => settle(page, () => type(page, target, value, stop), stop)),
			typeSecret: (id, target, name, signal) => run(id, signal, async (page, stop, tab) => {
				const grant = this.grantOf(threadId);
				const secret = grant?.secrets.includes(name) ? grant.secret(name) : undefined;
				if (!secret) throw new ReelixError("no_secret", `No secret "${name}" was given to this task, or it is empty.`);
				const field = target.ref || target.selector || (target.x !== undefined && target.y !== undefined) ? target : { selector: ":focus" };
				await settle(page, async () => {
					await documentInput(page, field, secret.origin, () => {
						if (this.grantOf(threadId) !== grant) throw new ReelixError("no_secret", "The browser grant expired.");
						tab.slot.redactions.add(secret.value);
						return { kind: "text", value: secret.value };
					}, stop);
					stop.throwIfAborted();
					if (target.submit) await page.keyboard.press("Enter");
				}, stop);
			}),
			screenshotToCwd: (id, cwd, options, signal) => run(id, signal, async (page, stop) => {
				const dir = await outputDirectory(cwd, "screenshots");
				const path = join(dir, `${randomUUID()}.png`);
				const bytes = options.ref ? await locate(page, { ref: options.ref }).screenshot({ signal: stop }) : await page.screenshot({ fullPage: !!options.full, signal: stop });
				stop.throwIfAborted();
				await outputFile(path, bytes);
				return { path, image: { data: bytes.toString("base64"), mimeType: "image/png" } };
			}),
			downloadToCwd: (id, target, cwd, signal) => run(id, signal, async (page, stop) => {
				const dir = await outputDirectory(cwd, "browser-downloads");
				return withDownload(page, target, 60_000, stop, async (download, stream) => {
					const name = basename(download.suggestedFilename()).replace(/[/\\\p{Cc}]/gu, "") || "download";
					const path = join(dir, `${randomUUID()}-${name}`);
					const file = await open(path, "wx", 0o640);
					try {
						for await (const chunk of stream) {
							stop.throwIfAborted();
							await file.writeFile(chunk);
						}
						stop.throwIfAborted();
					} catch (error) {
						await file.close();
						await rm(path, { force: true });
						throw error;
					} finally {
						await file.close();
					}
					return path;
				});
			}),
			uploadFromCwd: (id, target, path, cwd, signal) => run(id, signal, async (page, stop) => {
				if (isAbsolute(path)) throw new ReelixError("refused", "Upload only files from your working folder.");
				const file = await contained(cwd, path);
				if (!(await stat(file)).isFile()) throw new ReelixError("refused", "Choose a file inside the working folder.");
				await locate(page, target).setInputFiles(file, { timeout: 15_000, signal: stop });
				return file;
			}),
			waitForAnswer: async (id, inboxId, minutes, signal) => {
				const tab = access(id);
				const stop = AbortSignal.any([signalFor(signal), tab.stop.signal]);
				const until = Date.now() + Math.min(10, Math.max(0, minutes)) * 60_000;
				const release = this.holdInbox(tab, inboxId, until - Date.now(), stop);
				try {
					while (Date.now() < until) {
						stop.throwIfAborted();
						const item = getInbox(this.app, inboxId);
						if (!item || item.status !== "open") return item?.status === "answered" ? item.answer ?? undefined : undefined;
						await delay(Math.min(500, until - Date.now()), undefined, { signal: stop });
					}
					return undefined;
				} finally {
					release();
				}
			},
		};
	}
}
