import { randomBytes, randomInt } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { type ChatIncoming, type ChatOut, type ChatReceipt, isOutcome } from "@reelix/plugin";
import { CHAT_SEAM, type Reelix, ReelixError, answerApproves, listen, answerInbox, channelActor, channelMayApprove, channelOfThread, channelRow, errorMessage, getInbox, inboxOfDelivery, outcomeText, ownerLanguage, playTargetText, recordChannelResult, setChannelOwner, setChannelThread, tr } from "@reelix/core";
import type { AgentHost, UiEvent } from "./agent/host.ts";
import type { ModelFailure } from "./models.ts";
import { isAllowedArtifactPath } from "./media.ts";
import { toWav } from "./voice.ts";
import { watchCommand } from "./watch.ts";

const PAIRING_MS = 10 * 60_000;
/** A chat app is told the agent is working at most this often. */
const WORKING_EVERY_MS = 4_000;
/** How long words heard in a voice message wait for Send (docs/voice.md §7). */
const HEARD_MS = 5 * 60_000;

export type ChatHost = Pick<AgentHost, "createThread" | "getThread" | "send" | "answer" | "pendingQuestion" | "globalListeners">;

/** The releases a release card shows at first: its pick, then the next, three in all (docs/2026-11-17-reelix-design.md §7.2). */
function firstReleases(card: any): any[] {
	const open = ((card.releases ?? []) as any[]).filter((r) => !r.hidden?.length);
	return [...open.filter((r) => r.handle === card.pick), ...open.filter((r) => r.handle !== card.pick)].slice(0, 3);
}

/** A card as a chat app shows it. Cards it cannot say in words are left to the web app. */
function cardOut(app: Reelix, card: any): Extract<ChatOut, { type: "card" }> | undefined {
	const kind = String(card?.kind ?? "");
	if ((kind === "image" || kind === "verification") && typeof card.path === "string") {
		try {
			const path = realpathSync(card.path);
			if (isAllowedArtifactPath(app, path)) return { type: "card", kind, text: card.text ?? "", image: new Uint8Array(readFileSync(path)) };
		} catch {
			// An expired or deleted frame is no longer available.
		}
	}
	if (kind === "play" && card.play) return { type: "card", kind, text: playTargetText(card.play) };
	if (kind === "releases") return { type: "card", kind, text: firstReleases(card).map((r: any) => `${r.handle}${r.handle === card.pick ? " ★" : ""} ${r.title}`).join("\n") };
	if (kind === "text" && card.text) return { type: "card", kind, text: String(card.text) };
	if (kind === "plugin" && card.title) return { type: "card", kind, text: [card.title, ...(card.rows ?? []).map((r: any) => `- ${r.primary}${r.secondary ? ` (${r.secondary})` : ""}`), card.text, card.rows?.length ? "" : card.empty].filter(Boolean).join("\n") };
	if (kind === "title" && card.title?.name) return { type: "card", kind, text: `${card.title.name}${card.title.year ? ` (${card.title.year})` : ""}` };
	return undefined;
}

/**
 * Chat channels on the agent side (docs/plugins.md §7.4): pairing, one standing conversation per
 * channel, and carrying what the agent produces to the channel. Only the paired owner gets through.
 */
export class ChatBridge {
	private app: Reelix;
	private host: ChatHost;
	private codes = new Map<string, { code: string; until: number }>();
	private replies = new Map<string, string>();
	/** The model that failed before this answer, when the next one in the role's list gave it. */
	private fallbacks = new Map<string, { failed: ModelFailure; by: string }>();
	private queues = new Map<string, Promise<void>>();
	private lastWorking = new Map<string, number>();
	/** Words heard in voice messages, waiting for Send or Discard, by a random id. Only in memory. */
	private heard = new Map<string, { channel: string; text: string; until: number; timer: NodeJS.Timeout }>();
	/** Reelix is stopping: a send still on its way records nothing (the database may be closed). */
	private stopped = false;

	constructor(app: Reelix, host: ChatHost) {
		this.app = app;
		this.host = host;
	}

	start(): void {
		this.stopped = false;
		this.host.globalListeners.add(this.onEvent);
	}

	stop(): void {
		this.stopped = true;
		this.host.globalListeners.delete(this.onEvent);
		for (const h of this.heard.values()) clearTimeout(h.timer);
		this.heard.clear();
	}

