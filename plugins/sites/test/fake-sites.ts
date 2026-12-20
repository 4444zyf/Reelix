import { randomBytes } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { makeTorrent } from "../../../packages/core/test/fakes/bencode.ts";
import { totp } from "../src/totp.ts";

/** A site takes the code of this half minute or the one before: a code made just before the turn is still good on arrival. */
const codeNow = (secret: string, code: string | undefined): boolean => code === totp(secret) || code === totp(secret, Date.now() - 30_000);

/** A one-pixel PNG: the captcha picture. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

export type FakeOptions = {
	searchMode?: "spa";
	username: string;
	password: string;
	/** NexusPHP: an image captcha on the login form, answered with this text. */
	captcha?: string;
	/** A 2FA code after the password: the TOTP of this secret. */
	totpSecret?: string;
	/** NexusPHP: a login form whose fields the steps do not know. */
	strangeForm?: boolean;
	/** NexusPHP: no check-in page. */
	noAttendance?: boolean;
	/** NexusPHP: the check-in is a front-page link, "每日签到" → index.php?action=addbonus (as on BTSchool). */
	checkinLink?: boolean;
	/** The user bar. */
	bar?: string;
	/** The tracker strategy's pages (docs/tracker-strategy.md §6.1): a free list, torrent pages, rules, the seeding record. */
	strategy?: FakeStrategy;
};

/**
 * A torrent of the fake site, as its pages show it. `until`: as the site writes it, without a zone. `listPromo`: what the
 * free list shows when it differs from the torrent's own page (a list that lies, or a promotion that ended).
 */
export type FakeSiteTorrent = { name: string; gb: number; promo: "free" | "twoupfree" | "half" | "none"; listPromo?: "free"; until?: string; hnr?: boolean; seeders: number; leechers: number };
export type FakeStrategy = {
	torrents: Record<string, FakeSiteTorrent>;
	rules: string;
	/** The account's figures in the user bar; tests change them. */
	account: { downloaded: number; downloading: number; hnr: number; warned?: boolean };
	/** The seeding record: torrent id → seeded time as the site writes it. */
	seeding: Record<string, string>;
	/** Pages asked for, in order. */
	hits: string[];
};

/** The .torrent of a fake site's torrent: its name and one file of its size. */
export const siteTorrentBytes = (id: string, x: FakeSiteTorrent) => makeTorrent(x.name, [{ path: [`${x.name}.mkv`], length: Math.round(x.gb * 1024 ** 3) + Number(id) }]);

export const FAKE_TORRENT = Buffer.from("d8:announce23:http://tracker/x?key=ok4:infod4:name4:testee");
export const NEXUS_TITLE = "Sintel.2010.1080p.BluRay";
const MTEAM_TITLE = "Sintel.2010.2160p.WEB";

function searchRows(engine: "nexusphp" | "mteam", query: string | null) {
	const nexus = engine === "nexusphp";
	const id = nexus ? 71 : 72;
	const link = nexus ? `details.php?id=${id}&passkey=outside-the-model` : `/detail/${id}`;
	const title = nexus ? NEXUS_TITLE : MTEAM_TITLE;
	const marks = nexus ? '<img class="pro_twoupfree" alt="2X Free"><img class="hnr" alt="H&R">' : '<span class="ant-tag" title="PERCENT_50">50%</span>';
	const name = nexus
		? `<table class="torrentname"><tbody><tr><td><a href="${link}" title="${title}">${title}</a><br>A short film ${marks}</td></tr></tbody></table>`
		: `<div><a href="${link}">${title}</a><div class="subtitle">A short film</div>${marks}</div>`;
	const row = query?.toLowerCase().includes("sintel") ? `<tr><td>${name}</td><td><span title="2026-12-05T12:15:00Z">Yesterday</span></td><td>1.5 GiB</td><td>123</td><td>7</td></tr>` : '';
	return `<table class="torrents"><thead><tr><th>Torrent</th><th>Added</th><th>Size</th><th>Seeders</th><th>Leechers</th></tr></thead><tbody>${row}</tbody></table>`;
}

const download = (res: ServerResponse) => res.writeHead(200, {
	"content-type": "application/x-bittorrent",
	"content-disposition": 'attachment; filename="sintel.torrent"',
}).end(FAKE_TORRENT);

type Fake = { searches: string[]; url: string; logins: number; checkins: number; posts: Record<string, string>[]; expire(): void; close(): Promise<void> };

