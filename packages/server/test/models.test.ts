import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { TranslationPaused, runOperation } from "@reelix/core";
import { tempApp } from "../../core/test/helpers.ts";
import { AgentHost, REPO_ROOT } from "../src/agent/host.ts";
import { makeSessionCookie } from "../src/auth.ts";
import { webApp } from "../src/http.ts";
import { JobRunner } from "../src/jobs.ts";
import { ModelRouter, ModelsUnavailable, clampSupportedThinkingLevel, classifyFailure, modelTestOperation, supportedThinkingLevels } from "../src/models.ts";

/**
 * Why a model failed, and what Reelix does next (docs/models.md, "Why a call failed"): the classes,
 * the reason recorded with each fallback, never a model outside the role's list, and `model.test`.
 */

/**
 * A stand-in for pi's model runtime: models answer by a script, keyed by "provider/id". An answer is
 * the text, an Error, or `{ text, responseModel }` for a provider that names the model it really used.
 */
function fakeRuntime(script: Record<string, () => string | Error | { text: string; responseModel: string }>, defaults: string[] = []) {
	const calls: string[] = [];
	const model = (spec: string) => ({ provider: spec.split("/")[0], id: spec.split("/").slice(1).join("/") });
	return {
		calls,
		getModel: (provider: string, id: string) => (script[`${provider}/${id}`] ? { provider, id } : undefined),
		getAvailableSnapshot: () => defaults.map(model),
		async completeSimple(m: any) {
			const spec = `${m.provider}/${m.id}`;
			calls.push(spec);
			const r = script[spec]!();
			if (r instanceof Error) return { stopReason: "error", errorMessage: r.message, content: [] };
			const { text, responseModel } = typeof r === "string" ? { text: r, responseModel: undefined } : r;
			return { stopReason: "stop", responseModel, content: [{ type: "text", text }], usage: { totalTokens: 10, cost: { total: 0.0001 } } };
		},
	};
}

const roles = (r: Partial<Record<"chat" | "background" | "glossary" | "translate" | "review", string[]>>) => ({ chat: [], background: [], glossary: [], translate: [], review: [], ...r });

async function chatModelHost(t: TestContext) {
	const { app, root } = tempApp();
	const piDir = app.paths.pi;
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	t.after(() => {
		host.dispose();
		app.close();
		rmSync(root, { recursive: true, force: true });
	});
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({
		providers: { test: {
			baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "local",
			models: [{ id: "plain" }, { id: "reason", reasoning: true }, { id: "outside" }],
		} },
	}));
	app.setConfig("models.roles", roles({ chat: ["test/plain", "test/reason:medium", "test/missing"], background: ["test/outside"] }));
	await host.init();
	return { app, host };
}

test("chat threads save a configured model and reopen with the selected model and reasoning effort", async (t) => {
	const { host } = await chatModelHost(t);
	const chat = host.createThread("Chat", "chat", { model_spec: " test/reason:high " });
	assert.equal(chat.model_spec, "test/reason:high");
	assert.equal(host.createThread("Plain", "chat", { model_spec: "test/plain" }).model_spec, "test/plain");
	assert.equal(host.createThread("Default").model_spec, null);

	const initial = await host.load(chat.id);
	assert.deepEqual([initial.session.model?.id, initial.session.thinkingLevel], ["reason", "high"]);
	assert.equal(host.setThreadModel(chat.id, "test/plain").model_spec, "test/plain");
	const plain = await host.load(chat.id);
	assert.notStrictEqual(plain, initial);
	assert.deepEqual([plain.session.model?.id, plain.session.thinkingLevel], ["plain", "off"]);

	assert.equal(host.setThreadModel(chat.id, "test/reason").model_spec, "test/reason");
	const unsuffixed = await host.load(chat.id);
	assert.deepEqual([unsuffixed.session.model?.id, unsuffixed.session.thinkingLevel], ["reason", "low"]);

	// Change the selection while pi is opening a session. Load must return the new selection.
	host.setThreadModel(chat.id, "test/reason:medium");
	const pending = host.load(chat.id);
	assert.equal(host.setThreadModel(chat.id, "test/reason:off").model_spec, "test/reason:off");
	const reopened = await pending;
	assert.deepEqual([reopened.session.model?.id, reopened.session.thinkingLevel], ["reason", "off"]);

	assert.equal(host.setThreadModel(chat.id, null).model_spec, null);
	assert.equal((await host.load(chat.id)).session.model?.id, "plain");
});

