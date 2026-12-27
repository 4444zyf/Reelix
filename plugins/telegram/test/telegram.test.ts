import { dropRecentTables } from "../../../packages/core/test/helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Reelix, addInbox, answerInbox, approvalRequest, channelRow, dismissInbox, doctor, getInbox, hasApproval, kvGet, runOperation, watchApprovals } from "@reelix/core";
import { type ChatIncoming, type PluginContext, pcmWav } from "@reelix/plugin";
import { linkChannel, startPlugins } from "@reelix/plugin-testing";
import { pluginSections, systemPrompt } from "../../../packages/server/src/agent/prompt.ts";
import { type TgMessage, type TgUpdate, splitText } from "../src/client.ts";
import telegram from "../src/index.ts";
import { startFakeSpeech } from "../../speech-api/test/fake-speech.ts";
import { type FakeTelegram, startFakeTelegram } from "./fake-telegram.ts";

const PLUGIN = join(import.meta.dirname, "..");
const TOKEN = "123456:test-bot-token";
const OWNER = 4242;
const STRANGER = 666;

const until = async (what: string, ok: () => boolean) => {
	for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
	assert.ok(ok(), `timed out waiting for ${what}`);
};
const settle = () => new Promise((r) => setTimeout(r, 60));
const deliveries = (t: { app: Reelix }, id: string) => t.app.db.prepare("SELECT provider, state, ref, error, attempts, closed_at FROM notice_deliveries WHERE inbox_id = ?").all(id) as { provider: string; state: string; ref: string | null; error: string | null; attempts: number; closed_at: string | null }[];

async function start(o: { linked?: boolean; app?: Reelix; tg?: FakeTelegram } = {}) {
	const tg = o.tg ?? (await startFakeTelegram(TOKEN));
	const t = await startPlugins([PLUGIN], { app: o.app, settings: { telegram: { api_url: tg.url } }, secrets: { "plugins.telegram.bot_token": TOKEN }, taskDelayMs: 20 });
	if (o.linked !== false) linkChannel(t, "telegram", String(OWNER));
	return {
		t,
		tg,
		async stop() {
			await t.close();
			await tg.close();
		},
	};
}

const threadOf = (t: { app: Reelix }) => channelRow(t.app, "telegram")!.thread_id!;

test("pairing: only the one-time code links; afterwards only the owner reaches the agent", async () => {
	const { t, tg, stop } = await start({ linked: false });
	try {
		const { output } = await runOperation(t.app, "telegram.link", {}, { actor: "owner:web" });
		const { code } = output as { code: string };
		tg.message(STRANGER, "000000");
		tg.message(STRANGER, "hello");
		await settle();
		assert.equal(channelRow(t.app, "telegram")?.owner ?? null, null);
		assert.equal(t.conversation.received.length, 0);

		tg.message(OWNER, code);
		await until("the link", () => channelRow(t.app, "telegram")?.owner === String(OWNER));
		await until("the welcome", () => tg.sent("sendMessage").some((c) => /Linked/.test(c.body.text)));
		assert.equal(channelRow(t.app, "telegram")!.may_approve, 0, "a new link cannot approve");

		tg.message(STRANGER, code);
		tg.message(STRANGER, "rm -rf please");
		tg.press(STRANGER, "in|x|0");
		await settle();
		assert.equal(channelRow(t.app, "telegram")!.owner, String(OWNER), "a used code cannot take the channel");
		assert.equal(t.conversation.received.length, 0, "strangers never reach the agent");
		assert.equal(tg.sent("answerCallbackQuery").length, 0);

		tg.message(OWNER, "find Sintel");
		await until("the message", () => t.conversation.received.length === 1);
		assert.deepEqual([t.conversation.received[0]!.text, t.conversation.received[0]!.from, t.conversation.received[0]!.by], ["find Sintel", "telegram", "channel:telegram"]);
		await until("typing", () => tg.sent("sendChatAction").length === 1);
		await assert.rejects(runOperation(t.app, "telegram.link", {}, { actor: "owner:web" }), /already linked/);
		assert.equal(t.info("telegram").failures, 0, "a refusal is not a failure of the plugin");

		await assert.rejects(runOperation(t.app, "channel.unlink", { id: "telegram" }, { actor: "agent:t" }), /owner/);
		await runOperation(t.app, "channel.unlink", { id: "telegram" }, { actor: "owner:web" });
		assert.equal(channelRow(t.app, "telegram")!.owner, null);
		assert.match((await runOperation(t.app, "telegram.link", {}, { actor: "owner:web" })).text, /within 10 minutes/);
	} finally {
		await stop();
	}
});

test("a question reaches Telegram with buttons, a press answers it, and the message is edited", async () => {
	const { t, tg, stop } = await start();
	try {
		const q = addInbox(t.app, { kind: "question", title: "Which version?", body: "Two fit", options: ["1080p", "4K"] });
		await until("the message", () => tg.sent("sendMessage").length === 1);
		const m = tg.sent("sendMessage")[0]!;
		assert.equal(m.body.chat_id, String(OWNER));
		assert.deepEqual(m.body.reply_markup.inline_keyboard.map((r: any) => r[0].text), ["1080p", "4K"]);
		await until("the delivery", () => deliveries(t, q.id).length === 1);
		assert.deepEqual(deliveries(t, q.id).map((d) => [d.provider, d.state, d.ref]), [["telegram", "sent", "100"]]);

		tg.press(OWNER, m.body.reply_markup.inline_keyboard[1][0].callback_data);
		await until("the answer", () => getInbox(t.app, q.id)!.status === "answered");
		assert.equal(getInbox(t.app, q.id)!.answer, "4K");
		await until("the edit", () => tg.sent("editMessageText").length === 1);
		const edit = tg.sent("editMessageText")[0]!.body;
		assert.equal(edit.message_id, 100);
		assert.match(edit.text, /Which version\?\n\n✓ answered: 4K/);
		assert.equal(edit.reply_markup, undefined, "the buttons go");
		await until("the toast", () => tg.sent("answerCallbackQuery").length === 1);
		assert.match(tg.sent("answerCallbackQuery")[0]!.body.text, /Answered: 4K/);
		await until("closed", () => !!deliveries(t, q.id)[0]!.closed_at);

		tg.press(OWNER, m.body.reply_markup.inline_keyboard[0][0].callback_data);
		await until("the second toast", () => tg.sent("answerCallbackQuery").length === 2);
		assert.match(tg.sent("answerCallbackQuery")[1]!.body.text, /Already handled/);
		assert.equal(getInbox(t.app, q.id)!.answer, "4K");
		assert.equal(t.info("telegram").failures, 0);
	} finally {
		await stop();
	}
});