const html = (res: ServerResponse, body: string, headers: Record<string, string> = {}) => res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers }).end(`<!doctype html><html><body>${body}</body></html>`);
const redirect = (res: ServerResponse, to: string, headers: Record<string, string> = {}) => res.writeHead(302, { location: to, ...headers }).end();
const form = (req: IncomingMessage) =>
	new Promise<Record<string, string>>((resolve) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(raw))));
	});
const cookie = (req: IncomingMessage, name: string) => new RegExp(`(?:^|; )${name}=([^;]+)`).exec(req.headers.cookie ?? "")?.[1];

async function listen(handler: (req: IncomingMessage, res: ServerResponse, f: Fake) => Promise<unknown> | unknown): Promise<Fake> {
	const f: Fake = { searches: [], url: "", logins: 0, checkins: 0, posts: [], expire: () => undefined, close: async () => undefined };
	const server = createServer((req, res) => void handler(req, res, f));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	f.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	f.close = () => new Promise((r) => server.close(() => r()));
	return f;
}

/** A NexusPHP site as its pages look: login.php and takelogin.php, the user bar on index.php, attendance.php. */
export async function fakeNexusPHP(o: FakeOptions): Promise<Fake> {
	const sessions = new Set<string>();
	/** Signed in with the password, waiting for the 2FA code. */
	const halfway = new Set<string>();
	let checkedToday = false;
	const st = o.strategy;
	const strategyBar = () => st && `欢迎回来, <a href="userdetails.php?id=1">${o.username}</a> [<a href="logout.php">退出</a>] 等级: 精英用户<br>分享率: 2.512 上传量: 1.250 TB 下载量: ${(st.account.downloaded / 1024 ** 3).toFixed(2)} GB 当前活动: 42 ${st.account.downloading} H&R: ${st.account.hnr} 魔力值 [使用]: 12,345.6 收件箱 (0)${st.account.warned ? " 您已被警告" : ""}`;
	const bar0 = o.bar ?? `欢迎回来, <a href="userdetails.php?id=1">${o.username}</a> [<a href="logout.php">退出</a>] 等级: 精英用户<br>分享率: 2.512 上传量: 1.250 TB 下载量: 509.55 GB 当前做种: 42 H&R: 0 魔力值 [使用]: 12,345.6 收件箱 (0)`;
	const f = await listen(async (req, res, f) => {
		const bar = strategyBar() ?? bar0;
		const url = new URL(req.url ?? "/", "http://x");
		const path = url.pathname;
		const sid = cookie(req, "c_secure_pass");
		const signed = !!sid && sessions.has(sid);
		if (path === "/" || path === "/index.php") {
			if (!signed) return redirect(res, "/login.php?returnto=index.php");
			if (o.checkinLink && url.searchParams.get("action") === "addbonus" && !checkedToday) {
				checkedToday = true;
				f.checkins++;
			}
			const checkin = o.checkinLink ? (checkedToday ? "[签到已得10]" : `[<a href="index.php?action=addbonus">每日签到</a>]`) : "";
			return html(res, `<title>Fake PT :: 首页</title><div id="info_block">${bar} ${checkin}</div><a href="torrents.php">种子</a><p>Powered by NexusPHP</p>`);
		}
		if (path === "/login.php") {
			const fields = o.strangeForm ? `<input name="uid"><input name="secret" type="password" class="pw">` : `<input type="text" name="username"><input type="password" name="password">`;
			const captcha = o.captcha ? `<img src="image.php?action=regimage&imagehash=abc" alt="CAPTCHA"><input type="text" name="imagestring"><input type="hidden" name="imagehash" value="abc">` : "";
			return html(res, `<title>Fake PT :: 登录</title><form method="post" action="takelogin.php">${fields}${captcha}<input type="submit" value="登录"></form><a href="signup.php">注册</a>`);
		}
		if (path === "/image.php") return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
		if (path === "/takelogin.php" && req.method === "POST") {
			const p = await form(req);
			f.posts.push(p);
			if ((p.username ?? p.uid) !== o.username || (p.password ?? p.secret) !== o.password) return html(res, "<title>登录失败</title>登录失败！用户名或密码错误！");
			if (o.captcha && p.imagestring !== o.captcha) return html(res, "<title>登录失败</title>验证码错误！");
			const id = randomBytes(8).toString("hex");
			if (o.totpSecret) {
				halfway.add(id);
				return html(res, `<title>两步验证</title><form method="post" action="verify.php"><input type="text" name="two_step_code"><input type="submit" value="验证"></form>`, { "set-cookie": `half=${id}; Path=/` });
			}
			sessions.add(id);
			f.logins++;
			return redirect(res, "/index.php", { "set-cookie": `c_secure_pass=${id}; Path=/` });
		}
		if (path === "/verify.php" && req.method === "POST") {
			const p = await form(req);
			const half = cookie(req, "half");
			if (!half || !halfway.has(half) || !codeNow(o.totpSecret!, p.two_step_code)) return html(res, "<title>验证失败</title>验证码错误！");
			halfway.delete(half);
			sessions.add(half);
			f.logins++;
			return redirect(res, "/index.php", { "set-cookie": `c_secure_pass=${half}; Path=/` });
		}
		if (path === "/attendance.php") {
			if (o.noAttendance) return res.writeHead(404, { "content-type": "text/html" }).end("<title>404 Not Found</title>Not Found");
			if (!signed) return redirect(res, "/login.php?returnto=attendance.php");
			if (checkedToday) return html(res, `<title>签到</title>${bar}<p>您今天已经签到过了，请勿重复刷新。</p>`);
			checkedToday = true;
			f.checkins++;
			return html(res, `<title>签到</title>${bar}<p>签到成功，这是您的第 3 次签到，已连续签到 3 天，本次签到获得 10 个魔力值。</p>`);
		}
		if (st && signed) st.hits.push(`${path}${url.search}`);
		if (st && signed && path === "/torrents.php" && url.searchParams.get("spstate") === "2") {
			const marks = { free: '<img class="pro_free" alt="Free">', twoupfree: '<img class="pro_twoupfree" alt="2X Free">', half: '<img class="pro_50pctdown" alt="50%">', none: "" };
			const rows = Object.entries(st.torrents).map(([id, x]) => `<tr><td><table class="torrentname"><tbody><tr><td><a href="details.php?id=${id}" title="${x.name}">${x.name}</a> ${marks[x.listPromo ?? x.promo]}</td></tr></tbody></table></td><td><span title="2026-12-01 10:00:00">1周</span></td><td>${x.gb.toFixed(2)} GB</td><td>${x.seeders}</td><td>${x.leechers}</td></tr>`).join("");
			return html(res, `${bar}<table class="torrents"><thead><tr><th>Torrent</th><th>Added</th><th>Size</th><th>Seeders</th><th>Leechers</th></tr></thead><tbody>${rows}</tbody></table>`);
		}
		if (st && signed && path === "/details.php") {
			const id = url.searchParams.get("id") ?? "";
			const x = st.torrents[id];
			if (!x) return html(res, `${bar}<p>没有该ID的种子</p>`);
			// The torrent's own heading carries its promotion; a legend below, as sites print one, explains the marks with a
			// free mark and a time of its own, on every torrent's page.
			const promo = x.promo === "none" ? "" : ` <b><img class="pro_${x.promo === "half" ? "50pctdown" : x.promo}" alt="${x.promo}"></b>${x.until ? ` 剩余时间：<span title="${x.until}">2天</span>` : ""}`;
			const legend = `<div class="legend"><img class="pro_free" alt="Free" title="免费"> 全站免费活动截止 <span title="2099-01-01 00:00:00">很久以后</span></div>`;
			return html(res, `${bar}<h1 id="top">${x.name}${promo}</h1>${x.hnr ? '<img class="hitandrun" alt="H&R">' : ""}<table><tr><td>基本信息</td><td>大小：${x.gb.toFixed(2)} GB 类型: 电影</td></tr><tr><td>同伴</td><td>做种者: ${x.seeders} 下载者: ${x.leechers}</td></tr></table>${legend}`);
		}
		if (st && signed && path === "/download.php" && st.torrents[url.searchParams.get("id") ?? ""]) {
			const id = url.searchParams.get("id")!;
			return res.writeHead(200, { "content-type": "application/x-bittorrent" }).end(siteTorrentBytes(id, st.torrents[id]!));
		}
		if (st && signed && (path === "/rules.php" || path === "/faq.php")) return html(res, `${bar}<div>${path === "/rules.php" ? st.rules : "常见问题"}</div>`);
		if (st && signed && path === "/getusertorrentlistajax.php") {
			const rows = Object.entries(st.seeding).map(([id, time]) => `<tr><td><a href="details.php?id=${id}">${st.torrents[id]?.name ?? id}</a></td><td>1.00 GB</td><td>${time}</td></tr>`).join("");
			return html(res, `<table><tr><td>标题</td><td>大小</td><td>做种时间</td></tr>${rows}</table>`);
		}
		if (path === "/torrents.php") {
			if (!signed) return redirect(res, "/login.php");
			const query = url.searchParams.get("search");
			if (query) f.searches.push(query);
			return html(res, `${bar}${searchRows("nexusphp", query)}`);
		}
		if (path === "/details.php") return signed ? html(res, bar) : redirect(res, "/login.php");
		if (path === "/download.php" && url.searchParams.get("id") === "71") return signed ? download(res) : redirect(res, "/login.php");
		if (path === "/logout.php") return redirect(res, "/login.php");
		res.writeHead(404).end("not found");
	});
	f.expire = () => sessions.clear();
	return f;
}

