import { setTimeout as delay } from "node:timers/promises";
import { type Call, type Indexer, type Outcome, type PluginContext, type ReleaseHit, type SiteResult } from "@reelix/plugin";
import { type Engine, SitePage } from "./engines.ts";
import { parseSize } from "./stats.ts";

const INTERVAL = 10_000;
const DAILY_LIMIT = 200;
const SITE_TIMEOUT = 28_000;

export type SearchSite = { origin: string; host: string; profile: string };
type SearchProblem = "needs_auth" | "unavailable";
type SearchResult = { at: string; ok: true } | { at: string; ok: false; problem: SearchProblem };
type SearchState = { day?: string; count?: number; nextSearch?: number; last?: SearchResult; doctor?: SearchResult };

export type Row = {
	id: string;
	title: string;
	subtitle?: string;
	size?: string;
	sizeApprox?: true;
	seeders?: string;
	peers?: string;
	added?: string;
	marks: string;
};

function isRow(value: unknown): value is Row {
	if (!value || typeof value !== "object") return false;
	return "id" in value && typeof value.id === "string" && /^\d+$/.test(value.id) &&
		"title" in value && typeof value.title === "string" && value.title.trim() !== "" &&
		"marks" in value && typeof value.marks === "string" &&
		(!("sizeApprox" in value) || value.sizeApprox === true) &&
		Object.entries(value).every(([key, field]) => !["subtitle", "size", "seeders", "peers", "added"].includes(key) || field === undefined || typeof field === "string");
}

type Unavailable = (key: string) => Extract<Outcome, { outcome: "unavailable" }>;
const key = (origin: string) => `search:${origin}`;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const details = { nexusphp: "/details.php?id=", mteam: "/detail/" };
type SearchEngine = keyof typeof details;

const mteamSearch = [
	'input[type=search]',
	'input[name=keyword]',
	'input[placeholder*="關鍵"]',
	'input[placeholder*="关键"]',
	'input[placeholder*="Search" i]',
].join(", ");
const mteamDownload = [
	'a[href*="download.php?id="]',
	'a[download]',
	'button[title*="Download" i]',
	'button[aria-label*="Download" i]',
	'button:has-text("下載")',
	'button:has-text("下载")',
	'button:has-text("Download")',
	'button:has([data-icon="download"])',
	'.ant-btn:has(.anticon-download)',
].join(", ");

const mteamResult = 'a[href*="/detail/"], .ant-empty, .ant-table-placeholder, table.torrents, .ant-table';
const pageNavigated = /execution context was destroyed|cannot find context with specified id/i;

async function waitForMTeam(page: SitePage, query: string, signal: AbortSignal, unavailable: Unavailable) {
	const until = Date.now() + 8000;
	do {
		signal.throwIfAborted();
		try {
			const state = await page.act({ do: "eval", expression: `(() => {
				if (/\\/(?:login|takelogin)/i.test(location.pathname) || document.querySelector("input[type=password]")) return "needs_auth";
				if (window.__reelixSearch) return window.__reelixSearch.answer ?? "pending";
				// A traditional form can replace the document. Its URL identifies the returned page.
				const matches = ["keyword", "search", "query"].some((key) => new URLSearchParams(location.search).get(key) === ${JSON.stringify(query)});
				return matches && document.readyState !== "loading" && document.querySelector(${JSON.stringify(mteamResult)}) ? "navigated" : "pending";
			})()` });
			if (new URL(state.url).origin !== page.origin || state.value === "needs_auth") return { outcome: "needs_auth" } as const;
			if (Array.isArray(state.value)) return state.value.filter(isRow);
			if (state.value === "navigated") return readPageRows(page, "mteam", unavailable);
			if (state.value === "invalid") return unavailable("page");
		} catch (error) {
			if (!(error instanceof Error) || !pageNavigated.test(error.message)) throw error;
		}
		await delay(100, undefined, { signal });
	} while (Date.now() < until);
	return unavailable("timeout");
}

