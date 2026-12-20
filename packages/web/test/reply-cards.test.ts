import assert from "node:assert/strict";
import { test } from "node:test";
import { replyCards } from "../src/lib/reply-cards.ts";
import type { Card } from "../src/lib/types.ts";

const k = (key: string, card: Record<string, unknown>) => ({ key, card: card as Card });
const dl = (hash: string) => ({ hash, name: hash, state: "downloading", progress: 0.5 });

test("one card per download in a reply: the last stays, a list leaves out what a later card shows", () => {
	const out = replyCards([k("a", { kind: "downloads", downloads: [dl("h1")] }), k("b", { kind: "progress", hash: "h1" }), k("c", { kind: "downloads", downloads: [dl("h1")] })]);
	assert.deepEqual(out.map((c) => c.key), ["c"], "the screenshot's three cards become one");

	const mixed = replyCards([k("a", { kind: "downloads", downloads: [dl("h1"), dl("h2")] }), k("b", { kind: "progress", hash: "h1" })]);
	assert.deepEqual(mixed.map((c) => [c.key, ((c.card as any).downloads ?? []).map((d: any) => d.hash)]), [["a", ["h2"]], ["b", []]]);

	const none = replyCards([k("a", { kind: "downloads", downloads: [] }), k("b", { kind: "title", title: {} })]);
	assert.deepEqual(none.map((c) => c.key), ["a", "b"], "an empty list and other cards stay");
});

test("the search's own release card folds when the reply has the agent's own", () => {
	const search = k("s", { kind: "releases", releases: [], search: true });
	assert.equal((replyCards([search])[0]!.card as any).folded, undefined, "alone it is not folded");
	const out = replyCards([search, k("a", { kind: "releases", releases: [], pick: "r1", reason: "fits" })]);
	assert.deepEqual(out.map((c) => (c.card as any).folded), [true, undefined]);
});
