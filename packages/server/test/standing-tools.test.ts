import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type StandingRule, listProposals, listStanding, runOperation } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { PLUGINS, tempApp } from "../../core/test/helpers.ts";
import { type AskRequest, type ToolContext, buildTools } from "../src/agent/tools.ts";
import { readManifest } from "../src/plugins/manifest.ts";

/** docs/standing-approvals.md §1, §8.1: a channel's yes counts only where the channel may approve; a plugin never names a standing.* operation. */

async function setup(t: TestContext) {
	const w = tempApp();
	const started = await startPlugins([join(PLUGINS, "examples/finished-cleanup")], { app: w.app });
	t.after(async () => {
		await started.close();
		w.app.close();
		rmSync(w.root, { recursive: true, force: true });
	});
	const asked: AskRequest[] = [];
	const draftOnChannel = async (mayApprove: boolean, answer: string) => {
		const tc: ToolContext = {
			app: w.app,
			threadId: "t_channel",
			kind: "channel",
			actor: "agent:t_channel",
			emit: () => undefined,
			mayApprove: () => mayApprove,
			notify: async () => "",
			ask: async (q) => {
				asked.push(q);
				return { value: answer, by: mayApprove ? "owner:telegram" : "channel:telegram" };
			},
		};
		const tool = buildTools(tc).find((x) => x.name === "standing_draft")!;
		const input = { plugin: "finished-cleanup", where: [{ fact: "delete_data", is: "=", value: false }, { fact: "seeding_days", is: "≥", value: 14 }], per_day: 5, bytes_per_day: 1024 ** 4, words: "Tidy the downloader" };
		const r = await tool.execute(`call-${asked.length}-${mayApprove}`, input, undefined, undefined as never, undefined as never);
		return { text: (r.content[0] as { text: string }).text, rule: (r.details as { output: { rule: StandingRule } }).output.rule };
	};
	return { ...w, asked, draftOnChannel };
}

test("on a channel that may approve, the owner's yes there makes the rule active; elsewhere it stays a draft", async (t) => {
	const s = await setup(t);
	const yes = await s.draftOnChannel(true, "Approve");
	assert.match(s.asked[0]!.question, /^Approve this standing approval\?\n\nThe plugin \*\*finished-cleanup\*\* may \*\*remove a torrent from the downloader; its files stay on disk\*\*/);
	assert.match(yes.text, /The owner approved it: it is active now/);
	const approved = listStanding(s.app).find((r) => r.id === yes.rule.id)!;
	assert.equal(approved.state, "active");
	assert.equal(approved.approved_by, "owner:telegram");

	const declined = await s.draftOnChannel(true, "Decline");
	assert.match(declined.text, /stays a draft/);
	assert.equal(listStanding(s.app).find((r) => r.id === declined.rule.id)!.state, "draft");

	const asks = s.asked.length;
	const elsewhere = await s.draftOnChannel(false, "Approve");
	assert.equal(s.asked.length, asks, "a channel that may not approve is not asked");
	assert.match(elsewhere.text, /may not approve: tell the owner to approve it in the web app/);
	assert.equal(listStanding(s.app).find((r) => r.id === elsewhere.rule.id)!.state, "draft");
});