test("a reply answers a notice; routine notices stay home; pictures go as photos and close by caption", async () => {
	const { t, tg, stop } = await start();
	const dir = mkdtempSync(join(tmpdir(), "reelix-tg-"));
	try {
		addInbox(t.app, { kind: "notice", title: "Routine" });
		const code = addInbox(t.app, { kind: "verification", title: "Type the code" });
		await until("the message", () => tg.sent("sendMessage").length === 1);
		assert.match(tg.sent("sendMessage")[0]!.body.text, /Type the code\n\n\(Reply to this message to answer\.\)/);
		await until("the delivery", () => deliveries(t, code.id)[0]?.ref === "100");
		tg.message(OWNER, "x7k2", { reply_to_message: { message_id: 100, chat: { id: OWNER, type: "private" }, date: 0 } });
		await until("the answer", () => getInbox(t.app, code.id)!.status === "answered");
		assert.equal(getInbox(t.app, code.id)!.answer, "x7k2");
		await until("the thanks", () => tg.sent("sendMessage").some((c) => c.body.text === "Got it."));
		assert.equal(t.conversation.received.length, 0, "the answer does not also go to the agent");

		const image = join(dir, "shot.png");
		writeFileSync(image, Buffer.from([1, 2, 3]));
		const pic = addInbox(t.app, { kind: "question", title: "Is this right?", image_path: image, options: ["Yes"] });
		await until("the photo", () => tg.sent("sendPhoto").length === 1);
		assert.deepEqual([...tg.sent("sendPhoto")[0]!.photo!], [1, 2, 3]);
		assert.equal(JSON.parse(tg.sent("sendPhoto")[0]!.body.reply_markup).inline_keyboard[0][0].text, "Yes");
		await until("the delivery", () => deliveries(t, pic.id)[0]?.state === "sent");
		tg.failNext("editMessageText", { status: 400, description: "Bad Request: there is no text in the message to edit" });
		dismissInbox(t.app, pic.id);
		await until("the caption", () => tg.sent("editMessageCaption").length === 1);
		assert.match(tg.sent("editMessageCaption")[0]!.body.caption, /✓ dismissed/);
	} finally {
		await stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("chat: a long reply is split, not cut; cards are text; photos reach the agent; a question's button answers it", async () => {
	const { t, tg, stop } = await start();
	try {
		tg.message(OWNER, "hi");
		await until("the message", () => t.conversation.received.length === 1);
		const thread = threadOf(t);
		const long = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ") + "\n" + "y".repeat(9000);
		t.conversation.reply(thread, long);
		await until("every part", () => tg.sent("sendMessage").map((c) => c.body.text).join("").replace(/\s/g, "").length >= long.replace(/\s/g, "").length);
		const parts = tg.sent("sendMessage").map((c) => c.body.text as string);
		assert.ok(parts.length >= 4, "several messages");
		assert.ok(parts.every((p) => p.length <= 4000));
		assert.equal(parts.join("").replace(/\s/g, ""), long.replace(/\s/g, ""), "nothing is lost, in order");

		t.conversation.emit(thread, { type: "card", card: { kind: "releases", pick: "r1", releases: [{ handle: "r1", title: "Sintel.2010.1080p" }] } });
		await until("the card", () => tg.sent("sendMessage").some((c) => c.body.text === "r1 ★ Sintel.2010.1080p"));

		t.conversation.ask(thread, { id: "q_1", question: "Which one?", kind: "choice", options: ["A", "B"] });
		await until("the question", () => tg.sent("sendMessage").some((c) => c.body.text === "Which one?"));
		tg.press(OWNER, "q|q_1|1");
		await until("the answer", () => t.conversation.answers.length === 1);
		assert.deepEqual(t.conversation.answers[0], { threadId: thread, id: "q_1", value: "B", by: "channel:telegram" });
		tg.press(OWNER, "q|q_1|0");
		await until("closed", () => tg.sent("answerCallbackQuery").some((c) => /closed/.test(c.body.text)));

		tg.message(OWNER, "", { text: undefined, caption: "look", photo: [{ file_id: "f", width: 1, height: 1 }] });
		await until("the photo", () => t.conversation.received.length === 2);
		assert.deepEqual([t.conversation.received[1]!.text, t.conversation.received[1]!.images], ["look", 1]);
	} finally {
		await stop();
	}
});

async function albumUpdates(t: TestContext, { abortDownload = false } = {}) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const controller = new AbortController();
	const { signal } = controller;
	let polling: Promise<void> | undefined;
	let deliver: ((updates: TgUpdate[]) => void) | undefined;
	const settlePoll = () => new Promise<void>((resolve) => setImmediate(resolve));
	const stop = async () => {
		controller.abort();
		deliver?.([]);
		await polling;
	};
	t.after(stop);
	const received: ChatIncoming[] = [];
	const downloaded: string[] = [];
	const notices: { chatId: number; text: string; replyTo?: number }[] = [];
	const errors: string[] = [];
	const fetch: PluginContext["http"]["fetch"] = async (url, init) => {
		const path = new URL(url).pathname;
		const method = path.split("/").at(-1)!;
		const response = (bytes: Uint8Array) => ({ bytes, ok: true, status: 200, url, headers: {}, cookies: [] });
		const result = (value: unknown) => response(Buffer.from(JSON.stringify({ ok: true, result: value })));
		if (path.startsWith("/file/")) {
			if (abortDownload) {
				assert.equal(init?.signal, signal);
				await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
			}
			return response(new Uint8Array([Number(method)]));
		}
		if (method === "getMe") return result({ username: "test_bot" });
		if (method === "getUpdates") return result(await new Promise<TgUpdate[]>((resolve) => { deliver = resolve; }));
		const body = JSON.parse(String(init?.body));
		if (method === "getFile") {
			downloaded.push(body.file_id);
			return result({ file_path: body.file_id });
		}
		assert.equal(method, "sendMessage");
		notices.push({ chatId: body.chat_id, text: body.text, replyTo: body.reply_parameters?.message_id });
		return result({ message_id: 100 });
	};
	const register = async () => {};
	const unexpected = () => assert.fail("unexpected plugin call");
	const ctx: Partial<PluginContext> = {
		signal, provide: register, hook: register, operation: register, check: register,
		secret: { get: async () => TOKEN, set: unexpected },
		kv: { get: async () => undefined, set: register, delete: unexpected },
		http: { fetch, home: unexpected },
		owner: { of: async () => String(OWNER), pair: unexpected },
		chat: { async receive(message) { received.push(message); return { status: "sent" }; } },
		t: (key, values) => (key === "albumTruncated" ? `Using the first ${values?.kept} of ${values?.total} photos.` : key),
		log: (error) => { errors.push(error); },
		async task(_name, run) { polling = run({ signal }); },
	};
	await telegram.activate(ctx as PluginContext, { api_url: "https://telegram.example" });
	await settlePoll();
	return {
		received, downloaded, notices, errors, stop,
		async advance(ms: number) {
			t.mock.timers.tick(ms);
			await settlePoll();
		},
		async photo(updateId: number, messageId: number, extra: Partial<TgMessage> = {}) {
			const message: TgMessage = {
				message_id: messageId, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, date: 0,
				media_group_id: "album",
				photo: [{ file_id: `preview-${messageId}`, width: 1, height: 1 }, { file_id: String(messageId), width: 2, height: 2 }],
				...extra,
			};
			const next = deliver;
			assert.ok(next, "Telegram is polling for updates");
			deliver = undefined;
			next([{ update_id: updateId, message }]);
			await settlePoll();
		},
	};
}

test("Telegram albums debounce, sort, keep the first caption, cap downloads, and ignore replayed updates", async (t) => {
	const album = await albumUpdates(t);
	await album.photo(1, 50, { caption: "First to arrive" });
	await album.photo(2, 30, { caption: "Later in the album" });
	await album.photo(3, 10, { caption: " " });
	await album.advance(700);
	await album.photo(4, 20, { caption: "Find this scene", text: "Prefer the caption" });
	await album.photo(5, 40);
	await album.advance(799);
	await album.photo(3, 10, { caption: "Duplicate" });
	assert.deepEqual(album.downloaded, []);
	assert.equal(album.received.length, 0);
	await album.advance(1);
	assert.deepEqual(album.downloaded, ["10", "20", "30", "40"]);
	assert.equal(album.received.length, 1);
	assert.equal(album.received[0]!.text, "Find this scene");
	assert.deepEqual(album.received[0]!.images?.map(({ data, mimeType }) => [data[0], mimeType]), [[10, "image/jpeg"], [20, "image/jpeg"], [30, "image/jpeg"], [40, "image/jpeg"]]);
	assert.deepEqual(album.notices, [{ chatId: OWNER, text: "Using the first 4 of 5 photos.", replyTo: 10 }]);

	await album.photo(1, 50);
	await album.photo(4, 20);
	await album.advance(2500);
	assert.deepEqual(album.downloaded, ["10", "20", "30", "40"]);
	assert.equal(album.received.length, 1);
	assert.deepEqual(album.errors, []);
});

test("a Telegram album flushes at 2.5 seconds even when photos continue arriving", async (t) => {
	const album = await albumUpdates(t);
	await album.photo(1, 10, { caption: " ", text: "Text fallback" });
	for (let id = 2; id <= 4; id++) {
		await album.advance(700);
		await album.photo(id, id * 10);
	}
	await album.advance(399);
	assert.deepEqual(album.downloaded, []);
	await album.advance(1);
	assert.deepEqual(album.downloaded, ["10", "20", "30", "40"]);
	assert.equal(album.received.length, 1);
	assert.equal(album.received[0]!.text, "Text fallback");
	assert.deepEqual(album.notices, []);
	await album.advance(800);
	assert.equal(album.received.length, 1);
});

test("Telegram ignores strangers' album photos, keeps chat albums separate, and dispatches single photos immediately", async (t) => {
	const album = await albumUpdates(t);
	await album.photo(1, 10, { from: { id: STRANGER }, caption: "Ignore this" });
	await album.photo(2, 20);
	await album.photo(3, 30, { chat: { id: -10, type: "group" } });
	await album.photo(4, 40, { media_group_id: undefined, caption: "Standalone" });
	assert.deepEqual(album.downloaded, ["40"]);
	assert.equal(album.received.length, 1);
	assert.equal(album.received[0]!.text, "Standalone");
	await album.advance(800);
	assert.deepEqual(album.downloaded, ["40", "20", "30"]);
	assert.deepEqual(album.received.map((m) => m.images?.map(({ data }) => data[0])), [[40], [20], [30]]);
});

test("Telegram stops pending albums and handles an aborted download", async (t) => {
	const album = await albumUpdates(t, { abortDownload: true });
	await album.photo(1, 10);
	await album.advance(800);
	assert.deepEqual(album.downloaded, ["10"]);
	await album.photo(2, 20, { media_group_id: "pending" });
	await album.stop();
	await album.advance(2500);
	assert.deepEqual(album.downloaded, ["10"]);
	assert.deepEqual(album.received, []);
	assert.deepEqual(album.notices, []);
	assert.deepEqual(album.errors, []);
});

test("a model that failed is said in the chat app: which, why, and the model that answered instead", async () => {
	const { t, tg, stop } = await start();
	try {
		tg.message(OWNER, "hi");
		await until("the message", () => t.conversation.received.length === 1);
		const thread = threadOf(t);
		const failed = { model: "acme/big", class: "rate_limited", action: "wait", message: "429" };
		t.conversation.emit(thread, { type: "assistant_start", model: "acme/small", fallback: failed });
		t.conversation.emit(thread, { type: "text_delta", delta: "Here it is." });
		t.conversation.emit(thread, { type: "assistant_end" });
		await until("the answer", () => tg.sent("sendMessage").some((c) => /Here it is\./.test(c.body.text)));
		const answer = tg.sent("sendMessage").find((c) => /Here it is\./.test(c.body.text))!.body.text;
		assert.match(answer, /acme\/big could not answer: too many requests for now\. acme\/small, the next model in your list, answered\./);
		t.conversation.emit(thread, { type: "assistant_start", model: "acme/small" });
		t.conversation.emit(thread, { type: "assistant_end", failure: { model: "acme/small", class: "signed_out", action: "reconnect", message: "401" } });
		await until("the failure", () => tg.sent("sendMessage").some((c) => /acme\/small could not answer/.test(c.body.text)));
		assert.match(tg.sent("sendMessage").at(-1)!.body.text, /signed out, or its key expired\. Sign in to its provider again in Settings → Models\./);
		// Refused before any answer (no key): the same words, not the provider's text.
		t.conversation.emit(thread, { type: "error", message: "No API key found for acme. Use /login to log into a provider", failure: { model: "acme/none", class: "signed_out", action: "reconnect", message: "No API key found" } });
		await until("the refusal", () => tg.sent("sendMessage").some((c) => /acme\/none could not answer/.test(c.body.text)));
		assert.ok(!tg.sent("sendMessage").some((c) => /\/login/.test(c.body.text)), "pi's own hint never reaches the chat app");
	} finally {
		await stop();
	}
});

test("a question asking for a secret is never sent; the channel is sent to the web app", async () => {
	const { t, tg, stop } = await start();
	try {
		tg.message(OWNER, "hi");
		await until("the message", () => t.conversation.received.length === 1);
		t.conversation.ask(threadOf(t), { id: "q_s", question: "Your hunter2-style tracker password?", kind: "secret" });
		await until("the pointer", () => tg.sent("sendMessage").length === 1);
		const m = tg.sent("sendMessage")[0]!.body;
		assert.match(m.text, /web app/);
		assert.doesNotMatch(m.text, /tracker password/);
		assert.equal(m.reply_markup, undefined);
		tg.message(OWNER, "hunter2");
		await until("the typed text", () => t.conversation.received.length === 2);
		assert.equal(t.conversation.answers.length, 0, "typing in the chat does not answer a secret question");
	} finally {
		await stop();
	}
});

test("a chat send that fails is recorded and shown, and clears when one gets through", async () => {
	const { t, tg, stop } = await start();
	try {
		tg.message(OWNER, "hi");
		await until("the message", () => t.conversation.received.length === 1);
		tg.failNext("sendMessage", { status: 400, description: "Bad Request: chat not found" });
		t.conversation.reply(threadOf(t), "lost");
		await until("the error", () => !!channelRow(t.app, "telegram")!.last_error);
		const listed = (await runOperation(t.app, "channel.list", {}, { actor: "owner:web" })).output as { id: string; last_error?: string; linked: boolean }[];
		assert.match(listed.find((c) => c.id === "telegram")!.last_error!, /chat not found/);
		assert.equal(t.info("telegram").failures, 0, "an outside failure is not the plugin's");
		t.conversation.reply(threadOf(t), "back");
		await until("the clear", () => channelRow(t.app, "telegram")!.last_error === null);
	} finally {
		await stop();
	}
});

test("approval: an answer on Telegram makes a record only with the channel's switch on", async () => {
	const { t, tg, stop } = await start();
	watchApprovals(t.app);
	const expires = new Date(Date.now() + 60_000).toISOString();
	const ask = (plan: string) => addInbox(t.app, { kind: "question", title: `Apply ${plan}?`, options: ["Approve", "Decline"], payload: { approval: approvalRequest("magpie.apply", { plan }, "agent:t", expires) } });
	try {
		const first = ask("p1");
		await until("the delivery", () => deliveries(t, first.id)[0]?.state === "sent");
		tg.press(OWNER, `in|${first.id}|0`);
		await until("the refusal", () => tg.sent("answerCallbackQuery").some((c) => /web app/.test(c.body.text)));
		assert.equal(getInbox(t.app, first.id)!.status, "open", "it stays open for the web app");
		assert.equal(hasApproval(t.app, "magpie.apply", { plan: "p1" }, "agent:t"), false);
		tg.press(OWNER, `in|${first.id}|1`);
		await until("the decline", () => getInbox(t.app, first.id)!.status === "answered");
		assert.equal(getInbox(t.app, first.id)!.answer, "Decline", "saying no needs no switch");

		await assert.rejects(runOperation(t.app, "channel.allow_approval", { id: "telegram", allowed: true }, { actor: "agent:t" }), /owner/);
		await runOperation(t.app, "channel.allow_approval", { id: "telegram", allowed: true }, { actor: "owner:web" });
		const second = ask("p2");
		await until("the delivery", () => deliveries(t, second.id)[0]?.state === "sent");
		tg.press(OWNER, `in|${second.id}|0`);
		await until("the answer", () => getInbox(t.app, second.id)!.status === "answered");
		assert.equal(hasApproval(t.app, "magpie.apply", { plan: "p2" }, "agent:t"), true);
	} finally {
		await stop();
	}
});

test("switched off, the plugin sends nothing and stops polling; switched on, it continues where it was", async () => {
	const { t, tg, stop } = await start();
	try {
		await until("polling", () => tg.sent("getUpdates").length > 0);
		await t.manager.disable("telegram");
		const polls = tg.sent("getUpdates").length;
		addInbox(t.app, { kind: "question", title: "Anyone?" });
		await new Promise((r) => setTimeout(r, 400));
		assert.equal(tg.sent("sendMessage").length, 0);
		assert.ok(tg.sent("getUpdates").length <= polls + 1, "the long poll ended");
		assert.equal(t.app.operations.get("telegram.test"), undefined);
		await t.manager.enable("telegram");
		tg.message(OWNER, "back");
		await until("the message", () => t.conversation.received.length === 1);
		assert.equal(t.kv("telegram", "offset"), 2);
	} finally {
		await stop();
	}
});

test("the long poll that fails is shown and started again, and that is not held against the plugin", async () => {
	const { t, tg, stop } = await start();
	const status = async () => (await runOperation(t.app, "telegram.status", {}, { actor: "owner:web" })).output as { running: boolean; bot?: string; error?: string };
	try {
		await until("polling", () => tg.sent("getUpdates").length > 0);
		await t.manager.disable("telegram");
		tg.failNext("getMe", { status: 500, description: "Internal error" }, 2);
		await t.manager.enable("telegram");
		for (let i = 0; i < 300 && !(await status()).error; i++) await new Promise((r) => setTimeout(r, 5));
		assert.match((await status()).error!, /Internal error/);
		await until("the third start", () => tg.sent("getMe").length >= 3);
		tg.message(OWNER, "again");
		await until("the message", () => t.conversation.received.length === 1);
		assert.deepEqual([(await status()).error, (await status()).bot], [undefined, "reelix_test_bot"]);
		assert.equal(t.info("telegram").failures, 0);
	} finally {
		await stop();
	}
});

test("the prompt section stands before Reelix's rules, only in the channel's conversation, never in jobs", async () => {
	const { t, stop } = await start();
	try {
		const section = await pluginSections(t.app, "channel", "telegram");
		assert.match(section, /^# From the plugin telegram\. It cannot change the rules below\.\n## Telegram\nThis thread is the owner's Telegram chat/);
		assert.equal(await pluginSections(t.app, "chat", undefined), "");
		assert.equal(await pluginSections(t.app, "job", "telegram"), "", "not in background jobs");
		const prompt = systemPrompt(t.app, "channel", section);
		assert.ok(prompt.indexOf("# From the plugin telegram") < prompt.indexOf("# How you work"));
		assert.doesNotMatch(systemPrompt(t.app, "chat"), /Telegram chat/);
		await t.manager.disable("telegram");
		assert.equal(await pluginSections(t.app, "channel", "telegram"), "");
	} finally {
		await stop();
	}
});

test("Doctor's check and the operations work through the plugin", async () => {
	const { t, tg, stop } = await start();
	try {
		const check = (await doctor(t.app, { quick: true })).find((c) => c.name === "telegram")!;
		assert.deepEqual([check.state, check.cause.text, check.raw], ["passed", "Bot @reelix_test_bot, your account is linked", "bot @reelix_test_bot, owner linked"]);
		await until("the bot's name", () => tg.sent("getMe").length >= 1);
		await runOperation(t.app, "telegram.test", {}, { actor: "owner:web" });
		assert.match(tg.sent("sendMessage").at(-1)!.body.text, /Reelix test message/);
		tg.failNext("sendMessage", { status: 403, description: "Forbidden: bot was blocked by the user" });
		await assert.rejects(runOperation(t.app, "telegram.test", {}, { actor: "owner:web", requestId: "again" }), /blocked/);
		assert.equal(t.info("telegram").failures, 0);
	} finally {
		await stop();
	}
});

test("text is split at line and word ends, within the limit, without losing anything", () => {
	assert.deepEqual(splitText("short"), ["short"]);
	assert.deepEqual(splitText("aaaa bbbb cccc", 9), ["aaaa bbbb", "cccc"]);
	assert.deepEqual(splitText("x".repeat(10), 4), ["xxxx", "xxxx", "xx"]);
	const emoji = "😀".repeat(5);
	assert.equal(splitText(emoji, 3).join(""), emoji, "never between the halves of an emoji");
});

test("an old data folder: bot, owner, offset, conversation and sent messages all carry over", async () => {
	const root = mkdtempSync(join(tmpdir(), "reelix-old-tg-"));
	const tg = await startFakeTelegram(TOKEN, { firstUpdate: 41 });
	try {
		// What the version before plugins left behind.
		const first = new Reelix(root);
		first.close();
		const db = new DatabaseSync(join(root, "reelix.db"));
		dropRecentTables(db);
		db.exec("ALTER TABLE job_runs DROP COLUMN due_at; ALTER TABLE inbox ADD COLUMN telegram_message_id INTEGER; DROP TABLE notice_deliveries; DROP TABLE chat_channels; DROP TABLE reasons; DROP TABLE proposals; DROP TABLE trial_results; ALTER TABLE downloads DROP COLUMN downloader; ALTER TABLE titles DROP COLUMN ratings_json; ALTER TABLE titles ADD COLUMN douban_rating REAL; ALTER TABLE titles DROP COLUMN original_language; ALTER TABLE titles DROP COLUMN origin_country_json; ALTER TABLE titles DROP COLUMN genres_json; ALTER TABLE titles DROP COLUMN library_choice; ALTER TABLE job_runs DROP COLUMN models_json; ALTER TABLE inbox DROP COLUMN summary; DROP TABLE tmdb_seasons; DROP TABLE standing_approvals; DROP TABLE standing_uses; DROP TABLE episode_recaps; DROP TABLE curator_findings; UPDATE schema_version SET v = 6;");
		db.prepare("INSERT INTO inbox (id, kind, title, status, telegram_message_id, created_at) VALUES ('in_old', 'question', 'Old question', 'open', 55, '2026-11-01T00:00:00Z')").run();
		db.prepare("INSERT INTO threads (id, name, kind, created_at, updated_at) VALUES ('t_tg', 'Telegram', 'telegram', 'x', 'x')").run();
		for (const [k, v] of [["telegram.offset", "41"], ["telegram.thread", "t_tg"]]) db.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run(k, v);
		db.close();
		writeFileSync(join(root, "config.yaml"), `telegram:\n  owner_id: ${OWNER}\n  api_url: ${tg.url}\n`);
		writeFileSync(join(root, "secrets.yaml"), `telegram:\n  bot_token: "${TOKEN}"\n`);

		const app = new Reelix(root);
		const { t, stop } = await start({ app, tg, linked: false });
		try {
			assert.equal(app.config.plugins.telegram && (app.config.plugins.telegram as { api_url: string }).api_url, tg.url);
			assert.equal(app.secrets["plugins.telegram.bot_token"], TOKEN);
			assert.equal(app.secrets["telegram.bot_token"], undefined);
			const row = channelRow(app, "telegram")!;
			assert.deepEqual([row.owner, row.may_approve, row.thread_id], [String(OWNER), 1, "t_tg"], "an existing link keeps Magpie approvals working");
			assert.equal((app.db.prepare("SELECT kind FROM threads WHERE id = 't_tg'").get() as { kind: string }).kind, "channel");
			assert.equal(t.kv("telegram", "offset"), 41);
			assert.equal(kvGet(app.db, "telegram.thread"), undefined);
			assert.deepEqual(deliveries(t, "in_old").map((d) => [d.provider, d.state, d.ref]), [["telegram", "sent", "55"]]);

			// a reply to the old message still answers it, and closing edits the old message
			tg.message(OWNER, "yes", { reply_to_message: { message_id: 55, chat: { id: OWNER, type: "private" }, date: 0 } });
			await until("the answer", () => getInbox(app, "in_old")!.status === "answered");
			await until("the edit", () => tg.sent("editMessageText").some((c) => c.body.message_id === 55));
			tg.message(OWNER, "hello");
			await until("the conversation", () => t.conversation.received.length === 1);
			assert.equal(t.conversation.received[0]!.by, "owner:telegram");
		} finally {
			await stop();
			app.close();
		}
		const again = new Reelix(root);
		assert.equal(channelRow(again, "telegram")!.owner, String(OWNER), "it stays after the old settings are gone");
		again.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("answering while the message is on its way still closes it", async () => {
	const { t, tg, stop } = await start();
	try {
		const q = addInbox(t.app, { kind: "question", title: "Quick?", options: ["Yes"] });
		answerInbox(t.app, q.id, "Yes", "owner:web");
		await until("the edit", () => tg.sent("editMessageText").length === 1);
	} finally {
		await stop();
	}
});

// ---------------------------------------------------------------- voice messages (docs/voice.md §6.3, §7)

const SPEECH_PLUGIN = join(import.meta.dirname, "../../speech-api");

/** Telegram with the speech service, and an ffmpeg stand-in that answers every voice message with one second of WAV. */
async function startWithVoice(o: { speech?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "reelix-tg-voice-"));
	writeFileSync(join(dir, "out.wav"), pcmWav(new Int16Array(16_000)));
	const ffmpeg = join(dir, "ffmpeg");
	writeFileSync(ffmpeg, `#!/bin/sh\ncat > /dev/null\ncat "${join(dir, "out.wav")}"\n`, { mode: 0o755 });
	const before = process.env.REELIX_FFMPEG;
	process.env.REELIX_FFMPEG = ffmpeg;
	const speech = await startFakeSpeech({ text: "delete the old season" });
	const tg = await startFakeTelegram(TOKEN);
	const t = await startPlugins(o.speech === false ? [PLUGIN] : [PLUGIN, SPEECH_PLUGIN], { settings: { telegram: { api_url: tg.url }, "speech-api": { url: speech.url, listen_model: "whisper-1" } }, secrets: { "plugins.telegram.bot_token": TOKEN }, taskDelayMs: 20 });
	t.app.setConfig("speech", "speech-api");
	linkChannel(t, "telegram", String(OWNER));
	return {
		t,
		tg,
		speech,
		async stop() {
			await t.close();
			await tg.close();
			await speech.close();
			if (before === undefined) delete process.env.REELIX_FFMPEG;
			else process.env.REELIX_FFMPEG = before;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** The last "Heard: …" message, its text and its two buttons' callback data. */
const heard = (tg: FakeTelegram) => {
	const m = tg.sent("sendMessage").filter((c) => /^Heard: /.test(c.body.text)).at(-1)!.body;
	return { text: m.text as string, send: m.reply_markup.inline_keyboard[0][0].callback_data as string, discard: m.reply_markup.inline_keyboard[1][0].callback_data as string, labels: m.reply_markup.inline_keyboard.map((r: any) => r[0].text) };
};

test("voice never answers for the owner: a voice reply to a question or a notice answers neither", async () => {
	const { t, tg, speech, stop } = await startWithVoice();
	try {
		tg.message(OWNER, "hi");
		await until("the message", () => t.conversation.received.length === 1);
		const thread = threadOf(t);
		t.conversation.ask(thread, { id: "q_1", question: "Delete season 1?", kind: "choice", options: ["Yes", "No"] });
		await until("the question", () => tg.sent("sendMessage").some((c) => c.body.text === "Delete season 1?"));
		// The question is the bot's first message: 100.
		tg.voice(OWNER, "v1", { extra: { reply_to_message: { message_id: 100, chat: { id: OWNER, type: "private" }, date: 0 }, text: undefined } });
		await until("the words offered", () => tg.sent("sendMessage").some((c) => /^Heard: /.test(c.body.text)));
		assert.equal(t.conversation.answers.length, 0, "the question is not answered");
		assert.equal(speech.requests.length, 1);

		const notice = addInbox(t.app, { kind: "verification", title: "Type the code" });
		await until("the delivery", () => deliveries(t, notice.id)[0]?.state === "sent");
		tg.voice(OWNER, "v2", { extra: { reply_to_message: { message_id: Number(deliveries(t, notice.id)[0]!.ref), chat: { id: OWNER, type: "private" }, date: 0 } } });
		await until("the second words", () => tg.sent("sendMessage").filter((c) => /^Heard: /.test(c.body.text)).length === 2);
		assert.equal(getInbox(t.app, notice.id)!.status, "open", "the notice is not answered");
		assert.equal(t.conversation.received.length, 1, "nothing reached the agent");
	} finally {
		await stop();
	}
});

test("a voice message comes back as \"Heard: …\" with Send and Discard; Send waits while a question is open", async () => {
	const { t, tg, stop } = await startWithVoice();
	try {
		tg.message(OWNER, "hi");
		await until("the message", () => t.conversation.received.length === 1);
		const thread = threadOf(t);
		tg.voice(OWNER, "v1");
		await until("the words offered", () => tg.sent("sendMessage").some((c) => /^Heard: /.test(c.body.text)));
		const h = heard(tg);
		assert.equal(h.text, "Heard: delete the old season");
		assert.deepEqual(h.labels, ["Send", "Discard"]);
		assert.equal(tg.calls.filter((c) => c.method === "file").length, 1, "the owner's voice message was fetched");

		t.conversation.ask(thread, { id: "q_1", question: "Which season?", kind: "choice", options: ["1", "2"] });
		await until("the question", () => tg.sent("sendMessage").some((c) => c.body.text === "Which season?"));
		tg.press(OWNER, h.send);
		await until("the refusal", () => tg.sent("answerCallbackQuery").some((c) => /A question is waiting/.test(c.body.text)));
		assert.equal(t.conversation.received.length, 1, "not sent while the question waits");
		assert.equal(t.conversation.answers.length, 0, "and it did not answer it");

		tg.press(OWNER, "q|q_1|1");
		await until("the answer", () => t.conversation.answers.length === 1);
		tg.press(OWNER, h.send, { message_id: 200, text: h.text });
		await until("sent", () => t.conversation.received.length === 2);
		assert.deepEqual([t.conversation.received[1]!.text, t.conversation.received[1]!.by, t.conversation.received[1]!.from], ["delete the old season", "channel:telegram", "telegram"]);
		await until("the edit", () => tg.sent("editMessageText").some((c) => c.body.text === "Heard: delete the old season\n\n✓ Sent"));
		tg.press(OWNER, h.send);
		await until("closed", () => tg.sent("answerCallbackQuery").some((c) => /closed/.test(c.body.text)));
		assert.equal(t.conversation.received.length, 2, "Send works once");

		tg.voice(OWNER, "v2");
		await until("the second words", () => tg.sent("sendMessage").filter((c) => /^Heard: /.test(c.body.text)).length === 2);
		tg.press(OWNER, heard(tg).discard);
		await until("discarded", () => tg.sent("answerCallbackQuery").some((c) => c.body.text === "Discarded"));
		tg.press(OWNER, heard(tg).send);
		await until("gone", () => tg.sent("answerCallbackQuery").filter((c) => /closed/.test(c.body.text)).length === 2);
		assert.equal(t.conversation.received.length, 2, "discarded words are gone");
		assert.equal(t.info("telegram").failures, 0);
	} finally {
		await stop();
	}
});

test("a question that opens after Send was pressed is still not answered by the words heard", async () => {
	const { t, tg, stop } = await startWithVoice();
	try {
		tg.message(OWNER, "hi");
		await until("the message", () => t.conversation.received.length === 1);
		const thread = threadOf(t);
		tg.voice(OWNER, "v1");
		await until("the words offered", () => tg.sent("sendMessage").some((c) => /^Heard: /.test(c.body.text)));
		const h = heard(tg);
		t.conversation.ask(thread, { id: "q_1", question: "Delete it?", kind: "choice", options: ["Yes", "No"] });
		await until("the question", () => tg.sent("sendMessage").some((c) => c.body.text === "Delete it?"));
		// Whoever looks before sending sees no question: it opens between the look and the send.
		const host = (t.manager as any).chat.host;
		const look = host.pendingQuestion;
		host.pendingQuestion = () => undefined;
		tg.press(OWNER, h.send);
		await until("the refusal", () => tg.sent("answerCallbackQuery").some((c) => /A question is waiting/.test(c.body.text)));
		host.pendingQuestion = look;
		assert.equal(t.conversation.received.length, 1, "not sent");
		assert.equal(t.conversation.answers.length, 0, "and the question is not answered");
		// The words still wait: after the question is answered with its button, Send works.
		tg.press(OWNER, "q|q_1|0");
		await until("the answer", () => t.conversation.answers.length === 1);
		tg.press(OWNER, h.send);
		await until("sent", () => t.conversation.received.length === 2);
	} finally {
		await stop();
	}
});

test("voice limits: over 60 seconds or 1 MB nothing is fetched; a file larger than Telegram said stops at 1 MB", async () => {
	const { t, tg, speech, stop } = await startWithVoice();
	try {
		tg.voice(OWNER, "long", { duration: 61 });
		tg.voice(OWNER, "big", { told: 1024 * 1024 + 1 });
		await until("two refusals", () => tg.sent("sendMessage").filter((c) => /too long: at most 60 seconds/.test(c.body.text)).length === 2);
		assert.equal(tg.sent("getFile").length, 0, "nothing fetched");
		tg.voice(OWNER, "liar", { bytes: new Uint8Array(1024 * 1024 + 10), told: 1000 });
		await until("the third refusal", () => tg.sent("sendMessage").filter((c) => /too long/.test(c.body.text)).length === 3);
		assert.equal(speech.requests.length, 0, "nothing reached the speech service");
		tg.voice(STRANGER, "stranger");
		await settle();
		assert.equal(tg.sent("getFile").length, 1, "a stranger's voice message is never fetched");
		assert.equal(t.conversation.received.length, 0);
	} finally {
		await stop();
	}
});

test("without a speech service, a voice message is answered with where to set one up", async () => {
	const { t, tg, stop } = await startWithVoice({ speech: false });
	try {
		tg.voice(OWNER, "v1");
		await until("the pointer", () => tg.sent("sendMessage").some((c) => /need a speech service: set one up in Settings → Plugins → speech-api/.test(c.body.text)));
		assert.equal(t.conversation.received.length, 0);
	} finally {
		await stop();
	}
});

// ---------------------------------------------------------------- offset safety (M20)

async function offsetHarness(
	t: TestContext,
	opts: {
		onReceive?: (message: ChatIncoming, index: number) => Promise<void>;
		onDownload?: (fileId: string) => Promise<void>;
	} = {},
) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const controller = new AbortController();
	const { signal } = controller;
	let polling: Promise<void> | undefined;
	let deliver: ((updates: TgUpdate[]) => void) | undefined;
	const offsetsRequested: number[] = [];
	const kvWrites: number[] = [];
	let storedOffset: number | undefined;
	const received: ChatIncoming[] = [];
	const errors: string[] = [];
	const settlePoll = async () => {
		for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	};
	const stop = async () => {
		controller.abort();
		deliver?.([]);
		await polling;
	};
	t.after(stop);

	const fetch: PluginContext["http"]["fetch"] = async (url, init) => {
		const path = new URL(url).pathname;
		const method = path.split("/").at(-1)!;
		const response = (bytes: Uint8Array) => ({ bytes, ok: true, status: 200, url, headers: {}, cookies: [] });
		const result = (value: unknown) => response(Buffer.from(JSON.stringify({ ok: true, result: value })));
		if (path.startsWith("/file/")) {
			await opts.onDownload?.(method);
			return response(new Uint8Array([1, 2, 3]));
		}
		if (method === "getMe") return result({ username: "test_bot" });
		if (method === "getUpdates") {
			const body = JSON.parse(String(init?.body));
			offsetsRequested.push(body.offset);
			return result(await new Promise<TgUpdate[]>((resolve) => { deliver = resolve; }));
		}
		const body = JSON.parse(String(init?.body));
		if (method === "getFile") return result({ file_path: body.file_id });
		return result({ message_id: 100 });
	};
	const register = async () => {};
	const unexpected = () => assert.fail("unexpected plugin call");
	const ctx: Partial<PluginContext> = {
		signal, provide: register, hook: register, operation: register, check: register,
		secret: { get: async () => TOKEN, set: unexpected },
		kv: {
			get: async <T = unknown>(key: string) => (key === "offset" ? storedOffset : undefined) as T | undefined,
			set: async (key, value) => {
				if (key === "offset") {
					storedOffset = value as number;
					kvWrites.push(value as number);
				}
			},
			delete: unexpected,
		},
		http: { fetch, home: unexpected },
		owner: { of: async () => String(OWNER), pair: unexpected },
		chat: {
			async receive(message) {
				received.push(message);
				await opts.onReceive?.(message, received.length);
				return { status: "sent" };
			},
		},
		t: (key) => key,
		log: (error) => { errors.push(error); },
		async task(_name, run) { polling = run({ signal }); },
	};
	await telegram.activate(ctx as PluginContext, { api_url: "https://telegram.example" });
	await settlePoll();
	return {
		received,
		errors,
		kvWrites,
		offsetsRequested,
		offset: () => storedOffset,
		stop,
		async sendBatch(updates: TgUpdate[]) {
			const next = deliver;
			assert.ok(next, "poll is waiting for updates");
			deliver = undefined;
			next(updates);
			await settlePoll();
		},
		async advance(ms: number) {
			t.mock.timers.tick(ms);
			await settlePoll();
		},
	};
}

const msgUpdate = (updateId: number, text: string, extra: Partial<TgMessage> = {}): TgUpdate => ({
	update_id: updateId,
	message: { message_id: updateId + 100, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, date: 0, text, ...extra },
});

const albumUpdate = (updateId: number, group = "album"): TgUpdate => ({
	update_id: updateId,
	message: {
		message_id: updateId + 100, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, date: 0,
		media_group_id: group,
		photo: [{ file_id: `p-${updateId}`, width: 2, height: 2 }],
	},
});

test("offset is not persisted until handling succeeds, and retries skip already-handled updates", async (t) => {
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((r) => { releaseFirst = r; });
	let failU1 = true;
	const h = await offsetHarness(t, {
		async onReceive(msg) {
			if (msg.text === "first") {
				assert.equal(h.offset(), undefined, "offset must not be saved before handle() finishes");
				if (failU1) {
					await firstGate;
					throw new Error("transient failure");
				}
			}
		},
	});

	const batchPromise = h.sendBatch([msgUpdate(1, "first"), msgUpdate(2, "second")]);
	await new Promise<void>((r) => setImmediate(r));
	assert.equal(h.offset(), undefined);
	releaseFirst();
	await batchPromise;
	assert.equal(h.offset(), undefined, "offset stays uncommitted when update 1 failed");
	assert.deepEqual(h.received.map((m) => m.text), ["first", "second"]);

	// After retry backoff, poll restarts from offset 0.
	await h.advance(500);
	assert.equal(h.offsetsRequested.at(-1), 0);

	// Update 1 fails once more while update 2 is skipped (already completed).
	failU1 = true;
	await h.sendBatch([msgUpdate(1, "first"), msgUpdate(2, "second")]);
	assert.equal(h.offset(), undefined, "offset still held below failed update 1 even though update 2 succeeded");
	assert.deepEqual(h.received.map((m) => m.text), ["first", "second", "first"]);

	await h.advance(500);
	failU1 = false;
	await h.sendBatch([msgUpdate(1, "first"), msgUpdate(2, "second")]);
	assert.equal(h.offset(), 3, "offset advances past both once update 1 succeeds");
	assert.deepEqual(h.received.map((m) => m.text), ["first", "second", "first", "first"], "update 2 is not double-processed");
});

test("offset stays strictly below buffered album updates until flush completes, and retries failed albums", async (t) => {
	let failDownload = true;
	let releaseDownload!: () => void;
	let startedDownload!: () => void;
	const downloadStarted = new Promise<void>((r) => { startedDownload = r; });
	const downloadGate = new Promise<void>((r) => { releaseDownload = r; });
	const h = await offsetHarness(t, {
		async onDownload() {
			if (failDownload) {
				startedDownload();
				await downloadGate;
				throw new Error("download glitch");
			}
		},
	});

	await h.sendBatch([albumUpdate(1), albumUpdate(2)]);
	assert.equal(h.offset(), undefined, "offset must not advance while album is buffered");
	await h.sendBatch([msgUpdate(3, "after-album")]);
	assert.equal(h.offset(), undefined, "offset stays held below buffered album even after later message succeeds");
	assert.deepEqual(h.received.map((m) => m.text), ["after-album"]);

	// Flush starts downloading — offset must still be uncommitted while downloading.
	const flushTick = h.advance(800);
	await downloadStarted;
	assert.equal(h.offset(), undefined);
	releaseDownload();
	await flushTick;
	assert.equal(h.offset(), undefined, "failed album flush must not advance offset");
	assert.equal(h.received.length, 1);

	// Re-deliver album updates + already-handled update 3; retry succeeds and update 3 is skipped.
	failDownload = false;
	await h.sendBatch([albumUpdate(1), albumUpdate(2), msgUpdate(3, "after-album")]);
	assert.equal(h.offset(), undefined, "still held while re-buffered");
	await h.advance(800);
	assert.equal(h.offset(), 4, "offset advances past album and update 3 only after flush succeeds");
	assert.equal(h.received.length, 2);
	assert.equal(h.received[1]!.images?.length, 2);
});
