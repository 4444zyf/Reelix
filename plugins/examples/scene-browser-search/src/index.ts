import { Type, definePlugin, type BrowserResult, type Call, type PluginContext } from "@reelix/plugin";
import type { Static } from "typebox";
import type { SceneProvider, SceneProviderCandidate, SceneProviderQuery, SceneProviderResult } from "../../../scene-finder/src/contract.ts";

const ID = "scene-browser-search";
const MAX_BYTES = 1024 * 1024;
const FILE_INPUT = { selector: 'input[type="file"]' };
const config = Type.Object({
	enabled_baidu: Type.Boolean({ default: false }),
	enabled_yandex: Type.Boolean({ default: false }),
	baidu_url: Type.String({ default: "https://graph.baidu.com" }),
	yandex_url: Type.String({ default: "https://yandex.com/images" }),
});

type Settings = Static<typeof config>;
type Engine = { name: "baidu" | "yandex"; url: string; picker: string; results: string };

function imageBytes(query: SceneProviderQuery): Uint8Array | undefined {
	if (query?.mimeType !== "image/jpeg") return;
	const image = query.imageBytes;
	if (image instanceof Uint8Array && image.length <= MAX_BYTES && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) return image;
}

function engines(settings: Settings): Engine[] {
	const enabled: Engine[] = [];
	if (settings.enabled_baidu) enabled.push({
		name: "baidu",
		url: settings.baidu_url,
		picker: '.upload-btn, .upload-icon, button[aria-label*="上传"]',
		results: '.graph-similar-list a[href], .graph-same-list a[href], .result-list a[href]',
	});
	if (settings.enabled_yandex) enabled.push({
		name: "yandex",
		url: settings.yandex_url,
		picker: '.input__cbir-button, .HeaderDesktopActions-CbirButton, button[aria-label*="Search by image" i]',
		results: '.CbirSites-ItemTitle a[href], a.CbirSites-ItemTitle[href], .CbirSites-Item a[href]',
	});
	return enabled;
}

function inspect(engine: Engine, results = false) {
	return {
		do: "eval" as const,
		expression: `(() => ({
			text: document.body?.innerText.slice(0, 1200) ?? "",
			challenge: !!document.querySelector('#challenge-form, #cf-challenge-running, .SmartCaptcha, iframe[src*="captcha" i]'),
			hasFile: !!document.querySelector(${JSON.stringify(FILE_INPUT.selector)}),
			rows: ${results ? `Array.from(document.querySelectorAll(${JSON.stringify(engine.results)})).slice(0, 10)
				.map((link) => ({ title: (link.innerText || link.title || "").trim().slice(0, 200), url: link.href?.slice(0, 500) }))` : "[]"}
		}))()`,
	};
}

type PageState = { challenge?: boolean; text?: string; hasFile?: boolean; rows?: { title?: unknown; url?: unknown }[] };

function pageStatus(page: BrowserResult): "needs_verification" | "rate_limited" | undefined {
	const { challenge, text } = (page.value ?? {}) as PageState;
	const heading = ((typeof text === "string" ? text : "") + " " + page.title).trim();
	if (challenge === true || /(?:\/|[?&])(?:showcaptcha|smartcaptcha|captcha|challenge)(?:[/?&=._-]|$)/i.test(page.url)
		|| /smartcaptcha|\bcaptcha\b|verify (?:that )?you are human|checking your browser|just a moment|security verification|access denied|web application firewall|安全验证|人机验证|подтвердите, что вы не робот|проверка безопасности/i.test(heading)) return "needs_verification";
	if (/too many requests|rate limit exceeded|请求过于频繁|слишком много запросов/i.test(heading)) return "rate_limited";
}

function candidates(engine: Engine, page: BrowserResult): SceneProviderCandidate[] {
	const { rows } = (page.value ?? {}) as PageState;
	if (!Array.isArray(rows)) return [];
	const found = new Map<string, SceneProviderCandidate>();
	for (const row of rows.slice(0, 10)) {
		if (typeof row?.title !== "string") continue;
		const title = row.title.replace(/\s+/g, " ").trim().slice(0, 200);
		if (!title || found.has(title)) continue;
		const url = typeof row.url === "string" && row.url.length <= 500 && /^https?:\/\//i.test(row.url) ? row.url : undefined;
		found.set(title, { title, provider: engine.name, ...(url && { url }) });
	}
	return [...found.values()];
}

async function isolatedBrowserRefusal(ctx: PluginContext): Promise<SceneProviderResult | undefined> {
	try {
		if (await ctx.browser.isExternal() === false) return;
	} catch {
		// A provider that cannot be verified must not receive the image.
	}
	return { status: "unavailable", message: ctx.t("isolatedBrowser") };
}

