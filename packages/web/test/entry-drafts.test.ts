import assert from "node:assert/strict";
import { test } from "node:test";
import { addEntry, draftKey, entryChanged, freshDrafts, leftSavedOrigin, removeEntry } from "../src/lib/entry-drafts.ts";

test("a login typed for a tracker row is dropped when the row's address moves to another origin", () => {
	let d = freshDrafts({ sites: 2 });
	d = { ...d, secrets: { [draftKey("sites", 1, "password")]: "hunter2", [draftKey("sites", 0, "password")]: "kept" } };
	// The same origin (a path, a trailing space) keeps it.
	assert.equal(entryChanged(d, "sites", "sites", 1, "url", "https://a.example", "https://a.example/login "), d);
	// Another field keeps it.
	assert.equal(entryChanged(d, "sites", "sites", 1, "engine", "auto", "nexusphp"), d);
	const moved = entryChanged(d, "sites", "sites", 1, "url", "https://a.example", "https://b.example");
	assert.deepEqual(moved.secrets, { [draftKey("sites", 0, "password")]: "kept" });
	// Another plugin's list (a Jackett server's new API key) keeps what was typed, as the server keeps its saved key.
	const jackett = { ...freshDrafts({ servers: 1 }), secrets: { [draftKey("servers", 0, "api_key")]: "new" } };
	assert.equal(entryChanged(jackett, "jackett", "servers", 0, "url", "http://a.example:9117", "http://b.example:9117"), jackett);
});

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

test("a tracker's saved login shows as unset while its row's address names another origin than the one loaded", () => {
	const saved = [{ url: "https://a.example" }, { url: "https://b.example/" }, { url: "not an address" }];
	const left = (uid: number, address: unknown) => leftSavedOrigin("sites", "sites", saved, uid, address);
	assert.equal(left(0, "https://a.example/login "), false);
	assert.equal(left(0, "https://c.example"), true);
	assert.equal(left(0, "not an address"), true);
	// Back to the loaded origin: saved again.
	assert.equal(left(1, "https://b.example"), false);
	// A saved row without an origin has its login dropped, as the server does.
	assert.equal(left(2, "not an address"), true);
	// A new row had no saved login.
	assert.equal(left(3, "https://c.example"), false);
});

test("other lists keep their saved secrets when an address changes, as the server does (a Jackett key)", () => {
	const saved = [{ url: "http://jackett:9117" }];
	assert.equal(leftSavedOrigin("jackett", "servers", saved, 0, "http://other:9117"), false);
	assert.equal(leftSavedOrigin("sites", "other", saved, 0, "http://other:9117"), false);
});
