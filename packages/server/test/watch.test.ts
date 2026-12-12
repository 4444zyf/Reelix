import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fetchTitle, listInbox, runOperation, spentToday } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { startFakeJellyfin } from "../../../plugins/jellyfin/test/fake-jellyfin.ts";
import { startFakeTmdb } from "../../core/test/fakes/tmdb.ts";
import { PLUGINS, tempApp, touch } from "../../core/test/helpers.ts";
import { JobRunner } from "../src/jobs.ts";
import { ModelRouter } from "../src/models.ts";
import { startWatch, watchCommand } from "../src/watch.ts";

/** pi's runtime, answering by role's model: summaries and answers, each costing 100 tokens. */
function fakeRuntime() {
	const asked: { model: string; user: string }[] = [];
	return {
		asked,
		getModel: (provider: string, id: string) => ({ provider, id }),
		getAvailableSnapshot: () => [],
		async completeSimple(model: any, ctx: any) {
			const user = String(ctx.messages[0].content);
			asked.push({ model: `${model.provider}/${model.id}`, user });
			const text = model.id === "bg" ? `Summary of ${/MARK-(S\dE\d)/.exec(user)?.[1]}` : "That is Mark Scout (Adam Scott).";
			return { stopReason: "stop", content: [{ type: "text", text }], usage: { totalTokens: 100, cost: { total: 0 } } };
		},
	};
}

const srt = (e: number) => `1\n00:00:01,000 --> 00:00:04,000\nMARK-S1E${e} Mark Scout is here.\n\n2\n00:10:00,000 --> 00:10:02,000\nLATE-${e}\n`;
const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();

async function world() {
	const w = tempApp();
	const tmdb = await startFakeTmdb();
	w.app.setConfig("tmdb.base_url", tmdb.url);
	w.app.setSecret("tmdb.api_key", tmdb.apiKey);
	w.app.setConfig("models.roles", { chat: ["f/chat"], background: ["f/bg"], glossary: [], translate: [], review: [] });
	const jf = await startFakeJellyfin({});
	w.app.setConfig("path_maps.media_servers.jellyfin", [{ theirs: "/data/media", ours: w.media }]);
	const plugins = await startPlugins([join(PLUGINS, "jellyfin")], { app: w.app, settings: { jellyfin: { url: jf.url } }, secrets: { "plugins.jellyfin.api_key": jf.apiKey } });
	const rt = fakeRuntime();
	const host: any = { runtime: rt, router: new ModelRouter(w.app, () => rt as any), spendToday: () => ({ reached: false }), getThread: () => undefined, globalListeners: new Set() };
	const jobs = new JobRunner(w.app, host);
	startWatch({ app: w.app, router: host.router, jobs });
	const t = await fetchTitle(w.app, "tv", 95396);
	for (const e of [1, 2, 3, 4, 5]) {
		const rel = `library/Shows/Severance (2022)/Season 01/Severance - S01E0${e}.mkv`;
		const video = touch(join(w.media, rel));
		writeFileSync(video.replace(/\.mkv$/, ".en.srt"), srt(e));
		const id = Number((w.app.db.prepare("INSERT INTO files (title_id, dest, kind, created_at) VALUES (?, ?, 'video', datetime('now')) RETURNING id").get(t.id, video) as { id: number }).id);
		w.app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, 1, ?)").run(id, e);
	}
	const play = (e: number, positionS: number, checkIn?: string) => jf.sessions.splice(0, jf.sessions.length, { id: "s1", user: "owner", item: `e${e}`, type: "Episode", seriesId: "s95396", season: 1, episode: e, sources: [{ Id: "v", Path: `/data/media/library/Shows/Severance (2022)/Season 01/Severance - S01E0${e}.mkv` }], positionS, checkIn });
	return {
		...w,
		t,
		jf,
		rt,
		jobs,
		play,
		async close() {
			jobs.stop();
			await plugins.close();
			w.app.close();
			await jf.close();
			await tmdb.close();
		},
	};
}

