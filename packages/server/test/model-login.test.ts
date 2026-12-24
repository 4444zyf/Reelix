import assert from "node:assert/strict";
import { test } from "node:test";
import { runOperation } from "@reelix/core";
import { tempApp } from "../../core/test/helpers.ts";
import { type LoginRuntime, ProviderLogins, providerOperations } from "../src/model-login.ts";

/** pi's runtime as far as signing in goes: one provider with a key, one with its own sign-in (a link and a code). */
function fakeRuntime() {
	const signedIn = new Map<string, string>();
	const rt: LoginRuntime & { login: ConstructorParameters<typeof ProviderLogins>[1] } = {
		getProviders: () => [
			{ id: "acme", name: "Acme", auth: { apiKey: { name: "Acme API key", login: () => undefined } }, getModels: () => [1, 2] },
			{ id: "big", name: "Big AI", auth: { oauth: { name: "Big AI account" } }, getModels: () => [1] },
			{ id: "ambient", name: "Ambient", auth: { apiKey: { name: "env only" } }, getModels: () => [] },
		],
		getProviderAuthStatus: (id) => ({ configured: signedIn.has(id), ...(signedIn.has(id) ? { source: "stored" } : {}) }),
		async login(id, type, ui) {
			if (type === "api_key") {
				const key = await ui.prompt({ type: "secret", message: "Acme API key" });
				if (key !== "ak-good") throw new Error("Acme refused the key");
				signedIn.set(id, key);
			} else {
				ui.notify({ type: "auth_url", url: "https://big.example/authorize?x=1", instructions: "Sign in, then paste the code" });
				const code = await ui.prompt({ type: "manual_code", message: "Code" });
				signedIn.set(id, code);
			}
		},
		async logout(id) {
			signedIn.delete(id);
		},
	};
	return { rt, signedIn };
}

const until = async (ok: () => boolean) => {
	for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
	assert.ok(ok());
};

test("signing in to a model provider from the page: a key, a link and a code, a refusal, cancelling, signing out", async () => {
	const { rt, signedIn } = fakeRuntime();
	const logins = new ProviderLogins(() => rt, rt.login);
	assert.deepEqual(
		logins.providers().map((p) => [p.id, p.configured, p.methods.map((m) => m.type)]),
		[["acme", false, ["api_key"]], ["ambient", false, []], ["big", false, ["oauth"]]],
		"even a machine-only provider is listed for proxy settings, without a sign-in method",
	);

	let l = logins.start("acme", "api_key");
	await until(() => logins.state(l.id).status === "asking");
	l = logins.state(l.id);
	assert.equal(l.question!.type, "secret");
	logins.answer(l.id, l.question!.id, "ak-bad");
	await until(() => logins.state(l.id).status === "failed");
	assert.match(logins.state(l.id).error!, /refused/);

	l = logins.start("acme", "api_key");
	await until(() => logins.state(l.id).status === "asking");
	assert.throws(() => logins.answer(l.id, "not-the-question", "x"), /no longer open/);
	logins.answer(l.id, logins.state(l.id).question!.id, "ak-good");
	await until(() => logins.state(l.id).status === "done");
	assert.equal(logins.providers()[0]!.configured, true, "signed-in providers come first");

	l = logins.start("big", "oauth");
	await until(() => logins.state(l.id).status === "asking");
	assert.deepEqual(logins.state(l.id).events, [{ type: "auth_url", url: "https://big.example/authorize?x=1", instructions: "Sign in, then paste the code" }]);
	logins.cancel(l.id);
	assert.equal(logins.state(l.id).status, "cancelled");
	assert.equal(signedIn.has("big"), false);

	await logins.logout("acme");
	assert.equal(signedIn.has("acme"), false);
	assert.throws(() => logins.start("nobody", "api_key"), /no provider/);
	assert.throws(() => logins.start("big", "api_key"), /cannot be signed in/);
});

test("the sign-in operations are the owner's, and a key typed in never reaches the ledger", async () => {
	const { app } = tempApp();
	const { rt } = fakeRuntime();
	for (const o of providerOperations(new ProviderLogins(() => rt, rt.login))) app.operations.add(o);
	await assert.rejects(runOperation(app, "model.login", { provider: "acme", type: "api_key" }, { actor: "agent:t1" }), /owner/);
	const l = (await runOperation(app, "model.login", { provider: "acme", type: "api_key" }, { actor: "owner:web" })).output as { id: string };
	let q: { id: string } | undefined;
	for (let i = 0; i < 200 && !q; i++) {
		q = ((await runOperation(app, "model.login_state", { id: l.id }, { actor: "owner:web" })).output as { question?: { id: string } }).question;
		await new Promise((r) => setTimeout(r, 5));
	}
	await runOperation(app, "model.login_answer", { id: l.id, question: q!.id, value: "ak-good" }, { actor: "owner:web" });
	const rows = app.db.prepare("SELECT input_json FROM actions WHERE op = 'model.login_answer'").all() as { input_json: string }[];
	assert.equal(rows.length, 1);
	assert.ok(!rows[0]!.input_json.includes("ak-good"));
	app.close();
});

