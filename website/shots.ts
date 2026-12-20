/**
 * Takes the site's screenshots from a running demo Reelix (scripts/demo.ts), in one language and both built-in
 * themes, into website/assets/shots/<lang>/<theme>/<name>.webp. Run it once per language, each on a fresh demo:
 *
 *   SHOTS_URL=http://127.0.0.1:7993 SHOTS_PASSWORD=… SHOTS_LANG=zh node --no-warnings website/shots.ts [chat trends …]
 *
 * It sets the owner's language first, so titles, the agent's answers and Inbox questions are in that language.
 * The chat asks the agent for a film (this spends model tokens), which starts the download whose finish brings
 * the subtitle question the Inbox shows; the curator's look and the weekly programme spend one model call each. The demo's TMDB has no pictures, so posters are drawn here (a gradient
 * and the title) and never reach the product. A plugin's screen draws with the system's fonts, not the app's own: for
 * zh on a machine without a CJK font, run with FONTCONFIG_FILE naming a fonts.conf that adds one.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import sharp from "sharp";

const url = (process.env.SHOTS_URL ?? "http://127.0.0.1:7878").replace(/\/+$/, "");
const password = process.env.SHOTS_PASSWORD ?? "";
const LANGS = ["en", "zh", "fr", "ru"] as const;
const THEMES = ["marquee", "paper"] as const;
const lang = (process.env.SHOTS_LANG ?? "en") as (typeof LANGS)[number];
if (!LANGS.includes(lang)) throw new Error(`SHOTS_LANG must be one of ${LANGS.join(", ")}`);
const out = join(dirname(fileURLToPath(import.meta.url)), "assets", "shots", lang);
/** What the owner asks, in their language (the website's hero shows the same request). */
const ASK = {
	en: "Get me Sintel, the 2010 Blender film.",
	zh: "帮我找《辛特尔》，2010 年 Blender 的那部短片。",
	fr: "Trouve-moi Sintel, le film Blender de 2010.",
	ru: "Найди мне Sintel, фильм Blender 2010 года.",
}[lang];
/** The demo's magnet-only Frieren release (packages/server/src/demo.ts), whose files the fake qBittorrent knows. */
const FRIEREN_MAGNET = `magnet:?xt=urn:btih:5f0f1a1e7c3b2d4a6e8f9a0b1c2d3e4f5a6b7c8d&dn=${encodeURIComponent("[Erai-raws] Sousou no Frieren - 01 [1080p]")}`;
/** This checkout, as it appears in paths the agent mentions. */
const REPO = `${join(dirname(fileURLToPath(import.meta.url)), "..")}/`;
/** The chat's Stop button, as packages/web/src/locales/<lang>/chat.json names it. */
const STOP = Object.fromEntries(
	LANGS.map((l) => [l, (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "web", "src", "locales", l, "chat.json"), "utf8")) as { composer?: { stop?: string } }).composer?.stop]),
) as Record<string, string>;
/** The follows the Following shot shows, in the owner's words. */
const FOLLOW = {
	en: ["Season 2 in 4K HDR or Dolby Vision, English audio, no burned-in subtitles", "Every new episode in 1080p with Chinese subtitles"],
	zh: ["第二季，4K HDR 或杜比视界，英语音轨，不要内嵌字幕", "每集新出的都要，1080p，带中文字幕"],
	fr: ["Saison 2 en 4K HDR ou Dolby Vision, audio anglais, sans sous-titres incrustés", "Chaque nouvel épisode en 1080p avec sous-titres chinois"],
	ru: ["Второй сезон в 4K HDR или Dolby Vision, английская дорожка, без вшитых субтитров", "Каждую новую серию в 1080p с китайскими субтитрами"],
}[lang];
const ALL = ["chat", "trends", "library", "collection", "programme", "title", "following", "downloads", "inbox", "plugins", "trackers"];
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : ALL;

