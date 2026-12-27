import { AsyncLocalStorage } from "node:async_hooks";
import type { OperationPreview } from "@reelix/plugin";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import type { Reelix } from "./app.ts";
import { consumeApproval } from "./approvals.ts";
import { json } from "./db.ts";
import { ReelixError, errorMessage, newId, nowIso } from "./util.ts";

export type Effect = "read" | "write" | "destructive" | "admin";

export type OpCtx = {
	app: Reelix;
	/** owner:web | owner:cli | owner:<chat channel> | agent:<thread> | agent:cli | agent:socket | job:<run> | plugin:<id> | mcp:<client>[:<run>] */
	actor: string;
	requestId: string;
	signal?: AbortSignal;
	progress?: (text: string) => void;
	/** Work to schedule after the ledger and the operation’s response are complete. */
	afterAnswer?: (fn: () => void) => void;
	/** Set for a signed-in browser's request. `origin` is present only after passing `originAllowed`. */
	request?: { origin?: string };
};

export type ReconcileResult = { status: "succeeded" | "failed" | "unknown"; output?: unknown; error?: string } | undefined;

export type Operation<S extends TSchema = TSchema, O = unknown> = {
	name: string; // "download.add"
	summary: string;
	description?: string;
	effect: Effect;
	/** An `admin` operation the agent and jobs may run too (docs/plugins.md §11.2). */
	agentMay?: boolean;
	input: S;
	run(ctx: OpCtx, input: Static<S>): Promise<O>;
	/** How to find out whether an interrupted run took effect (§6.2). */
	reconcile?(ctx: OpCtx, input: Static<S>): Promise<ReconcileResult>;
	/** Compact text for the model and the terminal. Defaults to JSON. A plugin in its own process answers it over the channel, so it may be a promise (docs/plugins.md §11.7). */
	toText?(output: O, input: Static<S>): string | Promise<string>;
	/** Exposed as a typed agent tool under this name (§4.2). */
	tool?: string;
	/** Positional CLI arguments, in order. */
	positional?: string[];
	/** What the ledger keeps of the input, when part of it must never be stored (a secret's value). */
	recordInput?(input: Static<S>): unknown;
	/** What the ledger keeps of the output, when part of it must never be stored (a one-time code). */
	recordOutput?(output: O): unknown;
	/** What a repeat of the same request answers, where `recordOutput` kept less than the caller needs: made again from what was kept. */
	replay?(ctx: OpCtx, kept: unknown): Promise<O>;
	/** What it would do, without doing it: how a step of a proposal is shown and checked again (docs/plugins.md §10.3). */
	preview?(ctx: OpCtx, input: Static<S>): Promise<OperationPreview>;
	/** A plugin's card kind (`<plugin>.<kind>`) that shows its result in chat (docs/plugins.md §12.3). */
	card?: string;
	/** Title this action concerns, for the Activity view. */
	titleOf?(input: Static<S>, output?: O): string | undefined;
	/** The plugin that registered it; absent for Reelix's own operations. */
	plugin?: string;
	/** Keep the activation alive until the operation’s response and ledger have settled. */
	trackOperation?<T>(run: () => Promise<T>): Promise<T>;
};

/** What `/api/ops` says about an operation: everything the CLI needs to list, parse and label it. */
export type OperationInfo = Pick<Operation, "name" | "summary" | "description" | "effect" | "agentMay" | "input" | "tool" | "positional" | "plugin">;

export const operationInfo = (o: Operation): OperationInfo => ({ name: o.name, summary: o.summary, description: o.description, effect: o.effect, agentMay: o.agentMay, input: o.input, tool: o.tool, positional: o.positional, plugin: o.plugin });

const declared: Operation[] = [];
let sealed = false;