test("thread model overrides reject models outside chat, unavailable models, and unsupported reasoning", async (t) => {
	const { app, host } = await chatModelHost(t);
	app.setConfig("models.roles", roles({ chat: ["test/plain", "test/reason:medium", "test/missing", "google/gemini-2.5-pro", "zai/glm-5.3"], background: ["test/outside"] }));
	const chat = host.createThread("Chat");
	const job = host.createThread("Job", "job");
	const cases = [
		["test/outside", "Choose a model from your configured chat models."],
		["test/reason:unknown", "Choose a model from your configured chat models."],
		["test/missing", "That model is not available right now."],
		["test/reason:max", "That reasoning effort is not supported by this model."],
		["test/plain:high", "That reasoning effort is not supported by this model."],
		["test/plain:off", "That reasoning effort is not supported by this model."],
		["google/gemini-2.5-pro:off", "That reasoning effort is not supported by this model."],
		["zai/glm-5.3:off", "That reasoning effort is not supported by this model."],
	] as const;
	for (const [model_spec, message] of cases) {
		assert.throws(() => host.createThread("Invalid", "chat", { model_spec }), { code: "invalid_input", message });
		assert.throws(() => host.setThreadModel(chat.id, model_spec), { code: "invalid_input", message });
	}
	assert.throws(() => host.createThread("Invalid job", "job", { model_spec: "test/plain" }), { code: "invalid_input" });
	assert.throws(() => host.setThreadModel(job.id, "test/plain"), { code: "invalid_input" });
	assert.throws(() => host.setThreadModel("missing", null), { code: "not_found" });
	assert.equal(host.getThread(chat.id)?.model_spec, null);
});

test("model status reports exact thinking levels for resolved chat models", async (t) => {
	const { app, host } = await chatModelHost(t);
	const gpt = "openai/gpt-5.4";
	const gemini = "google/gemini-2.5-pro";
	app.setConfig("models.roles", roles({
		chat: [`${gpt}:off`, `${gemini}:off`, `${gpt}:high`, "test/plain", "test/missing"],
		background: ["test/outside"],
	}));
	const { thinkingLevels } = host.router.describe();
	assert.deepEqual(thinkingLevels, {
		[gpt]: supportedThinkingLevels(host.router.resolve(gpt)),
		[gemini]: supportedThinkingLevels(host.router.resolve(gemini)),
		"test/plain": [],
	});
	assert.ok(thinkingLevels[gpt]?.includes("off"));
	assert.ok(thinkingLevels[gemini]?.length);
	assert.equal(thinkingLevels[gemini].includes("off"), false);
});

test("AgentHost clamps configured thinking effort when opening a chat or switching to a vision model", async (t) => {
	const { app, host } = await chatModelHost(t);
	app.setConfig("models.roles", roles({ chat: ["google/gemini-2.5-pro:off"] }));
	const defaultChat = await host.load(host.createThread("Default").id);
	assert.equal(defaultChat.session.thinkingLevel, "minimal");

	const image = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEklEQVR4nGP8y4AdsOAQH6QSANErARssm0F5AAAAAElFTkSuQmCC" };
	for (const [spec, expected] of [["openai/gpt-4.1:high", "off"], ["google/gemini-2.5-pro:off", "minimal"]] as const) {
		app.setConfig("models.roles", roles({ chat: ["test/reason"], background: [spec] }));
		const chat = host.createThread("Vision");
		const { session } = await host.load(chat.id);
		const seen: unknown[] = [];
		t.mock.method(session, "prompt", async () => {
			seen.push([session.model?.id, session.thinkingLevel]);
		});
		const ended = new Promise<void>((resolve) => {
			const { unsubscribe } = host.subscribe(chat.id, 0, (event) => {
				if (event.type === "run_end") { unsubscribe(); resolve(); }
			});
		});
		assert.ok((await host.send(chat.id, "Look at this screenshot", { images: [image] })).runId);
		await ended;
		assert.deepEqual(seen, [[spec.split("/")[1]!.split(":")[0], expected]]);
		assert.equal(session.thinkingLevel, "low");
	}
});

