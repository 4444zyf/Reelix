import type { Card } from "./types";

type Keyed = { key: string; card: Card };

/**
 * The cards one reply shows (docs/2026-11-17-reelix-design.md §7.2, "What a reply shows"):
 * - one card per download: of several cards showing the same download, the last stays; a list leaves out the
 *   downloads a later card shows, and goes when none is left;
 * - the search's own release card folds when the reply has the agent's own release card.
 */
export function replyCards(cards: Keyed[]): Keyed[] {
	const seen = new Set<string>();
	const kept: Keyed[] = [];
	for (const k of [...cards].reverse()) {
		const c = k.card as Record<string, any>;
		if (c.kind === "progress" && typeof c.hash === "string") {
			if (seen.has(c.hash)) continue;
			seen.add(c.hash);
		} else if (c.kind === "downloads" && Array.isArray(c.downloads) && c.downloads.length) {
			const rest = (c.downloads as { hash: string }[]).filter((d) => !seen.has(d.hash));
			if (!rest.length) continue;
			for (const d of rest) seen.add(d.hash);
			kept.push(rest.length === c.downloads.length ? k : { ...k, card: { ...k.card, downloads: rest } });
			continue;
		}
		kept.push(k);
	}
	kept.reverse();
	const chosen = kept.some((k) => k.card.kind === "releases" && !(k.card as Record<string, unknown>).search);
	return chosen ? kept.map((k) => (k.card.kind === "releases" && (k.card as Record<string, unknown>).search ? { ...k, card: { ...k.card, folded: true } } : k)) : kept;
}
