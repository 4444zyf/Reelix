import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import { json } from "./db.ts";
import { defineOperation } from "./registry.ts";
import { ReelixError, newId, nowIso } from "./util.ts";

export type InboxItem = {
	id: string;
	kind: string; // notice | question | plan | verification | summary
	title: string;
	body: string;
	options: string[];
	image_path: string | null;
	payload: any;
	source: string | null;
	job_run_id: string | null;
	status: string; // open | answered | dismissed
	answer: string | null;
	/** A short plain summary to lead with, when the body is long; `null` for a short item. */
	summary: string | null;
	created_at: string;
	answered_at: string | null;
};

/** A stack-trace line (.NET, Java, JavaScript, Python) or the start of one. */
const TRACE = /^\s+at \S|^\s*File ".*", line \d+|^Traceback \(most recent call last\)|^\s*--- End of (?:inner exception )?stack trace/m;

/** Too long to show as it is: it leads with a summary and folds (#7). */
function isLongBody(body: string): boolean {
	return body.length > 600 || body.split("\n").length > 10 || body.includes("```") || TRACE.test(body);
}

/** At most `max` characters of plain text: whole sentences while they fit, else the first cut at a word. */
export function shorten(text: string, max = 240): string {
	const plain = text.replace(/\s+/g, " ").trim();
	if (plain.length <= max) return plain;
	let out = "";
	for (const s of plain.split(/(?<=[.!?。！？])\s*/)) {
		if ((out + (out ? " " : "") + s).length > max) break;
		out += (out ? " " : "") + s;
	}
	if (out) return out;
	const cut = plain.slice(0, max);
	return `${cut.slice(0, cut.lastIndexOf(" ") > max / 2 ? cut.lastIndexOf(" ") : max).trimEnd()}…`;
}

/** A plain summary of a long body, built by code: its first sentences, without code, traces or Markdown. */
function plainSummary(body: string): string | null {
	if (!isLongBody(body)) return null;
	const text = body
		.replace(/```[\s\S]*?(?:```|$)/g, " ")
		.split("\n")
		// Headings are labels ("Checks"), not something that happened.
		.filter((l) => !TRACE.test(l) && !/^\s*#{1,6}\s/.test(l))
		.map((l) => l.replace(/^\s*(?:[-*+]\s+|>\s*|\d+\.\s+)/, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]+/g, "").trim())
		.filter(Boolean)
		// Each line is a sentence of its own, so the summary stops between them.
		.map((l) => (/[.!?。！？:：]$/.test(l) ? l : `${l}.`))
		.join(" ");
	return shorten(text) || null;
}

/**
 * Anything that needs the owner goes to their phone; routine notices and quiet morning summaries stay in the Inbox
 * (§5.9, §7.4). A film night's notices all go (docs/film-night.md §1).
 */
export function inboxNeedsOwner(it: Pick<InboxItem, "kind" | "payload">): boolean {
	if (it.payload?.trashExpiring) return it.payload.urgent === true;
	return it.kind === "notice" || it.kind === "summary" ? !!it.payload?.urgent || !!it.payload?.filmNight : true;
}

function rowToItem(r: any): InboxItem {
	const payload = json(r.payload_json, {} as { approval?: unknown });
	// What an approval approves is read in full, never folded behind a summary.
	return { ...r, options: json(r.options_json, []), payload, summary: r.summary ?? (payload.approval ? null : plainSummary(r.body ?? "")) };
}

/**
 * `summary`: a short one its maker wrote (the nightly job); without it, a long body gets one built by code when read.
 * `dedupeKey`: while an item with this key is open no second one is added; the open one is returned.
 */