test("thread model overrides fall back in chat role order while resting or after removal", async (t) => {
	const { app, host } = await chatModelHost(t);
	app.setConfig("models.roles", roles({ chat: ["test/reason:medium", "test/plain"] }));
	const spec = "test/reason:high";
	const chat = host.createThread("Chat", "chat", { model_spec: spec });
	assert.equal((await host.load(chat.id)).session.model?.id, "reason");

	host.router.rest(spec, host.router.classify(spec, "429 Too Many Requests"));
	assert.equal(host.router.isResting("test/reason:medium"), true);
	assert.equal(host.router.pick("chat")?.spec, "test/plain");
	const status = host.router.describe();
	assert.deepEqual(status.roles.chat?.resting, ["test/reason:medium"]);
	assert.deepEqual(status.rests.map((rest) => rest.model), [spec]);
	assert.equal((await host.load(chat.id)).session.model?.id, "plain");
	assert.equal(host.getThread(chat.id)?.model_spec, spec);
	host.router.ok("test/reason:medium");
	assert.equal(host.router.isResting(spec), false);
	assert.equal((await host.load(chat.id)).session.model?.id, "reason");

	const resolve = host.router.resolve.bind(host.router);
	const changed = t.mock.method(host.router, "resolve", (id: string) => id === "test/reason"
		? { ...resolve(id), thinkingLevelMap: { high: null } }
		: resolve(id));
	const reduced = await host.load(chat.id);
	assert.deepEqual([reduced.session.model?.id, reduced.session.thinkingLevel], ["reason", "low"]);
	changed.mock.restore();

	app.setConfig("models.roles", roles({ chat: ["test/missing", "test/plain"], background: ["test/reason"] }));
	assert.equal((await host.load(chat.id)).session.model?.id, "plain");
	assert.equal(host.getThread(chat.id)?.model_spec, spec);
});

test("thread HTTP routes create, update and clear model overrides, and reject invalid or running changes", async (t) => {
	const { app, host } = await chatModelHost(t);
	app.setSecret("web.password_hash", "test-password-hash");
	const api = webApp({ app, host, jobs: new JobRunner(app, host) });
	const cookie = makeSessionCookie(app, false).split(";")[0]!;
	const request = (method: "POST" | "PATCH", path: string, body: object) => api.request(path, {
		method, headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
	});
	for (const body of [{}, { model_spec: null }, { model_spec: "  " }]) {
		const result = await request("POST", "/api/threads", body);
		assert.equal(result.status, 200);
		assert.equal((await result.json()).model_spec, null);
	}
	for (const model_spec of [42, "test/outside"]) {
		const result = await request("POST", "/api/threads", { model_spec });
		assert.equal(result.status, 400);
		assert.equal((await result.json()).code, "invalid_input");
	}
	const created = await request("POST", "/api/threads", { name: "Chat", attach: "title", model_spec: "test/reason:high" });
	assert.equal(created.status, 200);
	const chat = await created.json();
	assert.equal(chat.model_spec, "test/reason:high");
	assert.equal(chat.attach, "title");
	const path = `/api/threads/${chat.id}`;
	assert.equal((await request("PATCH", "/api/threads/missing", { model_spec: null })).status, 404);
	assert.equal((await request("PATCH", path, { model_spec: [] })).status, 400);
	assert.equal((await request("PATCH", path, { model_spec: "test/plain:high" })).status, 400);

	const updated = await request("PATCH", path, { name: "Renamed", model_spec: "test/plain" });
	assert.equal(updated.status, 200);
	const row = await updated.json();
	assert.deepEqual([row.name, row.model_spec], ["Renamed", "test/plain"]);

	const rt = await host.load(chat.id);
	let finish!: () => void;
	const pending = new Promise<void>((resolve) => { finish = resolve; });
	t.mock.method(rt.session, "prompt", () => pending);
	try {
		assert.ok((await host.send(chat.id, "Hello")).runId);
		assert.throws(() => host.setThreadModel(chat.id, null), { code: "thread_running" });
		const running = await request("PATCH", path, { name: "Ignored", model_spec: null });
		assert.equal(running.status, 409);
		assert.equal((await running.json()).code, "thread_running");
		assert.equal(host.getThread(chat.id)?.name, "Renamed");
		assert.equal(host.getThread(chat.id)?.model_spec, "test/plain");
	} finally {
		finish();
		await pending;
	}
	const cleared = await request("PATCH", path, { model_spec: null });
	assert.equal(cleared.status, 200);
	assert.equal((await cleared.json()).model_spec, null);
});