async function findPageRows(page: SitePage, engine: SearchEngine, query: string, signal: AbortSignal, unavailable: Unavailable) {
	if (engine === "nexusphp") {
		await page.act({ do: "goto", url: new URL(`/torrents.php?search=${encodeURIComponent(query)}`, page.origin).href });
		signal.throwIfAborted();
		return readPageRows(page, engine, unavailable);
	}
	await page.act({ do: "goto", url: new URL("/browse/normal", page.origin).href });
	await page.act({ do: "eval", expression: `new Promise((resolve) => {
		const until = Date.now() + 8000;
		const wait = () => document.querySelector(${JSON.stringify(mteamSearch + ', input[type=password]')}) || /\\/login/i.test(location.pathname) || Date.now() >= until ? resolve(null) : setTimeout(wait, 100);
		wait();
	})` });
	signal.throwIfAborted();
	if (!(await signedPage(page))) return { outcome: "needs_auth" } as const;
	if (!(await page.has(mteamSearch))) return unavailable("field");
	await page.fill(mteamSearch, query);
	await page.act({ do: "eval", expression: `(() => {
		const query = ${JSON.stringify(query)};
		const input = document.querySelector(${JSON.stringify(mteamSearch)});
		const state = window.__reelixSearch = { submitted: false, answer: undefined };
		window.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && event.target === input && input.value === query) state.submitted = true;
		}, { capture: true });
		const matching = (address, body) => {
			try {
				const url = new URL(address, location.href);
				if (url.pathname !== "/api/torrent/search") return false;
				if (url.searchParams.get("keyword") === query) return true;
				if (body instanceof FormData || body instanceof URLSearchParams) return body.get("keyword") === query;
				if (typeof body !== "string") return false;
				return new URLSearchParams(body).get("keyword") === query || JSON.parse(body)?.keyword === query;
			} catch { return false; }
		};
		const snapshot = (status, data) => {
			if (state.answer !== undefined) return;
			if (status === 401 || status === 403) { state.answer = "needs_auth"; return; }
			if (status < 200 || status >= 300 || !Array.isArray(data?.data?.data)) { state.answer = "invalid"; return; }
			const field = (value) => typeof value === "string" || typeof value === "number" ? String(value) : undefined;
			const rows = data.data.data.slice(0, 200).flatMap((torrent) => {
				if (!torrent || typeof torrent.name !== "string" || !/^\\d+$/.test(field(torrent.id) ?? "")) return [];
				const status = torrent.status;
				const discount = field(status?.promotionRule?.discount) ?? field(status?.discount) ?? "";
				const size = field(torrent.size);
				return [{
					id: field(torrent.id), title: torrent.name, subtitle: field(torrent.smallDescr),
					size: size && /^\\d+$/.test(size) ? size + " B" : undefined,
					seeders: field(status?.seeders), peers: field(status?.leechers), added: field(torrent.createdDate),
					marks: discount.replace(/^_2X_?/, "2x "),
				}];
			});
			state.answer = rows.length || !data.data.data.length ? rows : "invalid";
		};
		const fetch = window.fetch;
		window.fetch = async function(resource, options) {
			const submitted = state.submitted;
			const address = resource instanceof Request ? resource.url : resource;
			const body = options?.body ?? (submitted && resource instanceof Request && resource.body ? await resource.clone().text().catch(() => undefined) : undefined);
			const tracksQuery = submitted && matching(address, body);
			const response = await fetch.call(this, resource, options);
			if (tracksQuery) void response.clone().json().catch(() => undefined).then((data) => snapshot(response.status, data));
			return response;
		};
		const open = XMLHttpRequest.prototype.open;
		const send = XMLHttpRequest.prototype.send;
		const addresses = new WeakMap();
		XMLHttpRequest.prototype.open = function(method, address, ...options) {
			addresses.set(this, address);
			return open.call(this, method, address, ...options);
		};
		XMLHttpRequest.prototype.send = function(body) {
			if (state.submitted && matching(addresses.get(this), body)) this.addEventListener("load", () => {
				let data;
				try { data = this.responseType === "json" ? this.response : JSON.parse(this.responseText); } catch {}
				snapshot(this.status, data);
			}, { once: true });
			return send.call(this, body);
		};
		return null;
	})()` });
	await page.act({ do: "press", key: "Enter" });
	return waitForMTeam(page, query, signal, unavailable);
}