export function addInbox(app: Reelix, item: { kind: string; title: string; body?: string; summary?: string; options?: string[]; image_path?: string; payload?: unknown; source?: string; job_run_id?: string; dedupeKey?: string }): InboxItem {
	const payload = { ...(item.payload as object), ...(item.dedupeKey ? { dedupeKey: item.dedupeKey } : {}) };
	if (item.dedupeKey) {
		const existing = app.db.prepare("SELECT * FROM inbox WHERE status = 'open' AND json_extract(payload_json, '$.dedupeKey') = ?").get(item.dedupeKey);
		if (existing) {
			const before = rowToItem(existing);
			// A quiet item that stayed in the Inbox, and now the same thing needs the owner (a second nightly summary of the
			// day, with a problem): it becomes the new one and goes to their devices, once, since the quiet one never went.
			if (before.kind !== item.kind || inboxNeedsOwner(before) || !inboxNeedsOwner({ kind: item.kind, payload })) return before;
			app.db
				.prepare("UPDATE inbox SET title = ?, body = ?, summary = ?, options_json = ?, image_path = ?, payload_json = ? WHERE id = ?")
				.run(item.title, app.redact(item.body ?? ""), item.summary ? app.redact(item.summary) : null, JSON.stringify(item.options ?? []), item.image_path ?? null, JSON.stringify(payload), before.id);
			const raised = getInbox(app, before.id)!;
			app.emit({ type: "inbox", id: raised.id, status: "open", item: raised });
			return raised;
		}
	}
	const id = newId("in_");
	app.db
		.prepare("INSERT INTO inbox (id, kind, title, body, summary, options_json, image_path, payload_json, source, job_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
		.run(id, item.kind, item.title, app.redact(item.body ?? ""), item.summary ? app.redact(item.summary) : null, JSON.stringify(item.options ?? []), item.image_path ?? null, JSON.stringify(payload), item.source ?? "system", item.job_run_id ?? null, nowIso());
	const it = getInbox(app, id)!;
	app.emit({ type: "inbox", id, status: "open", item: it });
	return it;
}

export function getInbox(app: Reelix, id: string): InboxItem | undefined {
	const r = app.db.prepare("SELECT * FROM inbox WHERE id = ?").get(id);
	return r ? rowToItem(r) : undefined;
}

/** The sender as the owner reads it (#25): a conversation's or a job's name, not the raw thread or run id; a plugin's id; another agent's name. */
function sourceName(app: Reelix, source: string | null): string | null {
	const [, kind, id] = /^(\w+):(.+)$/.exec(source ?? "") ?? [];
	// Reelix's own notices: its name, the same in every language, rather than the internal "system".
	if (!kind) return source === "system" ? "Reelix" : source;
	const thread = kind === "agent" ? "SELECT name FROM threads WHERE id = ?" : kind === "job" ? "SELECT name FROM threads WHERE job_run_id = ? ORDER BY created_at LIMIT 1" : undefined;
	if (thread) return (app.db.prepare(thread).get(id) as { name: string } | undefined)?.name ?? source;
	if (kind === "mcp") return (app.db.prepare("SELECT name FROM mcp_clients WHERE id = ?").get(id.split(":")[0]!) as { name: string } | undefined)?.name ?? source;
	return kind === "plugin" ? id : source;
}

function clampInboxLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return 100;
	return Math.max(1, Math.min(200, Math.floor(limit)));
}

function parseInboxCursor(before: string): { createdAt: string; id: string } {
	const sep = before.indexOf("|");
	if (sep <= 0 || sep === before.length - 1) {
		throw new ReelixError("invalid_input", `Invalid inbox cursor "${before}".`);
	}
	const createdAt = before.slice(0, sep);
	const id = before.slice(sep + 1);
	if (!createdAt || !id || id.includes("|")) {
		throw new ReelixError("invalid_input", `Invalid inbox cursor "${before}".`);
	}
	return { createdAt, id };
}

function queryInboxRows(app: Reelix, status: string, before: string | undefined, limit: number): any[] {
	const where: string[] = [];
	const args: (string | number)[] = [];
	if (status !== "all") {
		where.push("status = ?");
		args.push(status);
	}
	if (before !== undefined) {
		const cursor = parseInboxCursor(before);
		where.push("(created_at < ? OR (created_at = ? AND id < ?))");
		args.push(cursor.createdAt, cursor.createdAt, cursor.id);
	}
	const sql = `SELECT * FROM inbox${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`;
	args.push(limit);
	return app.db.prepare(sql).all(...args);
}

export function listInbox(app: Reelix, opts: { status?: string; before?: string; limit?: number } = {}): (InboxItem & { source_name: string | null })[] {
	const status = opts.status ?? "open";
	const limit = clampInboxLimit(opts.limit);
	return queryInboxRows(app, status, opts.before, limit).map((r: any) => ({ ...rowToItem(r), source_name: sourceName(app, r.source) }));
}

export function listInboxPage(app: Reelix, opts: { status?: string; before?: string; limit?: number } = {}): { items: (InboxItem & { source_name: string | null })[]; next_before: string | null } {
	const status = opts.status ?? "open";
	const limit = clampInboxLimit(opts.limit);
	const rows = queryInboxRows(app, status, opts.before, limit + 1);
	const hasMore = rows.length > limit;
	const page = hasMore ? rows.slice(0, limit) : rows;
	const items = page.map((r: any) => ({ ...rowToItem(r), source_name: sourceName(app, r.source) }));
	const last = hasMore ? items[items.length - 1] : undefined;
	return { items, next_before: last ? `${last.created_at}|${last.id}` : null };
}

export function openInboxIds(app: Reelix): string[] {
	return (app.db.prepare("SELECT id FROM inbox WHERE status = 'open' ORDER BY created_at DESC, id DESC").all() as { id: string }[]).map((r) => r.id);
}

