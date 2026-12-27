import { type InboxItem, type Reelix, ReelixError, WEEKDAYS, type Weekday, addInbox, answeredByOwner, capText, errorMessage, getInbox, json, newId, nextMidnight, nowIso, spendDay, tr, validateScheduleTime, validateTimeZone } from "@reelix/core";
import type { AgentHost, ThreadRow } from "./agent/host.ts";
import type { ModelFailure } from "./models.ts";
import type { InternalBrowserGrant } from "./browser/service.ts";

/** `due_at`: the time a scheduled run was due, which may be long before it starts (the NAS was off). */
export type JobRun = { id: string; job_id: string | null; kind: string; due_at: string | null; payload_json: string; state: string; lease_until: string | null; parked_inbox_id?: string | null; resume_text?: string | null; session_file: string | null; attempts: number; summary: string | null; models_json: string | null; created_at: string; started_at: string | null; finished_at: string | null };

/** `job_runs.models_json`: the model that did an agent job's work, and the models that failed before it, with why (docs/models.md). */
type JobModels = { model?: string; failures: ModelFailure[] };

export type AgentOutcome = { state: string; text: string; parkedOn?: string };

export type JobContext = {
	run: JobRun;
	payload: any;
	app: Reelix;
	/** Run (or continue) the job's agent conversation. Throws CapReached at the spending cap. */
	agent: (prompt: string, title?: string, browser?: InternalBrowserGrant, signal?: AbortSignal) => Promise<AgentOutcome>;
	log: (line: string) => void;
};

/** `interrupted`: stopped on purpose, with the reason as its summary (an outside agent's ask, docs/mcp-server.md §5.4). */
export type JobResult = { state: "succeeded" | "failed" | "parked" | "interrupted"; summary: string; parkedOn?: string };
export type JobHandler = (ctx: JobContext) => Promise<JobResult>;

/** How a kind of run differs from an ordinary agent job: an outside agent's ask (docs/mcp-server.md §5.4). */
export type JobKindOptions = {
	/** The kind of session its conversation opens as. */
	session: "mcp";
	/** The owner answered its question: this decides what happens, instead of resuming it at once. */
	onAnswer: (run: JobRun, item: InboxItem) => void;
};

export class CapReached extends Error {}

/** Not a failure: run this job again at the given time (a model that cannot answer for now). */
export class Postpone extends Error {
	until: Date;
	constructor(message: string, until: Date) {
		super(message);
		this.until = until;
	}
}

const LEASE_MS = 30 * 60_000;
const MAX_AGENT_RUNS = 2;
const STARTED_AT_ONCE = 10;
const MAX_MODELS_PER_TURN = 5;

/**
 * Background work (§4.5): scheduled and one-off jobs, each run on a lease so a crashed run is
 * taken up again and a finished one is never repeated. Agent work runs in its own session with
 * the same tools as chat; a job needing the owner parks on an Inbox item and resumes on answer.
 */
export class JobRunner {
	app: Reelix;
	host: AgentHost;
	handlers = new Map<string, JobHandler>();
	private kindOptions = new Map<string, JobKindOptions>();
	private timer?: NodeJS.Timeout;
	private firstTick?: NodeJS.Timeout;
	private phase: "init" | "running" | "stopped" = "init";
	private active = new Set<string>();
	private activePromises = new Set<Promise<void>>();
	private jobTimeZones = new Map<string, string | undefined>();
	/** Job kinds that do not count against the two agent slots. */
	unmetered = new Set<string>();
	/** Per-kind active concurrency cap so backlogs stay queued in SQLite instead of accumulating promises/timers. */
	kindMaxActive = new Map<string, number>();
	private activeUnmetered = new Set<string>();
	private activeByKind = new Map<string, number>();
	private ticking = false;