/** Read only the visible release fields. Keep page links and account state inside the browser. */
export async function readPageRows(page: SitePage, engine: SearchEngine, unavailable: Unavailable) {
	const r = await page.act({
		do: "eval",
		expression: `(async () => {
			const engine = ${JSON.stringify(engine)};
			const loggedOut = () => /\\/(?:login|takelogin)/i.test(location.pathname) || !!document.querySelector("input[type=password]");
			const links = () => Array.from(document.querySelectorAll(engine === "nexusphp" ? 'a[href*="details.php?id="]' : 'a[href*="/detail/"]'));
			const seen = new Set();
			const rows = [];
			for (const link of links()) {
				const url = new URL(link.href);
				const id = engine === "nexusphp" ? url.searchParams.get("id") : /^\\/detail\\/(\\d+)\\/?$/.exec(url.pathname)?.[1];
				if (url.origin !== location.origin || !/^\\d+$/.test(id ?? "") || seen.has(id)) continue;
				const row = link.closest("table.torrentname")?.closest("td")?.parentElement ?? link.closest("tr, [role=row]");
				if (!row) continue;
				const title = (link.getAttribute("title") || link.innerText).trim();
				if (!title) continue;
				seen.add(id);
				const cells = Array.from(row.querySelectorAll(":scope > td, :scope > [role=cell]"));
				const table = row.closest("table");
				const headers = Array.from(table?.querySelector("thead tr, :scope > tbody > tr")?.cells ?? []);
				const text = (el) => el?.innerText?.trim() || undefined;
				const get = (selector, headings, attributes = false) => {
					const index = headers.findIndex((cell) => headings.test([text(cell), cell.querySelector("img")?.title, cell.querySelector("img")?.alt, cell.querySelector("a")?.href].filter(Boolean).join(" ")));
					const el = row.querySelector(selector) ?? cells[index];
					return attributes ? el?.getAttribute("datetime") || el?.getAttribute("title") || el?.querySelector("[title]")?.getAttribute("title") || text(el) : text(el);
				};
				const titleCell = cells.find((cell) => cell.contains(link));
				const subtitle = text(titleCell?.querySelector(".subtitle, .torrent-subtitle, .sub-title, [data-subtitle]"))
					?? Array.from(link.parentElement?.childNodes ?? []).filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent.trim()).filter(Boolean).join(" ");
				const marks = Array.from(titleCell?.querySelectorAll("img, [title], [class*=pro_], .ant-tag, [data-promotion], [data-hnr]") ?? [])
					.filter((el) => el !== link)
					.map((el) => [el.className, el.getAttribute("alt"), el.getAttribute("title"), el.getAttribute("data-promotion"), el.hasAttribute("data-hnr") ? "H&R" : null, text(el)].filter(Boolean).join(" "))
					.join(" ");
				rows.push({
					id, title, subtitle,
					size: get(".size, [data-field=size]", /size|大小|sort=4/i),
					sizeApprox: true,
					seeders: get(".seeders, [data-field=seeders], a[href*='#seeders']", /seed|做種|做种|上傳者|上传者|sort=5/i),
					peers: get(".leechers, [data-field=leechers], a[href*='#leechers']", /leech|下載者|下载者|sort=6/i),
					added: get("time, .added, [data-field=added]", /added|time|時間|时间|sort=3/i, true),
					marks,
				});
				if (rows.length >= 200) break;
			}
			return { loggedOut: loggedOut(), recognized: engine === "nexusphp" ? !!document.querySelector("table.torrents, form[action*='torrents.php']") : links().length === 0, rows };
		})()`,
	});
	if (new URL(r.url).origin !== page.origin) return { outcome: "needs_auth" } as const;
	const value = r.value;
	if (value && typeof value === "object") {
		if ("loggedOut" in value && value.loggedOut === true) return { outcome: "needs_auth" } as const;
		if ("rows" in value && Array.isArray(value.rows)) {
			const rows = value.rows.filter(isRow);
			if (rows.length || ("recognized" in value && value.recognized === true)) return rows;
		}
	}
	return unavailable("page");
}

