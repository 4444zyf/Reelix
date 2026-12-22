import { resolvePromptSecret } from "@reelix/core/tracker-settings.ts";
import { readFileSync, realpathSync, statSync } from "node:fs";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { APPROVE_OPTIONS, type ApprovalRequest, type InboxItem, type Reelix, type StandingMatches, type StandingRule, activeHidden, addInbox, approvalRequest, askableSecret, configChange, createApproval, effectLabel, errorMessage, getHandle, getPath, getTitle, hasApproval, humanBytes, hiddenApprovalInput, newId, planNeedsApproval, destructiveApproval, playTarget, pluginCard, prepareInput, releaseOfHandle, requireTitle, runOperation, tr, typedToolsOff } from "@reelix/core";
import { MAX_IMAGE_BYTES, MAX_REVIEW_BYTES, imageMimeType, isAllowedArtifactPath, makeReviewFrame } from "../media.ts";

/** A film night's operations that are the owner's decision, and those whose result is shown as the plan's card. */
const FILM_NIGHT_DECISIONS = ["film_night.vote", "film_night.close", "film_night.cancel", "film_night.remove_ballot"];
const FILM_NIGHT_CARDS = ["film_night.plan", "film_night.propose", "film_night.show", ...FILM_NIGHT_DECISIONS.slice(0, 3)];

/** How long the owner's yes to a hidden release or a setting stays good. */
const APPROVAL_MS = 60 * 60_000;

/** What a tool needs to know about the session it runs in. */
export type ToolContext = {
	app: Reelix;
	threadId: string;
	kind: "chat" | "job" | "channel" | "setup" | "mcp";
	actor: string;
	/** Emit a UI event into the thread's stream (cards, questions). */
	emit: (e: Record<string, unknown>) => void;
	/** Chat only: show a question and wait for the owner's answer. */
	ask?: (q: AskRequest, signal?: AbortSignal) => Promise<AskAnswer>;
	/** Whether an answer given in this conversation can be the owner's approval (docs/plugins.md §11.2). */
	mayApprove: () => boolean;
	/** Post to the Inbox (and the owner's devices when it matters). Returns the inbox id. */
	notify: (n: NotifyRequest) => Promise<string>;
	/** Background jobs: mark the job as parked on an inbox item. */
	park?: (inboxId: string) => void;
};

/** `by`: who answered, as the ledger names them. */
export type AskAnswer = { value: string; by: string };
export type AskRequest = { id: string; question: string; kind: "choice" | "text" | "secret" | "confirm"; options?: string[]; secret_key?: string; card?: unknown };
export type NotifyRequest = { title: string; body?: string; options?: string[]; image_path?: string; urgent?: boolean; kind?: string; payload?: unknown; wait?: boolean };

type AnyTool = ToolDefinition<any, any, any>;

/** What an agent session posts, as an Inbox item. Anything that asks or is marked urgent goes to the owner's devices. */
export function postToInbox(app: Reelix, n: NotifyRequest & { source: string; jobRunId?: string }): InboxItem {
	return addInbox(app, { kind: n.kind ?? "notice", title: n.title, body: n.body, options: n.options, image_path: n.image_path, source: n.source, job_run_id: n.jobRunId, payload: { ...(n.payload as object), urgent: n.urgent || n.wait || n.kind === "question" } });
}

export function textResult(text: string, details?: unknown, images: { data: string; mimeType: string }[] = []) {
	return { content: [{ type: "text" as const, text }, ...images.map((i) => ({ type: "image" as const, ...i }))], details: details ?? {} };
}