/** Poster art by TMDB id: the demo's four titles and the films its curator finds missing; anything else gets a neutral card. */
const ART: Record<string, { title: string; sub: string; a: string; b: string; ink: string }> = {
	"45745": { title: "SINTEL", sub: "2010", a: "#1d3a4a", b: "#c7772e", ink: "#fbead0" },
	"872585": { title: "OPPEN­HEIMER", sub: "2023", a: "#2b0f08", b: "#e0662a", ink: "#ffe9c9" },
	"95396": { title: "SEVERANCE", sub: "2022", a: "#0d2b33", b: "#7fb7b0", ink: "#eef7f4" },
	"10378": { title: "BIG BUCK­BUNNY", sub: "2008", a: "#23401f", b: "#d9c46a", ink: "#f7f3d8" },
	"133701": { title: "TEARS­OF STEEL", sub: "2012", a: "#1c2f3f", b: "#8fb4c9", ink: "#eaf3f8" },
	"209867": { title: "FRIEREN", sub: "Beyond Journey's End", a: "#27406b", b: "#c9b8e8", ink: "#f6f2ff" },
};

/**
 * Made-up tracker accounts for the Tracker accounts shot (docs/plugin-pages.md §2): the demo has no tracker to visit,
 * so the screen's `sites.status` is answered here with these and never reaches the product. Hosts are under
 * `.example`, so they name no real site. One needs the owner, one is only a warning, three are looked after.
 */
function trackers() {
	const day = 86_400_000;
	const now = Date.now();
	const iso = (ago: number) => new Date(now - ago).toISOString();
	/** 30 days of figures that end at `stats`, growing by `perDay` (a ratio drifting by `drift`). */
	const history = (stats: { uploaded: number; downloaded: number; ratio: number; bonus: number; seeding: number }, perDay: number, drift: number) =>
		Array.from({ length: 30 }, (_, i) => {
			const back = 29 - i;
			const wave = Math.sin(i / 3) * 0.02;
			return { day: iso(back * day).slice(0, 10), visited: true, checkedIn: back % 7 !== 3, uploaded: stats.uploaded - back * perDay, downloaded: stats.downloaded - back * perDay * 0.3, ratio: +(stats.ratio - back * drift + wave).toFixed(3), bonus: stats.bonus - back * 900, seeding: stats.seeding - (back % 4) };
		});
	const TB = 1024 ** 4;
	const GB = 1024 ** 3;
	const site = (host: string, engine: string, stats: { uploaded: number; downloaded: number; ratio: number; bonus: number; seeding: number; hnr: number; userClass: string; messages?: number }, extra: Record<string, unknown>, perDay: number, drift: number) => {
		const days = history(stats, perDay, drift);
		return {
			site: host,
			id: host,
			url: `https://${host}`,
			engine,
			visit: true,
			checkin: true,
			search: true,
			lastSearch: { ok: true, at: iso(3 * 3_600_000) },
			noCheckin: false,
			queued: false,
			visiting: false,
			lastVisit: iso(2 * 3_600_000),
			lastOk: iso(2 * 3_600_000),
			lastLogin: iso(9 * day),
			lastCheckin: iso(2 * 3_600_000),
			nextVisit: new Date(now + 4 * 3_600_000).toISOString(),
			stats,
			history: days.slice(0, -1),
			question: false,
			newHnr: false,
			needsOwner: false,
			change: { since: days[0]!.day, uploaded: perDay * 29, downloaded: perDay * 0.3 * 29, ratio: drift * 29, bonus: 900 * 29 },
			...extra,
		};
	};
	return [
		site("lumen.example", "mteam", { uploaded: 48.6 * TB, downloaded: 12.2 * TB, ratio: 3.98, bonus: 412_380, seeding: 386, hnr: 0, userClass: "Elite User" }, {}, 180 * GB, 0.004),
		site("aurora.example", "nexusphp", { uploaded: 3.1 * TB, downloaded: 7.3 * TB, ratio: 0.42, bonus: 18_240, seeding: 12, hnr: 1, userClass: "User" }, { needsOwner: true, daysLeft: 5, lastVisit: iso(25 * day), lastOk: iso(25 * day), lastCheckin: iso(25 * day) }, 2 * GB, -0.001),
		site("kestrel.example", "nexusphp", { uploaded: 9.4 * TB, downloaded: 4.1 * TB, ratio: 2.29, bonus: 96_510, seeding: 148, hnr: 0, userClass: "Power User", messages: 2 }, {}, 60 * GB, 0.006),
		site("quill.example", "nexusphp", { uploaded: 1.7 * TB, downloaded: 2.0 * TB, ratio: 0.86, bonus: 30_920, seeding: 41, hnr: 0, userClass: "User" }, {}, 15 * GB, 0.003),
		site("tern.example", "other", { uploaded: 5.5 * TB, downloaded: 3.6 * TB, ratio: 1.52, bonus: 51_002, seeding: 97, hnr: 0, userClass: "Member" }, { checkin: false }, 30 * GB, 0.002),
	];
}

