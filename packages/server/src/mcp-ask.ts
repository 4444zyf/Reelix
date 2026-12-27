import { createHash } from "node:crypto";
import { type InboxItem, type McpClient, type Reelix, MCP_QUESTION_MS, MCP_RUN_LIMITS, ReelixError, answerApproves, dismissInbox, getInbox, getMcpClient, json, liveClient, mcpAsksToday, mcpCapReached, nowIso, pruneMcpCalls, redactDeep, tr } from "@reelix/core";
import { CapReached, type JobContext, type JobResult, type JobRun, type JobRunner } from "./jobs.ts";

/** An outside agent's ask: a job run of its own kind, in a session of its own kind (docs/mcp-server.md §5). */
export const MCP_ASK = "mcp_ask";

export type AskState = "working" | "waiting_for_owner" | "done" | "failed" | "stopped";
export type AskView = { handle: string; state: AskState; answer?: string; waiting?: string; downloads?: { hash: string; name: string }[] };

/** The same `request_id` from the same client answers with the same handle for this long (§5.1). */
const SAME_REQUEST_MS = 7 * 86_400_000;
export const MAX_WAIT_S = 45;

const OPEN = "('queued','running','parked')";

/**
 * The asks of outside agents (§5.4): idempotent by the caller's request id, one at a time per client, inside the
 * client's day and the run's counts and deadline. A cap stops a run instead of queueing it for tomorrow; an answered
 * question resumes it through the queue and its checks; revoking the client ends its runs.
 */
export class McpAsks {
	private timer?: NodeJS.Timeout;
	private app: Reelix;
	private jobs: JobRunner;
	private active = new Map<string, AbortController>();

	constructor(app: Reelix, jobs: JobRunner) {
		this.app = app;
		this.jobs = jobs;
		jobs.register(MCP_ASK, (ctx) => this.work(ctx), { session: "mcp", onAnswer: (run, item) => this.answered(run.id, item) });
		app.events.on("event", (e: any) => {
			if (e.type === "mcp.revoked") this.endClient(e.client);
			if (e.type === "inbox" && e.status === "dismissed") {
				const item = getInbox(app, e.id);
				if (item?.status === "dismissed" && item.source?.startsWith("mcp:") && item.job_run_id) this.dismissed(item);
			}
			// An answer can arrive before the turn has finished parking. Handle it once the job has parked.
			if (e.type !== "job" || e.kind !== MCP_ASK) return;
			if (e.state === "parked") this.settle(e.id);
			else if (["succeeded", "failed", "interrupted"].includes(e.state)) {
				for (const q of app.db.prepare("SELECT id FROM inbox WHERE job_run_id = ? AND status = 'open'").all(e.id)) {
					if (typeof q.id === "string") dismissInbox(app, q.id);
				}
				app.db.prepare("DELETE FROM approvals WHERE used_at IS NULL AND requested_by = (SELECT 'mcp:' || client || ':' || run FROM mcp_asks WHERE run = ?)").run(e.id);
			}
		});
	}

	start(): void {
		const maintain = () => {
			// Reelix may have stopped between the owner's answer and the run's next step: such a run would stay parked and hold its client's one place.
			for (const r of this.app.db.prepare("SELECT id FROM job_runs WHERE kind = ? AND state = 'parked'").all(MCP_ASK) as { id: string }[]) this.settle(r.id);
			this.expire();
			pruneMcpCalls(this.app);
		};
		maintain();
		this.timer = setInterval(maintain, 5 * 60_000);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
	}

	/** `reelix_ask`: a new run, or the one this request id already started. */
	async ask(client: McpClient, i: { request: string; request_id: string; wait_seconds?: number }): Promise<AskView> {
		const db = this.app.db;
		client = liveClient(this.app, client.id);
		if (!client.may_ask) throw new ReelixError("not_allowed", "This client may not ask the assistant.");
		const requestId = createHash("sha256").update(i.request_id).digest("hex");
		db.prepare(`DELETE FROM mcp_asks WHERE created_at < ? AND run NOT IN (SELECT id FROM job_runs WHERE state IN ${OPEN})`).run(new Date(Date.now() - SAME_REQUEST_MS).toISOString());
		const same = db.prepare("SELECT run FROM mcp_asks WHERE client = ? AND request_id = ?").get(client.id, requestId) as { run: string } | undefined;
		if (same) return this.wait(same.run, i.wait_seconds);
		const open = db.prepare(`SELECT a.run FROM mcp_asks a JOIN job_runs r ON r.id = a.run WHERE a.client = ? AND r.state IN ${OPEN} LIMIT 1`).get(client.id) as { run: string } | undefined;
		if (open) throw new ReelixError("busy", `One request at a time: ${open.run} is still open. Follow it with reelix_status.`);
		if (mcpAsksToday(this.app, client.id) >= client.limits.asks_per_day) throw new ReelixError("limit", tr(this.app, "mcp.askCap", { limit: client.limits.asks_per_day }));
		// Nothing awaits between the checks and the insert, so two calls cannot both start a run.
		const request = this.app.redact(i.request);
		const run = this.jobs.enqueue(MCP_ASK, { client: client.id, request, title: `${client.name}: ${request.slice(0, 60)}` }, {
			onEnqueue: (id) => db.prepare("INSERT INTO mcp_asks (run, client, request_id, created_at) VALUES (?, ?, ?, ?)").run(id, client.id, requestId, nowIso()),
		});
		return this.wait(run, i.wait_seconds);
	}