test("model failures: each class from what providers really say, with its action and, where named, the time to wait until", () => {
	const now = Date.parse("2026-11-22T10:00:00Z");
	const c = (m: string, o: { reset?: string } = {}) => classifyFailure(m, { now, ...o });
	const cases: [string, string, string, string?][] = [
		['401 {"error":{"message":"Incorrect API key provided: sk-ab***cd.","type":"invalid_request_error","code":"invalid_api_key"}}', "signed_out", "reconnect"],
		["No API key for anthropic/claude-sonnet-4", "signed_out", "reconnect"],
		["Your refresh token has expired. Please log in again.", "signed_out", "reconnect"],
		["the gateway answered 403 (it wants a gateway key: add magpie.api_key under Settings → Secrets)", "signed_out", "reconnect"],
		["no answer within 300 s (a reasoning model may need its thinking switched off for this role)", "timeout", "retry"],
		["Request timed out.", "timeout", "retry"],
		["429 Rate limit reached for gpt-4o in organization org-x on tokens per min (TPM): Limit 30000, Used 29000, Requested 2000. Please try again in 6s.", "rate_limited", "wait", "2026-11-22T10:00:06.000Z"],
		['529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', "rate_limited", "wait"],
		["Quota exceeded for quota metric 'Generate Content API requests per minute'", "rate_limited", "wait"],
		["429 You exceeded your current quota, please check your plan and billing details.", "budget", "wait"],
		["429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 12d 4h. Learn more: https://ai.dev/connect", "budget", "wait", "2026-12-04T14:00:00.000Z"],
		["429 Monthly Google AI Ultra allowance reached (resets in 5h 18m). Use a Gemini API key until then.", "budget", "wait", "2026-11-22T15:18:00.000Z"],
		["Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.", "signed_out", "reconnect"],
		["magpie: this gateway key's spending limit is reached (day $1.00); resets at 2026-11-23T00:00:00Z", "budget", "wait", "2026-11-23T00:00:00.000Z"],
		["400 This model's maximum context length is 128000 tokens. However, your messages resulted in 130211 tokens.", "capability", "choose_model"],
		["Range of input length should be [1, 98304]", "capability", "choose_model"],
		['400 {"error":{"message":"Invalid content type. image_url is only supported by certain models."}}', "capability", "choose_model"],
		["500 Internal server error", "other", "retry"],
	];
	for (const [message, cls, action, until] of cases) {
		const f = c(message);
		assert.deepEqual([f.class, f.action, f.until], [cls, action, until], message);
		assert.equal(f.message, message);
	}
	assert.equal(c("400 This model's maximum context length is 8192 tokens").capability, "context");
	assert.equal(c("This model does not support image input").capability, "images");
	// A budget refusal that names no time waits for the renewal known from elsewhere (magpie's limit).
	assert.equal(c("out of budget", { reset: "2026-11-23T00:00:00.000Z" }).until, "2026-11-23T00:00:00.000Z");
});

test("model router: the reason is recorded with each failed model, the answer names the ones skipped, and no model outside the role's list is ever used", async () => {
	const { app } = tempApp();
	const rt = fakeRuntime({ "a/limited": () => new Error("429 Too Many Requests: please retry after 120 seconds"), "b/good": () => "hello", "pi/default": () => "from the default", "c/other": () => "outside" }, ["pi/default"]);
	const router = new ModelRouter(app, () => rt);
	try {
		app.setConfig("models.roles", roles({ chat: ["a/limited", "b/good"] }));
		const a = await router.complete("chat", "s", "u", { scope: "chat" });
		assert.equal(a.model, "b/good");
		assert.deepEqual(a.skipped.map((f) => [f.model, f.class, f.action]), [["a/limited", "rate_limited", "wait"]]);
		const rest = router.describe().rests.find((r) => r.model === "a/limited")!;
		assert.equal(rest.class, "rate_limited");
		assert.ok(Date.parse(rest.until) >= Date.now() + 110_000, "rests at least until the time the provider named");
		assert.equal(router.pick("chat")!.spec, "b/good", "the next conversation starts on the next model");

		// Every model of the list fails: nothing outside it is tried, not pi's default and not another known model.
		app.setConfig("models.roles", roles({ chat: ["a/limited", "z/unknown"] }));
		rt.calls.length = 0;
		await assert.rejects(router.complete("chat", "s", "u", { scope: "chat" }), (e: any) => {
			assert.ok(e instanceof ModelsUnavailable && e instanceof TranslationPaused, "still a pause for translation");
			// The resting model is asked last.
			assert.deepEqual(e.failures.map((f: any) => [f.model, f.class]), [["z/unknown", "signed_out"], ["a/limited", "rate_limited"]]);
			return true;
		});
		assert.deepEqual(rt.calls, ["a/limited"]);
		assert.equal(router.pick("chat")!.spec, "a/limited", "a resting model of the list, never one outside it");
		app.setConfig("models.roles", roles({ chat: ["z/unknown"] }));
		assert.throws(() => router.pick("chat"), /None of the models set for "chat"/);
		rt.calls.length = 0;
		await assert.rejects(router.complete("chat", "s", "u", { scope: "chat" }), ModelsUnavailable);
		assert.deepEqual(rt.calls, [], "an unknown model is not replaced by pi's default");

		// Only a role with no list of its own (and nothing to inherit) uses pi's default.
		app.setConfig("models.roles", roles({}));
		assert.equal(router.pick("chat"), undefined);
		assert.equal((await router.complete("chat", "s", "u", { scope: "chat" })).model, "pi/default");
	} finally {
		app.close();
	}
});

