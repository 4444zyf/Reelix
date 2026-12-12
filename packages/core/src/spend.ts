import { existsSync, readFileSync } from "node:fs";
import YAML from "yaml";
import type { Reelix } from "./app.ts";
import { kvGet, kvSet } from "./db.ts";
import { tr } from "./i18n.ts";
import { addInbox } from "./inbox.ts";

/**
 * What the owner's models cost, per day and scope (§4.5, docs/plugins.md §10.2): `chat`, `background`,
 * `translation` (glossary and review), `suggestions`, `watch` (docs/watch-along.md §7), `plugin:<id>` for what a plugin spent or ran, and
 * `mcp:<client>` for what another agent's asks spent (docs/mcp-server.md §5.4).
 * A day is the local date, so every daily limit resets at local midnight.
 */
export type SpendScope = "chat" | "background" | "translation" | "suggestions" | "watch" | `plugin:${string}` | `mcp:${string}`;

export function spendDay(at = new Date()): string {
	const two = (n: number) => String(n).padStart(2, "0");
	return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** The next local midnight, when the daily limits reset. */
export function nextMidnight(from = new Date()): Date {
	const d = new Date(from);
	d.setHours(24, 0, 0, 0);
	return d;
}

/** Add what one model answer cost (pi's `usage`) to a scope's day. */
export function recordSpend(app: Reelix, scope: SpendScope, usage: { cost?: { total?: number }; totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined): void {
	if (!usage) return;
	const usd = Number(usage.cost?.total ?? 0) || 0;
	const tokens = Number(usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)) || 0;
	app.db.prepare("INSERT INTO spend (day, scope, usd, tokens) VALUES (?, ?, ?, ?) ON CONFLICT(day, scope) DO UPDATE SET usd = usd + excluded.usd, tokens = tokens + excluded.tokens").run(spendDay(), scope, usd, tokens);
}

export function spentToday(app: Reelix, scope: SpendScope): { usd: number; tokens: number } {
	const r = app.db.prepare("SELECT usd, tokens FROM spend WHERE day = ? AND scope = ?").get(spendDay(), scope) as { usd: number; tokens: number } | undefined;
	return { usd: r?.usd ?? 0, tokens: r?.tokens ?? 0 };
}

/** A daily cap of 0 (or less) is no cap: only a positive one can be reached (#23). Each cap is checked on its own. */
export function overCap(spent: number, cap: number): boolean {
	return cap > 0 && spent >= cap;
}

/** The daily limits before 0 meant unlimited, as every saved config.yaml holds them unless the owner changed them. */
const OLD_DEFAULTS = { background_daily_usd: 1, background_daily_tokens: 2_000_000, plugin_daily_usd: 0.25, suggestions_daily_usd: 0.25 } as const;
const UPGRADED = "limits.unlimited_by_default";

/**
 * Once, on the first start after 0 became "unlimited" (#23), read from what config.yaml holds, not from the defaults.
 * Every saved file holds every limit, so a limit still at its old default cannot be told from one the owner chose: it
 * becomes unlimited, and the notice names it so the owner can set it again. A 0 the owner wrote used to stop model use
 * and now means unlimited: the same notice says so.
 */
export function upgradeDailyLimits(app: Reelix, ownZeros: string[]): void {
	if (kvGet(app.db, UPGRADED)) return;
	// Without a saved config.yaml this is a new data folder: its limits are the new defaults, nothing to carry over.
	if (existsSync(app.paths.config)) {
		const saved = ((YAML.parse(readFileSync(app.paths.config, "utf8")) ?? {}) as { limits?: Record<string, unknown> }).limits ?? {};
		const keys = Object.keys(OLD_DEFAULTS) as (keyof typeof OLD_DEFAULTS)[];
		const zeros = [...keys.filter((k) => saved[k] === 0), ...ownZeros];
		const changed = keys.filter((k) => saved[k] === OLD_DEFAULTS[k]);
		for (const k of changed) app.setConfig(`limits.${k}`, 0);
		const body = [changed.length ? tr(app, "limits.changedBody", { which: changed.map((k) => `${k} (${OLD_DEFAULTS[k]})`).join(", ") }) : "", zeros.length ? tr(app, "limits.zeroBody", { which: zeros.join(", ") }) : ""].filter(Boolean).join("\n\n");
		if (body) addInbox(app, { kind: "notice", title: tr(app, "limits.upgradeTitle"), body, dedupeKey: UPGRADED });
	}
	kvSet(app.db, UPGRADED, new Date().toISOString());
}

/** The background caps that are set, in words for a notice: "$5", "2,000,000 tokens" or both. */
export function capText(app: Reelix): string {
	const l = app.config.limits;
	const parts = [l.background_daily_usd > 0 ? `$${l.background_daily_usd}` : "", l.background_daily_tokens > 0 ? tr(app, "limits.tokens", { n: l.background_daily_tokens.toLocaleString("en") }) : ""];
	return parts.filter(Boolean).join(" / ");
}
