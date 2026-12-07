import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Browser as PwBrowser, type BrowserContext, type Page, chromium } from "playwright-core";
import { findChromium } from "./chromium.ts";

/**
 * A page and who holds it: a session (its thread id), the owner's live view ("owner"), or a plugin
 * (`plugin:<id>`, through `reelix:browser@1`). `profile` is the context it lives in: "" for the agent's own.
 */
export type Tab = { id: string; page: Page; owner: string; profile: string; leasedAt: number; viewers: number };

const IDLE_MS = 10 * 60_000;

type Options = {
	/** The folder holding the agent's profile (`chromium-profile`) and the plugins' (`profiles/<plugin>/<profile>`). */
	folder: string;
	chromium?: string;
	headed: boolean;
	/** A browser the owner runs, by its remote-debugging address: used instead of starting Chromium. */
	cdp?: string;
	proxy: () => Promise<string | undefined>;
	downloads: string;
};

/**
 * Real Chromium with saved profiles: cookies and logins persist. The agent has one profile; each plugin profile
 * (docs/sites.md) is a context of its own with its own cookies. Each session gets its own tab on a lease, released
 * when its session ends; the owner sees and drives the same page in the live view. Chromium closes after ten
 * idle minutes unless a plugin holds a page, and when the plugin stops. With `cdp`, the owner's own browser is
 * used for ordinary browsing. Plugin profiles still use local Chromium.
 */
export class Browser {
	tabs = new Map<string, Tab>();
	private contexts = new Map<string, BrowserContext>();
	private starting = new Map<string, Promise<BrowserContext>>();
	private remote?: Promise<PwBrowser>;
	private idleTimer?: NodeJS.Timeout;
	private nextId = 1;
	private o: Options;

	constructor(o: Options) {
		this.o = o;
	}

	private profileFolder(profile: string): string {
		return profile ? join(this.o.folder, "profiles", ...profile.split("/")) : join(this.o.folder, "chromium-profile");
	}

	private async context(profile: string): Promise<BrowserContext> {
		const key = profile;
		const have = this.contexts.get(key);
		if (have) return have;
		let starting = this.starting.get(key);
		if (!starting) {
			starting = this.o.cdp && !key ? this.connect() : this.launch(this.profileFolder(key));
			this.starting.set(key, starting);
		}
		try {
			const ctx = await starting;
			if (!this.contexts.has(key)) {
				this.contexts.set(key, ctx);
				ctx.on("close", () => {
					this.contexts.delete(key);
					this.starting.delete(key);
					for (const t of [...this.tabs.values()]) if (t.page.context() === ctx) this.tabs.delete(t.id);
				});
				// A page the site opens (a sign-in window) belongs to whoever holds the page that opened it.
				ctx.on("page", (page) => {
					void page.opener().then((opener) => {
						const from = opener && [...this.tabs.values()].find((t) => t.page === opener);
						if (from && ![...this.tabs.values()].some((t) => t.page === page)) this.adopt(page, from.owner, from.profile);
					});
				});
			}
			return ctx;
		} finally {
			this.starting.delete(key);
		}
	}

	private async launch(folder: string): Promise<BrowserContext> {
		const executablePath = findChromium(this.o.chromium);
		if (!executablePath) throw new Error("No Chromium found. Install it in the container, or set its path on the browser plugin's page.");
		const proxy = await this.o.proxy();
		mkdirSync(folder, { recursive: true });
		return chromium.launchPersistentContext(folder, {
			executablePath,
			headless: !this.o.headed,
			proxy: proxy ? { server: proxy } : undefined,
			viewport: { width: 1280, height: 860 },
			locale: "zh-CN",
			acceptDownloads: true,
			downloadsPath: this.o.downloads,
			args: ["--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage"],
		});
	}

	private async connect(): Promise<BrowserContext> {
		this.remote ??= chromium.connectOverCDP(this.o.cdp!).then((b) => {
			b.on("disconnected", () => {
				this.remote = undefined;
			});
			return b;
		});
		try {
			const b = await this.remote;
			return b.contexts()[0] ?? (await b.newContext());
		} catch (e) {
			this.remote = undefined;
			throw new Error(`The browser at ${this.o.cdp} does not answer: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	private adopt(page: Page, owner: string, profile: string): Tab {
		const tab: Tab = { id: `tab${this.nextId++}`, page, owner, profile, leasedAt: Date.now(), viewers: 0 };
		page.on("close", () => this.tabs.delete(tab.id));
		this.tabs.set(tab.id, tab);
		this.touch();
		return tab;
	}

	/** The tab a holder used last, opened on demand in `profile` ("" for the agent's own). */
	async tabFor(owner: string, profile = ""): Promise<Tab> {
		const mine = [...this.tabs.values()].filter((t) => t.owner === owner && t.profile === profile && !t.page.isClosed()).sort((a, b) => b.leasedAt - a.leasedAt);
		if (mine[0]) {
			mine[0].leasedAt = Date.now();
			return mine[0];
		}
		return this.newTab(owner, profile);
	}

	/** Another tab for the same holder; it becomes the one `tabFor` returns. */
	async newTab(owner: string, profile = ""): Promise<Tab> {
		const ctx = await this.context(profile);
		return this.adopt(await ctx.newPage(), owner, profile);
	}

	/** The holder's tabs, the one in use first. */
	tabsOf(owner: string): Tab[] {
		return [...this.tabs.values()].filter((t) => t.owner === owner && !t.page.isClosed()).sort((a, b) => b.leasedAt - a.leasedAt);
	}

	/** A holder that is done (a session that ended, a plugin that stopped) does not keep its tabs. */
	async release(owner: string): Promise<void> {
		for (const t of [...this.tabs.values()]) if (t.owner === owner) await t.page.close().catch(() => {});
		this.touch();
	}

	async removeProfile(profile: string): Promise<void> {
		for (const tab of this.tabs.values()) if (tab.profile === profile) await tab.page.close().catch(() => {});
		const context = this.contexts.get(profile) ?? await this.starting.get(profile)?.catch(() => undefined);
		await context?.close();
		await rm(this.profileFolder(profile), { recursive: true, force: true });
	}

	private touch(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			const busy = [...this.tabs.values()].some((t) => t.viewers > 0 || t.owner.startsWith("plugin:") || Date.now() - t.leasedAt < IDLE_MS);
			if (!busy) void this.close();
			else this.touch();
		}, IDLE_MS);
		this.idleTimer.unref();
	}

	async close(): Promise<void> {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		const local = ([profile]: [string, unknown]) => profile !== "" || !this.o.cdp;
		const starting = [...this.starting].filter(local).map(([, pending]) => pending);
		this.starting.clear();
		const all = [...[...this.contexts].filter(local).map(([, context]) => context), ...(await Promise.all(starting.map((s) => s.catch(() => undefined))))];
		this.contexts.clear();
		if (this.o.cdp) {
			// The owner's browser stays open: only Reelix's pages close, and the connection.
			for (const t of this.tabs.values()) await t.page.close().catch(() => {});
			await (await this.remote?.catch(() => undefined))?.close().catch(() => {});
			this.remote = undefined;
		}
		for (const c of all) await c?.close().catch(() => {});
		this.tabs.clear();
	}

	list() {
		return [...this.tabs.values()].map((t) => ({ id: t.id, owner: t.owner, url: t.page.url(), viewers: t.viewers }));
	}
}