test("/watch in a chat app: what plays, a question cut at the shown position, a stale report asked about first; never the agent", async () => {
	const w = await world();
	const by = "owner:telegram";
	try {
		assert.match(await watchCommand(w.app, by, ""), /Nothing is playing/);
		w.play(3, 120, ago(2));
		assert.match(await watchCommand(w.app, by, ""), /1\. Severance S1E3 · 0:02:00[\s\S]*\/watch at 1:02:30/);
		const answer = await watchCommand(w.app, by, "who is that?");
		assert.match(answer, /^That is Mark Scout \(Adam Scott\)\.\n\(answered from what was said up to 0:02:00\)\nAdam Scott as Mark Scout$/, "the two earlier episodes are summarised on the way");
		const chat = w.rt.asked.find((a) => a.model === "f/chat")!.user;
		assert.match(chat, /MARK-S1E3/);
		assert.ok(!/LATE-3|MARK-S1E4/.test(chat), "nothing after the position, nothing of a later episode");
		assert.deepEqual(spentToday(w.app, "watch").tokens, 300, "two summaries and the answer, under the watch scope");
		assert.equal(spentToday(w.app, "chat").tokens, 0);

		w.play(3, 120, ago(300));
		assert.match(await watchCommand(w.app, by, "who is that?"), /last reported 0:02:00, 5 min ago[\s\S]*\/watch at 0:02:00 who is that\?/);
		assert.match(await watchCommand(w.app, by, "at 0:00:02 who is that?"), /up to 0:00:02/);
		w.app.db.prepare("DELETE FROM episode_recaps").run();
		w.play(5, 30, ago(1));
		assert.match(await watchCommand(w.app, by, "and now?"), /2 earlier episode\(s\) are not summarised yet \(about 13,000 tokens\)\. Send \/watch summarise/, "more than two missing: the owner's button");
		assert.ok(!w.rt.asked.at(-1)!.user.includes("MARK-S1E3"), "a line ending at 4 s is not given at 2 s");
	} finally {
		await w.close();
	}
});

test("watch.summarise: the owner's only; makes the missing summaries in the background and stops at the background limit with a notice", async () => {
	const w = await world();
	try {
		await assert.rejects(runOperation(w.app, "watch.summarise", { title_id: w.t.id, season: 1, episode: 5 }, { actor: "agent:t1" }), (e: { code?: string }) => e.code === "owner_only");
		w.app.setConfig("limits.background_daily_tokens", 150);
		const r = await runOperation(w.app, "watch.summarise", { title_id: w.t.id, season: 1, episode: 5 }, { actor: "owner:web" });
		const job = (r.output as { job: string }).job;
		await w.jobs.tick();
		let run: { state: string; summary: string } | undefined;
		for (let i = 0; i < 200 && run?.state !== "succeeded"; i++) {
			await new Promise((res) => setTimeout(res, 20));
			run = w.app.db.prepare("SELECT state, summary FROM job_runs WHERE id = ?").get(job) as typeof run;
		}
		assert.equal(run?.state, "succeeded");
		assert.match(run!.summary, /Made 2 summaries of Severance before S1E5; 2 left \(the daily limit is reached\)/);
		assert.deepEqual(w.rt.asked.map((a) => /MARK-(S1E\d)/.exec(a.user)?.[1]), ["S1E4", "S1E3"]);
		const notice = listInbox(w.app).find((i) => i.source === "watch");
		assert.match(notice!.body ?? "", /2 summaries of Severance were made and 2 are left/);
	} finally {
		await w.close();
	}
});

test("watch_ask in the agent's tools; watch.summarise is not one", async () => {
	const w = await world();
	try {
		const tools = w.app.operations.list().filter((o) => o.name.startsWith("watch.")).map((o) => [o.name, o.tool ?? null, o.effect]);
		assert.deepEqual(tools, [
			["watch.ask", "watch_ask", "read"],
			["watch.cast", null, "read"],
			["watch.now", "watch_now", "read"],
			["watch.recap", "watch_recap", "read"],
			["watch.summarise", null, "admin"],
		]);
	} finally {
		await w.close();
	}
});
