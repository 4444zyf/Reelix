import assert from "node:assert/strict";
import { test } from "node:test";
import { insertTitle, tempApp } from "../../core/test/helpers.ts";
import { buildTools, type ToolContext } from "../src/agent/tools.ts";

async function call(tc: ToolContext, params: unknown) {
	const tool = buildTools(tc).find((t) => t.name === "download_status") as any;
	return (await tool.execute("c" + Math.random(), params, undefined, undefined, undefined)) as { content: { text: string }[]; details: { card?: any } };
}

test("download_status in a conversation about one title lists that title's downloads only; all_titles lists every one (#21)", async () => {
	const { app } = tempApp();
	try {
		insertTitle(app, { id: "tv:213375", kind: "tv", name: "VisionQuest" });
		insertTitle(app, { id: "tv:84773", kind: "tv", name: "The Rings of Power" });
		const now = new Date().toISOString();
		const add = app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, added_at) VALUES (?, ?, ?, ?, ?)");
		add.run("a".repeat(40), "tv:213375", "VisionQuest.S01E02.2160p", "downloading", now);
		add.run("b".repeat(40), "tv:84773", "Rings.of.Power.S03E01.2160p", "downloading", now);
		add.run("c".repeat(40), "tv:84773", "Rings.of.Power.S03E02.2160p", "removed", now);
		app.db.prepare("INSERT INTO threads (id, name, kind, title_id, created_at, updated_at) VALUES ('t_vq', 'VisionQuest', 'chat', 'tv:213375', ?, ?)").run(now, now);
		app.db.prepare("INSERT INTO threads (id, name, kind, created_at, updated_at) VALUES ('t_any', 'Chat', 'chat', ?, ?)").run(now, now);
		const tc = (threadId: string) => ({ app, threadId, kind: "chat", actor: `agent:${threadId}`, emit: () => {}, notify: async () => "x", mayApprove: () => true }) as ToolContext;

		const scoped = await call(tc("t_vq"), {});
		assert.deepEqual(scoped.details.card.downloads.map((d: any) => d.title_id), ["tv:213375"], "only this title's, not the other title's active or removed ones");
		assert.deepEqual(scoped.details.card.title, { id: "tv:213375", name: "VisionQuest" }, "the card says whose");
		assert.doesNotMatch(scoped.content[0]!.text, /Rings/, "the assistant sees the same scope");

		const every = await call(tc("t_vq"), { all_titles: true });
		assert.equal(every.details.card.downloads.length, 3);
		assert.equal(every.details.card.title, undefined, "labelled All downloads");
		const both = await call(tc("t_vq"), { all_titles: true, title_id: "tv:213375" });
		assert.deepEqual([both.details.card.downloads.length, both.details.card.title], [3, undefined], "all_titles wins, for the list and its label alike");
		const blank = await call(tc("t_vq"), { title_id: " " });
		assert.equal(blank.details.card.title?.id, "tv:213375", "an empty title_id is no title_id");

		const unscoped = await call(tc("t_any"), {});
		assert.equal(unscoped.details.card.downloads.length, 3, "a conversation about no title lists every title");

		app.db.prepare("UPDATE downloads SET title_id = 'tv:84773' WHERE hash = ?").run("a".repeat(40));
		const none = await call(tc("t_vq"), {});
		assert.deepEqual([none.details.card.downloads.length, none.details.card.title?.name], [0, "VisionQuest"], "an empty list for this title, not every title's");
	} finally {
		app.close();
	}
});
