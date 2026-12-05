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

/** Anything that needs the owner goes to their phone; routine notices stay in the Inbox (§7.4). */
export const inboxNeedsOwner = (it: Pick<InboxItem, "kind" | "payload">): boolean => it.kind !== "notice" || !!it.payload?.urgent;

function rowToItem(r: any): InboxItem {
	const payload = json(r.payload_json, {} as { approval?: unknown });
	// What an approval approves is read in full, never folded behind a summary.
	return { ...r, options: json(r.options_json, []), payload, summary: r.summary ?? (payload.approval ? null : plainSummary(r.body ?? "")) };
}

/** `summary`: a short one its maker wrote (the nightly job); without it, a long body gets one built by code when read. */
export function addInbox(app: Reelix, item: { kind: string; title: string; body?: string; summary?: string; options?: string[]; image_path?: string; payload?: unknown; source?: string; job_run_id?: string; dedupeKey?: string }): InboxItem {
	if (item.dedupeKey) {
		const existing = app.db.prepare("SELECT * FROM inbox WHERE status = 'open' AND json_extract(payload_json, '$.dedupeKey') = ?").get(item.dedupeKey);
		if (existing) return rowToItem(existing);
	}
	const id = newId("in_");
	const payload = { ...(item.payload as object), ...(item.dedupeKey ? { dedupeKey: item.dedupeKey } : {}) };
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

/** The sender as the owner reads it (#25): a conversation's or a job's name, not the raw thread or run id; a plugin's id. */
function sourceName(app: Reelix, source: string | null): string | null {
	const [, kind, id] = /^(\w+):(.+)$/.exec(source ?? "") ?? [];
	if (!kind) return source;
	const thread = kind === "agent" ? "SELECT name FROM threads WHERE id = ?" : kind === "job" ? "SELECT name FROM threads WHERE job_run_id = ? ORDER BY created_at LIMIT 1" : undefined;
	if (thread) return (app.db.prepare(thread).get(id) as { name: string } | undefined)?.name ?? source;
	return kind === "plugin" ? id : source;
}

export function listInbox(app: Reelix, opts: { status?: string; limit?: number } = {}): (InboxItem & { source_name: string | null })[] {
	const rows = opts.status === "all" ? app.db.prepare("SELECT * FROM inbox ORDER BY created_at DESC LIMIT ?").all(opts.limit ?? 100) : app.db.prepare("SELECT * FROM inbox WHERE status = ? ORDER BY created_at DESC LIMIT ?").all(opts.status ?? "open", opts.limit ?? 100);
	return rows.map((r: any) => ({ ...rowToItem(r), source_name: sourceName(app, r.source) }));
}

/** The owner, directly or on their paired chat channel. */
export const answeredByOwner = (by: unknown): boolean => typeof by === "string" && (by.startsWith("owner:") || by.startsWith("channel:"));

/** A job, an approval, an adoption or a plugin's question goes on when this item is answered. */
const someoneWaits = (it: InboxItem) => (!!it.job_run_id && it.kind !== "notice") || !!it.payload?.approval || !!it.payload?.adoptScan || !!it.payload?.registerScan || !!it.payload?.forPlugin;

/** Record an answer. Parked jobs listen for the `inbox` event and resume (§4.5). What something waits on is the owner's to answer. */
export function answerInbox(app: Reelix, id: string, answer: string, by: string): InboxItem {
	const it = getInbox(app, id);
	if (!it) throw new ReelixError("not_found", `No inbox item ${id}`);
	if (it.status !== "open") return it;
	if (it.payload?.pluginProposal) throw new ReelixError("use_proposal", `This is a proposed plugin: the owner approves or declines it on its screen, or with plugin.proposal_decide ${it.payload.pluginProposal}.`);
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

defineOperation({
	name: "inbox.list",
	summary: "Things waiting for the owner (questions, plans, verification, notices)",
	effect: "read",
	input: Type.Object({ status: Type.Optional(Type.String({ description: "open (default) | answered | dismissed | all" })) }),
	async run(ctx, i) {
		return listInbox(ctx.app, { status: i.status });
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