async function art(id: string, wide: boolean): Promise<Buffer> {
	const a = ART[id] ?? { title: "", sub: "", a: "#2a2219", b: "#5a4630", ink: "#efe7dc" };
	const [w, h] = wide ? [1280, 720] : [684, 1026];
	const words = a.title.split("­");
	const size = wide ? 110 : Math.min(96, Math.floor(600 / Math.max(...words.map((x) => x.length)) / 0.74));
	// The UI writes the title over the foot of a poster, so the art's own lettering sits at the head.
	const top = h * (wide ? 0.55 : 0.15);
	const lines = words.map((x, i) => `<text x="${w / 2}" y="${top + i * size * 1.02}" font-family="Fraunces, Georgia, serif" font-weight="700" font-size="${size}" letter-spacing="4" text-anchor="middle" fill="${a.ink}">${x}</text>`).join("");
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
<defs>
<linearGradient id="g" x1="0" y1="0" x2="0.6" y2="1"><stop offset="0" stop-color="${a.a}"/><stop offset="1" stop-color="#0c0a08"/></linearGradient>
<radialGradient id="s" cx="0.66" cy="0.46" r="0.55"><stop offset="0" stop-color="${a.b}" stop-opacity="0.95"/><stop offset="0.45" stop-color="${a.b}" stop-opacity="0.35"/><stop offset="1" stop-color="${a.b}" stop-opacity="0"/></radialGradient>
<linearGradient id="f" x1="0" y1="0" x2="0" y2="1"><stop offset="0.45" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.7"/></linearGradient>
</defs>
<rect width="100%" height="100%" fill="url(#g)"/><rect width="100%" height="100%" fill="url(#s)"/>
<circle cx="${w * 0.66}" cy="${h * 0.46}" r="${Math.min(w, h) * 0.17}" fill="${a.b}" opacity="0.9"/>
<path d="M0 ${h * 0.68} L${w * 0.25} ${h * 0.55} L${w * 0.45} ${h * 0.64} L${w * 0.7} ${h * 0.52} L${w} ${h * 0.66} L${w} ${h} L0 ${h} Z" fill="#0c0a08" opacity="0.55"/>
<rect width="100%" height="100%" fill="url(#f)"/>
${lines}
<text x="${w / 2}" y="${top + words.length * size * 1.02 - size * 0.45}" font-family="Inter, Helvetica, Arial, sans-serif" font-size="28" letter-spacing="6" text-anchor="middle" fill="${a.ink}" opacity="0.75">${a.sub.toUpperCase().replace(/&/g, "&amp;").replace(/'/g, "&#39;")}</text>
</svg>`;
	return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: lang });
await context.addInitScript((l) => {
	localStorage.setItem("reelix.lang", l);
	localStorage.setItem("reelix.theme", "marquee");
}, lang);
await context.route("**/api/poster*", async (route) => {
	const q = new URL(route.request().url()).searchParams;
	const id = (q.get("path") ?? "").replace(/\D/g, "");
	const wide = /^w(780|1280)$|^original$/.test(q.get("size") ?? "");
	await route.fulfill({ contentType: "image/jpeg", body: await art(id, wide) });
});
const page = await context.newPage();

/** One screenshot per built-in theme, switched in place so nothing on the page moves between them. */
async function save(name: string): Promise<void> {
	await page.waitForLoadState("networkidle").catch(() => {});
	// The agent's steps can name files by their full path on this machine; show them from the repository instead.
	await page.evaluate((root) => {
		const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue?.includes(root)) n.nodeValue = n.nodeValue.replaceAll(root, "");
	}, REPO);
	for (const theme of THEMES) {
		// The way another tab switches it (packages/web/src/lib/theme.ts): the app, and a plugin screen's frame, follow.
		await page.evaluate((t) => {
			localStorage.setItem("reelix.theme", t);
			window.dispatchEvent(new StorageEvent("storage", { key: "reelix.theme" }));
		}, theme);
		await page.waitForTimeout(700);
		mkdirSync(join(out, theme), { recursive: true });
		await sharp(await page.screenshot({ type: "png" })).webp({ quality: 82 }).toFile(join(out, theme, `${name}.webp`));
	}
	console.log(`${lang}/*/${name}.webp`);
}

async function go(path: string): Promise<void> {
	await page.goto(url + path, { waitUntil: "networkidle" });
}

/** Runs an operation the way the web UI does (docs/api.md). */
async function op<T>(name: string, input: object): Promise<T> {
	const res = await page.request.post(`${url}/api/op/${name}`, { data: input, headers: { "x-request-id": crypto.randomUUID() } });
	if (!res.ok()) throw new Error(`${name}: ${res.status()} ${await res.text()}`);
	return ((await res.json()) as { output: T }).output;
}

await go("/");
if (await page.locator("#pw").count()) {
	await page.fill("#pw", password);
	await page.keyboard.press("Enter");
	await page.waitForURL(/\/chat/);
}
await op("config.set", { path: "language", value: lang });
await go("/");

/** Waits until the chat's film is filed (the demo's downloads finish in about 30 s). */
async function filed(): Promise<void> {
	for (let i = 0; i < 40; i++) {
		const { titles } = await op<{ titles: unknown[] }>("library.list", {});
		if (titles.length) return;
		await page.waitForTimeout(5_000);
	}
}

/**
 * The curator's weekly look and this week's programme, once the film is filed (docs/collection-curator.md,
 * docs/weekly-programme.md). Both are the real operations and each spends one model call. A programme covers the week
 * that ended on its day, so the owner's day and time are set to the next full minute: the week then holds what just arrived.
 */
async function weekly(): Promise<void> {
	await filed();
	if (!(await op<{ looked_at?: string }>("collection.findings", {})).looked_at) await op("collection.check", {});
	if ((await op<unknown[]>("programme.list", {})).length) return;
	await page.waitForTimeout(61_000 - (Date.now() % 60_000));
	const now = new Date();
	await op("config.set", { path: "schedule.programme_day", value: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][now.getDay()] });
	await op("config.set", { path: "schedule.programme_at", value: `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}` });
	await op("programme.make", {});
}

const shots: Record<string, () => Promise<void>> = {
	/** Asks the agent for Sintel and waits for it to finish; this is what starts the demo's download. */
	async chat() {
		await go("/chat");
		// The oldest conversation that asked this is the one where the agent searched and downloaded.
		const earlier = page.getByRole("button", { name: ASK.slice(0, 16) }).last();
		await earlier.waitFor({ timeout: 5000 }).catch(() => {});
		if (await earlier.count()) await earlier.click();
		else {
			const box = page.locator("textarea").first();
			await box.fill(ASK);
			await box.press("Enter");
			await page.waitForURL(/\/chat\/.+/, { timeout: 30_000 });
			// The Stop button is there while the agent works.
			const stop = page.locator(`button[title="${STOP[lang]}"]`);
			await stop.waitFor({ timeout: 30_000 }).catch(() => {});
			await stop.waitFor({ state: "detached", timeout: 300_000 });
		}
		// The start of the conversation: the request, the line its steps fold into, the title it found.
		// Twice: the chat follows its newest message until it has seen a scroll away from it, and may draw again before that.
		for (let i = 0; i < 2; i++) {
			await page.evaluate(() => {
				for (const el of document.querySelectorAll("main *")) if (el.scrollHeight > el.clientHeight + 50 && getComputedStyle(el).overflowY !== "visible") el.scrollTop = 0;
			});
			await page.waitForTimeout(400);
		}
		await save("chat");
	},
	async trends() {
		await go("/trends");
		// "For you" is picked by the model; wait for its spinner to go.
		await page.locator(".animate-spin").first().waitFor({ state: "detached", timeout: 120_000 }).catch(() => {});
		await save("trends");
	},
	/** The film from the chat, under the line that leads to this week's programme. */
	async library() {
		await weekly();
		await go("/library");
		await page.locator('a[href="/programme"]').first().waitFor({ timeout: 30_000 });
		await save("library");
	},
	/** What the curator noticed about the shelf: the demo's TMDB puts Sintel in a series of three. */
	async collection() {
		await weekly();
		await go("/library?tab=collection");
		await page.locator("main article, main li").first().waitFor({ timeout: 30_000 }).catch(() => {});
		await save("collection");
	},
	async programme() {
		await weekly();
		await go("/programme");
		await page.locator("main h2").first().waitFor({ timeout: 30_000 }).catch(() => {});
		await save("programme");
	},
	/** A show, for its seasons and episodes (docs/title-page.md). Opened by its address. */
	async title() {
		await op("title.find", { id: "tv:95396" });
		await go(`/library/${encodeURIComponent("tv:95396")}?season=2`);
		await page.locator("main li").first().waitFor({ timeout: 30_000 });
		await save("title");
	},
	/** Two follows, said the way the owner would; the first one's episodes unfolded. */
	async following() {
		const rows = await op<{ title_id: string }[]>("follow.list", {});
		const follow = async (id: string, instruction: string, season?: number) => {
			await op("title.find", { id });
			if (!rows.some((r) => r.title_id === id)) await op("follow.add", { title_id: id, instruction, season, quick_accept: season ? "2160p" : undefined });
		};
		await follow("tv:95396", FOLLOW[0], 2);
		await follow("tv:209867", FOLLOW[1]);
		await go("/following");
		await page.locator("main details").first().evaluate((d) => d.setAttribute("open", ""));
		await save("following");
	},
	/** Starts a download the way the agent would, so the shot shows one part-way (the demo's finish in about 30 s). */
	async downloads() {
		const found = await op<{ id?: string; title_id?: string; candidates?: { id: string }[] }>("title.find", { query: "Oppenheimer 2023" });
		const titleId = found.title_id ?? found.id ?? found.candidates?.[0]?.id;
		const releases = await op<{ releases?: { handle: string }[]; items?: { handle: string }[] }>("release.search", { title_id: titleId });
		const handle = (releases.releases ?? releases.items)?.[0]?.handle;
		await op("download.add", { handle, title_id: titleId, reason: "For the website's screenshots." });
		await page.waitForTimeout(8_000);
		await go("/downloads");
		await save("downloads");
	},
	/**
	 * A download that was already on the NAS before Reelix (added to the demo's qBittorrent directly, as the owner
	 * once did), then a real adoption scan: its plan is filed in the Inbox in the owner's language.
	 */
	async inbox() {
		const qb = (await op<{ value: { url: string } }>("config.get", { path: "plugins.qbittorrent" })).value;
		const form = (f: Record<string, string>) => ({ form: f });
		await page.request.post(`${qb.url}/api/v2/auth/login`, form({ username: "admin", password: "demo-qb" }));
		await page.request.post(`${qb.url}/api/v2/torrents/add`, form({ urls: FRIEREN_MAGNET }));
		await page.waitForTimeout(3_000);
		await op("adopt.scan", {});
		await go("/inbox");
		await save("inbox");
	},
	async plugins() {
		await go("/settings/plugins");
		await save("plugins");
	},
	/** Tracker accounts with the made-up sites above; the plugin is set up with their addresses, visits and searches off. */
	async trackers() {
		const rows = trackers();
		// Made-up logins for all but the site that needs the owner, so the navigation's count matches the page.
		const logins = Object.fromEntries(rows.flatMap((s, i) => (s.needsOwner ? [] : [[`sites.${i}.username`, "demo"], [`sites.${i}.password`, "demo-password"]])));
		await op("plugin.configure", { id: "sites", settings: { sites: rows.map((s) => ({ url: s.url, engine: "auto", visit: false, checkin: false, search: false, inactive_days: 0 })) }, secrets: logins });
		await page.route("**/api/plugin-screens/sites/run", async (route) => {
			const body = route.request().postDataJSON() as { operation?: string };
			if (body.operation !== "status") return route.continue();
			await route.fulfill({ contentType: "application/json", body: JSON.stringify({ output: { sites: rows }, text: "" }) });
		});
		await go("/plugins/sites");
		await page.frameLocator("iframe").locator(".tile").first().waitFor({ timeout: 30_000 });
		await save("trackers");
		await page.unroute("**/api/plugin-screens/sites/run");
	},
};

for (const name of wanted) {
	const shot = shots[name];
	if (!shot) throw new Error(`Unknown shot "${name}". Known: ${ALL.join(", ")}`);
	await shot();
}
await browser.close();