	private channelsOf(plugin: string) {
		return this.app.seams.providers(CHAT_SEAM).filter((p) => p.plugin === plugin);
	}

	private requireOwn(plugin: string, channel: string) {
		const p = this.app.seams.provider(CHAT_SEAM, channel);
		if (p?.plugin !== plugin) throw new Error(`this plugin has no chat channel "${channel}"`);
		return p;
	}

	pair(plugin: string): { code: string; expiresAt: string } {
		const channels = this.channelsOf(plugin);
		if (!channels.length) throw new ReelixError("not_configured", "This plugin has no chat channel to link.");
		if (channels.every((c) => channelRow(this.app, c.id)?.owner)) throw new ReelixError("already_linked", "This chat channel is already linked. Unlink it first (`reelix channel unlink`, or Settings).");
		const code = String(randomInt(100000, 1000000));
		const until = Date.now() + PAIRING_MS;
		this.codes.set(plugin, { code, until });
		return { code, expiresAt: new Date(until).toISOString() };
	}

	ownerOf(plugin: string, channel: string): string | undefined {
		this.requireOwn(plugin, channel);
		return channelRow(this.app, channel)?.owner ?? undefined;
	}

	async receive(plugin: string, m: ChatIncoming): Promise<ChatReceipt> {
		const provider = this.requireOwn(plugin, m.channel);
		const row = channelRow(this.app, m.channel);
		const text = m.text?.trim() ?? "";
		if (!row?.owner) {
			const pairing = this.codes.get(plugin);
			if (!pairing || pairing.until <= Date.now() || text !== pairing.code || !m.sender) return { status: "ignored" };
			this.codes.delete(plugin);
			setChannelOwner(this.app, m.channel, m.sender);
			return { status: "paired" };
		}
		if (m.sender !== row.owner) return { status: "ignored" };

		const by = channelActor(this.app, m.channel);
		const threadId = this.threadOf(m.channel, provider.label);
		// Voice never answers for the owner (docs/voice.md §6.3): a message carrying audio skips both answer branches.
		if (m.audio) return this.hear(m.channel, m.audio);
		const heard = m.answerTo ? this.heard.get(m.answerTo) : undefined;
		if (heard?.channel === m.channel) return this.decide(m.answerTo!, m.optionId, threadId, by);
		if (m.answerTo) {
			const pending = this.host.pendingQuestion(threadId);
			if (pending?.id === m.answerTo && pending.kind !== "secret") {
				const value = m.optionId === undefined ? text : pending.options?.[Number(m.optionId)];
				if (value === undefined) return { status: "closed" };
				return this.host.answer(threadId, pending.id, value, by) ? { status: "answered", answer: value } : { status: "closed" };
			}
			if (m.optionId !== undefined) return { status: "closed" }; // a button of a question that is over
			// A reply to a notice answers it; a reply to anything else is ordinary chat.
			const inboxId = text ? inboxOfDelivery(this.app, provider.id, m.answerTo) : undefined;
			if (inboxId && getInbox(this.app, inboxId)?.status === "open") return this.answerAs(m.channel, inboxId, text);
		}

		const images = (m.images ?? []).map((i) => ({ data: Buffer.from(i.data).toString("base64"), mimeType: i.mimeType }));
		if (!text && !images.length && !m.attachments?.length) return { status: "ignored" };
		// A watch question goes to the watch handler, never to the agent (docs/watch-along.md §5).
		const watch = /^\/watch(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(text);
		if (watch) {
			this.say(m.channel, { type: "working" });
			this.say(m.channel, { type: "text", text: await watchCommand(this.app, by, watch[1]?.trim() ?? "") });
			return { status: "sent" };
		}
		this.say(m.channel, { type: "working" });
		try {
			await this.host.send(threadId, text, { images, attachments: m.attachments, from: m.channel, by });
		} catch (e) {
			this.say(m.channel, { type: "text", text: tr(this.app, "chat.error", { message: this.app.redact(errorMessage(e)) }) });
		}
		return { status: "sent" };
	}

	/**
	 * A voice message: its words are offered back with Send and Discard, and wait in memory for five minutes
	 * (docs/voice.md §7). Nothing reaches the agent here.
	 */
	private async hear(channel: string, audio: { data: Uint8Array; mimeType: string }): Promise<ChatReceipt> {
		this.say(channel, { type: "working" });
		let text: string;
		try {
			const wav = audio.mimeType === "audio/wav" ? audio.data : await toWav(audio.data).catch((e: unknown) => {
				throw new ReelixError("bad_audio", tr(this.app, "voice.unreadable", { message: errorMessage(e) }));
			});
			text = await listen(this.app, wav);
		} catch (e) {
			const code = e instanceof ReelixError ? e.code : "";
			const said = code === "no_speech" || code === "too_long" || code === "bad_audio" ? errorMessage(e) : tr(this.app, "voice.failed", { message: errorMessage(e) });
			this.say(channel, { type: "text", text: said });
			return { status: "heard" };
		}
		if (!text) {
			this.say(channel, { type: "text", text: tr(this.app, "voice.nothingHeard") });
			return { status: "heard" };
		}
		const id = `v${randomBytes(9).toString("hex")}`;
		const timer = setTimeout(() => this.heard.delete(id), HEARD_MS);
		timer.unref();
		this.heard.set(id, { channel, text, until: Date.now() + HEARD_MS, timer });
		this.say(channel, { type: "ask", id, question: tr(this.app, "voice.heard", { text }), options: [{ id: "send", label: tr(this.app, "voice.send") }, { id: "discard", label: tr(this.app, "voice.discard") }] });
		return { status: "heard" };
	}

	/**
	 * Send or Discard under "Heard: …". Send is refused while a question waits: words heard never answer it (§6.3).
	 * The host refuses, at the moment it would answer; a look here first could be overtaken by a question.
	 */
	private async decide(id: string, choice: string | undefined, threadId: string, by: string): Promise<ChatReceipt> {
		const h = this.heard.get(id)!;
		if (choice === "discard") {
			this.forget(id);
			return { status: "discarded" };
		}
		if (choice !== "send") return { status: "closed" };
		// Taken out while it is sent, so a second tap finds nothing; its five minutes keep running.
		this.heard.delete(id);
		try {
			await this.host.send(threadId, h.text, { from: h.channel, by, chatOnly: true });
		} catch (e) {
			if (e instanceof ReelixError && e.code === "question_waiting") {
				if (Date.now() < h.until) this.heard.set(id, h);
				return { status: "answer_first" };
			}
			clearTimeout(h.timer);
			this.say(h.channel, { type: "text", text: tr(this.app, "chat.error", { message: this.app.redact(errorMessage(e)) }) });
			return { status: "sent" };
		}
		clearTimeout(h.timer);
		this.say(h.channel, { type: "working" });
		return { status: "sent" };
	}

	private forget(id: string): void {
		clearTimeout(this.heard.get(id)?.timer);
		this.heard.delete(id);
	}

	/** An answer to an Inbox item, from a button on a notice. */
	answerInbox(plugin: string, inboxId: string, a: { optionId: string; sender: string }): ChatReceipt {
		const channel = this.channelsOf(plugin).find((c) => channelRow(this.app, c.id)?.owner === a.sender);
		if (!channel) return { status: "ignored" };
		const it = getInbox(this.app, inboxId);
		if (it?.status !== "open") return { status: "closed" };
		const answer = it.options[Number(a.optionId)];
		return answer ? this.answerAs(channel.id, inboxId, answer) : { status: "closed" };
	}

	private answerAs(channel: string, inboxId: string, answer: string): ChatReceipt {
		const it = getInbox(this.app, inboxId)!;
		// A yes that would create an approval record needs a channel allowed to give one (§11.2).
		if (answerApproves(it, answer) && !channelMayApprove(this.app, channel)) return { status: "approve_in_web" };
		answerInbox(this.app, inboxId, answer, channelActor(this.app, channel));
		return { status: "answered", answer };
	}

	/** The channel's standing conversation. */
	private threadOf(channel: string, label: string): string {
		const id = channelRow(this.app, channel)?.thread_id;
		if (id && this.host.getThread(id)) return id;
		const thread = this.host.createThread(label, "channel");
		setChannelThread(this.app, channel, thread.id);
		return thread.id;
	}

	private onEvent = (e: UiEvent) => {
		if (!["assistant_start", "text_delta", "assistant_end", "tool_start", "card", "ask", "error", "notice"].includes(e.type)) return;
		const channel = channelOfThread(this.app, e.threadId);
		if (!channel || !channelRow(this.app, channel)?.owner) return;
		switch (e.type) {
			case "assistant_start":
				this.replies.set(channel, "");
				if (e.fallback) this.fallbacks.set(channel, { failed: e.fallback as ModelFailure, by: String(e.model ?? "") });
				else this.fallbacks.delete(channel);
				break;
			case "text_delta":
				this.replies.set(channel, (this.replies.get(channel) ?? "") + String(e.delta));
				break;
			case "assistant_end": {
				const text = this.replies.get(channel)?.trim();
				const fallback = this.fallbacks.get(channel);
				this.replies.delete(channel);
				this.fallbacks.delete(channel);
				// Said as in the web chat: which model failed and why, and what to do (docs/models.md, "Why a call failed").
				if (text) this.say(channel, { type: "text", text: fallback ? `${text}\n\n${tr(this.app, "chat.model.fallback", { from: fallback.failed.model ?? "?", reason: this.reason(fallback.failed), to: fallback.by })}` : text });
				else if (e.failure) this.say(channel, { type: "text", text: this.failed(e.failure as ModelFailure) });
				break;
			}
			case "tool_start":
				this.say(channel, { type: "working" });
				break;
			case "card": {
				const out = cardOut(this.app, e.card);
				if (out) this.say(channel, out);
				break;
			}
			case "ask":
				if (e.kind === "secret") this.say(channel, { type: "text", text: tr(this.app, "chat.secretInWeb") });
				else this.say(channel, { type: "ask", id: String(e.id), question: String(e.question), options: ((e.options as string[] | undefined) ?? []).map((label, i) => ({ id: String(i), label })) });
				break;
			case "error":
				// A model refused before any answer: said in words with its action, not the provider's own text.
				this.say(channel, { type: "text", text: e.failure ? this.failed(e.failure as ModelFailure) : tr(this.app, "chat.error", { message: e.message }) });
				break;
			case "notice":
				if (e.channel === true) this.say(channel, { type: "text", text: String(e.text ?? "") });
				break;
		}
	};

	private reason(f: ModelFailure): string {
		return tr(this.app, `chat.model.reason.${f.class === "capability" ? `capability_${f.capability ?? "context"}` : f.class}`);
	}

	private failed(f: ModelFailure): string {
		const action = f.action === "wait" && f.until ? tr(this.app, "chat.model.action.waitUntil", { time: new Date(f.until).toLocaleString(ownerLanguage(this.app)) }) : tr(this.app, `chat.model.action.${f.action}`);
		return tr(this.app, "chat.model.failed", { model: f.model ?? "?", reason: this.reason(f), action });
	}

	/** What leaves for the chat app: no known secret, and only what this channel can show. */
	private prepared(m: ChatOut, can: { buttons: boolean; images: boolean }): ChatOut {
		if (m.type === "text") return { ...m, text: this.app.redact(m.text) };
		if (m.type === "card") return { ...m, text: this.app.redact(m.text), image: can.images ? m.image : undefined };
		if (m.type !== "ask") return m;
		const question = this.app.redact(m.question);
		const options = m.options.map((o) => ({ ...o, label: this.app.redact(o.label) }));
		return can.buttons ? { ...m, question, options } : { ...m, question: [question, ...options.map((o) => `- ${o.label}`)].join("\n"), options: [] };
	}

	/** One at a time per channel, so messages arrive in order. A failed send stays visible in Settings. */
	private say(channel: string, m: ChatOut): void {
		if (m.type === "working") {
			const now = Date.now();
			if (!this.app.seams.provider(CHAT_SEAM, channel)?.impl.can.typing || now - (this.lastWorking.get(channel) ?? 0) < WORKING_EVERY_MS) return;
			this.lastWorking.set(channel, now);
		}
		const next = (this.queues.get(channel) ?? Promise.resolve()).then(async () => {
			const p = this.stopped ? undefined : this.app.seams.provider(CHAT_SEAM, channel);
			if (!p) return;
			let error: string | undefined;
			try {
				const r = await p.call("say", [this.prepared(m, p.impl.can)]);
				if (isOutcome(r)) error = this.app.redact(outcomeText(p.label, r));
			} catch (e) {
				error = this.app.redact(errorMessage(e));
			}
			if (m.type === "working" && !error) return; // says nothing about whether messages get through
			if (this.stopped) return;
			recordChannelResult(this.app, channel, error);
			if (error) console.warn(`Chat channel ${channel}: ${error}`);
		});
		this.queues.set(channel, next);
	}
}