async function inspectionFrames(app: Reelix, out: { frame?: unknown; frames?: unknown } | undefined, pluginId?: string, signal?: AbortSignal): Promise<{ data: string; mimeType: string }[]> {
	const paths = new Set([out?.frame, ...(Array.isArray(out?.frames) ? out.frames.slice(0, 4) : [])]);
	const images: { data: string; mimeType: string }[] = [];
	let remaining = 1_200_000;
	for (const path of paths) {
		if (images.length >= 4 || remaining <= 0) break;
		if (typeof path !== "string" || !isAllowedArtifactPath(app, path, pluginId)) continue;
		try {
			const real = realpathSync(path);
			if (!isAllowedArtifactPath(app, real, pluginId) || statSync(real).size > MAX_IMAGE_BYTES) continue;
			let bytes: Buffer = readFileSync(real);
			if (bytes.length > MAX_IMAGE_BYTES) continue;
			let mimeType = imageMimeType(bytes);
			if (!mimeType) continue;
			if (!real.endsWith(".review.jpg") || mimeType !== "image/jpeg" || bytes.length > MAX_REVIEW_BYTES) {
				bytes = await makeReviewFrame(bytes, signal);
				mimeType = "image/jpeg";
			}
			if (bytes.length > remaining || bytes.length > MAX_REVIEW_BYTES) continue;
			remaining -= bytes.length;
			images.push({ data: bytes.toString("base64"), mimeType });
		} catch {
			signal?.throwIfAborted();
		}
	}
	return images;
}

export type ApprovalAsk = { title: string; body: string; request: ApprovalRequest; what: string; again: string; againLater: string };

/**
 * Get the owner's approval: in this conversation when it can carry one, else through the Inbox.
 * Returns nothing when approved, otherwise the result the tool ends with.
 */
export async function ownerApproves(tc: ToolContext, signal: AbortSignal | undefined, a: ApprovalAsk) {
	const [yes, no] = APPROVE_OPTIONS(tc.app) as [string, string];
	if (tc.ask && tc.mayApprove()) {
		const answer = await tc.ask({ id: newId("q_"), question: `${a.title}\n\n${a.body}`, kind: "choice", options: [yes, no] }, signal);
		if (answer.value !== yes) return textResult(`The owner declined: ${a.what}. Nothing was changed.`, { declined: true });
		createApproval(tc.app, { ...a.request, approvedBy: answer.by });
		return undefined;
	}
	const inboxId = await tc.notify({ title: a.title, body: a.body, options: [yes, no], kind: "question", payload: { approval: a.request }, wait: true });
	if ((tc.kind === "job" || tc.kind === "mcp") && tc.park) {
		tc.park(inboxId);
		return textResult(`Asked the owner to approve (Inbox ${inboxId}). This job is now parked: end your turn now. When you are resumed with "${yes}", ${a.again}.`, { inboxId, parked: true });
	}
	return textResult(`Asked the owner to approve in the Inbox (${inboxId}). ${a.againLater}`, { inboxId });
}

/** The title a conversation is about: set on the thread, or the title of the job that runs it. */
function threadTitle(app: Reelix, threadId: string): string | undefined {
	const t = app.db.prepare("SELECT t.title_id, r.payload_json FROM threads t LEFT JOIN job_runs r ON r.id = t.job_run_id WHERE t.id = ?").get(threadId) as { title_id: string | null; payload_json: string | null } | undefined;
	if (!t) return undefined;
	if (t.title_id) return t.title_id;
	const id = t.payload_json ? (JSON.parse(t.payload_json) as { title_id?: unknown }).title_id : undefined;
	return typeof id === "string" ? id : undefined;
}

