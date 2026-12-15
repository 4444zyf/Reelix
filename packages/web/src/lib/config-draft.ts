/** The values of a settings form: what is saved, and what the owner has changed and not saved yet (components/settings/form.tsx). */

export const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * A draft value after the saved one moved from `was` to `now` under it (another form saved, a sign-in chose its
 * proxy). What the owner had not touched follows the save; what they had changed stays theirs. A set of named
 * entries is carried entry by entry, so a new entry saved elsewhere is not lost when this form saves its own.
 */
export function carry(was: unknown, now: unknown, mine: unknown): unknown {
	if (same(mine, was)) return now;
	if (!isRecord(was) || !isRecord(now) || !isRecord(mine)) return mine;
	const out: Record<string, unknown> = {};
	for (const k of new Set([...Object.keys(now), ...Object.keys(mine)])) {
		const v = carry(was[k], now[k], mine[k]);
		if (v !== undefined) out[k] = v;
	}
	return out;
}