test("model router: per-model reasoning effort suffixes resolve to the base model and pass reasoning to completeSimple", async () => {
	const { app } = tempApp();
	const optionsSeen: (string | undefined)[] = [];
	const rt = {
		getModel: (provider: string, id: string) => (provider === "a" && id === "think" ? { provider, id, reasoning: true } : undefined),
		async completeSimple(_m: any, _ctx: unknown, options?: { reasoning?: string }) {
			optionsSeen.push(options?.reasoning);
			return { stopReason: "stop", content: [{ type: "text", text: "ok" }], usage: { totalTokens: 1, cost: { total: 0 } } };
		},
	};
	const router = new ModelRouter(app, () => rt);
	try {
		app.setConfig("models.roles", roles({ chat: ["a/think:high"], translate: ["a/think:medium"] }));
		assert.deepEqual(router.pick("chat"), { spec: "a/think:high", model: { provider: "a", id: "think", reasoning: true }, thinking: "high" });
		await router.complete("translate", "s", "u", { scope: "translation" });
		app.setConfig("models.roles", roles({ translate: ["a/think"] }));
		await router.complete("translate", "s", "u", { scope: "translation" });
		app.setConfig("models.roles", roles({ translate: ["a/think:off"] }));
		await router.complete("translate", "s", "u", { scope: "translation" });
		assert.deepEqual(optionsSeen, ["medium", undefined, undefined]);
	} finally {
		app.close();
	}
});

const offModels = [
	"openai/gpt-5.4", "xai/grok-4.3", "mistral/mistral-medium-latest",
	"anthropic/claude-opus-4-7", "deepseek/deepseek-flash", "qwen-token-plan/qwen4-max", "google/gemini-2.5-flash",
] as const;
const requiredThinking = [
	["zai/glm-5.3", "low"], ["qwen-token-plan/glm-5.4", "low"], ["google/gemini-2.5-pro", "minimal"], ["openai/gpt-6.2-sol", "low"],
	["anthropic/claude-opus-5-5", "low"], ["google/gemini-4-neon", "low"], ["qwen-token-plan/glm-5.2", "high"],
] as const;

async function catalogRuntime(t: TestContext) {
	const { app, root } = tempApp();
	t.after(() => { app.close(); rmSync(root, { recursive: true, force: true }); });
	const runtime = await ModelRuntime.create({ authPath: join(app.paths.pi, "auth.json"), refreshOnCreate: false });
	return { app, runtime };
}

function catalogModel(runtime: ModelRuntime, spec: string) {
	const [provider, id] = spec.split("/");
	const model = runtime.getModel(provider!, id!);
	assert.ok(model, spec);
	return model;
}

test("model thinking capabilities distinguish native off from models that require reasoning", async (t) => {
	const { runtime } = await catalogRuntime(t);
	for (const spec of offModels) {
		const model = catalogModel(runtime, spec);
		assert.equal(supportedThinkingLevels(model)[0], "off", spec);
		assert.equal(clampSupportedThinkingLevel(model, "off"), "off", spec);
	}
	for (const [spec, lowest] of requiredThinking) {
		const model = catalogModel(runtime, spec);
		const levels = supportedThinkingLevels(model);
		assert.equal(levels.includes("off"), false, spec);
		assert.equal(levels[0], lowest, spec);
		assert.equal(clampSupportedThinkingLevel(model, "off"), lowest, spec);
	}
	const glm = catalogModel(runtime, "zai/glm-5.3");
	assert.equal(clampSupportedThinkingLevel(glm, "medium"), "high");
	assert.equal(clampSupportedThinkingLevel(catalogModel(runtime, "mistral/mistral-medium-latest"), "max"), "high");
	const plain = catalogModel(runtime, "openai/gpt-4.1");
	assert.deepEqual(supportedThinkingLevels(plain), []);
	assert.equal(clampSupportedThinkingLevel(plain, "high"), "off");
});

async function captureThinkingPayload(runtime: ModelRuntime, model: Parameters<ModelRuntime["streamSimple"]>[0], context: Parameters<ModelRuntime["streamSimple"]>[1], options?: Parameters<ModelRuntime["streamSimple"]>[2]) {
	const controller = new AbortController();
	let payload: any;
	const result = await runtime.streamSimple(model, context, {
		...options,
		apiKey: "test-key",
		signal: options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal,
		onPayload(body) {
			payload = body;
			controller.abort();
			throw new Error("Captured payload before network");
		},
	}).result();
	assert.ok(payload, `${model.id}: ${result.errorMessage}`);
	return payload;
}