test("the models page lists each signed-in provider's models with their facts, and how each provider is connected (docs/models-page.md)", () => {
	const oauth = new Set(["big"]);
	const rt: LoginRuntime = {
		getProviders: () => [
			{ id: "acme", name: "Acme", auth: { apiKey: { name: "Acme API key", login: () => undefined } }, getModels: () => [1] },
			{ id: "big", name: "Big AI", auth: { oauth: { name: "Big AI account" } }, getModels: () => [1] },
			{ id: "local", name: "Local", auth: {}, getModels: () => [1] },
			{ id: "off", name: "Off", auth: { apiKey: { name: "k", login: () => undefined } }, getModels: () => [1] },
		],
		getProviderAuthStatus: (id) => ({ configured: id !== "off", source: id === "local" ? "models_json_command" : "stored" }),
		isUsingOAuth: (id) => oauth.has(id),
		hasConfiguredAuth: (id) => id !== "off",
		getModels: () => [
			{ id: "fast", provider: "acme", contextWindow: 128_000, input: ["text"], cost: { input: 0.1, output: 0.4 } },
			{ id: "smart", name: "Big Smart", provider: "big", contextWindow: 200_000, input: ["text", "image"], reasoning: true, cost: { input: 3, output: 15 } },
			{ id: "ultra", name: "Ultra", provider: "big", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null } },
			{ id: "pro", provider: "big", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null } },
			{ id: "free", provider: "local", cost: { input: 0, output: 0 } },
			{ id: "hidden", provider: "off" },
		],
		async logout() {},
	};
	const logins = new ProviderLogins(() => rt, async () => assert.fail());
	assert.deepEqual(
		logins.providers().filter((p) => p.configured).map((p) => [p.id, p.via]),
		[["acme", "key"], ["big", "account"], ["local", "machine"]],
	);
	assert.deepEqual(logins.models(), [
		{ id: "acme/fast", provider: "acme", name: "fast", context: 128_000, images: false, reasoning: false, price: { input: 0.1, output: 0.4 } },
		{ id: "big/smart", provider: "big", name: "Big Smart", context: 200_000, images: true, reasoning: true, thinkingLevels: ["off", "minimal", "low", "medium", "high"], price: { input: 3, output: 15 } },
		{ id: "big/ultra", provider: "big", name: "Ultra", images: false, reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
		{ id: "big/pro", provider: "big", name: "pro", images: false, reasoning: true, thinkingLevels: ["high"] },
		{ id: "local/free", provider: "local", name: "free", images: false, reasoning: false },
	], "a signed-out provider's models are left out, and a price of nothing is no price");
});

test("the models page only offers thinking off on Gemini 2.5 models that support it", () => {
	const { rt } = fakeRuntime();
	rt.getModels = () => ["gemini-2.5-pro", "gemini-2.5-flash"].map((id) => ({
		id, provider: "google", api: "google-generative-ai", reasoning: true,
	}));
	const logins = new ProviderLogins(() => rt, rt.login);
	assert.deepEqual(logins.models().map(({ id, thinkingLevels }) => [id, thinkingLevels]), [
		["google/gemini-2.5-pro", ["minimal", "low", "medium", "high"]],
		["google/gemini-2.5-flash", ["off", "minimal", "low", "medium", "high"]],
	]);
});

test("progress URLs and tokens are redacted and terminal logins clear in-memory events", async () => {
	const rt: LoginRuntime = {
		getProviders: () => [{ id: "radius", name: "Radius", auth: { oauth: { name: "Radius" } }, getModels: () => [] }],
		getProviderAuthStatus: () => ({ configured: false }),
		async logout() {},
	};
	let finish!: () => void;
	const logins = new ProviderLogins(() => rt, async (_p, _t, ui) => {
		ui.notify({ type: "progress", message: "Listening on http://127.0.0.1:4321/cb?code=secret123&state=abc" });
		ui.notify({ type: "info", message: "Notice" });
		await new Promise<void>((resolve) => { finish = resolve; });
		throw new Error("Exchange failed at https://auth.example/token?access_token=tok_xyz");
	});
	const started = logins.start("radius", "oauth");
	await until(() => logins.state(started.id).events.length === 2);
	const view = logins.state(started.id);
	assert.equal(view.events[0]!.type, "progress");
	assert.equal((view.events[0] as { message: string }).message, "Listening on [url]");
	assert.doesNotMatch(JSON.stringify(view.events[0]), /secret123|127\.0\.0\.1/);
	finish();
	await until(() => logins.state(started.id).status === "failed");
	const done = logins.state(started.id);
	assert.deepEqual(done.events, []);
	assert.equal(done.error, "Exchange failed at [url]");
});
