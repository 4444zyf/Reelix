import type { BrowserResult, BrowserTarget, PluginBrowserAction, PluginContext } from "@reelix/plugin";

export type Engine = "nexusphp" | "mteam" | "other";

/** One page of a site, in the site's own browser profile, through `ctx.browser`. */
export class SitePage {
	private ctx: PluginContext;
	readonly page: string;
	readonly origin: string;

	constructor(ctx: PluginContext, page: string, origin: string) {
		this.ctx = ctx;
		this.page = page;
		this.origin = origin;
	}

	act(a: PluginBrowserAction): Promise<BrowserResult> {
		return this.ctx.browser.act(this.page, a);
	}
	async goto(path: string): Promise<BrowserResult> {
		const r = await this.act({ do: "goto", url: new URL(path, this.origin).href });
		await this.act({ do: "wait", seconds: 1 });
		return r;
	}
	/** The page's text, and where it is. */
	async read(): Promise<{ url: string; title: string; text: string }> {
		const r = await this.act({ do: "eval", expression: "({ text: document.body ? document.body.innerText : '' })" });
		return { url: r.url, title: r.title, text: String((r.value as { text?: unknown })?.text ?? "") };
	}
	/** Whether an element matching the selector is on the page. */
	async has(selector: string): Promise<boolean> {
		return (await this.act({ do: "eval", expression: `!!document.querySelector(${JSON.stringify(selector)})` })).value === true;
	}
	/** The first of these selectors that is on the page. */
	async which(selectors: string[]): Promise<string | undefined> {
		const r = await this.act({ do: "eval", expression: `(${JSON.stringify(selectors)}).find((s) => document.querySelector(s)) ?? null` });
		return typeof r.value === "string" ? r.value : undefined;
	}
	async links(): Promise<string[]> {
		const r = await this.act({ do: "eval", expression: "[...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href'))" });
		return Array.isArray(r.value) ? (r.value as string[]) : [];
	}
	/** The address of the first link whose text is one of these words, as the page writes it. */
	async linkNamed(words: RegExp): Promise<string | undefined> {
		const r = await this.act({ do: "eval", expression: `(() => { const w = new RegExp(${JSON.stringify(words.source)}, ${JSON.stringify(words.flags)}); const a = [...document.querySelectorAll("a[href]")].find((x) => w.test(x.innerText.trim())); return a ? a.getAttribute("href") : null; })()` });
		return typeof r.value === "string" ? r.value : undefined;
	}
	fill(selector: string, value: string) {
		return this.act({ do: "fill", target: { selector }, value });
	}
	fillSecret(selector: string, secret: string) {
		return this.act({ do: "fill", target: { selector }, secret, origin: this.origin });
	}
	async click(target: BrowserTarget) {
		await this.act({ do: "click", target });
		await this.act({ do: "wait", seconds: 2 });
	}
	async shot(selector: string): Promise<Uint8Array | undefined> {
		return (await this.act({ do: "screenshot", target: { selector } })).image;
	}
}

/** What the steps of an engine need from the visit: the site's secrets, and the owner's answer to a question. */
export type LoginHelp = {
	/** The names of this site's secrets (`sites.<n>.username`, …). */
	secret: { username: string; password: string };
	/** A 2FA code made from the site's TOTP secret, when the owner gave one. */
	code(): Promise<string | undefined>;
	/** Ask the owner (a captcha's text, a 2FA code); nothing when no answer came in time. */
	ask(what: "captcha" | "code", image?: Uint8Array): Promise<string | undefined>;
};

/** How a sign-in ended. `steps`: the page was not what the steps expect, so the assistant may try. */
export type LoginResult = { ok: true } | { ok: false; why: "credentials" | "no_answer" | "steps"; detail?: string };

/** What each engine knows of its site. */
export type EngineSteps = {
	/** Whether the account is signed in, from the site's front page. */
	signedIn(p: SitePage): Promise<boolean>;
	login(p: SitePage, help: LoginHelp): Promise<LoginResult>;
	/** Check in; `none` when the site has no check-in. */
	checkin?(p: SitePage): Promise<"done" | "none" | "failed">;
	/** The page with the account's figures. */
	statsPage: string;
};

const WRONG = /密码错误|密碼錯誤|用户名或密码|用戶名或密碼|帐号或密码|賬號或密碼|incorrect|wrong password|invalid (?:username|password|login)|登录失败|登錄失敗|login failed/i;
const CAPTCHA_WRONG = /验证码错误|驗證碼錯誤|incorrect (?:captcha|code)|wrong (?:captcha|code)/i;
const CHECKED_IN = /签到成功|签到已得|簽到已得|今日已签|今日已簽|已经签到|已签到|已簽到|签过到|簽過到|第\s*\d+\s*次签到|第\s*\d+\s*次簽到|already (?:attended|signed|checked)|attendance (?:successful|recorded)|checked in/i;
/** A front-page link that is the daily check-in. */
const CHECKIN_LINK = /^\[?\s*(?:每日签到|每日簽到|签到|簽到|签到领魔力|Check in|Daily check-?in|Attendance)\s*\]?$/i;
const CODE_FIELDS = ["input[name=two_step_code]", "input[name=otp]", "input[name=otpCode]", "input#otpCode", "input[name=code]", "input[autocomplete=one-time-code]"];
const SUBMIT = ["form [type=submit]", "form button:not([type=button])", "button[type=submit]", "input[type=submit]"];