/** Declare one of core's own operations. Only while core is being imported; see `CORE_OPERATIONS`. */
export function defineOperation<S extends TSchema, O>(op: Operation<S, O>): Operation<S, O> {
	if (sealed) throw new Error(`${op.name}: core's operations are fixed; add it to the app's registry`);
	if (declared.some((d) => d.name === op.name)) throw new Error(`duplicate operation ${op.name}`);
	declared.push(op as unknown as Operation);
	return op;
}

/** End of core's declarations: the list every app's registry starts from. */
export function sealCoreOperations(): readonly Operation[] {
	sealed = true;
	return Object.freeze([...declared]);
}

/** The operations of one running Reelix: core's, then the server's and its plugins' (docs/plugins.md §15). */
export class OperationRegistry {
	private entries = new Map<string, Operation>();

	constructor(core: readonly Operation[]) {
		for (const op of core) this.entries.set(op.name, op);
	}

	get(name: string): Operation | undefined {
		return this.entries.get(name);
	}

	list(): Operation[] {
		return [...this.entries.values()].sort((a, b) => a.name.localeCompare(b.name));
	}

	/** Returns the step that removes it again. */
	add<S extends TSchema, O>(op: Operation<S, O>): () => void {
		if (this.entries.has(op.name)) throw new Error(`there is already an operation named ${op.name}`);
		const entry = op as unknown as Operation;
		this.entries.set(op.name, entry);
		return () => {
			if (this.entries.get(op.name) === entry) this.entries.delete(op.name);
		};
	}

	/** First words of the operations that are not a plugin's: no plugin may take one as its id (§3). */
	reservedWords(): Set<string> {
		return new Set(this.list().filter((o) => !o.plugin).map((o) => o.name.split(".")[0]!));
	}
}

/** The mark an operation carries in `reelix help` and the agent's list. */
export function effectLabel(op: Pick<Operation, "effect" | "agentMay">): string {
	if (op.effect === "destructive") return " [destructive]";
	if (op.effect === "admin") return op.agentMay ? " [admin]" : " [owner only]";
	return "";
}

/**
 * What an outside agent may run (docs/mcp-server.md §4.2, §5.2): set by `mcp.ts`, which declares its operations after
 * this module is loaded. Until it is set, an `mcp:` actor runs nothing.
 */
type McpCheck = (app: Reelix, op: Operation, actor: string, input: unknown) => void;
let mcpCheck: McpCheck | undefined;
export function setMcpCheck(check: McpCheck): void {
	mcpCheck = check;
}

/** Who may run what (docs/plugins.md §11.2). */
function checkActor(op: Operation, actor: string): void {
	if (op.name === "library.remove" && actor.startsWith("mcp:")) throw new ReelixError("not_allowed", "library.remove is not available to other agents.");
	if (op.effect !== "admin" || actor.startsWith("owner:")) return;
	if (actor.startsWith("plugin:")) throw new ReelixError("owner_only", `${op.name} changes how Reelix is set up; plugins can never run it.`);
	if (actor.startsWith("mcp:")) throw new ReelixError("owner_only", `${op.name} changes how Reelix is set up; other agents can never run it.`);
	if (!op.agentMay) throw new ReelixError("owner_only", `${op.name} is for the owner only. Use the web UI, or run \`reelix ${op.name.replace(/\./g, " ")}\` yourself in a real terminal (commands from scripts, pipes and the agent's shell do not count).`);
}

export type OpResult = { output: unknown; text: string; actionId?: number; repeated?: boolean };

/** Fill defaults, coerce CLI strings, validate. */
export function prepareInput(op: Operation, raw: unknown): unknown {
	let v: unknown = Value.Clone((raw ?? {}) as object);
	v = Value.Default(op.input, v);
	v = Value.Convert(op.input, v);
	v = Value.Clean(op.input, v);
	const errors = [...Value.Errors(op.input, v)];
	if (errors.length) {
		throw new ReelixError(
			"invalid_input",
			`${op.name}: ` + errors.map((e) => `${((e as { instancePath?: string }).instancePath || "input").replace(/^\//, "")} ${e.message}`).join("; "),
		);
	}
	return v;
}