async function signedPage(page: SitePage): Promise<boolean> {
	const r = await page.act({ do: "eval", expression: `!(/\\/(?:login|takelogin)/i.test(location.pathname) || document.querySelector('input[type=password]'))` });
	return new URL(r.url).origin === page.origin && r.value === true;
}

const count = (text?: string) => {
	const m = text?.match(/\d[\d,]*/);
	return m ? Number(m[0].replaceAll(",", "")) : undefined;
};

export function release(site: SearchSite, row: Row): ReleaseHit {
	const marks = row.marks;
	const uploadFactor = /pro_(?:twoup|twoupfree)|(?:^|\b)2\s*[x×]|double\s*upload|雙倍|双倍/i.test(marks) ? 2 : undefined;
	const downloadFactor = /pro_(?:free|twoupfree)|\bfree(?:leech)?\b|免費|免费/i.test(marks) ? 0
		: /pro_30pct|30\s*%|PERCENT_30/i.test(marks) ? 0.3
		: /pro_halfdown|50\s*%|PERCENT_50|半價|半价/i.test(marks) ? 0.5
		: /pro_70pct|70\s*%|PERCENT_70/i.test(marks) ? 0.7 : undefined;
	const added = row.added ? Date.parse(row.added) : NaN;
	const size = row.size ? parseSize(row.size) : undefined;
	return {
		ref: JSON.stringify([site.origin, row.id]),
		title: row.title,
		site: site.origin,
		trackerTorrent: { origin: site.origin, id: row.id },
		size,
		seeders: count(row.seeders),
		peers: count(row.peers),
		publishedAt: Number.isFinite(added) ? new Date(added).toISOString() : undefined,
		downloadFactor,
		uploadFactor,
		hasMagnet: false,
		attrs: {
			...(row.subtitle && { subtitle: row.subtitle }),
			...(size !== undefined && row.sizeApprox && { sizeApprox: true }),
			...(/\bh\s*[/&-]\s*r\b|hit.?and.?run|\bhnr\b/i.test(marks) && { hnr: true }),
		},
	};
}

async function fetchTorrent(page: SitePage, engine: SearchEngine, id: string, unavailable: Unavailable): Promise<{ torrent: Uint8Array } | Outcome> {
	await page.act({ do: "goto", url: new URL(details[engine] + id, page.origin).href });
	if (!(await signedPage(page))) return { outcome: "needs_auth" };
	if (engine === "mteam") {
		const r = await page.act({ do: "download", target: { selector: mteamDownload } });
		return r.bytes?.[0] === 100 ? { torrent: r.bytes } : unavailable("torrent");
	}
	const r = await page.act({ do: "eval", expression: `(async () => {
		const res = await fetch(${JSON.stringify(`/download.php?id=${id}`)}, { credentials: "same-origin" });
		if ([401, 403].includes(res.status) || /\\/login/i.test(new URL(res.url).pathname)) return { needsAuth: true };
		if (!res.ok || !res.body || new URL(res.url).origin !== location.origin) return null;
		const reader = res.body.getReader();
		let size = 0;
		const chunks = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > 16 * 1024 * 1024) { await reader.cancel(); return null; }
			for (let at = 0; at < value.length; at += 8192) chunks.push(String.fromCharCode(...value.subarray(at, at + 8192)));
		}
		return { bytes: btoa(chunks.join("")) };
	})()` });
	if (r.value && typeof r.value === "object" && "needsAuth" in r.value) return { outcome: "needs_auth" };
	if (r.value && typeof r.value === "object" && "bytes" in r.value && typeof r.value.bytes === "string") {
		const torrent = Uint8Array.from(Buffer.from(r.value.bytes, "base64"));
		if (torrent[0] === 100) return { torrent };
	}
	return unavailable("torrent");
}