test("Gemini 2.5 Pro keeps a nonzero thinking budget on both Google APIs with any off mapping", async (t) => {
	const { runtime } = await catalogRuntime(t);
	const pro = catalogModel(runtime, "google/gemini-2.5-pro");
	const vertex = catalogModel(runtime, "google-vertex/gemini-3-flash-preview");
	const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }] };
	for (const base of [pro, { ...pro, api: vertex.api, provider: vertex.provider, baseUrl: vertex.baseUrl }]) {
		for (const off of [undefined, "off", "minimal"] as const) {
			const model = off === undefined ? base : { ...base, thinkingLevelMap: { off } };
			const label = `${model.api}, off mapping ${off}`;
			assert.equal(supportedThinkingLevels(model).includes("off"), false, label);
			const reasoning = clampSupportedThinkingLevel(model, "off");
			assert.equal(reasoning, "minimal", label);
			const payload = await captureThinkingPayload(runtime, model, context, { reasoning });
			assert.equal(payload.config.thinkingConfig.thinkingBudget, 128, label);
		}
	}
});

test("real adapters emit their native thinking-off request fields", async (t) => {
	const { runtime } = await catalogRuntime(t);
	const payloads = new Map<string, any>();
	for (const spec of offModels) {
		const model = catalogModel(runtime, spec);
		assert.equal(clampSupportedThinkingLevel(model, "off"), "off");
		payloads.set(spec, await captureThinkingPayload(runtime, model, { messages: [{ role: "user", content: "Hello", timestamp: 0 }] }));
	}
	assert.equal(payloads.get("openai/gpt-5.4").reasoning.effort, "none");
	assert.equal(payloads.get("xai/grok-4.3").reasoning.effort, "none");
	// onPayload sees Mistral's SDK shape, whose serializer writes reasoning_effort.
	assert.equal(payloads.get("mistral/mistral-medium-latest").reasoningEffort, "none");
	assert.equal(Object.hasOwn(payloads.get("mistral/mistral-medium-latest"), "reasoning_effort"), false);
	assert.deepEqual(payloads.get("anthropic/claude-opus-4-7").thinking, { type: "disabled" });
	assert.deepEqual(payloads.get("deepseek/deepseek-flash").thinking, { type: "disabled" });
	const qwen = payloads.get("qwen-token-plan/qwen4-max");
	assert.equal(qwen.enable_thinking, false);
	assert.equal(Object.hasOwn(qwen, "reasoning_effort"), false);
	assert.equal(payloads.get("google/gemini-2.5-flash").config.thinkingConfig.thinkingBudget, 0);
});

test("one-shot calls use enabled thinking at the lowest supported level for omitted and explicit off", async (t) => {
	const { app, runtime } = await catalogRuntime(t);
	const cases = [
		{ spec: "zai/glm-5.3", level: "low", fields: (p: any) => [p.thinking?.type, p.reasoning_effort], expected: ["enabled", "low"] },
		{ spec: "qwen-token-plan/glm-5.4", level: "low", fields: (p: any) => [p.enable_thinking, p.reasoning_effort], expected: [true, "low"] },
		{ spec: "google/gemini-2.5-pro", level: "minimal", fields: (p: any) => p.config.thinkingConfig, expected: { includeThoughts: true, thinkingBudget: 128 } },
		{ spec: "openai/gpt-6.2-sol", level: "low", fields: (p: any) => p.reasoning?.effort, expected: "low" },
	];
	let request: { reasoning?: string; payload: any } | undefined;
	t.mock.method(runtime, "completeSimple", async (...[model, context, options]: Parameters<ModelRuntime["completeSimple"]>) => {
		request = { reasoning: options?.reasoning, payload: await captureThinkingPayload(runtime, model, context, options) };
		return { stopReason: "stop", content: [{ type: "text", text: "ok" }], usage: { totalTokens: 1, cost: { total: 0 } } };
	});
	const router = new ModelRouter(app, () => runtime);
	for (const { spec, level, fields, expected } of cases) {
		for (const entry of [spec, `${spec}:off`]) {
			request = undefined;
			app.setConfig("models.roles", roles({ translate: [entry] }));
			assert.equal((await router.complete("translate", "s", "u", { scope: "translation" })).model, entry);
			assert.ok(request, entry);
			const { reasoning, payload } = request as { reasoning?: string; payload: any };
			assert.equal(reasoning, level, entry);
			assert.deepEqual(fields(payload), expected, entry);
			assert.notEqual(payload.thinking?.type, "disabled", entry);
			assert.notEqual(payload.enable_thinking, false, entry);
			assert.notEqual(payload.config?.thinkingConfig?.thinkingBudget, 0, entry);
		}
	}
});

/**
 * A gateway can answer with a model other than the one asked for, and then the test must not look
 * like the model chosen worked (docs/models.md, docs/api.md: `served`).
 */
