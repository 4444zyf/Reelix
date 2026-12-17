import assert from "node:assert/strict";
import { test } from "node:test";
import { addEntry, draftKey, freshDrafts, removeEntry } from "../src/lib/entry-drafts.ts";

test("a removed row takes its typed secrets with it, and its id is never given to a new row", () => {
	let d = freshDrafts({ sites: 1 });
	d = addEntry(d, "sites");
	const added = d.uids.sites![1]!;
	assert.equal(added, 1);
	d = { ...d, secrets: { [draftKey("sites", added, "password")]: "typed" } };
	d = removeEntry(d, "sites", 1);
	assert.deepEqual(d.secrets, {});
	d = addEntry(d, "sites");
	assert.deepEqual(d.uids.sites, [0, 2]);
	assert.equal(d.secrets[draftKey("sites", d.uids.sites![1]!, "password")], undefined);
});

test("new rows get ids above every saved list's length", () => {
	const d = addEntry(freshDrafts({ servers: 3, sites: 1 }), "sites");
	assert.deepEqual(d.uids, { servers: [0, 1, 2], sites: [0, 3] });
});