/**
 * The approval for an agent-run plugin operation includes the target it showed to the owner; so does any destructive
 * operation an outside agent's ask runs (docs/mcp-server.md §5.3).
 */
export async function destructiveApproval(op: Operation, ctx: OpCtx, input: unknown) {
	if ((!op.plugin && !ctx.actor.startsWith("mcp:")) || op.effect !== "destructive" || ctx.actor.startsWith("owner:") || ctx.actor.startsWith("plugin:")) return;
	const preview = await runAs(ctx.actor, async () => op.preview?.(ctx, input as never));
	return { target: preview?.target, text: preview?.text ?? op.summary };
}

/**
 * A proposal's step that no approval record covers may still run under a standing approval (docs/standing-approvals.md §6).
 * It is asked once the step's ledger row exists; what it grants holds until `release`, called once the run is settled.
 */
export type StandingGate = (actionId: number, operation: string, actor: string, input: unknown) => Promise<{ release(): void } | undefined>;

/**
 * Run an operation by name. `write` and `destructive` operations are recorded in the ledger
 * before they run and settled afterwards (§6.2). Re-sending the same request ID returns the
 * first result instead of running again.
 */
type RunOptions = { actor: string; requestId?: string; signal?: AbortSignal; progress?: (t: string) => void; request?: OpCtx["request"]; standing?: StandingGate };

/**
 * The actors of the operations running now, outermost first: whoever set off what a plugin does (docs/standing-approvals.md §6.1).
 * A chain is the host's word and nobody else's: it starts where the host names an origin (`originatedBy`) or where
 * someone other than a plugin runs an operation. Where there is none, nobody is known to stand behind what runs.
 */
const callers = new AsyncLocalStorage<readonly string[]>();

export const callerChain = (): readonly string[] => callers.getStore() ?? [];

/** In a chain where the host named nobody. It is no actor, so no check of a chain passes with it. */
const UNATTRIBUTED = "unattributed";

/** The host says whose work starts here: a plugin's own job, an agent's turn. Whatever led to it is left behind. */
export const originatedBy = <T>(actor: string, fn: () => T): T => callers.run([actor], fn);

/** The host says nobody stands behind what runs here: a plugin's code being loaded, a call of its process that answers no call of Reelix's. */
export const unattributed = <T>(fn: () => T): T => callers.run([UNATTRIBUTED], fn);

/** Run an operation's code, or a callback of it (its preview, its text), as `actor`. A plugin that acts where the host named no origin stays unattributed. */
function runAs<T>(actor: string, fn: () => T): T {
	const chain = callers.getStore();
	return callers.run(chain ? [...chain, actor] : actor.startsWith("plugin:") ? [UNATTRIBUTED, actor] : [actor], fn);
}

export async function runOperation(app: Reelix, name: string, rawInput: unknown, opts: RunOptions): Promise<OpResult> {
	const op = app.operations.get(name);
	if (!op) throw new ReelixError("unknown_operation", `No operation named "${name}". Run \`reelix help\` for the list.`);
	const run = () => runRegistered(app, op, rawInput, opts);
	return op.trackOperation ? op.trackOperation(run) : run();
}

