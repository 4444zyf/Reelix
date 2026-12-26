import { resolvePromptSecret } from "@reelix/core/tracker-settings.ts";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { APPROVE_OPTIONS, type ApprovalRequest, type InboxItem, type LibraryRemovalInput, type Reelix, ReelixError, type StandingMatches, type StandingRule, activeHidden, addInbox, approvalRequest, askableSecret, configChange, createApproval, effectLabel, errorMessage, getCollectionCardSnapshot, getHandle, getPath, getTitle, hasApproval, humanBytes, hiddenApprovalInput, libraryRemovalApproval, newId, planNeedsApproval, destructiveApproval, playTarget, pluginCard, prepareInput, releaseOfHandle, requireTitle, runOperation, sameData, tr, typedToolsOff } from "@reelix/core";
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
	if (tc.kind !== "job" && tc.ask && tc.mayApprove()) {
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
		if (opName === "library.remove") {
			if (tc.actor.startsWith("mcp:")) throw new ReelixError("not_allowed", "library.remove is not available to other agents.");
			if (tc.actor.startsWith("agent:") || tc.actor.startsWith("job:")) {
				const request = prepareInput(tc.app.operations.get(opName)!, params) as LibraryRemovalInput;
				const preview = libraryRemovalApproval(tc.app, request);
				if (!hasApproval(tc.app, opName, preview.input, tc.actor, preview.target)) {
					const titleKey = request.cull ? "libraryRemove.cullTitle" : "libraryRemove.title";
					const title = tc.app.redact(tr(tc.app, titleKey, { name: preview.title.replace(/\s+/g, " ").slice(0, 150), id: request.title_id }));
					const scope = request.season === undefined ? "" : `
${tr(tc.app, "libraryRemove.season", { season: request.season, episodes: preview.input.episodes?.join(", ") ?? tr(tc.app, "libraryRemove.allEpisodes") })}`;
					const details = tr(tc.app, "libraryRemove.selection", { files: preview.fileCount, size: humanBytes(preview.target.target_bytes) });
					const data = request.level === "entry" ? "" : `
${tr(tc.app, "libraryRemove.downloads", { count: preview.downloadCount, size: humanBytes(preview.target.download_bytes) })}`;
					const unknown = preview.sizeUnknown ? `
${tr(tc.app, "libraryRemove.unknownSize")}` : "";
					const body = `${tr(tc.app, `libraryRemove.level.${request.level}`)}
${details}${scope}${data}${unknown}`;
					const refused = await ownerApproves(tc, signal, {
						title, body,
						request: approvalRequest(opName, preview.input, tc.actor, new Date(Date.now() + APPROVAL_MS).toISOString(), preview.target),
						what: `removal of ${request.title_id}`,
						again: "call library_remove with the exact same arguments",
						againLater: "Call library_remove with the exact same arguments after approval.",
					});
					if (refused) return refused;
				}
			}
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
		const message = tc.app.redact(errorMessage(e));
		if (opName === "library.remove" && e instanceof ReelixError) throw new ReelixError(e.code, message);
		throw new Error(message);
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

const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const IN_PLACE_APPLICATORS = new Set(["allOf", "anyOf", "oneOf", "if", "then", "else", "dependentSchemas", "dependencies"]);
const SUBSCHEMAS = new Set([
	"items",
	"prefixItems",
	"additionalItems",
	"unevaluatedItems",
	"contains",
	"additionalProperties",
	"unevaluatedProperties",
	"propertyNames",
	"contentSchema",
	"anyOf",
	"oneOf",
	"allOf",
	"not",
	"if",
	"then",
	"else",
]);
type ResourceOriginKind = "synthetic" | "network-path" | "absolute";
const ROOT_DEFAULT_BASE = "https://json-schema.invalid/root.json";
const PI_SCHEMA_KEYWORDS = [
	"additionalProperties",
	"propertyNames",
	"contains",
	"not",
	"if",
	"then",
	"else",
	"unevaluatedProperties",
	"unevaluatedItems",
	"additionalItems",
	"contentSchema",
	"items",
] as const;
const PI_MAP_KEYWORDS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"] as const;
const PI_ARRAY_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems", "items"] as const;

function documentOfUri(uri: string): string {
	const hash = uri.indexOf("#");
	return hash < 0 ? uri : uri.slice(0, hash);
}

function walkPiOrder(
	value: Record<string, unknown>,
	onChild: (key: string, child: unknown, childContext: SchemaContext) => void,
): void {
	for (const key of PI_SCHEMA_KEYWORDS) {
		if (!Object.hasOwn(value, key)) continue;
		const child = value[key];
		if (!Array.isArray(child)) onChild(key, child, "schema");
	}
	for (const key of PI_MAP_KEYWORDS) {
		if (!Object.hasOwn(value, key)) continue;
		onChild(key, value[key], "map");
	}
	for (const key of PI_ARRAY_KEYWORDS) {
		if (!Object.hasOwn(value, key)) continue;
		const child = value[key];
		if (Array.isArray(child)) onChild(key, child, "schema");
	}
}

function trimUriWhitespace(id: string): string {
	return id.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "").replace(/[\t\n\r]/g, "");
}

function exactQuery(urlWithoutHash: string): string {
	const q = urlWithoutHash.indexOf("?");
	return q < 0 ? "" : urlWithoutHash.slice(q);
}

function isPlainSchemaRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function decodeUriPart(raw: string): string | undefined {
	try {
		return decodeURIComponent(raw);
	} catch {
		return undefined;
	}
}

function parseJsonPointer(pointer: string): string[] | undefined {
	if (!pointer.startsWith("#")) return undefined;
	const path = decodeUriPart(pointer.slice(1));
	if (path === undefined) return undefined;
	if (path === "") return [];
	if (!path.startsWith("/")) return undefined;

	const segments: string[] = [];
	for (const segment of path.slice(1).split("/")) {
		if (/~(?:[^01]|$)/.test(segment)) return undefined;
		segments.push(segment.replaceAll("~1", "/").replaceAll("~0", "~"));
	}
	return segments;
}

function encodePointerSegment(segment: string): string {
	return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function childPointer(parent: string | null, segment: string): string | null {
	return parent === null ? null : `${parent}/${encodePointerSegment(segment)}`;
}

function canonicalJsonPointer(segments: readonly string[]): string {
	return segments.length === 0 ? "#" : `#/${segments.map(encodePointerSegment).join("/")}`;
}

function resolvePointerSegments(root: unknown, segments: readonly string[]): unknown | undefined {
	let value = root;
	for (const key of segments) {
		if (Array.isArray(value)) {
			const index = Number(key);
			if (!/^(0|[1-9]\d*)$/.test(key) || index >= value.length || !Object.hasOwn(value, index)) return undefined;
			value = value[index];
		} else if (isPlainSchemaRecord(value) && Object.hasOwn(value, key)) {
			value = value[key];
		} else {
			return undefined;
		}
	}
	return value;
}

function isDisplacedPointer(segments: readonly string[], displaced: ReadonlySet<string>): boolean {
	let current = "#";
	for (const segment of segments) {
		current = `${current}/${encodePointerSegment(segment)}`;
		if (displaced.has(current)) return true;
	}
	return false;
}

function hasIncompatibleTupleKeywords(value: unknown, context: SchemaContext = "schema"): boolean {
	if (Array.isArray(value)) return value.some((item) => hasIncompatibleTupleKeywords(item, context));
	if (!isPlainSchemaRecord(value)) return false;
	if (context === "schema" && ("prefixItems" in value || "additionalItems" in value || Array.isArray(value.items))) return true;
	for (const [key, child] of Object.entries(value)) {
		let childContext: SchemaContext = "data";
		if (context === "map" || (context === "schema" && SUBSCHEMAS.has(key))) childContext = "schema";
		else if (context === "schema" && SCHEMA_MAPS.has(key)) childContext = "map";
		if (childContext !== "data" && hasIncompatibleTupleKeywords(child, childContext)) return true;
	}
	return false;
}

function hasUriScheme(id: string): boolean {
	return /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimUriWhitespace(id));
}

function isNetworkPath(id: string): boolean {
	return trimUriWhitespace(id).startsWith("//");
}

function childOriginKind(parent: ResourceOriginKind, rawId: string): ResourceOriginKind {
	if (hasUriScheme(rawId)) return "absolute";
	if (isNetworkPath(rawId)) return parent === "absolute" ? "absolute" : "network-path";
	return parent;
}

function resolveResourceId(id: string, parentBaseUri: string): { baseUri?: string; anchor?: string } {
	const trimmed = trimUriWhitespace(id);
	try {
		const url = new URL(trimmed, parentBaseUri);
		const rawAnchor = url.hash.length > 1 ? url.hash.slice(1) : undefined;
		return { baseUri: documentOfUri(url.href), ...(rawAnchor && !rawAnchor.startsWith("/") ? { anchor: rawAnchor } : {}) };
	} catch {
		if (trimmed.startsWith("#")) {
			const raw = trimmed.length > 1 ? trimmed.slice(1) : undefined;
			return { baseUri: documentOfUri(parentBaseUri), ...(raw && !raw.startsWith("/") ? { anchor: raw } : {}) };
		}
		return {};
	}
}

function uriForEmit(targetRes: SchemaResource, fromRes: SchemaResource, registry: SchemaRegistry): string {
	const targetUri =
		targetRes === registry.root
		&& registry.resourcesByUri.get(targetRes.baseUri) !== targetRes
		&& registry.resourcesByUri.get(ROOT_DEFAULT_BASE) === targetRes
			? ROOT_DEFAULT_BASE
			: targetRes.baseUri;
	if (targetRes === fromRes && targetUri === fromRes.baseUri) return "";
	if (targetRes.originKind === "absolute" && targetUri === targetRes.baseUri) return targetUri;
	const toUrl = new URL(targetUri);
	if (targetRes.originKind === "network-path" && targetUri === targetRes.baseUri) {
		const netPath = targetUri.slice(toUrl.protocol.length);
		try {
			if (documentOfUri(new URL(netPath, fromRes.baseUri).href) === targetUri) return netPath;
		} catch {
			// Fall back to targetUri when fromRes.baseUri cannot resolve network-path references (e.g. opaque urn:).
		}
		return targetUri;
	}
	if (fromRes.originKind !== "synthetic") return targetUri;
	const fromUrl = new URL(fromRes.baseUri);
	if (fromUrl.origin !== toUrl.origin) return targetUri;
	const query = exactQuery(targetUri);
	if (fromUrl.pathname === toUrl.pathname && query !== "") return query;
	const fromDirs = fromUrl.pathname.split("/").slice(0, -1);
	const toParts = toUrl.pathname.split("/");
	const toDirs = toParts.slice(0, -1);
	const toFile = toParts.at(-1) ?? "";
	let common = 0;
	while (common < fromDirs.length && common < toDirs.length && fromDirs[common] === toDirs[common]) common++;
	const up = fromDirs.length - common;
	const relPath = [...Array<string>(up).fill(".."), ...toDirs.slice(common), toFile].join("/") || ".";
	const firstSegment = relPath.split("/")[0] ?? "";
	const safePath = firstSegment.includes(":") || relPath.startsWith("/") ? `./${relPath}` : relPath;
	const candidate = `${safePath}${query}`;
	try {
		if (documentOfUri(new URL(candidate, fromRes.baseUri).href) === targetUri) return candidate;
	} catch {
		// Fall back to targetUri if the relative candidate does not resolve back to targetUri.
	}
	return targetUri;
}

function uriForBareEmit(targetRes: SchemaResource, fromRes: SchemaResource, registry: SchemaRegistry): string {
	const uri = uriForEmit(targetRes, fromRes, registry);
	return /[\u0000-\u0020]$/.test(uri) ? `${uri}#` : uri;
}

type SchemaContext = "schema" | "map" | "data";
type SchemaClone = { value: unknown; widened: boolean; hasRef: boolean; lostAnnotations: boolean; anyLostAnnotations: boolean };
type SchemaCloneOptions = { treatRefAsWidened: boolean; treatRefAsLostAnnotations: boolean };
type AnchorEntry = { originalNode: Record<string, unknown>; relativePath: string; keyword: "$anchor" | "$dynamicAnchor" | "$id" };
type DynamicAnchorEntry = { originalNode: Record<string, unknown>; relativePath: string };
type HoistedEntry = { key: string; schema: unknown };
type HoistedResourceEntry = { key: string; resource: SchemaResource; schema: unknown };
type SchemaResource = {
	baseUri: string;
	originKind: ResourceOriginKind;
	originalRoot: Record<string, unknown>;
	normalizedRoot?: Record<string, unknown>;
	hasShadowedDuplicates: boolean;
	anchors: Map<string, AnchorEntry>;
	dynamicAnchors: Map<string, DynamicAnchorEntry>;
	displaced: Set<string>;
	allocatedKeys: Set<string>;
	hoistedPointers: Map<string, HoistedEntry>;
	hoistedAnchors: Map<string, HoistedEntry>;
	hoistedResources: Map<string, HoistedResourceEntry>;
};
type SchemaRegistry = {
	root: SchemaResource;
	allResources: SchemaResource[];
	resourcesByUri: Map<string, SchemaResource>;
	resourceByOriginalNode: WeakMap<object, SchemaResource>;
	indexedBaseOf: WeakMap<object, SchemaResource>;
	originalNodeOf: WeakMap<object, object>;
	hoistedAnchorNodes: WeakSet<object>;
};
type SchemaPassState = {
	mutated: boolean;
	hoistedWidened: boolean;
	hoistedAnyLost: boolean;
	passRoots: Map<SchemaResource, Record<string, unknown>>;
	emittedResourceRoots: Set<SchemaResource>;
};

function originalNode(registry: SchemaRegistry, node: object): object {
	return registry.originalNodeOf.get(node) ?? node;
}

function createResource(baseUri: string, originKind: ResourceOriginKind, originalRoot: Record<string, unknown>): SchemaResource {
	const allocatedKeys = new Set<string>(isPlainSchemaRecord(originalRoot.$defs) ? Object.keys(originalRoot.$defs) : []);
	return {
		baseUri,
		originKind,
		originalRoot,
		hasShadowedDuplicates: false,
		anchors: new Map(),
		dynamicAnchors: new Map(),
		displaced: new Set(),
		allocatedKeys,
		hoistedPointers: new Map(),
		hoistedAnchors: new Map(),
		hoistedResources: new Map(),
	};
}

function allocateDefKey(res: SchemaResource, prefix: string): string {
	let index = 0;
	while (res.allocatedKeys.has(`${prefix}${index}`)) index++;
	const key = `${prefix}${index}`;
	res.allocatedKeys.add(key);
	return key;
}

function indexResources(root: unknown): SchemaRegistry {
	const rootObj = isPlainSchemaRecord(root) ? root : {};
	const rawRootId = typeof rootObj.$id === "string" ? rootObj.$id : undefined;
	const trimmedRootId = rawRootId ? trimUriWhitespace(rawRootId) : undefined;
	const hasExplicitRootId = Boolean(trimmedRootId && !trimmedRootId.startsWith("#"));
	const rootId = rawRootId ? resolveResourceId(rawRootId, ROOT_DEFAULT_BASE) : {};
	const rootOriginKind: ResourceOriginKind = hasExplicitRootId ? childOriginKind("synthetic", trimmedRootId!) : "synthetic";
	const rootResource = createResource(rootId.baseUri ?? ROOT_DEFAULT_BASE, rootOriginKind, rootObj);
	const allResources: SchemaResource[] = [rootResource];
	const resourcesByUri = new Map<string, SchemaResource>([
		[ROOT_DEFAULT_BASE, rootResource],
		[rootResource.baseUri, rootResource],
	]);
	const resourceByOriginalNode = new WeakMap<object, SchemaResource>();
	if (isPlainSchemaRecord(root)) {
		resourceByOriginalNode.set(root, rootResource);
		if (rootId.anchor) rootResource.anchors.set(rootId.anchor, { originalNode: root, relativePath: "#", keyword: "$id" });
	}

	const indexedBaseOf = new WeakMap<object, SchemaResource>();
	const walk = (value: unknown, context: SchemaContext, res: SchemaResource, relPath: string, isRoot: boolean) => {
		if (Array.isArray(value)) {
			value.forEach((item, index) => walk(item, context, res, `${relPath}/${index}`, false));
			return;
		}
		if (!isPlainSchemaRecord(value) || context === "data") return;
		if (context === "schema" && indexedBaseOf.has(value)) return;

		let currentRes = res;
		let currentPath = relPath;
		if (context === "schema" && !isRoot) {
			if (typeof value.$id === "string") {
				const resolved = resolveResourceId(value.$id, res.baseUri);
				if (resolved.baseUri) {
					const existing = resourcesByUri.get(resolved.baseUri);
					if (existing && existing !== rootResource) {
						existing.hasShadowedDuplicates = true;
						existing.originalRoot = value;
						existing.originKind = childOriginKind(res.originKind, value.$id);
						const idx = allResources.indexOf(existing);
						if (idx >= 0) allResources.splice(idx, 1);
						allResources.push(existing);
						if (isPlainSchemaRecord(value.$defs)) {
							for (const defKey of Object.keys(value.$defs)) existing.allocatedKeys.add(defKey);
						}
						resourceByOriginalNode.set(value, existing);
						currentRes = existing;
						currentPath = "#";
						if (resolved.anchor) existing.anchors.set(resolved.anchor, { originalNode: value, relativePath: "#", keyword: "$id" });
					} else {
						const childRes = createResource(resolved.baseUri, childOriginKind(res.originKind, value.$id), value);
						if (existing === rootResource && resolved.baseUri === rootResource.baseUri) {
							for (const [k, v] of rootResource.anchors) childRes.anchors.set(k, v);
							for (const [k, v] of rootResource.dynamicAnchors) childRes.dynamicAnchors.set(k, v);
							rootResource.anchors.clear();
							rootResource.dynamicAnchors.clear();
						}
						allResources.push(childRes);
						resourcesByUri.set(childRes.baseUri, childRes);
						resourceByOriginalNode.set(value, childRes);
						currentRes = childRes;
						currentPath = "#";
						if (resolved.anchor) childRes.anchors.set(resolved.anchor, { originalNode: value, relativePath: "#", keyword: "$id" });
					}
				}
			}
		}
		if (context === "schema") {
			indexedBaseOf.set(value, currentRes);
			const anchorOwner = resourcesByUri.get(currentRes.baseUri) ?? currentRes;
			if (typeof value.$anchor === "string" && value.$anchor.length > 0) {
				anchorOwner.anchors.set(value.$anchor, { originalNode: value, relativePath: currentPath, keyword: "$anchor" });
			}
			if (typeof value.$dynamicAnchor === "string" && value.$dynamicAnchor.length > 0) {
				anchorOwner.anchors.set(value.$dynamicAnchor, { originalNode: value, relativePath: currentPath, keyword: "$dynamicAnchor" });
				anchorOwner.dynamicAnchors.set(value.$dynamicAnchor, { originalNode: value, relativePath: currentPath });
			}
		}
		if (context === "schema") {
			walkPiOrder(value, (key, child, childContext) => {
				walk(child, childContext, currentRes, `${currentPath}/${encodePointerSegment(key)}`, false);
			});
		} else {
			for (const [key, child] of Object.entries(value)) {
				walk(child, "schema", currentRes, `${currentPath}/${encodePointerSegment(key)}`, false);
			}
		}
	};

	if (isPlainSchemaRecord(root)) walk(root, "schema", rootResource, "#", true);
	return {
		root: rootResource,
		allResources,
		resourcesByUri,
		resourceByOriginalNode,
		indexedBaseOf,
		originalNodeOf: new WeakMap<object, object>(),
		hoistedAnchorNodes: new WeakSet<object>(),
	};
}

function resolveRefTarget(
	rawRef: string,
	currentRes: SchemaResource,
	registry: SchemaRegistry,
): { targetResource: SchemaResource; rawUriPart: string; fragment: string } | undefined {
	const trimmedRef = trimUriWhitespace(rawRef);
	const hashIdx = trimmedRef.indexOf("#");
	const rawUriPart = hashIdx < 0 ? trimmedRef : trimmedRef.slice(0, hashIdx);
	const fragment = hashIdx < 0 ? "#" : trimmedRef.slice(hashIdx) || "#";
	if (rawUriPart === "") {
		const targetResource = registry.resourcesByUri.get(currentRes.baseUri) ?? currentRes;
		return { targetResource, rawUriPart: "", fragment };
	}
	try {
		const docUri = documentOfUri(new URL(trimmedRef, currentRes.baseUri).href);
		const targetResource = registry.resourcesByUri.get(docUri);
		if (!targetResource) return undefined;
		return { targetResource, rawUriPart, fragment };
	} catch {
		return undefined;
	}
}

function resolvePointerWithOwner(
	startResource: SchemaResource,
	segments: readonly string[],
	registry: SchemaRegistry,
): { target: unknown; ownerResource: SchemaResource; ownerSegments: string[]; logicalResource: SchemaResource; crossedDisplaced: boolean } | undefined {
	let value: unknown = startResource.originalRoot;
	let ownerResource = startResource;
	let logicalResource = startResource;
	let ownerSegments: string[] = [];
	let crossedDisplaced = false;
	for (const key of segments) {
		if (Array.isArray(value)) {
			const index = Number(key);
			if (!/^(0|[1-9]\d*)$/.test(key) || index >= value.length || !Object.hasOwn(value, index)) return undefined;
			value = value[index];
		} else if (isPlainSchemaRecord(value) && Object.hasOwn(value, key)) {
			value = value[key];
		} else {
			return undefined;
		}
		ownerSegments.push(key);
		if (ownerResource.displaced.has(canonicalJsonPointer(ownerSegments))) crossedDisplaced = true;
		if (isPlainSchemaRecord(value)) {
			const nested = registry.resourceByOriginalNode.get(value);
			if (nested) {
				logicalResource = nested;
				if (nested !== ownerResource && nested.originalRoot === value) {
					ownerResource = nested;
					ownerSegments = [];
				}
			}
		}
	}
	return { target: value, ownerResource, ownerSegments, logicalResource, crossedDisplaced };
}

function collectSurvivingAnchors(root: Record<string, unknown>, res: SchemaResource, registry: SchemaRegistry): { anchors: Set<string>; dynamicAnchors: Set<string> } {
	const anchors = new Set<string>();
	const dynamicAnchors = new Set<string>();
	const walk = (value: unknown, context: SchemaContext, isRoot: boolean) => {
		if (Array.isArray(value)) {
			for (const item of value) walk(item, context, false);
			return;
		}
		if (!isPlainSchemaRecord(value) || context === "data") return;
		const orig = originalNode(registry, value);
		if (context === "schema" && typeof value.$id === "string") {
			const resolved = resolveResourceId(value.$id, res.baseUri);
			const childRes = resolved.baseUri ? registry.resourcesByUri.get(resolved.baseUri) : undefined;
			if (!isRoot && resolved.baseUri && childRes && childRes !== res) return;
			if (resolved.anchor) {
				const winner = res.anchors.get(resolved.anchor);
				if (winner && winner.originalNode === orig && winner.keyword === "$id") anchors.add(resolved.anchor);
			}
		}
		if (context === "schema") {
			if (typeof value.$anchor === "string" && value.$anchor.length > 0) {
				const winner = res.anchors.get(value.$anchor);
				if (winner && winner.originalNode === orig && (winner.keyword === "$anchor" || winner.keyword === "$id")) anchors.add(value.$anchor);
			}
			if (typeof value.$dynamicAnchor === "string" && value.$dynamicAnchor.length > 0) {
				const dynWinner = res.dynamicAnchors.get(value.$dynamicAnchor);
				if (dynWinner && dynWinner.originalNode === orig) dynamicAnchors.add(value.$dynamicAnchor);
				const winner = res.anchors.get(value.$dynamicAnchor);
				if (winner && winner.originalNode === orig && winner.keyword === "$dynamicAnchor") anchors.add(value.$dynamicAnchor);
			}
		}
		for (const [key, child] of Object.entries(value)) {
			let childContext: SchemaContext = "data";
			if (context === "map" || (context === "schema" && SUBSCHEMAS.has(key))) childContext = "schema";
			else if (context === "schema" && SCHEMA_MAPS.has(key)) childContext = "map";
			if (childContext !== "data") walk(child, childContext, false);
		}
	};
	walk(root, "schema", true);
	return { anchors, dynamicAnchors };
}

function collectSurvivingPassRoots(
	rootNode: Record<string, unknown>,
	startRes: SchemaResource,
	registry: SchemaRegistry,
	passRoots: Map<SchemaResource, Record<string, unknown>>,
): void {
	const walk = (value: unknown, context: SchemaContext, currentRes: SchemaResource, isStart: boolean) => {
		if (Array.isArray(value)) {
			for (const item of value) walk(item, context, currentRes, false);
			return;
		}
		if (!isPlainSchemaRecord(value) || context === "data") return;
		let activeRes = currentRes;
		if (context === "schema") {
			if (isStart) {
				passRoots.set(startRes, value);
			} else if (typeof value.$id === "string") {
				const resolved = resolveResourceId(value.$id, currentRes.baseUri);
				const childRes = resolved.baseUri ? registry.resourcesByUri.get(resolved.baseUri) : undefined;
				if (childRes && childRes !== currentRes) {
					activeRes = childRes;
					if (childRes !== registry.root && (!childRes.hasShadowedDuplicates || originalNode(registry, value) === childRes.originalRoot)) {
						passRoots.set(childRes, value);
					}
				} else if (childRes === currentRes && childRes !== registry.root && childRes.hasShadowedDuplicates && originalNode(registry, value) === childRes.originalRoot) {
					passRoots.set(childRes, value);
				}
			}
		}
		if (context === "schema") {
			walkPiOrder(value, (_key, child, childContext) => walk(child, childContext, activeRes, false));
		} else {
			for (const child of Object.values(value)) walk(child, "schema", activeRes, false);
		}
	};
	walk(rootNode, "schema", startRes, true);
}

function totalDisplaced(registry: SchemaRegistry): number {
	let count = 0;
	for (const res of registry.allResources) count += res.displaced.size;
	return count;
}

function addAnyOf(node: Record<string, unknown>, alternatives: unknown): void {
	if (node.anyOf === undefined) node.anyOf = alternatives;
	else node.allOf = [...(Array.isArray(node.allOf) ? node.allOf : []), { anyOf: alternatives }];
}

function stripUnevaluated(
	node: Record<string, unknown>,
	resource: SchemaResource,
	path: string | null,
	state: SchemaPassState,
): boolean {
	let stripped = false;
	for (const key of ["unevaluatedProperties", "unevaluatedItems"] as const) {
		if (key in node) {
			delete node[key];
			const pointer = childPointer(path, key);
			if (pointer !== null) resource.displaced.add(pointer);
			stripped = true;
		}
	}
	if (stripped) {
		state.mutated = true;
	}
	return stripped;
}

function ensureHoistedPointer(
	targetResource: SchemaResource,
	canonicalPointer: string,
	originalTarget: unknown,
	options: SchemaCloneOptions,
	state: SchemaPassState,
	registry: SchemaRegistry,
	logicalResource: SchemaResource = targetResource,
): HoistedEntry {
	const existing = targetResource.hoistedPointers.get(canonicalPointer);
	if (existing) return existing;
	const key = allocateDefKey(targetResource, "__reelix_ref_");
	// Register before recursing so DAG diamonds and cycles reuse this definition in O(1).
	const entry: HoistedEntry = { key, schema: {} };
	targetResource.hoistedPointers.set(canonicalPointer, entry);
	const cloned = cloneSchemaNode(originalTarget, "schema", options, state, registry, logicalResource, true, null, true, targetResource, true);
	entry.schema = cloned.value;
	state.hoistedWidened ||= cloned.widened;
	state.hoistedAnyLost ||= cloned.anyLostAnnotations;
	return entry;
}

function cloneSchemaNode(
	value: unknown,
	context: SchemaContext,
	options: SchemaCloneOptions,
	state: SchemaPassState,
	registry: SchemaRegistry,
	resource: SchemaResource,
	repair: boolean,
	path: string | null,
	stripAnchors: boolean,
	emitResource: SchemaResource = resource,
	skipOwnId: boolean = false,
): SchemaClone {
	if (Array.isArray(value)) {
		const items = value.map((item, index) =>
			cloneSchemaNode(item, context, options, state, registry, resource, repair, childPointer(path, String(index)), stripAnchors, emitResource, false));
		return {
			value: items.map((item) => item.value),
			widened: items.some((item) => item.widened),
			hasRef: items.some((item) => item.hasRef),
			lostAnnotations: items.some((item) => item.lostAnnotations),
			anyLostAnnotations: items.some((item) => item.anyLostAnnotations),
		};
	}
	if (!isPlainSchemaRecord(value)) return { value, widened: false, hasRef: false, lostAnnotations: false, anyLostAnnotations: false };

	let activeRes = resource;
	let emitRes = emitResource;
	let localPath = path;
	let stripShadowedNode = false;
	let rebasedId: string | undefined;
	const origValue = originalNode(registry, value);
	const isHoistedAnchor = registry.hoistedAnchorNodes.has(value);
	const indexedRes = context === "schema" && !isHoistedAnchor && !registry.originalNodeOf.has(value)
		? registry.indexedBaseOf.get(value)
		: undefined;
	const ownResource = context === "schema" && !skipOwnId && !isHoistedAnchor
		? registry.resourceByOriginalNode.get(origValue)
		: undefined;
	const isWinningOwnResource = Boolean(
		ownResource
		&& origValue === ownResource.originalRoot
		&& (registry.resourcesByUri.get(ownResource.baseUri) === ownResource
			|| (ownResource === registry.root && registry.resourcesByUri.get(ROOT_DEFAULT_BASE) === ownResource)),
	);
	if (context === "schema" && localPath === "#" && isWinningOwnResource && ownResource) {
		state.emittedResourceRoots.add(ownResource);
	}
	const hasMatchingOwnId = typeof value.$id === "string" && !skipOwnId && indexedRes !== undefined
		&& resolveResourceId(value.$id, resource.baseUri).baseUri === indexedRes.baseUri;
	if (context === "schema" && localPath !== "#" && isWinningOwnResource && ownResource) {
		const mustRef = stripAnchors
			? ownResource !== resource
			: state.emittedResourceRoots.has(ownResource) || (indexedRes !== undefined && indexedRes !== resource && !hasMatchingOwnId);
		if (mustRef) {
			if (!stripAnchors) {
				if (localPath !== null) emitRes.displaced.add(localPath);
				state.mutated = true;
			}
			return {
				value: { $ref: uriForBareEmit(ownResource, emitRes, registry) || "#" },
				widened: false,
				hasRef: true,
				lostAnnotations: false,
				anyLostAnnotations: false,
			};
		}
	}
	if (indexedRes && indexedRes !== resource && !hasMatchingOwnId) {
		activeRes = indexedRes;
	} else if (context === "schema" && localPath !== "#" && !skipOwnId && typeof value.$id === "string") {
		const resolvedId = resolveResourceId(value.$id, resource.baseUri);
		const nodeResource = resolvedId.baseUri ? registry.resourcesByUri.get(resolvedId.baseUri) : undefined;
		if (nodeResource) {
			const isWinning = !nodeResource.hasShadowedDuplicates || origValue === nodeResource.originalRoot;
			if (stripAnchors) {
				if (nodeResource !== resource && isWinning) {
					return { value: { $ref: uriForBareEmit(nodeResource, emitRes, registry) }, widened: false, hasRef: true, lostAnnotations: false, anyLostAnnotations: false };
				}
				activeRes = nodeResource;
			} else if (nodeResource !== registry.root && nodeResource.hasShadowedDuplicates && !isWinning) {
				// Shadowed non-winning node: omit its $id/$anchor/$dynamicAnchor so it never overwrites the true winner in Pi,
				// while keeping activeRes = nodeResource and emitRes = enclosing resource to re-base inner refs/child $ids.
				activeRes = nodeResource;
				stripShadowedNode = true;
			} else if (nodeResource !== resource || (nodeResource !== registry.root && nodeResource.hasShadowedDuplicates && isWinning)) {
				if (emitRes !== resource) {
					const trimmedId = trimUriWhitespace(value.$id);
					const hashIdx = trimmedId.indexOf("#");
					const rawAnchor = hashIdx >= 0 && hashIdx < trimmedId.length - 1 ? trimmedId.slice(hashIdx + 1) : undefined;
					const rawFrag = rawAnchor && !rawAnchor.startsWith("/") ? trimmedId.slice(hashIdx) : "";
					const emitted = uriForEmit(nodeResource, emitRes, registry);
					rebasedId = `${emitted}${rawFrag || (/[\u0000-\u0020]$/.test(emitted) ? "#" : "")}`;
				}
				activeRes = nodeResource;
				emitRes = nodeResource;
				localPath = path === null ? null : "#";
				if (isWinning) state.emittedResourceRoots.add(nodeResource);
			}
		}
	}

	const entries = Object.entries(value);
	const ref = context === "schema" && typeof value.$ref === "string" ? value.$ref : undefined;
	const dynamicRef = context === "schema" && typeof value.$dynamicRef === "string" ? value.$dynamicRef : undefined;
	let hasRef = ref !== undefined || dynamicRef !== undefined;
	let widened = false;
	const widenedChildren = new Set<string>();
	const subWidened = (res: SchemaClone) => res.widened || (options.treatRefAsWidened && res.hasRef);
	const markDisplaced = (key: string) => {
		const pointer = childPointer(localPath, key);
		if (pointer !== null) emitRes.displaced.add(pointer);
	};
	let inPlaceLost = hasRef && options.treatRefAsLostAnnotations;
	let anyLost = false;
	let mapLost = false;
	const stripScopeIds = stripAnchors || stripShadowedNode || emitRes !== activeRes;
	const anchorOwner = registry.resourcesByUri.get(activeRes.baseUri) ?? activeRes;
	const nodeEntries: [string, unknown][] = [];
	for (const [key, child] of entries) {
		if (stripScopeIds && context === "schema") {
			if (key === "$anchor" || key === "$dynamicAnchor" || (key === "$id" && typeof child === "string")) {
				if (!stripAnchors) state.mutated = true;
				continue;
			}
		}
		if (!stripScopeIds && context === "schema") {
			if (key === "$anchor" && typeof child === "string" && child.length > 0) {
				const staticWinner = anchorOwner.anchors.get(child);
				const dynWinner = anchorOwner.dynamicAnchors.get(child);
				const hasSplitConflict = Boolean(dynWinner && staticWinner && dynWinner.originalNode !== staticWinner.originalNode);
				if (!isHoistedAnchor && staticWinner && (hasSplitConflict || staticWinner.originalNode !== origValue || (staticWinner.keyword !== "$anchor" && staticWinner.keyword !== "$id"))) {
					state.mutated = true;
					continue;
				}
			}
			if (key === "$dynamicAnchor" && typeof child === "string" && child.length > 0) {
				const staticWinner = anchorOwner.anchors.get(child);
				const dynWinner = anchorOwner.dynamicAnchors.get(child);
				const hasSplitConflict = Boolean(dynWinner && staticWinner && dynWinner.originalNode !== staticWinner.originalNode);
				if (!isHoistedAnchor && dynWinner && (hasSplitConflict || dynWinner.originalNode !== origValue)) {
					state.mutated = true;
					continue;
				}
			}
		}
		if (key === "$id" && rebasedId !== undefined) {
			if (rebasedId !== child) state.mutated = true;
			nodeEntries.push([key, rebasedId]);
			continue;
		}
		let childContext: SchemaContext = "data";
		if (context === "map" || (context === "schema" && SUBSCHEMAS.has(key))) childContext = "schema";
		else if (context === "schema" && SCHEMA_MAPS.has(key)) childContext = "map";
		const result = cloneSchemaNode(child, childContext, options, state, registry, activeRes, repair, childPointer(localPath, key), stripAnchors, emitRes, false);
		hasRef ||= result.hasRef;
		widened ||= result.widened;
		anyLost ||= result.anyLostAnnotations;
		if (context === "map") mapLost ||= result.lostAnnotations || (options.treatRefAsLostAnnotations && result.hasRef);
		else if (context === "schema" && IN_PLACE_APPLICATORS.has(key)) {
			inPlaceLost ||= result.lostAnnotations || (options.treatRefAsLostAnnotations && result.hasRef);
		}
		if (subWidened(result)) widenedChildren.add(key);
		nodeEntries.push([key, result.value]);
	}
	const node = Object.fromEntries(nodeEntries);
	registry.originalNodeOf.set(node, origValue);
	if (isHoistedAnchor) registry.hoistedAnchorNodes.add(node);
	if (context !== "schema") {
		return { value: node, widened, hasRef, lostAnnotations: context === "map" ? mapLost : false, anyLostAnnotations: anyLost };
	}

	const needRebase = emitRes !== activeRes;
	if (repair || needRebase) {
		for (const refKey of ["$ref", "$dynamicRef"] as const) {
			const rawRef = typeof node[refKey] === "string" ? (node[refKey] as string) : undefined;
			if (rawRef === undefined) continue;
			const resolved = resolveRefTarget(rawRef, activeRes, registry);
			if (!resolved) continue;
			const { targetResource, rawUriPart, fragment } = resolved;
			const segments = parseJsonPointer(fragment);
			if (repair && segments && segments.length > 0) {
				const resolvedTarget = resolvePointerWithOwner(targetResource, segments, registry);
				if (resolvedTarget) {
					const normalizedTarget = targetResource.normalizedRoot ? resolvePointerSegments(targetResource.normalizedRoot, segments) : undefined;
					if (resolvedTarget.crossedDisplaced || normalizedTarget === undefined || hasIncompatibleTupleKeywords(normalizedTarget)) {
						if (resolvedTarget.ownerSegments.length === 0) {
							node[refKey] = uriForBareEmit(resolvedTarget.ownerResource, emitRes, registry) || "#";
						} else {
							const hoisted = ensureHoistedPointer(
								resolvedTarget.ownerResource,
								canonicalJsonPointer(resolvedTarget.ownerSegments),
								resolvedTarget.target,
								options,
								state,
								registry,
								resolvedTarget.logicalResource,
							);
							const prefix = !needRebase && resolvedTarget.ownerResource === targetResource
								? rawUriPart
								: uriForEmit(resolvedTarget.ownerResource, emitRes, registry);
							node[refKey] = prefix === "" ? `#/$defs/${hoisted.key}` : `${prefix}#/$defs/${hoisted.key}`;
						}
						state.mutated = true;
						continue;
					}
				}
			}
			if (needRebase) {
				const rebased = fragment === "#"
					? (uriForBareEmit(targetResource, emitRes, registry) || "#")
					: `${uriForEmit(targetResource, emitRes, registry)}${fragment}`;
				if (rebased !== rawRef) {
					node[refKey] = rebased;
					state.mutated = true;
				}
			}
		}
	}

	const prefixItems = Array.isArray(node.prefixItems) ? node.prefixItems : undefined;
	const tuple = prefixItems ?? (Array.isArray(node.items) ? node.items : undefined);
	if (tuple) {
		const tail = prefixItems ? node.items : node.additionalItems;
		const closed = tail === false;
		const openAny = tail === undefined || tail === true;
		const candidates = closed ? tuple : openAny ? [] : [...tuple, tail];
		const unique: unknown[] = [];
		for (const item of candidates) if (!unique.some((other) => sameData(item, other))) unique.push(item);
		const selfWidened = openAny ? (tuple.length > 0 || tail === undefined) : unique.length > 1;
		widened ||= selfWidened;

		let normalizedItems: unknown;
		let closedMaxItems: number | undefined;
		if (openAny) {
			normalizedItems = {};
		} else if (unique.length === 0) {
			normalizedItems = {};
			closedMaxItems = 0;
		} else {
			normalizedItems = unique.length === 1 ? unique[0] : { anyOf: unique };
			if (closed) {
				closedMaxItems = typeof node.maxItems === "number" ? Math.min(node.maxItems, tuple.length) : tuple.length;
			}
		}

		delete node.prefixItems;
		delete node.additionalItems;
		if (node.type === undefined) {
			// Leave untyped tuple schemas without top-level `items` so pi-schema does not wrap scalars into arrays.
			delete node.items;
			const arrayBranch: Record<string, unknown> = {
				type: "array",
				items: normalizedItems,
				...(closedMaxItems !== undefined ? { maxItems: closedMaxItems } : {}),
			};
			addAnyOf(node, [arrayBranch, { not: { type: "array" } }]);
		} else {
			node.items = normalizedItems;
			if (closedMaxItems !== undefined) node.maxItems = closedMaxItems;
		}
		markDisplaced("items");
		markDisplaced("prefixItems");
		markDisplaced("additionalItems");
		state.mutated = true;
	} else if ("additionalItems" in node) {
		delete node.additionalItems;
		markDisplaced("additionalItems");
		state.mutated = true;
	}
	if (!tuple && node.type === undefined && "items" in node) {
		// Leave untyped `items` schemas without top-level `items` so pi-schema's second-pass coercer
		// does not wrap valid non-array values (e.g. from Draft-07 additionalItems) into 1-element arrays.
		const itemSchema = node.items;
		delete node.items;
		addAnyOf(node, [{ type: "array", items: itemSchema }, { not: { type: "array" } }]);
		markDisplaced("items");
		state.mutated = true;
	}

	const relaxNot = widenedChildren.has("not");
	const relaxOneOf = widenedChildren.has("oneOf");
	const relaxIf = widenedChildren.has("if");
	if (relaxNot) {
		delete node.not;
		markDisplaced("not");
	}
	if (relaxOneOf) {
		addAnyOf(node, node.oneOf);
		delete node.oneOf;
		markDisplaced("oneOf");
	}
	if (relaxIf) {
		if ("then" in node && "else" in node) addAnyOf(node, [node.then, node.else]);
		delete node.if;
		delete node.then;
		delete node.else;
		markDisplaced("if");
		markDisplaced("then");
		markDisplaced("else");
		inPlaceLost = true;
	}
	const relaxMaxContains = "contains" in node && "maxContains" in node && widenedChildren.has("contains");
	if (relaxMaxContains) {
		delete node.maxContains;
		markDisplaced("maxContains");
	}
	if (relaxNot || relaxOneOf || relaxIf || relaxMaxContains) {
		widened = true;
		state.mutated = true;
	}
	if (inPlaceLost && stripUnevaluated(node, emitRes, localPath, state)) widened = true;
	return { value: node, widened, hasRef, lostAnnotations: inPlaceLost, anyLostAnnotations: anyLost || inPlaceLost };
}

function finalizeRepairPass(
	registry: SchemaRegistry,
	options: SchemaCloneOptions,
	state: SchemaPassState,
): void {
	state.emittedResourceRoots = new Set(state.passRoots.keys());
	for (const res of registry.allResources) {
		if (res === registry.root || registry.resourcesByUri.get(res.baseUri) !== res || state.passRoots.has(res)) continue;
		const host = registry.root;
		const existing = host.hoistedResources.get(res.baseUri);
		const key = existing ? existing.key : allocateDefKey(host, "__reelix_res_");
		const cloned = cloneSchemaNode(res.originalRoot, "schema", options, state, registry, res, true, "#", false);
		if (isPlainSchemaRecord(cloned.value)) {
			const trimmedOrigId = typeof res.originalRoot.$id === "string" ? trimUriWhitespace(res.originalRoot.$id) : "";
			const hashIdx = trimmedOrigId.indexOf("#");
			const rawAnchor = hashIdx >= 0 && hashIdx < trimmedOrigId.length - 1 ? trimmedOrigId.slice(hashIdx + 1) : undefined;
			const rawRootFragment = rawAnchor && !rawAnchor.startsWith("/") ? trimmedOrigId.slice(hashIdx) : "";
			const emitted = uriForEmit(res, host, registry);
			const fragmentSuffix = rawRootFragment || (/[\u0000-\u0020]$/.test(emitted) ? "#" : "");
			cloned.value.$id = `${emitted}${fragmentSuffix}`;
			collectSurvivingPassRoots(cloned.value, res, registry, state.passRoots);
		}
		if (existing) existing.schema = cloned.value;
		else host.hoistedResources.set(res.baseUri, { key, resource: res, schema: cloned.value });
		state.hoistedWidened ||= cloned.widened;
		state.hoistedAnyLost ||= cloned.anyLostAnnotations;
		state.mutated = true;
	}

	for (const res of registry.allResources) {
		const normRoot = state.passRoots.get(res);
		if (!normRoot) continue;
		const isSelfResource =
			registry.resourcesByUri.get(res.baseUri) === res
			|| (res === registry.root && registry.resourcesByUri.get(ROOT_DEFAULT_BASE) === res);
		const selfRef = isSelfResource ? (uriForBareEmit(res, res, registry) || "#") : undefined;
		const surviving = collectSurvivingAnchors(normRoot, res, registry);
		for (const [name, info] of res.dynamicAnchors) {
			if (surviving.dynamicAnchors.has(name) || res.hoistedAnchors.has(`dynamicAnchor:${name}`)) continue;
			const key = allocateDefKey(res, "__reelix_anchor_");
			let anchored: Record<string, unknown>;
			if (selfRef !== undefined && info.originalNode === res.originalRoot) {
				anchored = { $ref: selfRef, $dynamicAnchor: name };
			} else {
				const cloned = cloneSchemaNode(info.originalNode, "schema", options, state, registry, res, true, null, true, res, true);
				anchored = isPlainSchemaRecord(cloned.value)
					? { ...cloned.value, $dynamicAnchor: name }
					: { allOf: [cloned.value], $dynamicAnchor: name };
				state.hoistedWidened ||= cloned.widened;
				state.hoistedAnyLost ||= cloned.anyLostAnnotations;
			}
			registry.originalNodeOf.set(anchored, info.originalNode);
			registry.hoistedAnchorNodes.add(anchored);
			res.hoistedAnchors.set(`dynamicAnchor:${name}`, { key, schema: anchored });
			const staticWinner = res.anchors.get(name);
			if (staticWinner && staticWinner.originalNode === info.originalNode && staticWinner.keyword === "$dynamicAnchor") {
				surviving.anchors.add(name);
			} else if (staticWinner) {
				surviving.anchors.delete(name);
			}
			state.mutated = true;
		}
		for (const [name, info] of res.anchors) {
			if (surviving.anchors.has(name) || res.hoistedAnchors.has(`anchor:${name}`)) continue;
			const key = allocateDefKey(res, "__reelix_anchor_");
			const anchorKey = info.keyword === "$dynamicAnchor" ? "$dynamicAnchor" : "$anchor";
			let anchored: Record<string, unknown>;
			if (selfRef !== undefined && info.originalNode === res.originalRoot) {
				anchored = { $ref: selfRef, [anchorKey]: name };
			} else {
				const cloned = cloneSchemaNode(info.originalNode, "schema", options, state, registry, res, true, null, true, res, true);
				anchored = isPlainSchemaRecord(cloned.value)
					? { ...cloned.value, [anchorKey]: name }
					: { allOf: [cloned.value], [anchorKey]: name };
				state.hoistedWidened ||= cloned.widened;
				state.hoistedAnyLost ||= cloned.anyLostAnnotations;
			}
			registry.originalNodeOf.set(anchored, info.originalNode);
			registry.hoistedAnchorNodes.add(anchored);
			res.hoistedAnchors.set(`anchor:${name}`, { key, schema: anchored });
			state.mutated = true;
		}
	}

	for (const res of registry.allResources) {
		const normRoot = state.passRoots.get(res);
		if (!normRoot) continue;
		const existingDefs = isPlainSchemaRecord(normRoot.$defs) ? normRoot.$defs : undefined;
		let defs: Record<string, unknown> | undefined;
		const ensureDefs = () => {
			if (!defs) defs = existingDefs ? { ...existingDefs } : {};
			return defs;
		};
		for (const entry of res.hoistedPointers.values()) {
			if (!existingDefs || !Object.hasOwn(existingDefs, entry.key)) {
				ensureDefs()[entry.key] = entry.schema;
				state.mutated = true;
			}
		}
		for (const entry of res.hoistedAnchors.values()) {
			if (!existingDefs || !Object.hasOwn(existingDefs, entry.key)) {
				ensureDefs()[entry.key] = entry.schema;
				state.mutated = true;
			}
		}
		for (const entry of res.hoistedResources.values()) {
			if (!existingDefs || !Object.hasOwn(existingDefs, entry.key)) {
				ensureDefs()[entry.key] = entry.schema;
				state.mutated = true;
			}
		}
		if (defs) normRoot.$defs = defs;
	}

	for (const res of registry.allResources) {
		const normRoot = state.passRoots.get(res);
		if (!normRoot || !isPlainSchemaRecord(normRoot.$defs)) continue;
		const defs = normRoot.$defs;
		const finished = new Set<string>();
		const breakCyclesFrom = (currentKey: string, seen: ReadonlySet<string>) => {
			if (finished.has(currentKey)) return;
			const defNode = defs[currentKey];
			if (!isPlainSchemaRecord(defNode)) return;
			for (const refKey of ["$ref", "$dynamicRef"] as const) {
				const rawRef = typeof defNode[refKey] === "string" ? (defNode[refKey] as string) : undefined;
				if (rawRef === undefined) continue;
				const resolved = resolveRefTarget(rawRef, res, registry);
				if (!resolved || resolved.targetResource !== res) continue;
				const segments = parseJsonPointer(resolved.fragment);
				if (!segments || segments.length !== 2 || segments[0] !== "$defs") continue;
				const nextKey = segments[1]!;
				if (seen.has(nextKey)) {
					delete defNode[refKey];
					stripUnevaluated(defNode, res, null, state);
					state.hoistedWidened = true;
					state.hoistedAnyLost = true;
					state.mutated = true;
				} else if (!finished.has(nextKey)) {
					breakCyclesFrom(nextKey, new Set([...seen, nextKey]));
				}
			}
			finished.add(currentKey);
		};
		for (const entry of res.hoistedPointers.values()) {
			breakCyclesFrom(entry.key, new Set([entry.key]));
		}
		res.normalizedRoot = normRoot;
	}
	for (const res of registry.allResources) res.normalizedRoot = state.passRoots.get(res);
}

function normalizeToolSchema(schema: unknown): unknown {
	if (!hasIncompatibleTupleKeywords(schema)) return schema;
	const options: SchemaCloneOptions = {
		treatRefAsWidened: false,
		treatRefAsLostAnnotations: false,
	};
	const registry = indexResources(schema);
	const runPass = (input: unknown, repair: boolean) => {
		const state: SchemaPassState = { mutated: false, hoistedWidened: false, hoistedAnyLost: false, passRoots: new Map(), emittedResourceRoots: new Set() };
		const result = cloneSchemaNode(input, "schema", options, state, registry, registry.root, repair, "#", false);
		if (isPlainSchemaRecord(result.value)) {
			collectSurvivingPassRoots(result.value, registry.root, registry, state.passRoots);
		}
		if (repair) finalizeRepairPass(registry, options, state);
		else for (const res of registry.allResources) res.normalizedRoot = state.passRoots.get(res);
		return { result, state };
	};

	let current = runPass(schema, false);
	options.treatRefAsWidened = current.result.widened && current.result.hasRef;
	options.treatRefAsLostAnnotations = current.result.anyLostAnnotations && current.result.hasRef;
	if (options.treatRefAsWidened || options.treatRefAsLostAnnotations) {
		current = runPass(schema, false);
		options.treatRefAsWidened ||= current.result.widened && current.result.hasRef;
		options.treatRefAsLostAnnotations ||= current.result.anyLostAnnotations && current.result.hasRef;
	}
	let value = current.result.value;
	if (current.result.hasRef) {
		// Relaxing, hoisting, or preserving displaced resources/anchors can affect references, so run until fixed point.
		while (true) {
			const prevTreatRef = options.treatRefAsWidened;
			const prevTreatLost = options.treatRefAsLostAnnotations;
			const prevDisplaced = totalDisplaced(registry);
			const pass = runPass(value, true);
			value = pass.result.value;
			options.treatRefAsWidened ||= pass.result.widened || pass.state.hoistedWidened;
			options.treatRefAsLostAnnotations ||= pass.result.anyLostAnnotations || pass.state.hoistedAnyLost;
			if (
				!pass.state.mutated
				&& options.treatRefAsWidened === prevTreatRef
				&& options.treatRefAsLostAnnotations === prevTreatLost
				&& totalDisplaced(registry) === prevDisplaced
			) {
				break;
			}
		}
	}
	return value;
}

/** Issue #32: model providers require a single items schema. Operation validation uses the original input. */
export function providerCompatibleToolSchema<T>(schema: T): T {
	return normalizeToolSchema(schema) as T;
}

type OriginalToolInfo = {
	name: string;
	originalParameters: unknown;
	originalPrepare?: (args: unknown) => unknown;
	rawExecute: (id: string, params: any, ...rest: any[]) => any;
};
const ORIGINAL_TOOL_WRAPPERS = new WeakMap<object, OriginalToolInfo>();

export function withProviderCompatibleSchema<
	T extends {
		name: string;
		parameters: unknown;
		execute: (id: string, params: any, ...rest: any[]) => any;
		prepareArguments?: (args: unknown) => unknown;
	},
>(tool: T): T {
	const originalParameters = tool.parameters;
	const normalizedParameters = providerCompatibleToolSchema(originalParameters);
	if (sameData(originalParameters, normalizedParameters)) return tool;
	const originalPrepare = tool.prepareArguments;
	const validateOriginal = (id: string, params: unknown) =>
		validateToolArguments(
			{ name: tool.name, parameters: originalParameters } as any,
			{ type: "toolCall", id, name: tool.name, arguments: params as any },
		);
	const wrapped: T = {
		...tool,
		parameters: normalizedParameters,
		prepareArguments: (args: unknown) => {
			const prepared = originalPrepare ? originalPrepare(args) : args;
			return validateOriginal("", prepared);
		},
		execute: (id: string, params: unknown, ...rest: unknown[]) => {
			const validated = validateOriginal(String(id), params);
			return tool.execute(id, validated, ...rest);
		},
	};
	ORIGINAL_TOOL_WRAPPERS.set(wrapped, {
		name: tool.name,
		originalParameters,
		originalPrepare,
		rawExecute: tool.execute,
	});
	return wrapped;
}

/** Typed tools generated from the registry (§4.2), plus show / ask / notify / reelix. */
export function buildTools(tc: ToolContext): AnyTool[] {
	const tools: AnyTool[] = [];

	// A plugin's typed tools, unless the owner switched them off; its operations stay reachable through `reelix` (§6.1).
	const off = typedToolsOff(tc.app);
	for (const op of tc.app.operations.list()) {
		if (!op.tool || (op.plugin && off.includes(op.plugin))) continue;
		tools.push(withProviderCompatibleSchema({
			name: op.tool,
			label: op.tool,
			description: `${op.summary}.${op.description ? " " + op.description : ""}${op.effect !== "read" ? " (recorded in the ledger)" : ""}`,
			parameters: op.input,
			execute: (id: string, params: unknown, signal?: AbortSignal) => runAsTool(tc, op.name, params, id, signal),
		}));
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
			if (name === "library.remove" && tc.actor.startsWith("mcp:")) throw new ReelixError("not_allowed", "library.remove is not available to other agents.");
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
			"Put a rich card in the chat for the owner: kind=title (id), play (id, optional season/episode: buttons that open it in the owner's player; use it when they want to watch something in the library), collection (id: a collection card with cover, progress and preview items), releases (handles: the three that fit the owner's preferences best, your pick first; pick + reason), plan (items), image (path, e.g. a screenshot or QR code), verification (path + instructions), text (markdown). Cards with buttons let the owner act with one click.",
		parameters: Type.Object({
			kind: Type.Union([Type.Literal("title"), Type.Literal("play"), Type.Literal("collection"), Type.Literal("releases"), Type.Literal("plan"), Type.Literal("image"), Type.Literal("verification"), Type.Literal("text"), Type.Literal("progress")]),
			id: Type.Optional(Type.String({ description: "title id for kind=title or play, or collection id (col_...) for kind=collection" })),
			season: Type.Optional(Type.Integer({ description: "for kind=play" })),
			episode: Type.Optional(Type.Integer({ description: "for kind=play" })),
			handles: Type.Optional(Type.Array(Type.String(), { description: "release handles for kind=releases" })),
			pick: Type.Optional(Type.String({ description: "the handle you recommend" })),
			reason: Type.Optional(Type.String()),
			items: Type.Optional(Type.Array(Type.Unknown(), { description: "plan items for kind=plan" })),
			path: Type.Optional(Type.String({ description: "image file for kind=image/verification" })),
			handoff_id: Type.Optional(Type.String({ description: "active browser handoff id for kind=verification" })),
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
			} else if (p.kind === "collection") {
				if (typeof p.id !== "string" || !p.id.trim()) throw new Error("kind=collection requires a non-empty collection id.");
				card = { kind: "collection", collection: getCollectionCardSnapshot(tc.app, p.id.trim()) };
			} else if (p.kind === "releases") {
				const releases = (p.handles ?? []).map((h: string) => releaseOfHandle(tc.app, h));
				card = { kind: "releases", releases, pick: p.pick, reason: p.reason };
			} else if (p.kind === "plan") card = { kind: "plan", items: p.items ?? [], reason: p.reason };
			else if (p.kind === "image") {
				if (typeof p.path !== "string" || !isAllowedArtifactPath(tc.app, p.path)) throw new Error(`No image at ${p.path}`);
				card = { kind: "image", image: `/api/files?path=${encodeURIComponent(p.path)}`, path: p.path, text: p.text };
			} else if (p.kind === "verification") {
				const handoffId = typeof p.handoff_id === "string" && p.handoff_id.trim() ? p.handoff_id.trim() : undefined;
				if (p.path !== undefined) {
					if (typeof p.path !== "string" || !isAllowedArtifactPath(tc.app, p.path)) throw new Error(`No image at ${p.path}`);
				} else if (!handoffId) {
					throw new Error("kind=verification needs handoff_id or an allowed image path.");
				}
				card = {
					kind: "verification",
					...(handoffId ? { handoffId } : {}),
					...(typeof p.path === "string" ? { image: `/api/files?path=${encodeURIComponent(p.path)}`, path: p.path } : {}),
					text: p.text,
				};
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
	const orig = ORIGINAL_TOOL_WRAPPERS.get(tool);
	const origP = orig?.originalParameters as { type?: unknown; properties?: Record<string, unknown> } | undefined;
	if (orig && origP?.type === "object" && origP.properties && !(STEP_NOTE in origP.properties)) {
		const originalWithNote = { ...origP, properties: { [STEP_NOTE]: NOTE_SCHEMA, ...origP.properties } };
		const validateWithNote = (id: string, params: unknown) =>
			validateToolArguments(
				{ name: orig.name, parameters: originalWithNote } as any,
				{ type: "toolCall", id, name: orig.name, arguments: params as any },
			);
		return {
			...tool,
			parameters: { ...p, properties: { [STEP_NOTE]: NOTE_SCHEMA, ...p.properties } },
			prepareArguments: (args: unknown) => {
				const prepared = orig.originalPrepare
					? {
							...(orig.originalPrepare(withoutStepNote(args)) as object),
							...(args && typeof args === "object" && Object.hasOwn(args, STEP_NOTE) && (args as Record<string, unknown>)[STEP_NOTE] !== undefined
								? { [STEP_NOTE]: (args as Record<string, unknown>)[STEP_NOTE] }
								: {}),
						}
					: args;
				return validateWithNote("", prepared);
			},
			execute: (id: string, params: unknown, ...rest: unknown[]) => {
				const validated = validateWithNote(String(id), params);
				return orig.rawExecute(id, withoutStepNote(validated), ...rest);
			},
		};
	}
	const prepare = tool.prepareArguments;
	return {
		...tool,
		parameters: { ...p, properties: { [STEP_NOTE]: NOTE_SCHEMA, ...p.properties } },
		...(prepare ? { prepareArguments: (args: unknown) => ({ ...(prepare(withoutStepNote(args)) as object), ...(args && typeof args === "object" && Object.hasOwn(args, STEP_NOTE) && (args as Record<string, unknown>)[STEP_NOTE] !== undefined ? { [STEP_NOTE]: (args as Record<string, unknown>)[STEP_NOTE] } : {}) }) } : {}),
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