	constructor(app: Reelix, host: AgentHost) {
		this.app = app;
		this.host = host;
		this.register("agent", async (ctx) => {
			const r = await ctx.agent(ctx.payload.prompt, ctx.payload.title);
			return r.parkedOn ? { state: "parked", summary: r.text, parkedOn: r.parkedOn } : { state: r.state === "done" ? "succeeded" : "failed", summary: r.text };
		});
		app.events.on("event", (e: any) => {
			if (e.type === "inbox" && e.status === "answered" && e.item?.job_run_id && answeredByOwner(e.by)) this.answered(e.item);
		});
	}

	register(kind: string, handler: JobHandler, options?: JobKindOptions): void {
		this.handlers.set(kind, handler);
		if (options) this.kindOptions.set(kind, options);
	}

	unregister(kind: string): void {
		this.handlers.delete(kind);
	}

	/** End the queued runs of a kind nothing will handle any more. */
	cancelQueued(kind: string, summary: string): void {
		const rows = this.app.db.prepare("UPDATE job_runs SET state = 'interrupted', summary = ?, finished_at = ? WHERE kind = ? AND state = 'queued' RETURNING id").all(summary, nowIso(), kind) as { id: string }[];
		for (const r of rows) this.app.emit({ type: "job", id: r.id, state: "interrupted", kind });
	}

	/** A plugin's job (`<plugin>.<job>`) with no handler now: the plugin is restarting or waiting, and the run waits for it. */
	private waitsForPlugin(kind: string): boolean {
		return kind.includes(".") && !this.handlers.has(kind);
	}