/** Whether an answered review Inbox item carries an explicit structured approval. */
export function approvedReviewAnswer(item: InboxItem): boolean {
	if (typeof item.answer !== "string" || !item.answer) return false;
	const optionActions = item.payload?.optionActions;
	if (optionActions && typeof optionActions === "object" && !Array.isArray(optionActions) && Object.hasOwn(optionActions, item.answer)) {
		return (optionActions as Record<string, unknown>)[item.answer] === "approve";
	}
	return Array.isArray(item.options) && item.options.length > 1 && item.answer === item.options[0];
}

/** The owner, directly or on their paired chat channel. */
export const answeredByOwner = (by: unknown): boolean => typeof by === "string" && (by.startsWith("owner:") || by.startsWith("channel:"));

/** A job, an approval, an adoption or a plugin's question goes on when this item is answered. */
const someoneWaits = (it: InboxItem) => (!!it.job_run_id && it.kind !== "notice") || !!it.payload?.approval || !!it.payload?.adoptScan || !!it.payload?.registerScan || !!it.payload?.forPlugin || !!it.payload?.filmNightClose;

/** Record an answer. Parked jobs listen for the `inbox` event and resume (§4.5). What something waits on is the owner's to answer. */
export function answerInbox(app: Reelix, id: string, answer: string, by: string): InboxItem {
	const it = getInbox(app, id);
	if (!it) throw new ReelixError("not_found", `No inbox item ${id}`);
	if (it.status !== "open") return it;
	// Another agent never answers the Inbox, whatever the item (docs/mcp-server.md §5.3).
	if (by.startsWith("mcp:")) throw new ReelixError("owner_only", "Another agent cannot answer the Inbox.");
	if (it.payload?.handoffId) throw new ReelixError("use_handoff", `This item uses a browser handoff (${it.payload.handoffId}): finish it from the handoff view.`);
	if (it.payload?.pluginProposal) throw new ReelixError("use_proposal", `This is a proposed plugin: the owner approves or declines it on its screen, or with plugin.proposal_decide ${it.payload.pluginProposal}.`);
	// A tracker strategy plan is decided in the web app only (docs/tracker-strategy.md §7.1).
	if (it.payload?.strategyPlan) throw new ReelixError("use_strategy", `This is a tracker strategy plan: the owner decides it in its card in the web app (strategy.decide ${it.payload.strategyPlan}).`);
	if (it.payload?.proposal) throw new ReelixError("use_proposal", `This is a plugin's proposal: approve or decline it in its card, or with proposal.decide ${it.payload.proposal}.`);
	if (someoneWaits(it) && !answeredByOwner(by)) throw new ReelixError("owner_only", "This item is waiting for the owner's own answer.");
	return recordAnswer(app, id, answer, by);
}

/** Mark an item answered. Only for callers that have made their own checks: `answerInbox`, and a proposal's decision. */
export function recordAnswer(app: Reelix, id: string, answer: string, by: string): InboxItem {
	app.db.prepare("UPDATE inbox SET status = 'answered', answer = ?, answered_at = ? WHERE id = ? AND status = 'open'").run(answer, nowIso(), id);
	const updated = getInbox(app, id)!;
	app.emit({ type: "inbox", id, status: "answered", item: updated, by });
	return updated;
}

export function dismissInbox(app: Reelix, id: string): void {
	app.db.prepare("UPDATE inbox SET status = 'dismissed', answered_at = ? WHERE id = ? AND status = 'open'").run(nowIso(), id);
	app.emit({ type: "inbox", id, status: "dismissed" });
}

/**
 * Create a sanitized Inbox item backed by a Browser Handoff (docs/browser.md §7.2).
 * Unlike `addInbox`, a matching open `(owner, dedupeKey)` item is dismissed and replaced so urgent push fires once.
 */
export function upsertHandoffInbox(
	app: Reelix,
	item: {
		handoffId: string;
		handoffState: string;
		owner: string;
		title: string;
		body?: string;
		summary?: string;
		image_path?: string;
		source?: string;
		job_run_id?: string;
		dedupeKey?: string;
		urgent?: boolean;
		forPlugin?: string;
		modes: ("builtin" | "external")[];
	},
): InboxItem {
	const payload = {
		handoffId: item.handoffId,
		handoffState: item.handoffState,
		owner: item.owner,
		urgent: item.urgent ?? true,
		...(item.forPlugin ? { forPlugin: item.forPlugin } : {}),
		...(item.dedupeKey ? { dedupeKey: item.dedupeKey } : {}),
		modes: [...new Set(item.modes)],
	};
	if (item.dedupeKey) {
		const prior = app.db
			.prepare("SELECT id FROM inbox WHERE status = 'open' AND json_extract(payload_json, '$.handoffId') IS NOT NULL AND json_extract(payload_json, '$.owner') = ? AND json_extract(payload_json, '$.dedupeKey') = ?")
			.all(item.owner, item.dedupeKey) as { id: string }[];
		for (const row of prior) dismissInbox(app, row.id);
	}
	const id = newId("in_");
	app.db
		.prepare("INSERT INTO inbox (id, kind, title, body, summary, options_json, image_path, payload_json, source, job_run_id, created_at) VALUES (?, 'verification', ?, ?, ?, '[]', ?, ?, ?, ?, ?)")
		.run(id, app.redact(item.title), app.redact(item.body ?? ""), item.summary ? app.redact(item.summary) : null, item.image_path ?? null, JSON.stringify(payload), item.source ?? item.owner, item.job_run_id ?? null, nowIso());
	const created = getInbox(app, id)!;
	app.emit({ type: "inbox", id, status: "open", item: created });
	return created;
}