async function searchEngine(ctx: PluginContext, engine: Engine, bytes: Uint8Array, call: Call): Promise<SceneProviderResult> {
	const browser = ctx.browser;
	const unavailable = () => ({ status: "unavailable" as const, message: ctx.t("unavailable", { engine: engine.name }) });
	let page: string | undefined;
	try {
		const address = new URL(engine.url);
		if (address.protocol !== "https:" || address.username || address.password) return unavailable();
		call.signal.throwIfAborted();
		const beforeOpen = await isolatedBrowserRefusal(ctx);
		if (beforeOpen) return beforeOpen;
		call.signal.throwIfAborted();
		page = (await browser.open(ID)).page;
		const tab = page;
		const act = async (action: Parameters<PluginContext["browser"]["act"]>[1]) => {
			call.signal.throwIfAborted();
			return browser.act(tab, action);
		};
		const check = async (state: BrowserResult): Promise<SceneProviderResult | undefined> => {
			const status = pageStatus(state);
			if (status === "rate_limited") return { status, message: ctx.t("rateLimited", { engine: engine.name }) };
			if (status !== "needs_verification") return;
			let image: Uint8Array | undefined;
			try { image = (await act({ do: "screenshot" })).image; } catch { call.signal.throwIfAborted(); }
			if (typeof browser.handoffStart === "function") {
				try {
					await browser.handoffStart({
						title: ctx.t("verificationTitle", { engine: engine.name }),
						description: ctx.t("verificationBody", { engine: engine.name }),
						dedupeKey: `verification:${engine.name}`,
						presentation: "background",
						transferPage: tab,
						builtin: { url: state.url, profile: ID, viewport: "auto", allowManualConfirm: true },
						inbox: { urgent: true, image },
					});
					page = undefined;
					return { status, message: ctx.t("verificationInbox", { engine: engine.name }) };
				} catch {
					call.signal.throwIfAborted();
				}
			}
			const item = await ctx.inbox.add({
				key: `verification:${engine.name}`,
				title: ctx.t("verificationTitle", { engine: engine.name }),
				body: ctx.t("verificationBody", { engine: engine.name }),
				image,
				urgent: true,
			}).catch(() => undefined);
			return { status, message: ctx.t(item?.added ? "verificationInbox" : "verificationRequired", { engine: engine.name }) };
		};

		const arrived = await act({ do: "goto", url: address.href });
		const arrivalBlock = await check(arrived);
		if (arrivalBlock) return arrivalBlock;
		if (new URL(arrived.url).origin !== address.origin) return unavailable();
		let state = await act(inspect(engine));
		const initialBlock = await check(state);
		if (initialBlock) return initialBlock;
		if (!(state.value as PageState | undefined)?.hasFile) {
			await act({ do: "click", target: { selector: engine.picker } });
			state = await act(inspect(engine));
			const pickerBlock = await check(state);
			if (pickerBlock) return pickerBlock;
			if (!(state.value as PageState | undefined)?.hasFile) return unavailable();
		}
		if (new URL(state.url).origin !== address.origin) return unavailable();
		const beforeUpload = await isolatedBrowserRefusal(ctx);
		if (beforeUpload) return beforeUpload;
		const uploaded = await act({ do: "upload", target: FILE_INPUT, bytes, filename: "scene.jpg", mimeType: "image/jpeg", origin: address.origin });
		const uploadBlock = await check(uploaded);
		if (uploadBlock) return uploadBlock;

		for (let attempt = 0; attempt < 4 && Date.now() < call.deadline; attempt++) {
			state = await act(inspect(engine, true));
			const resultBlock = await check(state);
			if (resultBlock) return resultBlock;
			if (new URL(state.url).origin !== address.origin) return unavailable();
			const found = candidates(engine, state);
			if (found.length) return { status: "ok", candidates: found };
			if (attempt < 3 && Date.now() + 1000 < call.deadline) await act({ do: "wait", seconds: 1 });
		}
		return { status: "ok", candidates: [] };
	} catch {
		call.signal.throwIfAborted();
		return unavailable();
	} finally {
		if (page !== undefined) await browser.close(page).catch(() => undefined);
	}
}

export default definePlugin({
	config,
	async activate(ctx, settings) {
		const provider: SceneProvider = {
			id: ID,
			label: ctx.t("label"),
			async search(input, call) {
				const enabled = engines(settings);
				if (!enabled.length) return { status: "unavailable", message: ctx.t("disabled") };
				const bytes = imageBytes(input);
				if (!bytes) return { status: "unavailable", message: ctx.t("invalidImage") };
				// Stop each engine at a challenge. Independent engines can still return results.
				const answers = await Promise.all(enabled.map((engine) => searchEngine(ctx, engine, bytes, call)));
				const found = answers.flatMap((result) => result.status === "ok" ? result.candidates : []).slice(0, 10);
				if (found.length) return { status: "ok", candidates: found };
				return answers.find((result) => result.status === "needs_verification")
					?? answers.find((result) => result.status === "rate_limited")
					?? answers.find((result) => result.status === "ok")
					?? answers[0]!;
			},
		};
		await ctx.provide("scene-finder:provider@1", provider);
	},
});
