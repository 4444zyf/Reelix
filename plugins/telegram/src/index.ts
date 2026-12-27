import { type Call, type ChatIncoming, type ChatOut, type Notice, OperationError, type Outcome, type PluginContext, SETTINGS, Type, definePlugin } from "@reelix/plugin";
import { CAPTION_LIMIT, type InlineButton, TelegramError, type TelegramClient, type TgCallback, type TgMessage, type TgUpdate, splitText, telegramClient } from "./client.ts";

/*
 * Telegram (docs/plugins.md §7.3, §7.4): a notifier and a chat channel over one bot connection.
 * The bot connects outward by long polling; nothing on the NAS is opened to the internet.
 * Who the owner is, and what reaches the agent, is decided by Reelix.
 */
const CHANNEL = "telegram";
const POLL_SECONDS = 25;
const NO_TOKEN = "No bot token: set plugins.telegram.bot_token through the secret field.";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The longest voice message fetched, and its largest file (docs/voice.md §7). */
const VOICE_MAX_SECONDS = 60;
const VOICE_MAX_BYTES = 1024 * 1024;
const ALBUM_DEBOUNCE_MS = 800;
const ALBUM_MAX_WAIT_MS = 2500;
const ALBUM_RETRY_WINDOW_MS = 30_000;
const ALBUM_MAX_PHOTOS = 4;
const MAX_UPDATE_RETRIES = 5;
const RETRY_DELAY_MS = 500;
const ALBUM_WAIT_MS = 100;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(t);
			resolve();
		};
		const t = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** What an outside failure means for the seam: expected, so not counted against the plugin. */
function outcomeOf(e: unknown): Outcome {
	if (e instanceof TelegramError) {
		if (e.status === 401) return { outcome: "needs_auth" };
		if (e.status === 429) return { outcome: "rate_limited", until: e.retryAfter ? new Date(Date.now() + e.retryAfter * 1000).toISOString() : undefined };
		return { outcome: "unavailable", message: e.message };
	}
	if (/^network/.test(String((e as { code?: unknown } | null)?.code ?? ""))) return { outcome: "unavailable", message: message(e) };
	throw e;
}

async function answering<T>(fn: () => Promise<T>): Promise<T | Outcome> {
	try {
		return await fn();
	} catch (e) {
		return outcomeOf(e);
	}
}

const rows = (options: { id: string; label: string }[], data: (id: string) => string): InlineButton[][] | undefined => (options.length ? options.map((o) => [{ text: o.label.slice(0, 60), callback_data: data(o.id) }]) : undefined);

/** Long text in order, with the buttons on the last message, which is the one returned. */
async function sendLong(tg: TelegramClient, to: string, text: string, o: { buttons?: InlineButton[][]; signal: AbortSignal }): Promise<TgMessage> {
	const parts = splitText(text);
	let last!: TgMessage;
	for (const [i, part] of parts.entries()) last = await tg.sendMessage(to, part, { buttons: i === parts.length - 1 ? o.buttons : undefined, signal: o.signal });
	return last;
}

/** A picture with as much text as a caption takes; the rest follows as messages. */
async function sendPicture(tg: TelegramClient, to: string, image: Uint8Array, text: string, o: { buttons?: InlineButton[][]; signal: AbortSignal }): Promise<TgMessage> {
	const [caption = "", ...rest] = splitText(text, CAPTION_LIMIT);
	const photo = await tg.sendPhoto(to, image, caption, { buttons: rest.length ? undefined : o.buttons, signal: o.signal });
	return rest.length ? sendLong(tg, to, rest.join("\n"), o) : photo;
}

type Album = {
	photos: Map<number, { message: TgMessage; fileId: string }>;
	deadline: ReturnType<typeof setTimeout>;
	debounce?: ReturnType<typeof setTimeout>;
};