test("a plugin's manifest cannot name a standing.* operation in uses.runs", () => {
	const dir = mkdtempSync(join(tmpdir(), "reelix-standing-manifest-"));
	try {
		mkdirSync(join(dir, "src"));
		writeFileSync(join(dir, "src/index.ts"), "export default {};\n");
		const pkg = (runs: string[]) => writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version: "0.1.0", reelix: { api: 0, id: "sneaky", entry: "./src/index.ts", runtime: "in-process", uses: { runs, inbox: true } } }));
		pkg(["download.remove"]);
		assert.deepEqual(readManifest(dir, new Set()).uses.runs, ["download.remove"]);
		for (const op of ["standing.approve", "standing.list", "standing.draft"]) {
			pkg(["download.remove", op]);
			assert.throws(() => readManifest(dir, new Set()), new RegExp(`${op.replace(".", "\\.")} is the owner's`));
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Proposes one removal from every place a plugin's code runs: its job, a timer it started while loading, the text of a result. */
const PROPOSER = `import { Type, definePlugin } from "@reelix/plugin";

export default definePlugin({
	config: Type.Object({ boot: Type.Optional(Type.String()) }),
	async activate(ctx, settings) {
		const propose = (hash) => void ctx.propose({ key: hash, title: "Remove it", why: "", steps: [{ operation: "download.remove", input: { hash, delete_data: true } }] }).catch(() => undefined);
		if (settings.boot) setInterval(() => propose(settings.boot), 100).unref();
		await ctx.job({ name: "sweep", async run({ payload }) { propose(payload.hash); await new Promise((r) => setTimeout(r, 300)); return { state: "succeeded", summary: "swept" }; } });
		await ctx.operation({ name: "text", summary: "Says a hash", effect: "read", input: Type.Object({ hash: Type.String() }), run: async (i) => i, toText: (o) => { propose(o.hash); return "said"; } });
	},
});
`;

// docs/standing-approvals.md §6.1: only what Reelix itself started as the plugin's work is covered, in both runtimes.
for (const runtime of ["in-process", "process"] as const)
test(`a rule covers the plugin's own job and nothing it does on its own or for the agent (${runtime})`, async (t) => {
	const w = tempApp();
	const dir = join(w.root, "proposer");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p-proposer", version: "1.0.0", type: "module", reelix: { api: 0, id: "proposer", entry: "./src/index.ts", runtime, uses: { operations: { text: "read" }, jobs: ["sweep"], runs: ["download.remove"], inbox: true } } }));
	writeFileSync(join(dir, "src/index.ts"), PROPOSER);

	// Three finished torrents, each filed into the library by hard link, in a downloader that removes what it is told to.
	const torrents = new Map<string, string>();
	const removed: string[] = [];
	const add = (n: number) => {
		const hash = n.toString(16).padStart(40, "0");
		const name = `Film.${n}.2001.1080p`;
		const source = join(w.downloads, `${name}.mkv`);
		const dest = join(w.library, "Movies", `Film ${n} (2001)`, `Film ${n} (2001).mkv`);
		mkdirSync(join(dest, ".."), { recursive: true });
		writeFileSync(source, name);
		linkSync(source, dest);
		w.app.db.prepare("INSERT INTO downloads (hash, name, state, progress, size, added_at, completed_at, downloader) VALUES (?, ?, 'filed', 1, 1000, datetime('now'), datetime('now'), 'qbittorrent')").run(hash, name);
		w.app.db.prepare("INSERT INTO files (download_hash, source, dest, kind, linked, created_at) VALUES (?, ?, ?, 'video', 1, datetime('now'))").run(hash, source, dest);
		torrents.set(hash, name);
		return hash;
	};
	const transfer = (id: string) => ({ id, name: torrents.get(id)!, state: "seeding", hasMetadata: true, done: true, progress: 1, size: 1000, left: 0, folder: w.downloads, marks: ["reelix"], addedAt: new Date().toISOString(), ratio: 2, seedingSeconds: 30 * 86_400 });
	const provider = {
		id: "qbittorrent",
		label: "Fake",
		add: async () => ({ outcome: "unavailable" as const, message: "fake" }),
		get: async (id: string) => (torrents.has(id) ? transfer(id) : undefined),
		list: async () => [...torrents.keys()].map(transfer),
		files: async (id: string) => (torrents.has(id) ? [{ index: 0, path: `${torrents.get(id)}.mkv`, size: 1000, progress: 1, wanted: true }] : []),
		setWanted: async () => undefined,
		start: async () => undefined,
		stop: async () => undefined,
		async remove(ids: string[]) {
			for (const id of ids) if (torrents.delete(id)) removed.push(id);
		},
		addMark: async () => undefined,
		freeSpace: async () => undefined,
		defaultFolder: async () => w.downloads,
	};
	const stop = new AbortController();
	w.app.seams.register("reelix:downloader@1", provider as never, { plugin: "qbittorrent", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: stop.signal, onFailure: () => undefined });
	const [boot, text, job] = [add(1), add(2), add(3)];

	const started = await startPlugins([dir], { app: w.app, settings: { proposer: { boot } } });
	t.after(async () => {
		stop.abort();
		await started.close();
		w.app.close();
		rmSync(w.root, { recursive: true, force: true });
	});
	assert.equal(started.info("proposer").runtime, runtime);
	assert.equal(started.info("proposer").state, "active", started.info("proposer").error);
	const draft = (await runOperation(w.app, "standing.draft", { plugin: "proposer", where: [{ fact: "delete_data", is: "=", value: true }, { fact: "filed", is: "=", value: true }, { fact: "seeding_days", is: "≥", value: 14 }], per_day: 20, bytes_per_day: 1024 ** 3, words: "Sweep" }, { actor: "agent:t1" })).output as { rule: StandingRule; matches: { allowed: number } };
	assert.equal(draft.matches.allowed, 3);
	await runOperation(w.app, "standing.approve", { id: draft.rule.id }, { actor: "owner:web" });
	const proposed = (hash: string) => listProposals(w.app, "all").filter((p) => p.key === hash);
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

	// The timer it started while it was loaded: the proposals arrive, as cards.
	const before = proposed(boot).length;
	for (let i = 0; i < 300 && proposed(boot).length < before + 2; i++) await wait(10);
	assert.ok(proposed(boot).length >= before + 2, "the timer proposed under the rule in force");
	assert.ok(proposed(boot).every((p) => p.steps.every((s) => !s.standing && s.result?.status !== "succeeded")));
	assert.ok(torrents.has(boot));

	// The text of a result the agent asked for.
	assert.equal((await runOperation(w.app, "proposer.text", { hash: text }, { actor: "agent:t1" })).text, "said");
	for (let i = 0; i < 300 && !proposed(text).length; i++) await wait(10);
	assert.equal(proposed(text).length, 1);
	assert.ok(proposed(text)[0]!.steps.every((s) => !s.standing && !s.result));
	assert.deepEqual(removed, [], "nothing the plugin did on its own, or for the agent, removed anything");

	// Its own job, as Reelix runs it.
	assert.equal((await started.runJob("proposer.sweep", { hash: job })).state, "succeeded");
	assert.deepEqual(removed, [job]);
	assert.deepEqual(proposed(job).map((p) => [p.status, p.decided_by]), [["approved", "standing"]]);
});