export function trackerSearch<S extends SearchSite>({ ctx, sites, fetchable, engine, hasLogin, changed }: {
	ctx: PluginContext;
	sites: () => S[];
	/** The sites a .torrent may be fetched from: the searched ones, and those the tracker strategy reads. */
	fetchable: () => S[];
	engine: (site: S) => Promise<Engine>;
	hasLogin: (site: S) => Promise<boolean>;
	changed: () => Promise<void>;
}) {
	const unavailable: Unavailable = (key) => ({ outcome: "unavailable", message: ctx.t(`search.${key}`) });
	const active = new Set<string>();
	const fetching = new Map<string, number>();
	const load = async (site: SearchSite) => (await ctx.kv.get<SearchState>(key(site.origin))) ?? {};
	const save = (site: SearchSite, state: SearchState) => ctx.kv.set(key(site.origin), state);

	async function browse<T>(site: S, call: Call, fn: (page: SitePage, signal: AbortSignal) => Promise<T>): Promise<T | Outcome> {
		const signal = AbortSignal.any([ctx.signal, call.signal, AbortSignal.timeout(Math.max(0, Math.min(SITE_TIMEOUT, call.deadline - Date.now() - 500)))]);
		let page: string | undefined;
		let stop: (() => void) | undefined;
		const close = async () => {
			if (!page) return;
			const opened = page;
			page = undefined;
			await ctx.browser.close(opened).catch(() => {});
		};
		const work = async () => {
			signal.throwIfAborted();
			if (!(await hasLogin(site))) return { outcome: "needs_auth" } as const;
			page = (await ctx.browser.open(site.profile)).page;
			try {
				signal.throwIfAborted();
				return await fn(new SitePage(ctx, page, site.origin), signal);
			} finally {
				await close();
			}
		};
		try {
			const stopped = new Promise<Outcome>((resolve) => {
				stop = () => {
					void close();
					resolve(unavailable("timeout"));
				};
				signal.addEventListener("abort", stop, { once: true });
			});
			return await Promise.race([work(), stopped]);
		} catch {
			return unavailable("browser");
		} finally {
			if (stop) signal.removeEventListener("abort", stop);
		}
	}

	async function searchOne(site: S, query: string, call: Call, doctor = false): Promise<{ result: SiteResult; hits: ReleaseHit[] }> {
		const now = Date.now();
		const answer = (hits: ReleaseHit[], outcome?: Outcome) => ({
			result: { site: site.origin, ok: !outcome, count: hits.length, ms: Date.now() - now, outcome },
			hits,
		});
		const limited = (until: number) => answer([], { outcome: "rate_limited", until: new Date(until).toISOString() });
		if (active.has(site.origin)) return limited(now + INTERVAL);
		active.add(site.origin);
		try {
			const state = await load(site);
			const day = utcDay(now);
			if (doctor && state.doctor?.at.slice(0, 10) === day) return state.doctor.ok ? answer([]) : answer([], state.doctor.problem === "needs_auth" ? { outcome: "needs_auth" } : unavailable("test"));
			const attempts = state.day === day ? state.count ?? 0 : 0;
			if (attempts >= DAILY_LIMIT) return limited(Date.parse(day) + 86_400_000);
			if (state.nextSearch !== undefined && now < state.nextSearch) return limited(state.nextSearch);
			const software = await engine(site);
			if (software === "other") return answer([], unavailable("search_unsupported"));
			const at = new Date(now).toISOString();
			const reserved: SearchState = {
				...state, day, count: attempts + 1, nextSearch: now + INTERVAL,
				doctor: doctor ? { at, ok: false, problem: "unavailable" } : state.doctor,
			};
			await save(site, reserved);
			const rows = await browse(site, call, (page, signal) => findPageRows(page, software, query, signal, unavailable));
			const last: SearchResult = Array.isArray(rows) ? { at, ok: true } : { at, ok: false, problem: rows.outcome === "needs_auth" ? "needs_auth" : "unavailable" };
			if (!ctx.signal.aborted) {
				await save(site, { ...reserved, nextSearch: Date.now() + INTERVAL, last, doctor: doctor ? last : state.doctor });
				await changed();
			}
			return Array.isArray(rows) ? answer(rows.map((row) => release(site, row))) : answer([], rows);
		} finally {
			active.delete(site.origin);
		}
	}
	const provider: Indexer = {
		id: "sites",
		label: "Tracker accounts",
		kinds: ["movie", "show", "anime"],
		async sites() {
			return sites().map((site) => ({ id: site.origin, name: site.host, private: true }));
		},
		async search(q, call) {
			const query = q.queries.find((value) => value.trim());
			if (!query) return { hits: [], sites: [] };
			const answers = await Promise.all(sites().filter((site) => !q.sites || q.sites.includes(site.origin)).map((site) => searchOne(site, query, call)));
			return { hits: answers.flatMap((a) => a.hits), sites: answers.map((a) => a.result) };
		},
		async fetch(ref, call) {
			let pair: unknown;
			try {
				pair = JSON.parse(ref);
			} catch {
				return unavailable("reference");
			}
			if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string" || !/^\d+$/.test(pair[1])) return unavailable("reference");
			const site = fetchable().find((s) => s.origin === pair[0]);
			const id: string = pair[1];
			if (!site) return unavailable("setup");
			fetching.set(site.origin, (fetching.get(site.origin) ?? 0) + 1);
			try {
				const software = await engine(site);
				if (software === "other") return unavailable("download_unsupported");
				return await browse(site, call, (page) => fetchTorrent(page, software, id, unavailable));
			} finally {
				const remaining = (fetching.get(site.origin) ?? 1) - 1;
				if (remaining) fetching.set(site.origin, remaining);
				else fetching.delete(site.origin);
			}
		},
	};
	/**
	 * One page read for the tracker strategy (docs/tracker-strategy.md §9): inside the same pace and daily count as a search,
	 * waiting out the pace rather than skipping. The answer, or an outcome.
	 */
	async function read<T>(site: S, fn: (page: SitePage, signal: AbortSignal) => Promise<T | Outcome>): Promise<T | Outcome> {
		for (;;) {
			if (ctx.signal.aborted) return unavailable("timeout");
			const now = Date.now();
			const state = await load(site);
			const day = utcDay(now);
			const attempts = state.day === day ? state.count ?? 0 : 0;
			if (attempts >= DAILY_LIMIT) return { outcome: "rate_limited", until: new Date(Date.parse(day) + 86_400_000).toISOString() };
			if (active.has(site.origin) || (state.nextSearch !== undefined && now < state.nextSearch)) {
				await delay(Math.max(250, Math.min(INTERVAL, (state.nextSearch ?? now) - now)), undefined, { signal: ctx.signal }).catch(() => undefined);
				continue;
			}
			active.add(site.origin);
			try {
				await save(site, { ...state, day, count: attempts + 1, nextSearch: now + INTERVAL });
				const out = await browse(site, { signal: ctx.signal, deadline: Date.now() + SITE_TIMEOUT + 500 }, fn);
				const after = await load(site);
				await save(site, { ...after, nextSearch: Date.now() + INTERVAL });
				return out as T | Outcome;
			} finally {
				active.delete(site.origin);
			}
		}
	}
	return {
		provider,
		read,
		busy: (site: SearchSite) => active.has(site.origin) || fetching.has(site.origin),
		last: async (site: SearchSite) => (await load(site)).last,
		delete: (origin: string) => ctx.kv.delete(key(origin)),
		async check() {
			const signal = ctx.signal;
			const deadline = Date.now() + SITE_TIMEOUT + 500;
			return Promise.all(sites().map(async (site) => (await searchOne(site, "test", { signal, deadline }, true)).result));
		},
	};
}