test("model.test: the model the provider says it used, when that is not the one asked for", async () => {
	const { app } = tempApp();
	const rt = fakeRuntime({ "gw/big": () => ({ text: "Hello!", responseModel: "small-cheap" }), "gw/plain": () => ({ text: "Hello!", responseModel: "plain" }) });
	const router = new ModelRouter(app, () => rt);
	app.operations.add(modelTestOperation(router));
	try {
		app.setConfig("models.roles", roles({ chat: ["gw/big"] }));
		const swapped = await runOperation(app, "model.test", {}, { actor: "owner:web" });
		assert.equal((swapped.output as any).served, "small-cheap");
		assert.match(swapped.text, /gw\/big \(answered by small-cheap\) answered in/);

		// The same id back is not a swap, so nothing is said.
		app.setConfig("models.roles", roles({ chat: ["gw/plain"] }));
		const same = await runOperation(app, "model.test", {}, { actor: "owner:web" });
		assert.equal((same.output as any).served, undefined);
	} finally {
		app.close();
	}
});

test("model.test: the answer, the model and the time; a failure comes back with its class", async () => {
	const { app } = tempApp();
	const rt = fakeRuntime({ "a/expired": () => new Error("401 Unauthorized: token has expired"), "b/good": () => " Hello! " });
	const router = new ModelRouter(app, () => rt);
	app.operations.add(modelTestOperation(router));
	try {
		app.setConfig("models.roles", roles({ chat: ["a/expired", "b/good"], translate: ["a/expired"] }));
		const ok = await runOperation(app, "model.test", {}, { actor: "owner:web" });
		const o = ok.output as any;
		assert.deepEqual([o.ok, o.role, o.model, o.answer], [true, "chat", "b/good", "Hello!"]);
		assert.equal(typeof o.ms, "number");
		assert.equal(o.served, undefined, "the model asked for is the one that answered");
		assert.deepEqual(o.skipped.map((f: any) => [f.model, f.class, f.action]), [["a/expired", "signed_out", "reconnect"]]);
		assert.match(ok.text, /b\/good answered in [\d.]+ s: Hello!/);
		assert.equal(app.db.prepare("SELECT tokens FROM spend WHERE scope = 'chat'").get()!.tokens, 10, "counted as chat");

		const bad = (await runOperation(app, "model.test", { role: "translate" }, { actor: "owner:web" })).output as any;
		assert.deepEqual([bad.ok, bad.role, bad.failures.map((f: any) => [f.model, f.class, f.action])], [false, "translate", [["a/expired", "signed_out", "reconnect"]]]);
		// Read-only: the agent may run it too.
		assert.equal(app.operations.get("model.test")!.effect, "read");
	} finally {
		app.close();
	}
});

/** Two models behind an OpenAI-compatible address: "bad" refuses the key, "good" answers. */
async function twoModels() {
	const asked: string[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const r = JSON.parse(body);
			asked.push(r.model);
			if (r.model === "bad") {
				res.writeHead(401, { "content-type": "application/json" });
				return void res.end(JSON.stringify({ error: { message: "Incorrect API key provided: sk-te***st.", type: "invalid_request_error", code: "invalid_api_key" } }));
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: r.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			chunk({ role: "assistant", content: "Done." });
			chunk({}, "stop");
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, asked, close: () => (server.closeAllConnections(), server.close()) };
}

test("a failing chat model: the conversation says why, and the next answer from the role's next model names it; a job records both", async () => {
	const { app, root } = tempApp();
	const model = await twoModels();
	const piDir = join(root, "pi");
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.url, api: "openai-completions", apiKey: "local", models: [{ id: "bad" }, { id: "good" }] } } }));
	app.setConfig("models.roles", roles({ chat: ["fake/bad", "fake/good"] }));
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	await host.init();
	const jobs = new JobRunner(app, host);
	try {
		const chat = host.createThread("chat");
		const first = await host.runToEnd(chat.id, "hello");
		assert.deepEqual([first.model, first.failure?.class, first.failure?.action], ["fake/bad", "signed_out", "reconnect"]);
		const events = host.subscribe(chat.id, 0, () => {}).backlog;
		assert.equal((events.find((e) => e.type === "assistant_end") as any).failure.class, "signed_out", "shown live");
		let h = host.history(chat.id);
		const failed = h.find((m) => m.role === "assistant")! as any;
		assert.deepEqual([failed.model, failed.failure.class], ["fake/bad", "signed_out"], "and after a reload");

		const second = await host.runToEnd(chat.id, "again");
		assert.deepEqual([second.model, second.failure, second.text], ["fake/good", undefined, "Done."]);
		const start = host.subscribe(chat.id, 0, () => {}).backlog.filter((e) => e.type === "assistant_start").at(-1) as any;
		assert.deepEqual([start.model, start.fallback?.model, start.fallback?.class], ["fake/good", "fake/bad", "signed_out"], "the note names the failed model, live");
		h = host.history(chat.id);
		const answered = h.filter((m) => m.role === "assistant").at(-1) as any;
		assert.deepEqual([answered.model, answered.fallback?.model, answered.fallback?.class], ["fake/good", "fake/bad", "signed_out"], "and in the saved conversation");
		assert.deepEqual([...new Set(model.asked)], ["bad", "good"], "only the role's models were asked");

		// A background job: the first model fails, the next takes the task over; the job record says so.
		host.router.ok("fake/bad");
		const id = jobs.enqueue("agent", { prompt: "do it", title: "test" });
		await jobs.tick();
		let run: any;
		for (let i = 0; i < 200 && !["succeeded", "failed"].includes((run = app.db.prepare("SELECT * FROM job_runs WHERE id = ?").get(id) as any)?.state); i++) await new Promise((r) => setTimeout(r, 25));
		assert.equal(run.state, "succeeded");
		const record = JSON.parse(run.models_json);
		assert.equal(record.model, "fake/good");
		assert.deepEqual(record.failures.map((f: any) => [f.model, f.class, f.action]), [["fake/bad", "signed_out", "reconnect"]]);
	} finally {
		jobs.stop();
		host.dispose();
		model.close();
		app.close();
	}
});