	/** Ensure a scheduled job exists (idempotent). A changed schedule or time zone works out the next run again, so a new time takes effect at once. */
	schedule(id: string, kind: string, schedule: string, payload: unknown = {}, timeZone?: string): void {
		const tz = (timeZone ?? this.app.config.schedule.timezone) || undefined;
		const prevTz = this.jobTimeZones.has(id) ? this.jobTimeZones.get(id) : tz;
		this.jobTimeZones.set(id, tz);
		const exists = this.app.db.prepare("SELECT schedule FROM jobs WHERE id = ?").get(id) as { schedule: string | null } | undefined;
		if (exists) {
			if (exists.schedule === schedule && prevTz === tz) this.app.db.prepare("UPDATE jobs SET kind = ? WHERE id = ?").run(kind, id);
			else this.app.db.prepare("UPDATE jobs SET schedule = ?, kind = ?, next_run_at = ? WHERE id = ?").run(schedule, kind, nextRunAt(schedule, new Date(), tz), id);
		} else this.app.db.prepare("INSERT INTO jobs (id, kind, schedule, payload_json, next_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, kind, schedule, JSON.stringify(payload), nextRunAt(schedule, new Date(), tz), nowIso());
	}

	unschedule(id: string): void {
		this.jobTimeZones.delete(id);
		this.app.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
	}

	/** Queue a one-off run. A dedupe key prevents queuing the same thing twice. */
	enqueue(kind: string, payload: Record<string, unknown>, opts: { dedupe?: string; jobId?: string; dueAt?: string; notBefore?: string; onEnqueue?: (id: string) => void } = {}): string {
		if (opts.dedupe) {
			const existing = this.app.db.prepare("SELECT id FROM job_runs WHERE state IN ('queued','running','parked') AND json_extract(payload_json, '$.dedupe') = ?").get(opts.dedupe) as { id: string } | undefined;
			if (existing) return existing.id;
		}
		const id = newId("job_");
		const db = this.app.db;
		const insert = () => db.prepare("INSERT INTO job_runs (id, job_id, kind, payload_json, state, due_at, lease_until, created_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)").run(id, opts.jobId ?? null, kind, JSON.stringify({ ...payload, dedupe: opts.dedupe }), opts.dueAt ?? null, opts.notBefore ?? null, nowIso());
		if (opts.onEnqueue) {
			db.exec("SAVEPOINT enqueue_job");
			try {
				insert();
				opts.onEnqueue(id);
			} catch (e) {
				db.exec("ROLLBACK TO enqueue_job");
				throw e;
			} finally {
				db.exec("RELEASE enqueue_job");
			}
		} else insert();
		this.app.emit({ type: "job", id, state: "queued", kind });
		if (this.phase === "running") setImmediate(() => void this.tick());
		return id;
	}

	start(): void {
		// Runs that were running when the process stopped are taken up again (§4.5).
		const stale = this.app.db.prepare("SELECT * FROM job_runs WHERE state = 'running'").all() as JobRun[];
		for (const r of stale) {
			if (this.kindOptions.get(r.kind)?.session === "mcp") {
				this.app.db.prepare("UPDATE job_runs SET state = 'interrupted', finished_at = ?, lease_until = NULL, parked_inbox_id = NULL, resume_text = NULL, summary = ? WHERE id = ?").run(nowIso(), tr(this.app, "mcp.interrupted"), r.id);
				this.app.emit({ type: "job", id: r.id, state: "interrupted", kind: r.kind });
			} else if (r.attempts >= 3) this.app.db.prepare("UPDATE job_runs SET state = 'interrupted', finished_at = ?, parked_inbox_id = NULL, resume_text = NULL, summary = 'interrupted three times; given up' WHERE id = ?").run(nowIso(), r.id);
			else this.app.db.prepare("UPDATE job_runs SET state = 'queued', lease_until = NULL WHERE id = ?").run(r.id);
		}
		// Reconcile parked runs whose question was already answered before start.
		const answeredParked = this.app.db
			.prepare("SELECT r.id, r.kind, r.parked_inbox_id FROM job_runs r JOIN inbox i ON i.id = r.parked_inbox_id WHERE r.state = 'parked' AND i.status = 'answered'")
			.all() as { id: string; kind: string; parked_inbox_id: string }[];
		for (const p of answeredParked) {
			const item = getInbox(this.app, p.parked_inbox_id);
			if (!item) continue;
			const onAnswer = this.kindOptions.get(p.kind)?.onAnswer;
			if (onAnswer) {
				const run = this.app.db.prepare("SELECT * FROM job_runs WHERE id = ?").get(p.id) as JobRun | undefined;
				if (run) onAnswer(run, item);
			} else {
				void this.resume(p.id, item.answer ?? "", item.title);
			}
		}
		this.phase = "running";
		this.timer = setInterval(() => void this.tick(), 20_000).unref();
		this.firstTick = setTimeout(() => void this.tick(), 2_000).unref();
		setImmediate(() => void this.tick());
	}

	stop(): Promise<void> {
		this.phase = "stopped";
		if (this.timer) clearInterval(this.timer);
		if (this.firstTick) clearTimeout(this.firstTick);
		if (!this.activePromises.size) return Promise.resolve();
		return Promise.race([
			Promise.allSettled([...this.activePromises]).then(() => undefined),
			new Promise<void>((r) => setTimeout(r, 3000).unref()),
		]);
	}

	async tick(): Promise<void> {
		// A stopped runner never touches the database again, started or only ticked by hand (tests).
		if (this.ticking || this.phase === "stopped") return;
		this.ticking = true;
		try {
			// Scheduled jobs that are due (missed ones run on the next start).
			const due = this.app.db.prepare("SELECT * FROM jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?").all(nowIso()) as any[];
			for (const j of due) {
				const tz = this.jobTimeZones.get(j.id) ?? (this.app.config.schedule.timezone || undefined);
				// The run is queued with the time it was due, in the same step that moves the schedule on: a stop between
				// the two can lose neither the run nor its date.
				const advance = () => this.app.db.prepare("UPDATE jobs SET next_run_at = ? WHERE id = ?").run(j.schedule ? nextRunAt(j.schedule, new Date(), tz) : null, j.id);
				let queued = false;
				this.enqueue(j.kind, json(j.payload_json, {}), {
					jobId: j.id,
					dedupe: `sched:${j.id}`,
					dueAt: j.next_run_at,
					onEnqueue: () => {
						advance();
						queued = true;
					},
				});
				// A run of this job still waits or works: no second one, and the schedule moves on.
				if (!queued) advance();
			}
			const now = nowIso();
			let projectedAgentRuns = [...this.active].filter((id) => !this.activeUnmetered.has(id)).length;
			const projectedByKind = new Map(this.activeByKind);
			const selectedIds: string[] = [];
			for (let offset = 0; selectedIds.length < STARTED_AT_ONCE; offset += 64) {
				const page = this.app.db.prepare("SELECT id, kind, resume_text FROM job_runs WHERE state = 'queued' AND (lease_until IS NULL OR lease_until <= ?) ORDER BY created_at LIMIT 64 OFFSET ?").all(now, offset) as { id: string; kind: string; resume_text: string | null }[];
				if (!page.length) break;
				for (const q of page) {
					if (selectedIds.length >= STARTED_AT_ONCE) break;
					if ((!q.resume_text && this.waitsForPlugin(q.kind)) || this.active.has(q.id)) continue;
					const kindCap = this.kindMaxActive.get(q.kind);
					if (kindCap !== undefined && (projectedByKind.get(q.kind) ?? 0) >= kindCap) continue;
					// Long direct-model jobs (translation) queue among themselves and do not hold an agent slot.
					if (!this.unmetered.has(q.kind) && projectedAgentRuns >= MAX_AGENT_RUNS) continue;
					selectedIds.push(q.id);
					projectedByKind.set(q.kind, (projectedByKind.get(q.kind) ?? 0) + 1);
					if (!this.unmetered.has(q.kind)) projectedAgentRuns++;
				}
				if (page.length < 64) break;
			}
			for (const id of selectedIds) {
				const r = this.app.db.prepare("SELECT * FROM job_runs WHERE id = ?").get(id) as JobRun | undefined;
				if (r) {
					const p = this.execute(r).finally(() => this.activePromises.delete(p));
					this.activePromises.add(p);
				}
			}
		} finally {
			this.ticking = false;
		}
	}

	private claim(r: JobRun): boolean {
		// Claimed with a lease; a second claimer sees the changed state.
		const res = this.app.db.prepare("UPDATE job_runs SET state = 'running', lease_until = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?) WHERE id = ? AND state = 'queued'").run(new Date(Date.now() + LEASE_MS).toISOString(), nowIso(), r.id);
		return Number(res.changes) === 1;
	}

	private releaseActive(r: JobRun): void {
		this.active.delete(r.id);
		this.activeUnmetered.delete(r.id);
		const left = (this.activeByKind.get(r.kind) ?? 1) - 1;
		if (left > 0) this.activeByKind.set(r.kind, left);
		else this.activeByKind.delete(r.kind);
	}

	private async execute(r: JobRun, resumeText?: string): Promise<void> {
		if (!resumeText && !this.claim(r)) return;
		const continuation = resumeText ?? r.resume_text ?? undefined;
		this.active.add(r.id);
		this.activeByKind.set(r.kind, (this.activeByKind.get(r.kind) ?? 0) + 1);
		if (this.unmetered.has(r.kind)) this.activeUnmetered.add(r.id);
		this.app.emit({ type: "job", id: r.id, state: "running", kind: r.kind });
		const handler = this.handlers.get(r.kind);
		const renew = setInterval(() => this.app.db.prepare("UPDATE job_runs SET lease_until = ? WHERE id = ? AND state = 'running'").run(new Date(Date.now() + LEASE_MS).toISOString(), r.id), LEASE_MS / 3).unref();
		const payload = json<any>(r.payload_json, {});
		const ctx: JobContext = {
			run: r,
			payload,
			app: this.app,
			log: (line) => console.log(`[job ${r.id}] ${line}`),
			agent: (prompt, title, browser, signal) => this.agentTurn(r, continuation ?? prompt, title ?? payload.title ?? r.kind, browser, signal),
		};
		let result: JobResult;
		try {
			if (!continuation && !handler) throw new Error(`no handler for job kind ${r.kind}`);
			result = continuation ? await this.handlers.get("agent")!({ ...ctx, payload: { ...payload, prompt: continuation } }) : await handler!(ctx);
		} catch (e) {
			if (e instanceof CapReached) {
				// Waiting jobs queue for the next day, which starts at local midnight; one Inbox notice says so (§4.5).
				const tomorrow = new Date(nextMidnight().getTime() + 5 * 60_000);
				const changed = this.app.db.prepare("UPDATE job_runs SET state = 'queued', lease_until = ?, attempts = attempts - 1 WHERE id = ? AND state = 'running'").run(tomorrow.toISOString(), r.id);
				if (changed.changes) {
					this.recordModels(r.id, { failures: [{ class: "budget", action: "wait", until: tomorrow.toISOString(), message: "Reelix's daily limit for background work is reached" }] });
					addInbox(this.app, { kind: "notice", title: tr(this.app, "jobs.capTitle"), body: tr(this.app, "jobs.capBody", { limit: capText(this.app) }), dedupeKey: `cap:${spendDay()}` });
				}
				clearInterval(renew);
				this.releaseActive(r);
				return;
			}
			if (e instanceof Postpone) {
				const changed = this.app.db.prepare("UPDATE job_runs SET state = 'queued', lease_until = ?, attempts = attempts - 1, summary = ? WHERE id = ? AND state = 'running'").run(e.until.toISOString(), this.app.redact(e.message).slice(0, 4000), r.id);
				clearInterval(renew);
				this.releaseActive(r);
				if (changed.changes) this.app.emit({ type: "job", id: r.id, state: "queued", kind: r.kind });
				return;
			}
			result = { state: "failed", summary: errorMessage(e) };
		}
		clearInterval(renew);
		this.releaseActive(r);
		const summary = this.app.redact(result.summary).slice(0, 4000);
		const changed =
			result.state === "parked"
				? this.app.db.prepare("UPDATE job_runs SET state = 'parked', summary = ?, lease_until = NULL, parked_inbox_id = ?, resume_text = NULL, finished_at = NULL WHERE id = ? AND state = 'running'").run(summary, result.parkedOn ?? null, r.id)
				: this.app.db.prepare("UPDATE job_runs SET state = ?, summary = ?, lease_until = NULL, parked_inbox_id = NULL, resume_text = NULL, finished_at = ? WHERE id = ? AND state = 'running'").run(result.state, summary, nowIso(), r.id);
		if (changed.changes) this.app.emit({ type: "job", id: r.id, state: result.state, kind: r.kind });
		if (changed.changes && result.state === "parked" && result.parkedOn) {
			const item = getInbox(this.app, result.parkedOn);
			if (item && item.status === "answered") {
				const onAnswer = this.kindOptions.get(r.kind)?.onAnswer;
				if (onAnswer) {
					const parkedRun = this.app.db.prepare("SELECT * FROM job_runs WHERE id = ?").get(r.id) as JobRun | undefined;
					if (parkedRun) onAnswer(parkedRun, item);
				} else {
					void this.resume(r.id, item.answer ?? "", item.title);
				}
			}
		}
		if (this.phase === "running") setImmediate(() => void this.tick());
	}

	private jobThread(r: JobRun, title: string): ThreadRow {
		const existing = this.app.db.prepare("SELECT * FROM threads WHERE job_run_id = ?").get(r.id) as ThreadRow | undefined;
		const kind = this.kindOptions.get(r.kind)?.session ?? "job";
		if (existing && existing.kind !== kind) throw new ReelixError("not_allowed", "The owner continued this job in chat.");
		// Named by the job alone: the thread list marks a job's conversation with its own icon, in every language.
		return existing ?? this.host.createThread(title.slice(0, 80), kind, { job_run_id: r.id });
	}

	private async agentTurn(r: JobRun, prompt: string, title: string, browser?: InternalBrowserGrant, signal?: AbortSignal): Promise<AgentOutcome> {
		if (this.host.spendToday().reached) throw new CapReached();
		if (!this.host.runtime) throw new Error("the agent is not available");
		const t = this.jobThread(r, title);
		if (!browser) return this.turnToEnd(r, t, prompt, signal);
		// The browser a plugin handed this turn, for this turn alone (docs/plugins.md §10.5).
		this.host.browserGrants.set(t.id, browser);
		try {
			return await this.turnToEnd(r, t, prompt, signal);
		} finally {
			this.host.browserGrants.delete(t.id);
		}
	}

	private async turnToEnd(r: JobRun, t: ThreadRow, prompt: string, signal?: AbortSignal): Promise<AgentOutcome> {
		let out = await this.host.runToEnd(t.id, prompt, signal);
		// The model failed before finishing: the role's next model takes the task over, each model once (docs/models.md).
		const failures: ModelFailure[] = [];
		while (out.failure && !out.parkedOn && failures.length < MAX_MODELS_PER_TURN) {
			signal?.throwIfAborted();
			failures.push(out.failure);
			let next: string | undefined;
			try {
				next = this.host.modelFor("job")?.spec;
			} catch {
				next = undefined;
			}
			if (!next || failures.some((f) => f.model === next)) break;
			out = await this.host.runToEnd(t.id, "The model you were running on failed before finishing. Continue the task from where it stopped.", signal);
		}
		const row = this.host.getThread(t.id);
		if (row?.session_file) this.app.db.prepare("UPDATE job_runs SET session_file = ? WHERE id = ?").run(row.session_file, r.id);
		if (out.model || failures.length) this.recordModels(r.id, { model: out.failure ? undefined : out.model, failures: out.failure && !failures.includes(out.failure) ? [...failures, out.failure] : failures });
		if (out.failure && !out.parkedOn) return { state: "failed", text: out.text || `The model failed (${out.failure.class}): ${out.failure.message}` };
		return { state: out.state, text: out.text, parkedOn: out.parkedOn };
	}

	/** The job record's model line: the model that did the work, and the ones that failed before it, with why. */
	private recordModels(runId: string, record: JobModels): void {
		this.app.db.prepare("UPDATE job_runs SET models_json = ? WHERE id = ?").run(JSON.stringify(record), runId);
	}

	/** The owner answered the question a run waits on: its kind decides, or the run resumes. */
	private answered(item: InboxItem): void {
		const r = this.app.db.prepare("SELECT * FROM job_runs WHERE id = ?").get(item.job_run_id) as JobRun | undefined;
		if (!r || r.state !== "parked") return;
		if (r.parked_inbox_id && r.parked_inbox_id !== item.id) return;
		if (!r.parked_inbox_id && item.kind === "notice") return;
		const onAnswer = this.kindOptions.get(r.kind)?.onAnswer;
		if (onAnswer) {
			onAnswer(r, item);
			return;
		}
		void this.resume(item.job_run_id!, item.answer ?? "", item.title);
	}

	/** The owner answered a parked job's question: queue its continuation so tick() enforces concurrency. */
	async resume(jobRunId: string, answer: string, question: string): Promise<void> {
		const r = this.app.db.prepare("SELECT * FROM job_runs WHERE id = ?").get(jobRunId) as JobRun | undefined;
		if (!r || r.state !== "parked") return;
		const thread = this.app.db.prepare("SELECT * FROM threads WHERE job_run_id = ?").get(jobRunId) as ThreadRow | undefined;
		if (thread && thread.kind !== "job") return; // the owner took it into chat
		const resumeText = `The owner answered your question "${question}": ${answer}\nContinue the task.`;
		const res = this.app.db
			.prepare("UPDATE job_runs SET state = 'queued', lease_until = NULL, parked_inbox_id = NULL, resume_text = ? WHERE id = ? AND state = 'parked'")
			.run(resumeText, jobRunId);
		if (Number(res.changes) === 1) {
			this.app.emit({ type: "job", id: jobRunId, state: "queued", kind: r.kind });
			if (this.phase === "running") setImmediate(() => void this.tick());
		}
	}

	/**
	 * "Continue in chat": the job's conversation becomes an ordinary chat conversation (§4.5). Not while its run works;
	 * a run that waits or is queued ends here, so the job never writes into it again. Never an outside agent's ask:
	 * it would get a shell. A conversation continued before is returned as it is.
	 */
	continueInChat(jobRunId: string): ThreadRow {
		const db = this.app.db;
		db.exec("BEGIN IMMEDIATE");
		let t: ThreadRow;
		let endedKind: string | undefined;
		let dismissed: { id: string }[] = [];
		try {
			const row = db.prepare("SELECT * FROM threads WHERE job_run_id = ?").get(jobRunId) as ThreadRow | undefined;
			if (!row) throw new ReelixError("not_found", "The job's conversation is not available.");
			if (row.kind === "mcp") throw new ReelixError("not_allowed", "Another agent's request is never continued in chat.");
			t = row;
			if (t.kind === "job") {
				const run = db.prepare("SELECT state, kind FROM job_runs WHERE id = ?").get(jobRunId) as { state: string; kind: string } | undefined;
				if (run?.state === "running" || this.active.has(jobRunId) || this.host.isRunning(t.id)) throw new ReelixError("job_running", "The job is still working: continue once it has stopped.");
				const at = nowIso();
				db.prepare("UPDATE threads SET kind = 'chat', archived = 0, updated_at = ? WHERE id = ?").run(at, t.id);
				const ended = db.prepare("UPDATE job_runs SET state = 'succeeded', summary = COALESCE(summary, '') || ' (continued in chat)', lease_until = NULL, finished_at = ? WHERE id = ? AND state IN ('parked', 'queued')").run(at, jobRunId);
				if (ended.changes) endedKind = run?.kind;
				dismissed = db.prepare("UPDATE inbox SET status = 'dismissed', answered_at = ? WHERE job_run_id = ? AND status = 'open' RETURNING id").all(at, jobRunId) as { id: string }[];
			}
			db.exec("COMMIT");
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
		if (t.kind !== "job") return t;
		this.host.refreshThreadSession(t.id);
		for (const { id } of dismissed) this.app.emit({ type: "inbox", id, status: "dismissed" });
		if (endedKind) this.app.emit({ type: "job", id: jobRunId, state: "succeeded", kind: endedKind });
		return this.host.getThread(t.id)!;
	}

	list(): { jobs: unknown[]; runs: unknown[] } {
		return {
			jobs: this.app.db.prepare("SELECT * FROM jobs ORDER BY id").all(),
			runs: this.app.db.prepare("SELECT r.*, t.id AS thread_id FROM job_runs r LEFT JOIN threads t ON t.job_run_id = r.id ORDER BY r.created_at DESC LIMIT 100").all(),
		};
	}

	runNow(jobId: string): { id: string } {
		const j = this.app.db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
		if (!j) throw new Error("no such job");
		return { id: this.enqueue(j.kind, json(j.payload_json, {}), { jobId, dedupe: `sched:${jobId}` }) };
	}

	summary(): { queued: number; running: number; parked: number } {
		const c = (s: string) => (this.app.db.prepare("SELECT COUNT(*) n FROM job_runs WHERE state = ?").get(s) as { n: number }).n;
		return { queued: c("queued"), running: c("running"), parked: c("parked") };
	}
}

/**
 * HH:MM local time on the calendar day `days` after `from`'s. The day is settled first and its time built on it, so
 * a clock change on another day never moves the hour. A time the day skips (02:30 when clocks go forward) is the
 * same moment an hour later by the clock; a time it has twice is the first.
 */
const localTime = (from: Date, days: number, hours: number, minutes: number) => new Date(from.getFullYear(), from.getMonth(), from.getDate() + days, hours, minutes, 0, 0);

const WEEKDAY_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
	let fmt = zoneFormatters.get(timeZone);
	if (!fmt) {
		validateTimeZone(timeZone);
		fmt = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			weekday: "short",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		zoneFormatters.set(timeZone, fmt);
	}
	return fmt;
}

function zoneParts(date: Date, fmt: Intl.DateTimeFormat) {
	const parts = fmt.formatToParts(date);
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	return {
		year: Number(get("year")),
		month: Number(get("month")),
		day: Number(get("day")),
		weekday: WEEKDAY_MAP[get("weekday")] ?? 0,
		hour: Number(get("hour")) % 24,
		minute: Number(get("minute")),
		second: Number(get("second")),
	};
}

function zonedTime(base: { year: number; month: number; day: number }, days: number, hours: number, minutes: number, fmt: Intl.DateTimeFormat): Date {
	const desiredAsUtc = Date.UTC(base.year, base.month - 1, base.day + days, hours, minutes, 0, 0);
	let candidate = desiredAsUtc;
	const seen = new Set<number>([candidate]);
	for (let i = 0; i < 4; i++) {
		const p = zoneParts(new Date(candidate), fmt);
		const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
		const diff = desiredAsUtc - localAsUtc;
		if (diff === 0) {
			// Repeated fall-back hour: prefer the first occurrence.
			const earlier = candidate - 3_600_000;
			const ep = zoneParts(new Date(earlier), fmt);
			const earlierAsUtc = Date.UTC(ep.year, ep.month - 1, ep.day, ep.hour, ep.minute, ep.second, 0);
			return new Date(earlierAsUtc === desiredAsUtc ? earlier : candidate);
		}
		const prev = candidate;
		candidate += diff;
		if (seen.has(candidate)) {
			// Skipped spring-forward hour: pick the instant after the gap (matching local Date semantics).
			return new Date(Math.max(prev, candidate));
		}
		seen.add(candidate);
	}
	return new Date(candidate);
}

/** "daily HH:MM", "weekly <day> HH:MM" (in `timeZone` or the server's local time; day is sun … sat) or "every Nm". */
export function nextRunAt(schedule: string, from = new Date(), timeZone?: string): string {
	const d = /^daily (\d{1,2}):(\d{2})$/.exec(schedule);
	if (d) {
		const hours = Number(d[1]);
		const minutes = Number(d[2]);
		validateScheduleTime(`${d[1]!.padStart(2, "0")}:${d[2]!}`);
		if (timeZone) {
			const fmt = zoneFormatter(timeZone);
			const base = zoneParts(from, fmt);
			const at = (days: number) => zonedTime(base, days, hours, minutes, fmt);
			return (at(0) > from ? at(0) : at(1)).toISOString();
		}
		const at = (days: number) => localTime(from, days, hours, minutes);
		return (at(0) > from ? at(0) : at(1)).toISOString();
	}
	const w = /^weekly (\w{3}) (\d{1,2}):(\d{2})$/.exec(schedule);
	if (w && WEEKDAYS.includes(w[1] as Weekday)) {
		const hours = Number(w[2]);
		const minutes = Number(w[3]);
		validateScheduleTime(`${w[2]!.padStart(2, "0")}:${w[3]!}`);
		if (timeZone) {
			const fmt = zoneFormatter(timeZone);
			const base = zoneParts(from, fmt);
			const ahead = (WEEKDAYS.indexOf(w[1] as Weekday) - base.weekday + 7) % 7;
			const at = (days: number) => zonedTime(base, days, hours, minutes, fmt);
			return (at(ahead) > from ? at(ahead) : at(ahead + 7)).toISOString();
		}
		const ahead = (WEEKDAYS.indexOf(w[1] as Weekday) - from.getDay() + 7) % 7;
		const at = (days: number) => localTime(from, days, hours, minutes);
		return (at(ahead) > from ? at(ahead) : at(ahead + 7)).toISOString();
	}
	const e = /^every (\d+)m$/.exec(schedule);
	if (e) return new Date(from.getTime() + Number(e[1]) * 60_000).toISOString();
	throw new Error(`bad schedule "${schedule}"`);
}