/** Run a registry operation as a tool call; the tool call ID is the ledger's request ID (§6.2). */
async function runAsTool(tc: ToolContext, opName: string, params: unknown, toolCallId: string, signal?: AbortSignal) {
	try {
		// A translation reports back in the conversation that started it.
		if (opName === "subtitle.translate" && params && typeof params === "object") params = { ...(params as object), thread_id: tc.kind === "job" ? undefined : tc.threadId };
		// In a conversation about one title, a status lookup is that title's unless the agent asks for every title (#21).
		let scope: { id: string; name: string } | undefined;
		if (opName === "download.status" && params && typeof params === "object") {
			// One order for the list and its card: a hash, then every title on request, then the title asked for or the conversation's.
			const { title_id, ...p } = params as { hash?: string; title_id?: string; all_titles?: boolean };
			const id = p.hash || p.all_titles ? undefined : title_id?.trim() || threadTitle(tc.app, tc.threadId);
			params = id ? { ...p, title_id: id } : p;
			if (id) scope = { id, name: getTitle(tc.app, id)?.name ?? id };
		}
		// A magpie change that needs approval asks the owner first (docs/magpie.md).
		if (opName === "magpie.apply") {
			const planId = String((params as any)?.plan ?? "");
			const plan = planNeedsApproval(tc.app, planId, tc.actor);
			if (plan) {
				const refused = await ownerApproves(tc, signal, {
					title: tr(tc.app, "magpie.approvalTitle", { summary: plan.summary }),
					body: tr(tc.app, "magpie.approvalBody", { reasons: plan.reasons.map((r) => `- ${r}`).join("\n") }),
					request: approvalRequest("magpie.apply", { plan: plan.id }, tc.actor, plan.expires_at),
					what: plan.summary,
					again: `call magpie_apply with plan ${plan.id} again (plan again if it expired); otherwise leave magpie as it is`,
					againLater: `Apply plan ${plan.id} again once they have approved it.`,
				});
				if (refused) return refused;
			}
		}
		// Only the owner can take a release a plugin hid: the agent asks (docs/plugins.md §8).
		if (opName === "download.add" && (params as any)?.allow_hidden && (params as any)?.handle) {
			const handle = String((params as any).handle);
			const payload = getHandle(tc.app, handle);
			const hidden = activeHidden(tc.app, payload);
			const input = hiddenApprovalInput(handle);
			if (hidden.length && !hasApproval(tc.app, "download.add", input, tc.actor)) {
				const refused = await ownerApproves(tc, signal, {
					title: tr(tc.app, "hiddenRelease.approvalTitle"),
					body: tr(tc.app, "hiddenRelease.approvalBody", { name: payload.title, why: hidden.map((h) => `${h.plugin}: ${h.reason}`).join("; ") }),
					request: approvalRequest("download.add", input, tc.actor, new Date(Date.now() + APPROVAL_MS).toISOString()),
					what: payload.title,
					again: `call download_add with handle ${handle} and allow_hidden=true again; otherwise choose another release`,
					againLater: `Call download_add with handle ${handle} and allow_hidden=true again once they have approved it.`,
				});
				if (refused) return refused;
			}
		}
		// A setting that decides where Reelix connects is changed on the owner's word (docs/plugins.md §11.2).
		if (opName === "config.set") {
			const input = prepareInput(tc.app.operations.get(opName)!, params) as { path: string; value?: unknown };
			const { value, needsOwner } = configChange(tc.app, input);
			if (needsOwner && !tc.actor.startsWith("owner:") && !hasApproval(tc.app, opName, input, tc.actor)) {
				const shown = (v: unknown) => JSON.stringify(v) ?? "-";
				const refused = await ownerApproves(tc, signal, {
					title: tr(tc.app, "setting.approvalTitle"),
					body: tr(tc.app, "setting.approvalBody", { path: input.path, before: shown(getPath(tc.app.config, input.path)), after: shown(value) }),
					request: approvalRequest(opName, input, tc.actor, new Date(Date.now() + APPROVAL_MS).toISOString()),
					what: `the change of ${input.path}`,
					again: `call reelix with command=config.set and the same path and value again; otherwise leave the setting as it is`,
					againLater: `Call reelix with command=config.set and the same path and value again once they have approved it.`,
				});
				if (refused) return refused;
			}
		}
		// A film night's decisions are the owner's: told to the agent, they are confirmed by the owner first (docs/film-night.md §7).
		if (FILM_NIGHT_DECISIONS.includes(opName) && !tc.actor.startsWith("owner:")) {
			const input = prepareInput(tc.app.operations.get(opName)!, params);
			if (!hasApproval(tc.app, opName, input, tc.actor)) {
				const what = tr(tc.app, `film_night.decision.${opName.slice("film_night.".length)}`, input as Record<string, unknown>);
				const refused = await ownerApproves(tc, signal, {
					title: tr(tc.app, "film_night.approveTitle"),
					body: what,
					request: approvalRequest(opName, input, tc.actor, new Date(Date.now() + APPROVAL_MS).toISOString()),
					what,
					again: `call reelix with command=${opName} and the same input again`,
					againLater: `Call reelix with command=${opName} and the same input again once they have approved it.`,
				});
				if (refused) return refused;
			}
		}
		const op = tc.app.operations.get(opName);
		if (op?.plugin && op.effect === "destructive") {
			const input = prepareInput(op, params);
			const approval = await destructiveApproval(op, { app: tc.app, actor: tc.actor, requestId: `${tc.threadId}:${toolCallId}`, signal }, input);
			if (approval && !hasApproval(tc.app, opName, input, tc.actor, approval.target)) {
				const refused = await ownerApproves(tc, signal, {
					title: tr(tc.app, "ask.approvePluginOperation"),
					body: approval.text,
					request: approvalRequest(opName, input, tc.actor, new Date(Date.now() + APPROVAL_MS).toISOString(), approval.target),
					what: approval.text,
					again: `call reelix with command=${opName} and the same input again`,
					againLater: `Call ${opName} with the same input after approval.`,
				});
				if (refused) return refused;
			}
		}

		const r = await runOperation(tc.app, opName, params, { actor: tc.actor, requestId: `${tc.threadId}:${toolCallId}`, signal });
		const out = r.output as any;
		// On a chat channel the card is text: the owner approves there only if the channel may approve (docs/standing-approvals.md §1).
		if (opName === "standing.draft" && tc.kind === "channel") return textResult(`${r.text}\n${await approveOnChannel(tc, out, signal)}`, { op: opName, output: out, actionId: r.actionId });
		const images = await inspectionFrames(tc.app, out, op?.plugin, signal);
		// A plugin's card is built now, so the conversation keeps it after the plugin is gone (§12.3).
		// The downloads card says whose downloads it lists, live and in the reloaded history (it is kept with the result).
		const card = FILM_NIGHT_CARDS.includes(opName) ? { kind: "film_night", id: out?.plan?.id ?? out?.id } : opName === "download.status" ? { kind: "downloads", downloads: out, title: scope, one: !!(params as { hash?: string }).hash } : opName === "watch.ask" ? { kind: "watch", answer: out } : pluginCard(tc.app, opName, out);
		return textResult(r.text + (r.repeated ? "\n(This exact request already ran; this is its recorded result.)" : ""), { op: opName, output: out, actionId: r.actionId, card }, images);
	} catch (e) {
		throw new Error(tc.app.redact(errorMessage(e)));
	}
}

