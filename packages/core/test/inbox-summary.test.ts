import assert from "node:assert/strict";
import { test } from "node:test";
import { addInbox, getInbox, shorten } from "../src/inbox.ts";
import { tempApp } from "./helpers.ts";

const TRACE = Array.from({ length: 65 }, (_, i) => `   at Jackett.Common.Indexers.BaseWebIndexer.RequestAsync(WebRequest request) in ./BaseWebIndexer.cs:line ${300 + i}`).join("\n");

test("a short item has no summary and keeps its body as it is", () => {
	const { app } = tempApp();
	const it = addInbox(app, { kind: "notice", title: "Added", body: "Severance S02E03 was added to the library." });
	assert.equal(it.summary, null);
	assert.equal(it.body, "Severance S02E03 was added to the library.");
});

test("a long item is summed up by code: first sentences, no trace, no code, no Markdown", () => {
	const { app } = tempApp();
	const it = addInbox(app, {
		kind: "question",
		title: "Which subtitle?",
		body: `## Subtitles\nThe download **finished**\nPick a subtitle for [Sintel](https://example.org).\n\n\`\`\`\nSystem.Net.Http.HttpRequestException: Name or service not known\n${TRACE}\n\`\`\``,
		options: ["English", "Skip"],
	});
	assert.equal(it.summary, "The download finished. Pick a subtitle for Sintel.");
	// The original and the exact choices are kept.
	assert.match(it.body, /BaseWebIndexer\.cs:line 364/);
	assert.deepEqual(it.options, ["English", "Skip"]);
});

test("a bare stack trace outside a code block is left out of the summary", () => {
	const { app } = tempApp();
	const it = addInbox(app, { kind: "notice", title: "Jackett", body: `Jackett could not resolve tracker.example.\n${TRACE}` });
	assert.equal(it.summary, "Jackett could not resolve tracker.example.");
});

test("a summary its maker wrote wins, and secrets are blanked in it and in the body", () => {
	const { app } = tempApp();
	app.setSecret("jackett.api_key", "abcd1234secretvalue");
	const it = addInbox(app, { kind: "summary", title: "Morning", body: `Failed: http://jackett/api?apikey=abcd1234secretvalue&t=search\n${TRACE}`, summary: "Backup completed. Key abcd1234secretvalue rejected." });
	assert.equal(it.summary, "Backup completed. Key [secret:jackett.api_key] rejected.");
	assert.doesNotMatch(getInbox(app, it.id)!.body, /abcd1234secretvalue/);
});

test("shorten keeps whole sentences, or cuts a long one at a word", () => {
	assert.equal(shorten("One. Two. Three.", 10), "One. Two.");
	assert.equal(shorten("word ".repeat(80), 40), `${"word ".repeat(8).trim()}…`);
});

test("an approval is never summed up: what it approves stays in full view", () => {
	const { app } = tempApp();
	const it = addInbox(app, { kind: "question", title: "Approve?", body: `Run config.set downloads = /media/torrents\n${TRACE}`, options: ["Approve", "Decline"], payload: { approval: "ap_1" } });
	assert.equal(it.summary, null);
});

test("Bearer tokens and passwords in addresses are blanked in a body", () => {
	const { app } = tempApp();
	const it = addInbox(app, { kind: "notice", title: "Failed", body: "GET https://admin:hunter22pass@qb.local/api failed; Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload" });
	assert.doesNotMatch(it.body, /hunter22pass|eyJhbGciOiJIUzI1NiJ9/);
	assert.match(it.body, /https:\/\/admin:\[redacted\]@qb\.local/);
});