function createUpdates(ctx: PluginContext, tg: TelegramClient, onError: (e: unknown) => void, initialOffset: number) {
	const albums = new Map<string, Album>();
	const recentAlbumUpdates = new Map<number, number>();
	const pendingAlbumUpdates = new Set<number>();
	const inFlight = new Set<number>();
	const completed = new Set<number>();
	const failedUpdates = new Set<number>();
	const failedCounts = new Map<number, number>();
	let committedOffset = initialOffset;
	let highWater = initialOffset;
	let persistChain = Promise.resolve();
	let notifyWaiters: (() => void) | undefined;
	let waitersPromise = new Promise<void>((r) => (notifyWaiters = r));

	const wake = () => {
		const notify = notifyWaiters;
		waitersPromise = new Promise<void>((r) => (notifyWaiters = r));
		notify?.();
	};

	function hasHeld(): boolean {
		return pendingAlbumUpdates.size > 0 || inFlight.size > 0 || failedUpdates.size > 0;
	}

	function persistOffset(): Promise<void> {
		if (hasHeld() || highWater <= committedOffset) return persistChain;
		committedOffset = highWater;
		for (const id of completed) if (id < committedOffset) completed.delete(id);
		for (const id of failedCounts.keys()) if (id < committedOffset) failedCounts.delete(id);
		const toWrite = committedOffset;
		persistChain = persistChain
			.then(async () => {
				if (ctx.signal.aborted) return;
				await ctx.kv.set("offset", toWrite);
			})
			.catch(onError);
		return persistChain;
	}

	function recordFailure(id: number) {
		const tries = (failedCounts.get(id) ?? 0) + 1;
		if (tries >= MAX_UPDATE_RETRIES) {
			failedCounts.delete(id);
			failedUpdates.delete(id);
			completed.add(id);
			highWater = Math.max(highWater, id + 1);
		} else {
			failedCounts.set(id, tries);
			failedUpdates.add(id);
		}
	}

	function clearTimers(album: Album) {
		clearTimeout(album.deadline);
		clearTimeout(album.debounce);
	}
	ctx.signal.addEventListener("abort", () => {
		for (const album of albums.values()) clearTimers(album);
		albums.clear();
		recentAlbumUpdates.clear();
		pendingAlbumUpdates.clear();
		inFlight.clear();
		completed.clear();
		failedUpdates.clear();
		failedCounts.clear();
		wake();
	}, { once: true });

	async function receive(m: TgMessage, sender: string, content: Pick<ChatIncoming, "text" | "images" | "audio">) {
		if (ctx.signal.aborted) return;
		const r = await ctx.chat.receive({ channel: CHANNEL, sender, ...content, answerTo: m.reply_to_message ? String(m.reply_to_message.message_id) : undefined });
		if (ctx.signal.aborted) return;
		if (r.status === "paired") await tg.sendMessage(m.chat.id, ctx.t("linked"));
		else if (r.status === "answered") await tg.sendMessage(m.chat.id, ctx.t("gotIt"), { replyTo: m.message_id });
		else if (r.status === "approve_in_web") await tg.sendMessage(m.chat.id, ctx.t("approveInWeb"), { replyTo: m.message_id });
		return r;
	}

	const photoImage = async (fileId: string) => ({ data: await tg.downloadFile(fileId), mimeType: "image/jpeg" });

	async function sendAlbum(album: Album, sender: string) {
		const owner = await ctx.owner.of(CHANNEL);
		if (ctx.signal.aborted || owner !== sender) return;
		const photos = [...album.photos.values()].sort((a, b) => a.message.message_id - b.message.message_id);
		const first = photos[0]!.message;
		const text = photos.map(({ message: m }) => m.caption?.trim() ? m.caption : m.text).find((text) => text?.trim());
		const images = await Promise.all(photos.slice(0, ALBUM_MAX_PHOTOS).map(({ fileId }) => photoImage(fileId)));
		const r = await receive(first, sender, { text, images });
		if (r && r.status !== "ignored" && photos.length > ALBUM_MAX_PHOTOS && !ctx.signal.aborted) {
			await tg.sendMessage(first.chat.id, ctx.t("albumTruncated", { kept: ALBUM_MAX_PHOTOS, total: photos.length }), { replyTo: first.message_id });
		}
	}

	function flushAlbum(key: string, sender: string) {
		const album = albums.get(key);
		if (!album) return;
		albums.delete(key);
		clearTimers(album);
		const ids = [...album.photos.keys()];
		void (async () => {
			try {
				await sendAlbum(album, sender);
				if (ctx.signal.aborted) return;
				const expiresAt = Date.now() + ALBUM_RETRY_WINDOW_MS;
				for (const id of ids) {
					pendingAlbumUpdates.delete(id);
					failedUpdates.delete(id);
					failedCounts.delete(id);
					recentAlbumUpdates.set(id, expiresAt);
					completed.add(id);
					highWater = Math.max(highWater, id + 1);
				}
				await persistOffset();
			} catch (e) {
				if (ctx.signal.aborted) return;
				onError(e);
				for (const id of ids) {
					pendingAlbumUpdates.delete(id);
					recordFailure(id);
				}
				await persistOffset();
			} finally {
				wake();
			}
		})();
	}

	function bufferPhoto(m: TgMessage, sender: string, groupId: string, fileId: string, updateId: number): boolean {
		if (ctx.signal.aborted) return false;
		const now = Date.now();
		for (const [id, expiresAt] of recentAlbumUpdates) {
			if (expiresAt > now) break;
			recentAlbumUpdates.delete(id);
		}
		if (recentAlbumUpdates.has(updateId) || pendingAlbumUpdates.has(updateId)) return false;

		const key = `${m.chat.id}:${sender}:${groupId}`;
		let album = albums.get(key);
		if (!album) {
			album = { photos: new Map(), deadline: setTimeout(flushAlbum, ALBUM_MAX_WAIT_MS, key, sender) };
			albums.set(key, album);
		}
		if (album.photos.has(updateId)) return false;
		failedUpdates.delete(updateId);
		pendingAlbumUpdates.add(updateId);
		album.photos.set(updateId, { message: m, fileId });
		clearTimeout(album.debounce);
		album.debounce = setTimeout(flushAlbum, ALBUM_DEBOUNCE_MS, key, sender);
		return true;
	}

	async function onMessage(m: TgMessage, updateId: number): Promise<boolean> {
		const sender = m.from ? String(m.from.id) : "";
		const owner = await ctx.owner.of(CHANNEL);
		// Pictures and voice messages are fetched only for the owner; a voice message only when it is short.
		const photo = m.photo?.at(-1);
		if (photo && m.media_group_id !== undefined) {
			if (owner === sender) return bufferPhoto(m, sender, m.media_group_id, photo.file_id, updateId);
			return false;
		}
		const images = photo && owner === sender ? [await photoImage(photo.file_id)] : undefined;
		const voice = owner === sender ? m.voice : undefined;
		const tooLong = () => tg.sendMessage(m.chat.id, ctx.t("voiceTooLong", { seconds: VOICE_MAX_SECONDS }), { replyTo: m.message_id });
		if (voice && (voice.duration > VOICE_MAX_SECONDS || (voice.file_size ?? 0) > VOICE_MAX_BYTES)) {
			await tooLong();
			return false;
		}
		let audio: { data: Uint8Array; mimeType: string } | undefined;
		if (voice) {
			try {
				audio = { data: await tg.downloadFile(voice.file_id, VOICE_MAX_BYTES), mimeType: voice.mime_type ?? "audio/ogg" };
			} catch (e) {
				// Larger than Telegram said: the download stopped at the limit.
				if ((e instanceof TelegramError && e.status === 413) || (e as { code?: unknown } | null)?.code === "network_too_large") {
					await tooLong();
					return false;
				}
				throw e;
			}
		}
		await receive(m, sender, { text: m.text ?? m.caption, images, audio });
		return false;
	}

	async function onCallback(q: TgCallback): Promise<void> {
		const sender = String(q.from.id);
		const [kind, id, optionId] = (q.data ?? "").split("|");
		if (!id || (kind !== "in" && kind !== "q")) return;
		const r = kind === "in" ? await ctx.inbox.answer(id, { optionId, sender }) : await ctx.chat.receive({ channel: CHANNEL, sender, answerTo: id, optionId });
		if (r.status === "ignored") return;
		const text =
			r.status === "answered"
				? kind === "in"
					? ctx.t("answered", { answer: r.answer })
					: r.answer
				: r.status === "approve_in_web"
					? ctx.t("approveInWeb")
					: r.status === "sent" || r.status === "discarded" || r.status === "answer_first"
						? ctx.t(`voice.${r.status}`)
						: ctx.t(kind === "in" ? "alreadyHandled" : "questionClosed");
		await tg.answerCallback(q.id, text);
		// The words offered under "Heard: …" were sent or dropped: their buttons go.
		if ((r.status === "sent" || r.status === "discarded") && q.message?.text) await tg.editText(q.message.chat.id, q.message.message_id, `${q.message.text}\n\n✓ ${ctx.t(`voice.${r.status}`)}`);
	}

	async function handle(u: TgUpdate): Promise<"skipped" | "buffered" | "done" | "failed"> {
		if (ctx.signal.aborted) return "skipped";
		const id = u.update_id;
		if (id < committedOffset || completed.has(id) || pendingAlbumUpdates.has(id) || inFlight.has(id)) return "skipped";
		inFlight.add(id);
		let buffered = false;
		try {
			if (u.callback_query) await onCallback(u.callback_query);
			else if (u.message) buffered = await onMessage(u.message, id);
			if (ctx.signal.aborted) return "skipped";
			inFlight.delete(id);
			if (buffered) return "buffered";
			failedUpdates.delete(id);
			failedCounts.delete(id);
			completed.add(id);
			highWater = Math.max(highWater, id + 1);
			await persistOffset();
			return "done";
		} catch (e) {
			inFlight.delete(id);
			if (ctx.signal.aborted) return "skipped";
			onError(e);
			recordFailure(id);
			await persistOffset();
			return "failed";
		}
	}

	return {
		handle,
		offset: () => committedOffset,
		hasPending: () => pendingAlbumUpdates.size > 0 || failedUpdates.size > 0,
		async waitPending(signal: AbortSignal) {
			if (!pendingAlbumUpdates.size && !failedUpdates.size) return;
			const done = new AbortController();
			const combined = signal.aborted ? signal : AbortSignal.any([signal, done.signal]);
			try {
				await Promise.race([waitersPromise, sleepAbortable(ALBUM_WAIT_MS, combined)]);
			} finally {
				done.abort();
			}
		},
	};
}