test("a model refused before any answer (no key): the turn is saved, the page's stream follows the next model's answer, and the note names the refusal", async () => {
	const { app, root } = tempApp();
	const model = await twoModels();
	const piDir = join(root, "pi");
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { nokey: { baseUrl: model.url, api: "openai-completions", models: [{ id: "m" }] }, fake: { baseUrl: model.url, api: "openai-completions", apiKey: "local", models: [{ id: "good" }] } } }));
	app.setConfig("models.roles", roles({ chat: ["nokey/m", "fake/good"] }));
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	await host.init();
	try {
		const chat = host.createThread("chat");
		const seen: any[] = [];
		await host.load(chat.id); // as the page's event route does
		host.subscribe(chat.id, 0, (e) => seen.push(e));
		const first = await host.runToEnd(chat.id, "hello");
		assert.deepEqual([first.state, first.failure?.class], ["failed", "signed_out"]);
		const second = await host.runToEnd(chat.id, "again");
		assert.deepEqual([second.state, second.model, second.text], ["done", "fake/good", "Done."]);
		const start = seen.filter((e) => e.type === "assistant_start").at(-1);
		assert.deepEqual([start?.model, start?.fallback?.model], ["fake/good", "nokey/m"], "the stream opened before the refusal sees the next model's answer");
		const seqs = seen.map((e) => e.seq);
		assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "event numbers go on, not from 1 again");
		host.unload(chat.id);
		const h = host.history(chat.id) as any[];
		assert.deepEqual(
			h.map((m) => [m.role, m.text, m.failure?.class, m.fallback?.model]),
			[["user", "hello", undefined, undefined], ["assistant", "", "signed_out", undefined], ["user", "again", undefined, undefined], ["assistant", "Done.", undefined, "nokey/m"]],
			"after a reload: the refused turn, its failure, and the note on the answer",
		);
		assert.deepEqual(model.asked, ["good"], "the refused model was never sent anything");
	} finally {
		host.dispose();
		model.close();
		app.close();
	}
});

test("a transient 503 that pi auto-retries emits a retrying notice without a premature failure card or rest", async () => {
	const { app, root } = tempApp();
	let attempts = 0;
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			attempts++;
			if (attempts === 1) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "Service Unavailable", type: "server_error" } }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish: string | null = null) =>
				res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "flaky", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			chunk({ role: "assistant", content: "Recovered." });
			chunk({}, "stop");
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as any).port}/v1`;
	const piDir = join(root, "pi");
	mkdirSync(piDir, { recursive: true });
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: url, api: "openai-completions", apiKey: "local", models: [{ id: "flaky" }] } } }));
	app.setConfig("models.roles", roles({ chat: ["fake/flaky"] }));
	const host = new AgentHost(app, { piDir, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "in_1" });
	await host.init();
	try {
		const chat = host.createThread("chat");
		const outcome = await host.runToEnd(chat.id, "hello");
		assert.deepEqual([outcome.state, outcome.failure, outcome.text], ["done", undefined, "Recovered."]);
		assert.ok(attempts >= 2, "pi retried the 503 response");
		const events = host.subscribe(chat.id, 0, () => {}).backlog;
		assert.ok(events.some((e) => e.type === "notice" && e.text === "Model error; retrying (1)"), "retrying notice emitted");
		assert.equal(events.some((e) => e.type === "assistant_end" && (e.stopReason === "error" || !!e.failure)), false, "no premature error assistant_end");
		assert.equal(host.router.isResting("fake/flaky"), false, "model is not rested after a successful auto-retry");
	} finally {
		host.dispose();
		server.closeAllConnections();
		server.close();
		app.close();
	}
});