/** Ask the owner to approve a drafted standing approval in a channel's conversation; their yes there makes it active. */
async function approveOnChannel(tc: ToolContext, o: { rule: StandingRule; matches: StandingMatches }, signal?: AbortSignal): Promise<string> {
	if (!tc.ask || !tc.mayApprove()) return "This channel may not approve: tell the owner to approve it in the web app, Settings → Standing approvals.";
	const [yes, no] = APPROVE_OPTIONS(tc.app) as [string, string];
	const matches = o.matches.allowed ? tr(tc.app, "standing.matches", { count: o.matches.allowed, size: humanBytes(o.matches.bytes) }) : tr(tc.app, "standing.noMatches");
	const answer = await tc.ask({ id: newId("q_"), question: tr(tc.app, "standing.approveQuestion", { restatement: o.rule.restatement, matches }), kind: "choice", options: [yes, no] }, signal);
	if (answer.value !== yes) return "The owner did not approve it; it stays a draft and allows nothing.";
	await runOperation(tc.app, "standing.approve", { id: o.rule.id }, { actor: answer.by });
	return "The owner approved it: it is active now.";
}

/** Typed tools generated from the registry (§4.2), plus show / ask / notify / reelix. */
export function buildTools(tc: ToolContext): AnyTool[] {
	const tools: AnyTool[] = [];

	// A plugin's typed tools, unless the owner switched them off; its operations stay reachable through `reelix` (§6.1).
	const off = typedToolsOff(tc.app);
	for (const op of tc.app.operations.list()) {
		if (!op.tool || (op.plugin && off.includes(op.plugin))) continue;
		tools.push({
			name: op.tool,
			label: op.tool,
			description: `${op.summary}.${op.description ? " " + op.description : ""}${op.effect !== "read" ? " (recorded in the ledger)" : ""}`,
			parameters: op.input,
			execute: (id: string, params: unknown, signal?: AbortSignal) => runAsTool(tc, op.name, params, id, signal),
		});
	}

	tools.push({
		name: "reelix",
		label: "reelix",
		description: "Run any Reelix operation by name without going through the shell (same as `reelix <command>`). List them with command=help.",
		parameters: Type.Object({
			command: Type.String({ description: "operation name, e.g. download.pause, library.remove, config.set — or 'help'" }),
			input: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "the operation's input fields" })),
		}),
		async execute(id: string, p: { command: string; input?: Record<string, unknown> }, signal?: AbortSignal) {
			if (p.command === "help" || !p.command) {
				return textResult(tc.app.operations.list().map((o) => `${o.name}${effectLabel(o)} — ${o.summary}`).join("\n"));
			}
			const name = p.command.trim().replace(/\s+/g, ".");
			const op = tc.app.operations.get(name);
			if (!op) throw new Error(`No operation "${name}". Use command=help.`);
			if (name === "secret.set" || (name === "plugin.configure" && p.input?.secrets)) throw new Error("Secrets are entered by the owner through the secret field (ask with kind=secret), not by you.");
			if (p.input === undefined && Object.keys((op.input as any).properties ?? {}).length) {
				return textResult(`${op.name}: ${op.summary}\ninput schema: ${JSON.stringify((op.input as any).properties)}`);
			}
			return runAsTool(tc, name, p.input ?? {}, id, signal);
		},
	});

	tools.push({
		name: "show",
		label: "show",
		description:
			"Put a rich card in the chat for the owner: kind=title (id), play (id, optional season/episode: buttons that open it in the owner's player; use it when they want to watch something in the library), releases (handles: the three that fit the owner's preferences best, your pick first; pick + reason), plan (items), image (path, e.g. a screenshot or QR code), verification (path + instructions), text (markdown). Cards with buttons let the owner act with one click.",
		parameters: Type.Object({
			kind: Type.Union([Type.Literal("title"), Type.Literal("play"), Type.Literal("releases"), Type.Literal("plan"), Type.Literal("image"), Type.Literal("verification"), Type.Literal("text"), Type.Literal("progress")]),
			id: Type.Optional(Type.String({ description: "title id for kind=title or play" })),
			season: Type.Optional(Type.Integer({ description: "for kind=play" })),
			episode: Type.Optional(Type.Integer({ description: "for kind=play" })),
			handles: Type.Optional(Type.Array(Type.String(), { description: "release handles for kind=releases" })),
			pick: Type.Optional(Type.String({ description: "the handle you recommend" })),
			reason: Type.Optional(Type.String()),
			items: Type.Optional(Type.Array(Type.Unknown(), { description: "plan items for kind=plan" })),
			path: Type.Optional(Type.String({ description: "image file for kind=image/verification" })),
			text: Type.Optional(Type.String()),
			hash: Type.Optional(Type.String({ description: "download hash for kind=progress" })),
		}),
		async execute(_id: string, p: any) {
			let card: Record<string, unknown> = { kind: p.kind };
			if (p.kind === "title") {
				const t = requireTitle(tc.app, p.id);
				card = { kind: "title", title: t };
			} else if (p.kind === "play") {
				card = { kind: "play", play: await playTarget(tc.app, p.id, { season: p.season, episode: p.episode }) };
			} else if (p.kind === "releases") {
				const releases = (p.handles ?? []).map((h: string) => releaseOfHandle(tc.app, h));
				card = { kind: "releases", releases, pick: p.pick, reason: p.reason };
			} else if (p.kind === "plan") card = { kind: "plan", items: p.items ?? [], reason: p.reason };
			else if (p.kind === "image" || p.kind === "verification") {
				if (typeof p.path !== "string" || !isAllowedArtifactPath(tc.app, p.path)) throw new Error(`No image at ${p.path}`);
				card = { kind: p.kind, image: `/api/files?path=${encodeURIComponent(p.path)}`, path: p.path, text: p.text };
			} else if (p.kind === "progress") card = { kind: "progress", hash: p.hash };
			else card = { kind: "text", text: p.text ?? "" };
			tc.emit({ type: "card", card });
			return textResult("Shown to the owner.", { card });
		},
	});

	tools.push({
		name: "notify",
		label: "notify",
		description: `Post to the owner's Inbox (and their phone if urgent or a decision is needed). Use for things the owner must see or decide when they are not in this conversation.${tc.kind === "job" ? " With wait=true this background job PARKS: end your turn right after; you will be resumed in this conversation with the owner's answer." : ""}`,
		parameters: Type.Object({
			title: Type.String(),
			body: Type.Optional(Type.String()),
			options: Type.Optional(Type.Array(Type.String(), { description: "answer buttons, e.g. ['Approve','Skip']" })),
			image_path: Type.Optional(Type.String({ description: "attach an image (screenshot, QR code)" })),
			urgent: Type.Optional(Type.Boolean({ description: "also send to the owner's phone now" })),
			wait: Type.Optional(Type.Boolean({ description: "background jobs: park until the owner answers" })),
		}),
		async execute(_id: string, p: NotifyRequest) {
			// Field by field: what else the model puts in its arguments (a forged `payload`) stops here.
			const { title, body, options, image_path, urgent, wait } = p;
			const inboxId = await tc.notify({ title, body, options, image_path, urgent, wait, kind: options?.length || wait ? "question" : "notice" });
			if (p.wait && tc.kind === "job" && tc.park) {
				tc.park(inboxId);
				return textResult(`Posted to the Inbox as ${inboxId}. This job is now parked: end your turn now with a one-line summary. You will be resumed here with the owner's answer.`, { inboxId, parked: true });
			}
			return textResult(`Posted to the Inbox as ${inboxId}.`, { inboxId });
		},
	});

	if (tc.ask) {
		const ask = tc.ask;
		tools.push({
			name: "ask",
			label: "ask",
			description:
				"Ask the owner a question in the chat and wait for the answer. kind=choice with options (buttons), confirm (yes/no), text, or secret (a password/API key field: the value goes straight to secrets.yaml under secret_key and is never shown to you). Only for real ties or missing facts.",
			parameters: Type.Object({
				question: Type.String(),
				kind: Type.Optional(Type.Union([Type.Literal("choice"), Type.Literal("confirm"), Type.Literal("text"), Type.Literal("secret")])),
				options: Type.Optional(Type.Array(Type.String())),
				secret_key: Type.Optional(Type.String({ description: "for kind=secret. Use the exact origin-bound key returned by sites.add for trackers." })),
			}),
			async execute(_id: string, p: { question: string; kind?: AskRequest["kind"]; options?: string[]; secret_key?: string }, signal?: AbortSignal) {
				const kind = p.kind ?? (p.options?.length ? "choice" : "text");
				if (kind === "secret" && !p.secret_key) throw new Error("kind=secret needs secret_key");
				const key = p.secret_key && resolvePromptSecret(tc.app.config, p.secret_key);
				if (kind === "secret" && (!key || !askableSecret(tc.app, key))) throw new Error(`"${p.secret_key}" is not a secret you can ask for: use a name from \`reelix secret list\` or one a plugin declares; the web login is never asked for here.`);
				const { value: answer } = await ask({ id: newId("q_"), question: p.question, kind, options: kind === "confirm" ? [tr(tc.app, "ask.yes"), tr(tc.app, "ask.no")] : p.options, secret_key: p.secret_key }, signal);
				if (kind === "secret") return textResult(answer ? `The owner provided ${p.secret_key}; it is stored in secrets.yaml.` : `The owner did not provide ${p.secret_key}.`, { secret_key: p.secret_key, provided: !!answer });
				return textResult(`Owner answered: ${answer}`, { answer });
			},
		});
	}

	return tools;
}