async function runRegistered(app: Reelix, op: Operation, rawInput: unknown, opts: RunOptions): Promise<OpResult> {
	checkActor(op, opts.actor);
	const input = prepareInput(op, rawInput);
	if (opts.actor.startsWith("mcp:")) {
		opts.signal?.throwIfAborted();
		if (!mcpCheck) throw new ReelixError("not_allowed", `${op.name} is not available to other agents.`);
		mcpCheck(app, op, opts.actor, input);
	}
	const afterAnswer: (() => void)[] = [];
	const ctx: OpCtx = { app, actor: opts.actor, requestId: opts.requestId ?? newId("req_"), signal: opts.signal, progress: opts.progress, request: opts.request, afterAnswer: (fn) => afterAnswer.push(fn) };
	const textOf = async (o: unknown) => app.redact(op.toText ? await runAs(ctx.actor, async () => op.toText!(o as never, input as never)) : JSON.stringify(o, null, 1));

	if (op.effect === "read") {
		const output = await runAs(ctx.actor, () => op.run(ctx, input as never));
		return { output, text: await textOf(output) };
	}

	// Formatting is part of the response, so a broken renderer must not change the action's outcome.
	const render = async (output: unknown, fallback: unknown = output) => {
		try {
			return await textOf(output);
		} catch {
			return app.redact(JSON.stringify(fallback, null, 1));
		}
	};
	const read = app.db.prepare("SELECT id, status, output_json, error FROM actions WHERE request_id = ?");
	const claim = app.db.prepare("INSERT INTO actions (request_id, op, effect, actor, input_json, status, title_id, started_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(request_id) DO NOTHING RETURNING id");
	let started: string;
	let actionId: number;
	for (;;) {
		const existing = read.get(ctx.requestId);
		if (!existing) {
			const recorded = op.recordInput ? await runAs(ctx.actor, async () => op.recordInput!(input as never)) : input;
			started = nowIso();
			const inserted = claim.get(ctx.requestId, op.name, op.effect, ctx.actor, app.redact(JSON.stringify(recorded)), safeTitle(op, ctx.actor, input), started);
			if (!inserted) continue;
			actionId = Number(inserted.id);
			break;
		}
		const id = Number(existing.id);
		if (existing.status === "succeeded") {
			const kept = json(typeof existing.output_json === "string" ? existing.output_json : null, null);
			const output = op.replay ? await runAs(ctx.actor, () => op.replay!(ctx, kept)) : kept;
			return { output, text: await render(output, kept), actionId: id, repeated: true };
		}
		if (existing.status === "failed") throw new ReelixError("repeated_failure", `This request already ran and failed: ${existing.error}`);
		if (existing.status === "pending") throw new ReelixError("in_progress", "This request is already running.");
		const settled = await reconcileAction(app, id);
		if (settled === "unknown") throw new ReelixError("outcome_unknown", "An earlier attempt of this request has an unknown outcome and cannot be checked automatically. Look at the current state before retrying with a new request.");
		if (settled === "failed") {
			app.db.prepare("UPDATE actions SET request_id = request_id || ':' || id WHERE id = ? AND request_id = ?").run(id, ctx.requestId);
		}
	}

	let standing: { release(): void } | undefined;
	try {
		// Only the request that owns the ledger row can consume an approval.
		try {
			if (op.effect === "destructive" && ctx.actor.startsWith("plugin:") && !consumeApproval(app, op.name, input, ctx.actor)) {
				standing = await opts.standing?.(actionId, op.name, ctx.actor, input);
				if (!standing) throw new ReelixError("approval_required", `${op.name} is destructive; a plugin cannot run it without the owner's approval.`);
			}
			const approval = await destructiveApproval(op, ctx, input);
			if (ctx.actor.startsWith("mcp:")) ctx.signal?.throwIfAborted();
			if (approval && !consumeApproval(app, op.name, input, ctx.actor, approval.target)) {
				throw new ReelixError("approval_required", `${op.name} needs the owner's approval.`);
			}
		} catch (error) {
			app.db.prepare("DELETE FROM actions WHERE id = ?").run(actionId);
			standing?.release();
			standing = undefined;
			throw error;
		}

		app.emit({ type: "action", action: { id: actionId, op: op.name, actor: ctx.actor, status: "pending", started_at: started } });
		let output: unknown;
		try {
			output = await runAs(ctx.actor, () => op.run(ctx, input as never));
		} catch (e) {
			// A timeout or cancellation leaves the outcome unknown; a refusal is a failure.
			const unknown = ctx.signal?.aborted || (e instanceof ReelixError && (e.code === "network_timeout" || e.code === "outcome_unknown"));
			const status = unknown ? "unknown" : "failed";
			app.db.prepare("UPDATE actions SET status = ?, error = ?, finished_at = ? WHERE id = ?").run(status, app.redact(errorMessage(e)), nowIso(), actionId);
			app.emit({ type: "action", action: { id: actionId, op: op.name, actor: ctx.actor, status } });
			throw e;
		}

		let outputJson = "null";
		try {
			const kept = op.recordOutput ? await runAs(ctx.actor, async () => op.recordOutput!(output)) : output;
			outputJson = app.redact(JSON.stringify(kept ?? null));
		} catch {
			// A broken output recorder must not store values it would normally omit.
		}
		app.db.prepare("UPDATE actions SET status = 'succeeded', output_json = ?, finished_at = ?, title_id = COALESCE(?, title_id) WHERE id = ?").run(outputJson, nowIso(), safeTitle(op, ctx.actor, input, output), actionId);
		app.emit({ type: "action", action: { id: actionId, op: op.name, actor: ctx.actor, status: "succeeded" } });
		return { output, text: await render(output, json(outputJson, null)), actionId };
	} finally {
		standing?.release();
		for (const fn of afterAnswer) setImmediate(fn);
	}
}