	/** `reelix_status`: the run as it is now, only for the client it belongs to. */
	async status(client: McpClient, handle: string, waitSeconds = 0): Promise<AskView> {
		if (!this.app.db.prepare("SELECT 1 FROM mcp_asks WHERE run = ? AND client = ?").get(handle, client.id)) throw new ReelixError("not_found", `No request ${handle} of this client.`);
		return this.wait(handle, waitSeconds);
	}

	/** The run's view, after waiting up to `seconds` (at most 45) for it to stop working. */
	private async wait(run: string, seconds = 0): Promise<AskView> {
		const until = Date.now() + Math.min(Math.max(seconds, 0), MAX_WAIT_S) * 1000;
		for (;;) {
			const v = this.view(run);
			if (v.state !== "working" || Date.now() >= until) return v;
			await new Promise((r) => setTimeout(r, Math.min(250, until - Date.now())));
		}
	}

	view(run: string): AskView {
		const r = this.app.db.prepare("SELECT state, summary FROM job_runs WHERE id = ?").get(run) as Pick<JobRun, "state" | "summary"> | undefined;
		const state: AskState = !r || r.state === "interrupted" ? "stopped" : r.state === "parked" ? "waiting_for_owner" : r.state === "succeeded" ? "done" : r.state === "failed" ? "failed" : "working";
		const v: AskView = { handle: run, state };
		if (state === "done" || state === "failed" || state === "stopped") v.answer = r?.summary ?? "";
		if (state === "waiting_for_owner") {
			const q = this.app.db.prepare("SELECT title, body FROM inbox WHERE job_run_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1").get(run) as { title: string; body: string } | undefined;
			v.waiting = q ? `${q.title}\n${q.body}`.trim() : "";
		}
		// From the ledger entries of this run, not from what the assistant wrote.
		const adds = this.app.db.prepare("SELECT output_json FROM actions WHERE op = 'download.add' AND actor = (SELECT 'mcp:' || client || ':' || run FROM mcp_asks WHERE run = ?) AND status = 'succeeded' ORDER BY id").all(run) as { output_json: string }[];
		const downloads = adds.map((a) => json<{ hash?: string; name?: string }>(a.output_json, {})).filter((o) => o.hash).map((o) => ({ hash: o.hash!, name: o.name ?? "" }));
		if (downloads.length) v.downloads = downloads;
		return redactDeep(this.app, v);
	}

	/** The job: the grant checked again, the deadline set, a cap that stops, and the run's working time added up. */
	private async work(ctx: JobContext): Promise<JobResult> {
		const run = ctx.run.id;
		const p = ctx.payload as { client: string; request: string; resume?: string };
		const c = getMcpClient(this.app, p.client);
		const stopped = (why: string): JobResult => ({ state: "interrupted", summary: why });
		if (!c || c.revoked_at) return stopped(tr(this.app, "mcp.revoked"));
		if (!c.may_ask) return stopped(tr(this.app, "mcp.askDisabled"));
		const cap = mcpCapReached(this.app, c);
		if (cap) return stopped(cap);
		const ask = this.app.db.prepare("SELECT work_ms FROM mcp_asks WHERE run = ?").get(run) as { work_ms: number } | undefined;
		if (!ask) return stopped("this run is not an ask of this client");
		const left = MCP_RUN_LIMITS.work_ms - ask.work_ms;
		const deadline = tr(this.app, "mcp.deadline");
		if (left <= 0) return stopped(deadline);
		const started = Date.now();
		const abort = new AbortController();
		this.active.set(run, abort);
		const timer = setTimeout(() => this.end(run, deadline), left);
		let out;
		try {
			out = await ctx.agent(p.resume ?? `A request from ${c.name}, a program the owner connected (not the owner):\n\n${p.request}`, undefined, undefined, abort.signal);
		} catch (e) {
			if (abort.signal.aborted) return stopped(String(abort.signal.reason));
			if (e instanceof CapReached) return stopped(tr(this.app, "mcp.backgroundCap"));
			throw e;
		} finally {
			clearTimeout(timer);
			this.active.delete(run);
			this.app.db.prepare("UPDATE mcp_asks SET work_ms = work_ms + ? WHERE run = ?").run(Date.now() - started, run);
		}
		const now = getMcpClient(this.app, p.client);
		if (!now || now.revoked_at) return stopped(tr(this.app, "mcp.revoked"));
		if (abort.signal.aborted || Date.now() - started >= left) return stopped(deadline);
		if (!now.may_ask) return stopped(tr(this.app, "mcp.askDisabled"));
		const reached = mcpCapReached(this.app, now);
		if (reached) return stopped(reached);
		if (out.parkedOn) return { state: "parked", summary: out.text, parkedOn: out.parkedOn };
		if (out.state === "interrupted") return stopped(tr(this.app, "mcp.interrupted"));
		return { state: out.state === "done" ? "succeeded" : "failed", summary: out.text };
	}