/** The field every tool gains while the assistant describes its steps: the model's own line for the step. */
export const STEP_NOTE = "doing";
const NOTE_SCHEMA = Type.String({
	description:
		"One short line for the owner, in their language, saying what this step does for them, e.g. \"Looking up the 2002 Spider-Man film\". No tool names, IDs or full paths. The owner sees it while you work.",
});

/** The arguments a tool runs with: without the model's line for the owner. */
export function withoutStepNote<T>(args: T): T {
	if (!args || typeof args !== "object" || !(STEP_NOTE in args)) return args;
	const { [STEP_NOTE]: _note, ...rest } = args as Record<string, unknown>;
	return rest as T;
}

/**
 * A tool the model also describes: its parameters gain `doing`, which the tool itself never receives
 * (docs/2026-11-17-reelix-design.md §7, "Steps in an answer"). A tool that already has such a field is left alone.
 */
export function withStepNote<T extends { parameters: unknown; execute: (...args: any[]) => unknown; prepareArguments?: (args: unknown) => unknown }>(tool: T): T {
	const p = tool.parameters as { type?: unknown; properties?: Record<string, unknown> } | undefined;
	if (p?.type !== "object" || !p.properties || STEP_NOTE in p.properties) return tool;
	const prepare = tool.prepareArguments;
	return {
		...tool,
		parameters: { ...p, properties: { [STEP_NOTE]: NOTE_SCHEMA, ...p.properties } },
		...(prepare ? { prepareArguments: (args: unknown) => ({ ...(prepare(withoutStepNote(args)) as object), ...(typeof (args as any)?.[STEP_NOTE] === "string" ? { [STEP_NOTE]: (args as any)[STEP_NOTE] } : {}) }) } : {}),
		execute: (id: string, params: unknown, ...rest: unknown[]) => tool.execute(id, withoutStepNote(params), ...rest),
	};
}