export default definePlugin({
	config: Type.Object(
		{
			/** Another Bot API server, or a stand-in for tests. */
			api_url: Type.String({ default: "https://api.telegram.org", [SETTINGS.advanced]: true }),
		},
		{ [SETTINGS.buttons]: ["status", "link", "test"] },
	),
	async activate(ctx, settings) {
		const token = await ctx.secret.get("bot_token");
		const tg = token ? telegramClient(ctx, settings.api_url, token) : undefined;
		const status: { bot?: string; error?: string } = {};
		/** An error as the owner may read it: the token is part of every address. */
		const shown = (e: unknown) => (token ? message(e).replaceAll(token, "[bot token]") : message(e));

		/** The client and the chat to send to, or the reason there is none. */
		async function target() {
			const to = await ctx.owner.of(CHANNEL);
			return tg && to ? { tg, to } : undefined;
		}

		async function send(n: Notice, call: Call) {
			const t = await target();
			if (!t) return { outcome: "needs_auth" } as const;
			return answering(async () => {
				const text = `${n.title}${n.body ? `\n\n${n.body}` : ""}${n.answer.kind === "text" ? `\n\n${ctx.t("replyToAnswer")}` : ""}`;
				const buttons = rows(n.answer.options, (id) => `in|${n.inboxId}|${id}`);
				const sent = n.image ? await sendPicture(t.tg, t.to, n.image, text, { buttons, signal: call.signal }) : await sendLong(t.tg, t.to, text, { buttons, signal: call.signal });
				return { ref: String(sent.message_id) };
			});
		}

		async function say(m: ChatOut, call: Call): Promise<void | Outcome> {
			const t = await target();
			if (!t) return { outcome: "needs_auth" };
			return answering(async () => {
				const signal = call.signal;
				if (m.type === "working") await t.tg.sendChatAction(t.to, signal);
				else if (m.type === "text") await sendLong(t.tg, t.to, m.text, { signal });
				else if (m.type === "card") {
					if (m.image) await sendPicture(t.tg, t.to, m.image, m.text, { signal });
					else if (m.text) await sendLong(t.tg, t.to, m.text, { signal });
				} else await sendLong(t.tg, t.to, m.question, { buttons: rows(m.options, (id) => `q|${m.id}|${id}`), signal });
			});
		}

		async function sendTest() {
			if (!tg) throw new OperationError("not_configured", NO_TOKEN);
			const to = await ctx.owner.of(CHANNEL);
			if (!to) throw new OperationError("not_linked", "The owner's account is not linked yet.");
			await tg.sendMessage(to, ctx.t("test"));
		}

		await ctx.provide("reelix:notifier@1", {
			id: CHANNEL,
			label: "Telegram",
			can: { images: true, update: true, answers: true },
			send,
			async update(ref, n, closed, call) {
				const t = await target();
				if (!t) return { outcome: "needs_auth" };
				const word = closed.status === "answered" ? ctx.t("answeredStatus") : ctx.t("dismissedStatus");
				const text = `${n.title}\n\n✓ ${word}${closed.answer ? `: ${closed.answer}` : ""} (${new Date().toISOString().slice(11, 16)})`;
				return answering(async () => {
					try {
						await t.tg.editText(t.to, Number(ref), text, call.signal);
					} catch (e) {
						// A picture has a caption and no text.
						if (!(e instanceof TelegramError) || !/no text in the message/i.test(e.message)) throw e;
						await t.tg.editCaption(t.to, Number(ref), text, call.signal);
					}
				});
			},
		});

		await ctx.provide("reelix:chat.channel@1", { id: CHANNEL, label: "Telegram", can: { buttons: true, images: true, typing: true }, say });

		await ctx.hook("agent.prompt@1", ({ session }) => (session.channel === CHANNEL ? { title: "Telegram", text: "This thread is the owner's Telegram chat. Keep replies short; rich cards become plain text there." } : undefined));

		const currentStatus = async () => ({ configured: !!tg, linked: !!(await ctx.owner.of(CHANNEL)), running: !!tg, bot: status.bot, error: status.error });

		await ctx.operation({
			name: "status",
			summary: "Whether the Telegram bot is set up, linked and connected",
			effect: "read",
			input: Type.Object({}),
			run: currentStatus,
			toText: (o: Awaited<ReturnType<typeof currentStatus>>) => `${o.configured ? `bot ${o.bot ? `@${o.bot}` : "set"}` : "no bot token"}; ${o.linked ? "owner linked" : "owner not linked"}${o.error ? `; ${o.error}` : ""}`,
		});

		await ctx.operation({
			name: "link",
			summary: "Show a one-time code to send to the bot, linking the owner's Telegram account",
			// Whoever holds the code becomes the owner on Telegram.
			effect: "admin",
			input: Type.Object({}),
			recordOutput: (o: { code: string }) => ({ ...o, code: "[not kept]" }),
			async run() {
				if (!tg) throw new OperationError("not_configured", NO_TOKEN);
				if (await ctx.owner.of(CHANNEL)) throw new OperationError("already_linked", "Telegram is already linked. Unlink it first, in Settings or with `reelix channel unlink telegram`.");
				return { ...(await ctx.owner.pair()), bot: status.bot };
			},
			toText: (o: { code: string; bot?: string }) => `Send this code to ${o.bot ? `@${o.bot}` : "the bot"} within 10 minutes: ${o.code}`,
		});

		await ctx.operation({
			name: "test",
			summary: "Send a test message to the owner on Telegram",
			effect: "write",
			input: Type.Object({}),
			async run() {
				const r = await answering(() => sendTest());
				if (r) throw new OperationError("unavailable", r.outcome === "unavailable" ? r.message : `Telegram answered: ${r.outcome}`);
				return { result: "sent" };
			},
			toText: () => "Test message sent.",
		});

		await ctx.check("telegram", async () => {
			if (!tg) return { state: "not_used", cause: { key: "checks.not_used" }, action: { label: { key: "checks.set_up" }, secret: "bot_token" }, raw: "not configured (optional)" };
			const linked = !!(await ctx.owner.of(CHANNEL));
			try {
				const me = await tg.getMe();
				const raw = `bot @${me.username}${linked ? ", owner linked" : ", owner not linked yet"}`;
				if (!linked) return { state: "failed", cause: { key: "checks.not_linked", values: { bot: me.username } }, impact: { key: "checks.not_linked_impact" }, action: { label: { key: "checks.link" } }, raw };
				return { state: "passed", cause: { key: "checks.ok", values: { bot: me.username } }, raw };
			} catch (e) {
				return { state: "failed", cause: { key: "checks.unreachable" }, impact: { key: "checks.unreachable_impact" }, raw: shown(e) };
			}
		});

		if (!tg) return;
		const updateError = (e: unknown) => {
			if (!ctx.signal.aborted) ctx.log(`could not handle an update: ${shown(e)}`);
		};

		// Ending after a failure is the normal way out: Reelix starts the loop again after a growing delay.
		await ctx.task("poll", async ({ signal }) => {
			try {
				status.bot = (await tg.getMe(signal)).username;
				const initialOffset = (await ctx.kv.get<number>("offset")) ?? 0;
				const updatesHandler = createUpdates(ctx, tg, updateError, initialOffset);
				while (!signal.aborted) {
					const updates = await tg.getUpdates(updatesHandler.offset(), POLL_SECONDS, signal);
					status.error = undefined;
					let progressed = false;
					let failed = false;
					for (const u of updates) {
						if (signal.aborted) break;
						const outcome = await updatesHandler.handle(u);
						if (outcome === "buffered" || outcome === "done") progressed = true;
						else if (outcome === "failed") failed = true;
					}
					if (signal.aborted) break;
					if (failed) await sleepAbortable(RETRY_DELAY_MS, signal);
					else if (updates.length && !progressed && updatesHandler.hasPending()) await updatesHandler.waitPending(signal);
				}
			} catch (e) {
				if (!signal.aborted) status.error = shown(e);
			}
		});
	},
});