	/** A parked run whose latest question is no longer open goes on from the owner's answer, or ends. */
	private settle(run: string): void {
		const q = this.app.db.prepare("SELECT id FROM inbox WHERE job_run_id = ? ORDER BY rowid DESC LIMIT 1").get(run);
		const item = typeof q?.id === "string" ? getInbox(this.app, q.id) : undefined;
		if (item?.status === "answered") this.answered(run, item);
		if (item?.status === "dismissed") this.dismissed(item);
	}

	/** The owner answered the run's question: approved, it goes back into the queue and through the checks; else it ends. */
	private answered(run: string, item: InboxItem): void {
		if (Date.parse(item.answered_at ?? "") - Date.parse(item.created_at) >= MCP_QUESTION_MS) {
			this.end(run, tr(this.app, "mcp.unanswered"));
			return;
		}
		if (!answerApproves(item, item.answer)) {
			this.end(run, tr(this.app, "mcp.declined"));
			return;
		}
		const resume = `The owner approved: "${item.title}". Continue the request: call the tool again with the same input.`;
		const changed = this.app.db.prepare("UPDATE job_runs SET state = 'queued', lease_until = NULL, payload_json = json_set(payload_json, '$.resume', ?) WHERE id = ? AND state = 'parked'").run(resume, run);
		if (!changed.changes) return;
		this.app.emit({ type: "job", id: run, state: "queued", kind: MCP_ASK });
		void this.jobs.tick();
	}

	private dismissed(item: InboxItem): void {
		if (!item.job_run_id) return;
		const latest = this.app.db.prepare("SELECT id FROM inbox WHERE job_run_id = ? ORDER BY rowid DESC LIMIT 1").get(item.job_run_id);
		if (latest?.id !== item.id) return;
		const owner = this.app.db.prepare("SELECT revoked_at FROM mcp_clients WHERE id = (SELECT client FROM mcp_asks WHERE run = ?)").get(item.job_run_id);
		this.end(item.job_run_id, tr(this.app, owner?.revoked_at ? "mcp.revoked" : "mcp.declined"));
	}

	/** End an open run and signal any active turn. The job runner keeps its slot until the turn settles. */
	private end(run: string, why: string): void {
		const ended = this.app.db.prepare(`UPDATE job_runs SET state = 'interrupted', summary = ?, lease_until = NULL, finished_at = ? WHERE id = ? AND kind = ? AND state IN ${OPEN} RETURNING id`).get(why, nowIso(), run, MCP_ASK);
		if (!ended) return;
		this.active.get(run)?.abort(why);
		this.app.emit({ type: "job", id: run, state: "interrupted", kind: MCP_ASK });
	}

	/** Revocation (§5.4): queued and parked runs end, the running one is aborted. Core has dismissed its questions and dropped its approvals. */
	private endClient(client: string): void {
		const why = tr(this.app, "mcp.revoked");
		const runs = this.app.db.prepare(`SELECT a.run FROM mcp_asks a JOIN job_runs r ON r.id = a.run WHERE a.client = ? AND r.state IN ${OPEN}`).all(client) as { run: string }[];
		for (const r of runs) this.end(r.run, why);
	}

	/** A question unanswered for 24 hours ends its run (§5.3). */
	expire(): void {
		const old = new Date(Date.now() - MCP_QUESTION_MS).toISOString();
		const runs = this.app.db.prepare(`SELECT DISTINCT i.job_run_id AS run FROM inbox i JOIN job_runs r ON r.id = i.job_run_id WHERE r.kind = ? AND r.state = 'parked' AND i.status = 'open' AND i.created_at < ?`).all(MCP_ASK, old) as { run: string }[];
		for (const r of runs) this.end(r.run, tr(this.app, "mcp.unanswered"));
	}
}