function safeTitle(op: Operation, actor: string, input: unknown, output?: unknown): string | null {
	try {
		return runAs(actor, () => op.titleOf?.(input as never, output as never)) ?? null;
	} catch {
		return null;
	}
}

/** Settle one `unknown` (or crashed `pending`) entry using the operation's own reconcile step. */
export async function reconcileAction(app: Reelix, id: number): Promise<"succeeded" | "failed" | "unknown"> {
	const row = app.db.prepare("SELECT * FROM actions WHERE id = ?").get(id) as Record<string, any> | undefined;
	if (!row) return "unknown";
	// A plugin's operation whose plugin is not here cannot be checked: the action stays unknown.
	const op = app.operations.get(row.op);
	if (!op?.reconcile) {
		app.db.prepare("UPDATE actions SET status = 'unknown' WHERE id = ? AND status = 'pending'").run(id);
		return "unknown";
	}
	try {
		// Under the actor the ledger recorded: an operation that belongs to one job finds that job again (film_night.fetch).
		const r = await op.reconcile({ app, actor: row.actor, requestId: row.request_id }, json(row.input_json, {}) as never);
		if (!r) {
			app.db.prepare("UPDATE actions SET status = 'unknown' WHERE id = ?").run(id);
			return "unknown";
		}
		app.db.prepare("UPDATE actions SET status = ?, output_json = COALESCE(?, output_json), error = ?, finished_at = CASE WHEN ? = 'unknown' THEN finished_at ELSE COALESCE(finished_at, ?) END WHERE id = ?").run(r.status, r.output === undefined ? null : app.redact(JSON.stringify(r.output)), r.error ?? null, r.status, nowIso(), id);
		return r.status;
	} catch {
		return "unknown";
	}
}

/** On start-up: anything still `pending` was interrupted. Reconcile it and every `unknown`. */
export async function reconcileOnStartup(app: Reelix): Promise<{ settled: number; unknown: number }> {
	const { reconcileLibraryMoves } = await import("./library.ts");
	await reconcileLibraryMoves(app);
	app.db.prepare("UPDATE actions SET status = 'unknown', error = COALESCE(error, 'interrupted by a restart') WHERE status = 'pending'").run();
	const rows = app.db.prepare("SELECT id FROM actions WHERE status = 'unknown' AND started_at > datetime('now', '-7 days')").all() as { id: number }[];
	let settled = 0;
	for (const r of rows) if ((await reconcileAction(app, r.id)) !== "unknown") settled++;
	return { settled, unknown: rows.length - settled };
}