/** M-Team's pages as Reelix reads them: /login (then the 2FA code), and the header on /index. */
export async function fakeMTeam(o: FakeOptions): Promise<Fake> {
	const sessions = new Set<string>();
	const halfway = new Set<string>();
	const f = await listen(async (req, res, f) => {
		const url = new URL(req.url ?? "/", "http://x");
		const path = url.pathname;
		const sid = cookie(req, "auth");
		const signed = !!sid && sessions.has(sid);
		if (path === "/" || path === "/index") return signed ? html(res, `<title>M-Team - TP</title><header>${o.username} 上傳量: 3.21 TB 下載量: 1.07 TB 分享率: 3.000 魔力值: 98,765.4</header>`) : redirect(res, "/login");
		if (path === "/browse/normal") {
			if (!signed) return redirect(res, "/login");
			const keyword = url.searchParams.get("keyword");
			if (keyword) f.searches.push(keyword);
			if (o.searchMode === "spa" && !keyword) {
				return html(res, `<form><input type="search" name="keyword"><button type="submit">搜尋</button></form>
					<div id="results">${searchRows("mteam", "Sintel").replace("2160p.WEB", "previous")}</div>
					<script>
						document.querySelector("form").onsubmit = async (event) => {
							const keyword = document.querySelector("input").value;
							if (keyword.endsWith("navigation")) return;
							event.preventDefault();
							if (keyword === "timeout") return;
							const response = await fetch("/api/torrent/search", {
								method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ keyword }),
							});
							await response.json();
							// The page never redraws. Search must use this exact response.
						};
					</script>`);
			}
			if (o.searchMode === "spa") return html(res, keyword === "empty" ? '<div class="ant-empty">No results</div>' : searchRows("mteam", keyword));
			return html(res, `<form method="get"><input type="search" name="keyword"><button type="submit">搜尋</button></form>${searchRows("mteam", keyword)}`);
		}
		if (path === "/api/torrent/search" && req.method === "POST") {
			if (!signed) return res.writeHead(401).end();
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const { keyword } = JSON.parse(Buffer.concat(chunks).toString());
			f.searches.push(keyword);
			const data = keyword.toLowerCase().includes("sintel") ? [{
				id: "72", name: MTEAM_TITLE, smallDescr: "A short film", size: "1610612736",
				status: { seeders: 123, leechers: 7, discount: "PERCENT_50" },
			}] : [];
			return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { data } }));
		}
		if (path === "/detail/72") return signed ? html(res, '<a download href="/download.php?id=72">下載</a>') : redirect(res, "/login");
		if (path === "/download.php" && url.searchParams.get("id") === "72") return signed ? download(res) : redirect(res, "/login");
		if (path === "/login" && req.method === "GET") return html(res, `<title>M-Team - TP</title><form method="post" action="/login"><input id="username" type="text"  name="username"><input id="password" type="password" name="password"><button type="submit">登錄</button></form>`);
		if (path === "/login" && req.method === "POST") {
			const p = await form(req);
			f.posts.push(p);
			if (p.username !== o.username || p.password !== o.password) return html(res, `<title>M-Team - TP</title><p>帳號或密碼錯誤</p><form method="post" action="/login"><input id="username" name="username"><input id="password" type="password" name="password"><button type="submit">登錄</button></form>`);
			const id = randomBytes(8).toString("hex");
			if (o.totpSecret) {
				halfway.add(id);
				return html(res, `<title>M-Team - TP</title><form method="post" action="/verify"><input id="otpCode" name="otpCode" autocomplete="one-time-code"><button type="submit">驗證</button></form>`, { "set-cookie": `half=${id}; Path=/` });
			}
			sessions.add(id);
			f.logins++;
			return redirect(res, "/index", { "set-cookie": `auth=${id}; Path=/` });
		}
		if (path === "/verify" && req.method === "POST") {
			const p = await form(req);
			const half = cookie(req, "half");
			if (!half || !halfway.has(half) || !codeNow(o.totpSecret!, p.otpCode)) return html(res, "<title>M-Team - TP</title>驗證碼錯誤");
			halfway.delete(half);
			sessions.add(half);
			f.logins++;
			return redirect(res, "/index", { "set-cookie": `auth=${half}; Path=/` });
		}
		res.writeHead(404).end("not found");
	});
	f.expire = () => sessions.clear();
	return f;
}