/** Reelix's phrase for `steps.<id>` in the owner's language, if it has one. */
function phrase(app: Reelix, id: string, vars?: Record<string, unknown>): string | undefined {
	const key = `steps.${id}`;
	const text = tr(app, key, vars);
	return text === key ? undefined : text;
}

/** What a call names, for its phrase: the title by its name, a file by its last part. */
function named(app: Reelix, args: any): string {
	const id = [args?.title_id, args?.id].find((v) => typeof v === "string" && /^(movie|tv|local):/.test(v));
	const title = id ? getTitle(app, id) : undefined;
	return title?.name ?? (typeof args?.query === "string" ? args.query : id ?? "");
}

/** Reelix's own line for a tool call: what ran, in the owner's language. */
function ranLine(app: Reelix, name: string, args: any): string {
	const first = (v: unknown) => typeof v === "string" ? v.split("\n", 1)[0]!.slice(0, 160) : "";
	switch (name) {
		case "bash":
			return phrase(app, "shell", { command: first(args?.command) })!;
		case "read":
		case "write":
		case "edit":
			return phrase(app, name, { path: first(args?.path) })!;
		case "ls":
			return phrase(app, "ls", { path: first(args?.path ?? ".") })!;
		case "find":
		case "grep":
			return phrase(app, name, { pattern: first(args?.pattern ?? args?.path) })!;
		case "ask":
			return phrase(app, "ask")!;
		case "notify":
			return phrase(app, "notify", { title: first(args?.title) })!;
		case "show":
			return (typeof args?.kind === "string" && phrase(app, `show_${args.kind}`)) || phrase(app, "tool", { name })!;
	}
	const command = name === "reelix" ? (typeof args?.command === "string" ? args.command.trim().replace(/\s+/g, ".") : "") : undefined;
	if (command === "help" || command === "") return phrase(app, "reelix_help")!;
	const input = command ? args?.input : args;
	const op = command ? app.operations.get(command) : app.operations.list().find((o) => o.tool === name);
	if (!op) return command ? phrase(app, "operation", { name: command })! : phrase(app, "tool", { name: name.replace(/_/g, " ") })!;
	const id = op.name === "organise" ? (input?.mode === "apply" ? "organise_apply" : "organise_plan") : op.name.replace(/\./g, "_");
	const title = named(app, input);
	const season = op.name === "release.search" && typeof input?.season === "number" ? ` S${input.season}` : "";
	const file = typeof input?.path === "string" ? input.path.split("/").pop() ?? "" : "";
	// A phrase that names something says nothing without it.
	const marked = phrase(app, id, { name: "\u0000", file: "\u0001" });
	if (!marked || (marked.includes("\u0000") && !title) || (marked.includes("\u0001") && !file)) return phrase(app, "operation", { name: op.name })!;
	return phrase(app, id, { name: title + season, file })!;
}

/**
 * A tool call as the chat shows it (docs/2026-11-17-reelix-design.md §7, "Steps in an answer"): `label` is the model's
 * own line when it wrote one, else Reelix's; `ran` is Reelix's line when the label is the model's.
 */
export function describeToolCall(app: Reelix, name: string, args: any, allowNote = true): { label: string; ran?: string } {
	let ran: string;
	try {
		ran = ranLine(app, name, args);
	} catch {
		ran = phrase(app, "tool", { name }) ?? name;
	}
	ran = app.redact(ran);
	const note = allowNote && typeof args?.[STEP_NOTE] === "string" ? app.redact(args[STEP_NOTE].replace(/\s+/g, " ").trim()).slice(0, 160) : "";
	return note ? { label: note, ran } : { label: ran };
}
