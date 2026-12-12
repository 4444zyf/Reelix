import i18n from "./i18n";
import { weekdayName } from "./utils";

/**
 * Words for what the ledger and the job runner record in ids: operations (`follow.add`), actors (`owner:web`,
 * `agent:th_…`, `job:…`, `plugin:<id>`), job kinds (`follow_tick`, `<plugin>.<name>`) and schedules
 * (`every 10m`, `daily 03:30`, `weekly sun 09:00`). Anything not known here gets a readable fallback, never the bare id alone.
 */

/** A plugin id → its readable name, for actors and job kinds that name a plugin. */
export type PluginNames = (id: string) => string;

const own = (key: string, vars?: Record<string, unknown>): string | undefined => (i18n.exists(`activity:${key}`, vars as never) ? String(i18n.t(`activity:${key}` as never, vars as never)) : undefined);

/** `subtitle.translate_standing` → "Subtitle translate standing": the last resort for an operation or job nobody named. */
const humanize = (id: string) => {
	const s = id.replace(/[._:]+/g, " ").trim();
	return s.charAt(0).toUpperCase() + s.slice(1);
};

/** What an operation does, in the owner's words ("Follow a show"). */
export function opLabel(op: string, plugins?: PluginNames): string {
	const known = own(`ledger.ops.${op.replace(/\./g, "_")}`);
	if (known) return known;
	const dot = op.indexOf(".");
	// A plugin's own operation: `<plugin>.<name>`.
	if (dot > 0 && plugins) return own("ledger.pluginOp", { plugin: plugins(op.slice(0, dot)), name: humanize(op.slice(dot + 1)) })!;
	return humanize(op);
}

/** Who did it: you (and where), the assistant, a background job, a plugin, another agent (`client`: its name), Reelix itself. */
export function actorLabel(actor: string, plugins?: PluginNames, client?: string | null): string {
	const [kind, rest = ""] = actor.split(/:(.*)/s);
	if (kind === "owner") return rest === "web" ? own("ledger.actors.you")! : rest === "cli" ? own("ledger.actors.youCli")! : own("ledger.actors.youVia", { channel: humanize(rest) })!;
	if (kind === "channel") return own("ledger.actors.channel", { channel: humanize(rest) })!;
	if (kind === "agent") return own("ledger.actors.agent")!;
	if (kind === "job") return own("ledger.actors.job")!;
	if (kind === "plugin") return own("ledger.actors.plugin", { name: plugins ? plugins(rest) : rest })!;
	if (kind === "system") return own("ledger.actors.system")!;
	if (kind === "mcp" && client) return own("ledger.actors.mcp", { name: client })!;
	return humanize(actor);
}

/** What kind of background job this is ("Check followed shows"). */
export function jobKindLabel(kind: string, plugins?: PluginNames): string {
	const known = own(`jobs.kinds.${kind}`);
	if (known) return known;
	const dot = kind.indexOf(".");
	if (dot > 0) return own("jobs.pluginJob", { plugin: plugins ? plugins(kind.slice(0, dot)) : kind.slice(0, dot), name: humanize(kind.slice(dot + 1)) })!;
	return humanize(kind);
}

/** When a scheduled job runs ("Every 10 minutes", "Every day at 03:30"). */
export function scheduleLabel(schedule: string | null | undefined): string {
	if (!schedule) return own("jobs.once")!;
	const daily = /^daily (\d{1,2}):(\d{2})$/.exec(schedule);
	if (daily) return own("jobs.daily", { time: `${daily[1]!.padStart(2, "0")}:${daily[2]}` })!;
	const weekly = /^weekly (\w{3}) (\d{1,2}):(\d{2})$/.exec(schedule);
	if (weekly) return own("jobs.weekly", { day: weekdayName(weekly[1]!), time: `${weekly[2]!.padStart(2, "0")}:${weekly[3]}` })!;
	const every = /^every (\d+)m$/.exec(schedule);
	if (every) {
		const m = Number(every[1]);
		return m % 60 === 0 ? own("jobs.everyHours", { count: m / 60 })! : own("jobs.everyMinutes", { count: m })!;
	}
	return schedule;
}

/** A job run's name: the title it was given when it was queued (already in the owner's language), else its kind. */
export function jobRunLabel(run: { kind: string; payload_json?: string | null }, plugins?: PluginNames): string {
	try {
		const title = (JSON.parse(run.payload_json ?? "{}") as { title?: unknown }).title;
		if (typeof title === "string" && title.trim()) return title;
	} catch {
		/* not JSON: fall back to the kind */
	}
	return jobKindLabel(run.kind, plugins);
}