/** Update or settle a handoff-backed Inbox item using sanitized status text only (never URLs, codes, or tokens). */
export function settleHandoffInbox(
	app: Reelix,
	id: string,
	state: "pending" | "starting_builtin" | "active_builtin" | "active_external" | "completing" | "completed" | "cancelled" | "expired" | "failed",
): InboxItem | undefined {
	const it = getInbox(app, id);
	if (!it || !it.payload?.handoffId) return undefined;
	const payload = { ...it.payload, handoffState: state };
	if (it.status !== "open") return it;
	if (state === "completed") {
		app.db.prepare("UPDATE inbox SET status = 'answered', answer = ?, payload_json = ?, answered_at = ? WHERE id = ? AND status = 'open'").run("completed", JSON.stringify(payload), nowIso(), id);
		const updated = getInbox(app, id)!;
		app.emit({ type: "inbox", id, status: "answered", item: updated, by: "system:handoff" });
		return updated;
	}
	if (state === "cancelled" || state === "expired" || state === "failed") {
		app.db.prepare("UPDATE inbox SET status = 'dismissed', answer = ?, payload_json = ?, answered_at = ? WHERE id = ? AND status = 'open'").run(state, JSON.stringify(payload), nowIso(), id);
		const updated = getInbox(app, id)!;
		app.emit({ type: "inbox", id, status: "dismissed", item: updated, by: "system:handoff" });
		return updated;
	}
	app.db.prepare("UPDATE inbox SET payload_json = ? WHERE id = ? AND status = 'open'").run(JSON.stringify(payload), id);
	const updated = getInbox(app, id)!;
	app.emit({ type: "inbox", id, status: "open", item: updated });
	return updated;
}

/** Startup reconciliation: expire any open handoff-backed Inbox items left behind by a prior server process. */
export function expireOpenHandoffInbox(app: Reelix): number {
	const rows = app.db.prepare("SELECT id FROM inbox WHERE status = 'open' AND json_extract(payload_json, '$.handoffId') IS NOT NULL").all() as { id: string }[];
	for (const row of rows) settleHandoffInbox(app, row.id, "expired");
	return rows.length;
}

defineOperation({
	name: "inbox.list",
	summary: "Things waiting for the owner (questions, plans, verification, notices)",
	effect: "read",
	input: Type.Object({
		status: Type.Optional(Type.String({ description: "open (default) | answered | dismissed | all" })),
		before: Type.Optional(Type.String({ description: "Pagination cursor from a previous page (<created_at>|<id>)" })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Max items to return (default 100, max 200)" })),
	}),
	async run(ctx, i) {
		return listInbox(ctx.app, { status: i.status, before: i.before, limit: i.limit });
	},
	toText: (o: InboxItem[]) => o.map((x) => `${x.id} | ${x.created_at.slice(0, 16)} | ${x.kind} | ${x.status} | ${x.title}${x.options.length ? ` [${x.options.join(" / ")}]` : ""}${x.answer ? ` → ${x.answer}` : ""}`).join("\n") || "Inbox is empty.",
});

defineOperation({
	name: "inbox.answer",
	summary: "Answer an Inbox item (resumes a parked job)",
	effect: "write",
	input: Type.Object({ id: Type.String(), answer: Type.String() }),
	positional: ["id", "answer"],
	async run(ctx, i) {
		return answerInbox(ctx.app, i.id, i.answer, ctx.actor);
	},
	toText: (o: InboxItem) => `${o.id}: ${o.status}${o.answer ? ` (${o.answer})` : ""}`,
});

defineOperation({
	name: "inbox.dismiss",
	summary: "Dismiss an Inbox item",
	effect: "write",
	input: Type.Object({ id: Type.String() }),
	positional: ["id"],
	async run(ctx, i) {
		dismissInbox(ctx.app, i.id);
		return { id: i.id };
	},
	toText: (o: any) => `Dismissed ${o.id}.`,
});
