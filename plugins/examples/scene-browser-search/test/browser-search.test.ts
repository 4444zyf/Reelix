import assert from "node:assert/strict";
import { test } from "node:test";
import { schemaProblem } from "@reelix/core";
import type { Call, PluginContext } from "@reelix/plugin";
import manifest from "../../../scene-finder/package.json" with { type: "json" };
import settingsSchema from "../settings.schema.json" with { type: "json" };
import plugin from "../src/index.ts";
import recording from "./check.ts";

const seam = "scene-finder:provider@1";
const image = { imageBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mimeType: "image/jpeg" };
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const settings = Object.fromEntries(Object.entries(settingsSchema.properties).map(([key, value]) => [key, value.default]));
const resultSchema = manifest.reelix.owns.seams[seam].methods.search.result;
type Search = (input: unknown, call: Call) => Promise<unknown>;
type Browser = PluginContext["browser"];
type Notice = Parameters<PluginContext["inbox"]["add"]>[0];

async function fixture(overrides: Partial<Browser> = {}, enable = false) {
	const actions: Parameters<Browser["act"]>[1][] = [];
	const inbox: Notice[] = [];
	const pages: string[] = [];
	const closed: string[] = [];
	let provider: { search: Search } | undefined;

	const mock = {
		async provide(id: string, implementation: { search: Search }) {
			assert.equal(id, seam);
			provider = implementation;
		},
		t: (key: string) => key,
		browser: {
			isExternal: overrides.isExternal ?? (async () => false),
			async open(profile: string) {
				pages.push(profile);
				return recording.browser.open();
			},
			async close(page: string) { closed.push(page); },
			async removeProfile() {},
			async act(page: string, action: Parameters<Browser["act"]>[1]) {
				actions.push(action);
				return overrides.act ? overrides.act(page, action) : recording.browser.act(page, action as Parameters<typeof recording.browser.act>[1]);
			},
			async prepareCallback() { throw new Error("unused"); },
			async handoffStart() { throw new Error("unused"); },
			async handoffWait() { throw new Error("unused"); },
			async handoffComplete() { throw new Error("unused"); },
			async handoffReject() { throw new Error("unused"); },
			async handoffFail() { throw new Error("unused"); },
			async handoff() { throw new Error("unused"); },
		} satisfies Browser,
		inbox: { async add(item: Notice) { inbox.push(item); return { added: true }; } },
	};
	await plugin.activate(mock as unknown as PluginContext, { ...settings, ...(enable && { enabled_baidu: true }) } as Parameters<typeof plugin.activate>[1]);
	assert.ok(provider);
	return {
		search: async (input: unknown = image) => {
			const answer = await provider!.search(input, call());
			assert.equal(schemaProblem(resultSchema, answer), undefined, JSON.stringify(answer));
			return answer;
		},
		actions, inbox, pages, closed,
	};
}

function call(): Call {
	return { signal: new AbortController().signal, deadline: Date.now() + 20_000 };
}

test("browser scene search defaults to disabled and refuses both external and unverified browsers", async () => {
	assert.equal(settings.enabled_baidu, false);
	assert.equal(settings.enabled_yandex, false);
	const disabled = await fixture();
	assert.deepEqual(await disabled.search(), { status: "unavailable", message: "disabled" });
	assert.deepEqual(disabled.pages, []);
	const unverified = [
		async () => true,
		async () => undefined as unknown as boolean,
		async () => "false" as unknown as boolean,
		async () => { throw new Error("No browser provider"); },
	];
	for (const isExternal of unverified) {
		const blocked = await fixture({ isExternal }, true);
		assert.deepEqual(await blocked.search(), { status: "unavailable", message: "isolatedBrowser" });
		assert.deepEqual(blocked.pages, []);

		let checkedBeforeOpen = false;
		const switched = await fixture({ async isExternal() {
			if (checkedBeforeOpen) return isExternal();
			checkedBeforeOpen = true;
			return false;
		} }, true);
		assert.deepEqual(await switched.search(), { status: "unavailable", message: "isolatedBrowser" });
		assert.deepEqual(switched.actions.map((action) => action.do), ["goto", "eval"]);
		assert.deepEqual(switched.closed, ["recorded-image-search"]);
	}
});

test("browser scene search hands a SmartCaptcha screenshot to the owner's Inbox and stops before upload", async () => {
	const url = "https://graph.baidu.com/showcaptcha";
	const local = await fixture({
		async act(_page, action) {
			if (action.do === "goto") return { url, title: "SmartCaptcha" };
			assert.equal(action.do, "screenshot");
			return { url, title: "SmartCaptcha", image: png };
		},
	}, true);
	assert.deepEqual(await local.search(), { status: "needs_verification", message: "verificationInbox" });
	assert.deepEqual(local.pages, ["scene-browser-search"]);
	assert.deepEqual(local.actions.map((action) => action.do), ["goto", "screenshot"]);
	assert.deepEqual(local.inbox, [{
		key: "verification:baidu",
		title: "verificationTitle",
		body: "verificationBody",
		image: png,
		urgent: true,
	}]);
	assert.deepEqual(local.closed, ["recorded-image-search"]);
});

test("browser scene search uploads bounded bytes on the configured origin and returns schema-checked candidates", async () => {
	const local = await fixture({}, true);
	assert.deepEqual(await local.search(image), {
		status: "ok",
		candidates: [{ title: "Recorded scene", provider: "baidu", url: "https://graph.baidu.com/" }],
	});
	const upload = local.actions.find((action) => action.do === "upload");
	assert.deepEqual(upload, {
		do: "upload",
		target: { selector: 'input[type="file"]' },
		bytes: image.imageBytes,
		filename: "scene.jpg",
		mimeType: "image/jpeg",
		origin: "https://graph.baidu.com",
	});
	assert.deepEqual(local.inbox, []);
	assert.deepEqual(local.closed, ["recorded-image-search"]);

	const invalid = await fixture({}, true);
	assert.deepEqual(await invalid.search({ imageBytes: "/tmp/scene.jpg", mimeType: "image/jpeg" }), { status: "unavailable", message: "invalidImage" });
	assert.deepEqual(await invalid.search({ ...image, imageBytes: { ...image.imageBytes } }), { status: "unavailable", message: "invalidImage" });
	assert.deepEqual(invalid.pages, []);
	assert.ok(schemaProblem(resultSchema, { outcome: "needs_verification", url: "https://example.org" }));
	assert.ok(schemaProblem(resultSchema, { status: "ok", candidates: [{ title: "Scene", provider: "baidu", path: "/tmp/scene.jpg" }] }));
});