/** Fill and send a 2FA field, if the page has one. */
async function twoFactor(p: SitePage, help: LoginHelp): Promise<LoginResult | undefined> {
	const field = await p.which(CODE_FIELDS);
	if (!field) return undefined;
	const code = (await help.code()) ?? (await help.ask("code"));
	if (!code) return { ok: false, why: "no_answer" };
	await p.fill(field, code.trim());
	const submit = await p.which(SUBMIT);
	if (!submit) return { ok: false, why: "steps", detail: "no button to send the 2FA code" };
	await p.click({ selector: submit });
	return undefined;
}

const nexusphp: EngineSteps = {
	async signedIn(p) {
		const r = await p.goto("/index.php");
		if (/login\.php|takelogin/i.test(r.url)) return false;
		return (await p.links()).some((h) => /logout\.php/i.test(h ?? ""));
	},
	async login(p, help) {
		await p.goto("/login.php");
		const user = await p.which(["input[name=username]", "form input[type=text]"]);
		const pass = await p.which(["input[name=password]", "input[type=password]"]);
		if (!user || !pass) return { ok: false, why: "steps", detail: "no login form at login.php" };
		await p.fillSecret(user, help.secret.username);
		await p.fillSecret(pass, help.secret.password);
		if (await p.has("input[name=imagestring]")) {
			const img = await p.which(["img[src*='image.php']", "form img"]);
			const answer = await help.ask("captcha", img ? await p.shot(img) : undefined);
			if (!answer) return { ok: false, why: "no_answer" };
			await p.fill("input[name=imagestring]", answer.trim());
		}
		if (await p.which(CODE_FIELDS)) {
			const code = (await help.code()) ?? (await help.ask("code"));
			if (!code) return { ok: false, why: "no_answer" };
			await p.fill((await p.which(CODE_FIELDS))!, code.trim());
		}
		const submit = await p.which(SUBMIT);
		if (!submit) return { ok: false, why: "steps", detail: "no button to sign in" };
		await p.click({ selector: submit });
		const second = await twoFactor(p, help);
		if (second) return second;
		const after = await p.read();
		if (CAPTCHA_WRONG.test(after.text)) return { ok: false, why: "credentials", detail: "the captcha was wrong" };
		if (WRONG.test(after.text) && !(await this.signedIn(p))) return { ok: false, why: "credentials" };
		return (await this.signedIn(p)) ? { ok: true } : { ok: false, why: "steps", detail: `still not signed in after the form (${after.url})` };
	},
	async checkin(p) {
		const r = await p.goto("/attendance.php");
		const page = await p.read();
		if (/login\.php/i.test(r.url)) return "failed";
		const missing = /404|not found|页面不存在|頁面不存在/i.test(page.title) || (!/签到|簽到|attendance/i.test(page.text) && page.text.length < 400);
		if (!missing) return CHECKED_IN.test(page.text) ? "done" : "failed";
		// Others link it from the front page instead (BTSchool: "每日签到" → index.php?action=addbonus).
		await p.goto("/index.php");
		const link = await p.linkNamed(CHECKIN_LINK);
		if (!link) return CHECKED_IN.test((await p.read()).text) ? "done" : "none";
		await p.goto(link);
		if (CHECKED_IN.test((await p.read()).text)) return "done";
		// The link goes once today's check-in is made.
		await p.goto("/index.php");
		return (await p.linkNamed(CHECKIN_LINK)) ? "failed" : "done";
	},
	statsPage: "/index.php",
};

const mteam: EngineSteps = {
	async signedIn(p) {
		const r = await p.goto("/index");
		await p.act({ do: "wait", seconds: 2 });
		const now = (await p.read()).url || r.url;
		return !/\/login/i.test(now) && !(await p.has("input[type=password]"));
	},
	async login(p, help) {
		await p.goto("/login");
		await p.act({ do: "wait", seconds: 2 });
		const user = await p.which(["input#username", "input[name=username]", "form input[type=text]"]);
		const pass = await p.which(["input#password", "input[name=password]", "input[type=password]"]);
		if (!user || !pass) return { ok: false, why: "steps", detail: "no login form at /login" };
		await p.fillSecret(user, help.secret.username);
		await p.fillSecret(pass, help.secret.password);
		const submit = await p.which(SUBMIT);
		if (!submit) return { ok: false, why: "steps", detail: "no button to sign in" };
		await p.click({ selector: submit });
		const second = await twoFactor(p, help);
		if (second) return second;
		await p.act({ do: "wait", seconds: 2 });
		const after = await p.read();
		if (WRONG.test(after.text) && /\/login/i.test(after.url)) return { ok: false, why: "credentials" };
		return (await this.signedIn(p)) ? { ok: true } : { ok: false, why: "steps", detail: `still not signed in after the form (${after.url})` };
	},
	statsPage: "/index",
};

export const ENGINES: Record<Exclude<Engine, "other">, EngineSteps> = { nexusphp, mteam };

/** The engine of a site, from its front page: M-Team by name, NexusPHP by its pages. */
export async function detect(p: SitePage): Promise<Engine> {
	const r = await p.goto("/");
	const page = await p.read();
	if (/m-team/i.test(new URL(p.origin).hostname) || /M-Team/.test(page.title)) return "mteam";
	const links = await p.links();
	if (/login\.php|takelogin\.php/i.test(r.url) || links.some((h) => /(?:login|signup|torrents|userdetails)\.php/i.test(h ?? "")) || /NexusPHP/i.test(page.text)) return "nexusphp";
	return "other";
}
