import assert from "node:assert/strict";
import { copyFileSync, linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Transfer, TransferFile } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import { Type } from "typebox";
import { listInbox } from "../src/inbox.ts";
import { createProposal, getProposal } from "../src/proposals.ts";
import { originatedBy, runOperation, unattributed } from "../src/registry.ts";
import { type StandingRule, listStanding, removalFacts, restate, revokePluginRules, standingGate, standingSummaryLine } from "../src/standing.ts";
import { ReelixError } from "../src/util.ts";
import { PLUGINS, tempApp } from "./helpers.ts";

const CLEANUP = join(PLUGINS, "examples/finished-cleanup");
const DAY = 86_400;
const GB = 1024 ** 3;
const OWNER = { actor: "owner:web" };
const PLUGIN = "plugin:finished-cleanup";
const hashOf = (n: number) => n.toString(16).padStart(40, "0");

type Fake = Transfer & { files: TransferFile[] };

/** Reelix with the cleanup plugin and a downloader whose answers the test sets: the facts come from here and the disk. */
async function world(t: TestContext) {
	const w = tempApp();
	const started = await startPlugins([CLEANUP], { app: w.app });
	const transfers = new Map<string, Fake>();
	const removed: string[] = [];
	/** `lost`: the downloader removes and its answer is lost; `down`: it stops answering, the reads after it too; `timeout`: no answer in time. */
	const failing: { next?: "failed" | "unknown" | "lost" | "down" | "timeout"; hold?: Promise<void>; holdGet?: Promise<void>; down?: boolean } = {};
	const provider = {
		id: "qbittorrent",
		label: "Fake",
		add: async () => ({ outcome: "unavailable" as const, message: "fake" }),
		get: async (id: string) => {
			await failing.holdGet;
			if (failing.down) throw new ReelixError("unavailable", "Fake: connection refused");
			const x = transfers.get(id);
			if (!x) return undefined;
			const { files: _files, ...rest } = x;
			return rest;
		},
		list: async () => [...transfers.values()].map(({ files: _files, ...rest }) => rest),
		files: async (id: string) => transfers.get(id)?.files ?? [],
		setWanted: async () => undefined,
		start: async () => undefined,
		stop: async () => undefined,
		async remove(ids: string[]) {
			await failing.hold;
			const how = failing.next;
			failing.next = undefined;
			if (how === "failed") throw new ReelixError("refused", "the downloader said no");
			if (how === "unknown") throw new ReelixError("network_timeout", "no answer");
			if (how === "timeout") throw new ReelixError("provider_timeout", "Fake did not answer within 30 seconds.");
			if (how === "down") {
				failing.down = true;
				throw new ReelixError("unavailable", "Fake: socket hang up");
			}
			for (const id of ids) {
				transfers.delete(id);
				removed.push(id);
			}
			if (how === "lost") throw new ReelixError("unavailable", "Fake: socket hang up");
		},
		addMark: async () => undefined,
		freeSpace: async () => undefined,
		defaultFolder: async () => w.downloads,
	};
	const stop = new AbortController();
	w.app.seams.register("reelix:downloader@1", provider, { plugin: "qbittorrent", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: stop.signal, onFailure: () => undefined });
	t.after(async () => {
		stop.abort();
		await started.close();
		w.app.close();
		rmSync(w.root, { recursive: true, force: true });
	});

	let n = 0;
	/** A finished torrent of `gb` (plus a sample nobody wanted), seeded `days`; filed into the library by hard link unless `filed` is false. */
	const add = (o: { days: number; gb?: number; ratio?: number; filed?: boolean; known?: boolean; marks?: string[]; seeding?: boolean } = { days: 20 }) => {
		const hash = hashOf(++n);
		const name = `Film.${n}.2001.1080p`;
		const source = join(w.downloads, name, `${name}.mkv`);
		mkdirSync(join(w.downloads, name), { recursive: true });
		writeFileSync(source, `film ${n}`);
		const size = (o.gb ?? 2) * GB;
		const files: TransferFile[] = [
			{ index: 0, path: `${name}/${name}.mkv`, size, progress: 1, wanted: true },
			{ index: 1, path: `${name}/sample.mkv`, size: 1000, progress: 0, wanted: false },
		];
		transfers.set(hash, {
			id: hash,
			name,
			state: "seeding",
			hasMetadata: true,
			done: true,
			progress: 1,
			size,
			left: 0,
			folder: w.downloads,
			contentPath: join(w.downloads, name),
			marks: o.marks ?? ["reelix"],
			addedAt: new Date().toISOString(),
			ratio: o.ratio ?? 1.5,
			...(o.seeding === false ? {} : { seedingSeconds: o.days * DAY + 100 }),
			files,
		});
		const dest = join(w.library, "Movies", `Film ${n} (2001)`, `Film ${n} (2001).mkv`);
		if (o.known !== false) {
			const filed = o.filed !== false;
			w.app.db.prepare("INSERT INTO downloads (hash, name, state, progress, size, added_at, completed_at, downloader) VALUES (?, ?, ?, 1, ?, datetime('now'), datetime('now'), 'qbittorrent')").run(hash, name, filed ? "filed" : "complete", size);
			if (filed) {
				mkdirSync(join(w.library, "Movies", `Film ${n} (2001)`), { recursive: true });
				linkSync(source, dest);
				w.app.db.prepare("INSERT INTO files (download_hash, source, dest, kind, linked, created_at) VALUES (?, ?, ?, 'video', 1, datetime('now'))").run(hash, source, dest);
			}
		}
		return { hash, source, dest };
	};
	const draft = async (o: Partial<{ where: unknown[]; per_day: number; bytes_per_day: number; days: number; words: string }> = {}, actor = "agent:t1") =>
		(
			(
				await runOperation(
					w.app,
					"standing.draft",
					{ plugin: "finished-cleanup", where: [{ fact: "delete_data", is: "=", value: true }, { fact: "filed", is: "=", value: true }, { fact: "seeding_days", is: "≥", value: 14 }], per_day: 20, bytes_per_day: 200 * GB, words: "Cleanup after two weeks", ...o },
					{ actor },
				)
			).output as { rule: StandingRule }
		).rule;
	const approve = async (id: string) => (await runOperation(w.app, "standing.approve", { id }, OWNER)).output as StandingRule;
	/** A step of the cleanup plugin's proposal, as `runCovered` runs it. */
	const remove = (hash: string, deleteData = true, actor = PLUGIN) => runOperation(w.app, "download.remove", { hash, delete_data: deleteData }, { actor, standing: standingGate(w.app) });
	const rule = (id: string) => listStanding(w.app).find((r) => r.id === id)!;
	return { ...w, transfers, removed, failing, add, draft, approve, remove, rule };
}

const refusedFor = async (w: Awaited<ReturnType<typeof world>>, hash: string) => {
	const r = await removalFacts(w.app, { hash, delete_data: true });
	return "refused" in r ? r.refused : undefined;
};

test("facts: read from the downloader and the disk over the whole torrent; anything unreadable is a refusal", async (t) => {
	const w = await world(t);
	const a = w.add({ days: 20, gb: 3, ratio: 2.25 });
	assert.deepEqual(await removalFacts(w.app, { hash: a.hash, delete_data: true }), { facts: { delete_data: true, bytes: 3 * GB + 1000, seeding_days: 20, ratio: 2.25, filed: true } }, "the whole torrent's size, the unwanted sample too");

	// A missing library link, or a copy where the link was: not filed.
	rmSync(a.dest);
	assert.equal(((await removalFacts(w.app, { hash: a.hash })) as { facts: { filed: boolean } }).facts.filed, false);
	copyFileSync(a.source, a.dest);
	assert.equal(((await removalFacts(w.app, { hash: a.hash })) as { facts: { filed: boolean } }).facts.filed, false, "a copy is not a link to the torrent's data");
	const notFiled = w.add({ days: 20, filed: false });
	assert.equal(((await removalFacts(w.app, { hash: notFiled.hash })) as { facts: { filed: boolean } }).facts.filed, false);

	assert.equal(await refusedFor(w, w.add({ days: 20, known: false }).hash), "Reelix did not record this torrent");
	assert.equal(await refusedFor(w, w.add({ days: 20, seeding: false }).hash), "the downloader does not say how long it has seeded");
	assert.equal(await refusedFor(w, w.add({ days: 20, marks: ["reelix", "reelix-strategy"] }).hash), "it belongs to the tracker strategy", "even one Reelix recorded");
	assert.equal(await refusedFor(w, w.add({ days: 20, known: false, marks: ["reelix-strategy"] }).hash), "it belongs to the tracker strategy");
	const gone = w.add({ days: 20 });
	w.transfers.delete(gone.hash);
	assert.equal(await refusedFor(w, gone.hash), "it is no longer in the downloader");
});

test("facts: a disc folder is filed only while every file of the download's disc still has its library link", async (t) => {
	const w = await world(t);
	const a = w.add({ days: 20, filed: false });
	const disc = join(w.downloads, "Film.1.2001.1080p");
	const filed = join(w.library, "Movies", "Film 1 (2001)");
	const members = ["BDMV/index.bdmv", "BDMV/STREAM/00000.m2ts", "BDMV/STREAM/00001.m2ts"];
	for (const m of members) {
		mkdirSync(join(disc, m, ".."), { recursive: true });
		mkdirSync(join(filed, m, ".."), { recursive: true });
		writeFileSync(join(disc, m), m);
		linkSync(join(disc, m), join(filed, m));
	}
	rmSync(a.source);
	w.app.db.prepare("UPDATE downloads SET state = 'filed' WHERE hash = ?").run(a.hash);
	w.app.db.prepare("INSERT INTO files (download_hash, source, dest, kind, linked, created_at) VALUES (?, ?, ?, 'disc', 1, datetime('now'))").run(a.hash, disc, filed);
	const isFiled = async () => ((await removalFacts(w.app, { hash: a.hash })) as { facts: { filed: boolean } }).facts.filed;
	assert.equal(await isFiled(), true);

	// One library link is removed: the torrent now holds the only copy of that file.
	rmSync(join(filed, members[1]!));
	assert.equal(await isFiled(), false, "the file left only in the torrent is not in the library");
	await w.approve((await w.draft()).id);
	await assert.rejects(w.remove(a.hash), (e: ReelixError) => e.code === "approval_required");
	assert.deepEqual(w.removed, []);
	copyFileSync(join(disc, members[1]!), join(filed, members[1]!));
	assert.equal(await isFiled(), false, "a copy is not a link");
	rmSync(join(filed, members[1]!));
	linkSync(join(disc, members[1]!), join(filed, members[1]!));
	assert.equal(await isFiled(), true);
});

test("drafting: only facts, delete_data always, filed with deleting, bounds; a draft allows nothing", async (t) => {
	const w = await world(t);
	const refused = async (o: Parameters<typeof w.draft>[0], re: RegExp) => assert.rejects(w.draft(o), (e: ReelixError) => re.test(e.message), String(re));
	await refused({ where: [{ fact: "delete_data", is: "=", value: false }, { fact: "quality", is: "=", value: true }] }, /where/);
	await refused({ where: [{ fact: "seeding_days", is: "≥", value: 14 }] }, /add delete_data/);
	await refused({ where: [{ fact: "delete_data", is: "=", value: true }, { fact: "seeding_days", is: "≥", value: 14 }] }, /filed = true/);
	await refused({ where: [{ fact: "delete_data", is: "=", value: true }, { fact: "filed", is: "=", value: false }] }, /filed = true/);
	await refused({ where: [{ fact: "delete_data", is: "≥", value: 1 }] }, /yes or no/);
	await refused({ where: [{ fact: "delete_data", is: "=", value: false }, { fact: "ratio", is: "≥", value: 1 }, { fact: "ratio", is: ">=", value: 2 }] }, /given twice/);
	await refused({ per_day: 51 }, /per_day/);
	await refused({ days: 366 }, /days/);
	await assert.rejects(runOperation(w.app, "standing.draft", { plugin: "nope", where: [{ fact: "delete_data", is: "=", value: false }], per_day: 1, bytes_per_day: 1, words: "x" }, OWNER), /no plugin "nope"/);
	await assert.rejects(w.draft({}, PLUGIN), (e: ReelixError) => e.code === "owner_only", "a plugin cannot draft");

	const a = w.add({ days: 20 });
	const d = await w.draft({ where: [{ fact: "delete_data", is: "=", value: false }, { fact: "ratio", is: "<=", value: 3 }] });
	assert.equal(d.state, "draft");
	assert.deepEqual(d.where[1], { fact: "ratio", is: "≤", value: 3 });
	await assert.rejects(w.remove(a.hash, false), (e: ReelixError) => e.code === "approval_required", "a draft allows nothing");
});

test("the restatement is Reelix's, from what is enforced, in the owner's language, for both modes", async (t) => {
	const w = await world(t);
	const d = await w.draft();
	const row = () => w.app.db.prepare("SELECT * FROM standing_approvals WHERE id = ?").get(d.id) as never;
	w.app.db.prepare("UPDATE standing_approvals SET expires_at = '2027-03-07T12:00:00.000Z' WHERE id = ?").run(d.id);
	assert.equal(
		restate(w.app, row()),
		"The plugin **finished-cleanup** may **remove a torrent and delete its files** when all of this is true: everything Reelix filed from it **is still in the library**; it has seeded for **14 days or more**. Other files of the torrent (samples, extras) are deleted with it. At most **20 torrents a day** and **200 GB a day**. Until **March 7, 2027**.",
	);
	const keep = await w.draft({ where: [{ fact: "delete_data", is: "=", value: false }, { fact: "seeding_days", is: "≥", value: 1 }, { fact: "bytes", is: "≤", value: 4 * GB }], per_day: 1 });
	assert.match(keep.restatement, /^The plugin \*\*finished-cleanup\*\* may \*\*remove a torrent from the downloader; its files stay on disk\*\* when all of this is true: it has seeded for \*\*1 day or more\*\*; it is \*\*4 GB or smaller\*\*\. At most \*\*1 torrent a day\*\*/);
	assert.doesNotMatch(keep.restatement, /deleted with it/);
	for (const [lang, word] of [["zh", "删除其文件"], ["fr", "supprimer ses fichiers"], ["ru", "удалить торрент вместе с его файлами"]] as const) {
		w.app.setConfig("language", lang);
		const text = restate(w.app, row());
		assert.ok(text.includes(word) && !text.includes("{{") && !text.includes("standing."), `${lang}: ${text}`);
	}
});

test("the restatement shows exactly the thresholds that are enforced", async (t) => {
	const w = await world(t);
	const mode = { fact: "delete_data", is: "=", value: false };
	// 200.49 GB is not "200 GB": the limit is shown to the byte when no shorter figure is exact.
	const odd = Math.round(200.49 * GB);
	const d = await w.draft({ where: [mode, { fact: "bytes", is: "≤", value: 1.5 * GB }, { fact: "ratio", is: "≥", value: 0.999 }], bytes_per_day: odd });
	assert.match(d.restatement, /it is \*\*1\.5 GB or smaller\*\*/);
	assert.match(d.restatement, /its ratio is \*\*0\.999 or more\*\*/);
	assert.ok(d.restatement.includes(`**${odd.toLocaleString("en-US")} B a day**`), d.restatement);
	assert.doesNotMatch(d.restatement, /200 GB/);
	assert.match((await w.draft({ where: [mode, { fact: "bytes", is: "≥", value: 4 * GB + 1 }] })).restatement, /\*\*4,294,967,297 B or larger\*\*/);

	// A figure the sentence could not show as it is enforced is refused, not rounded.
	const refused = async (c: unknown, re: RegExp) => assert.rejects(w.draft({ where: [mode, c] }), (e: ReelixError) => e.code === "standing_refused" && re.test(e.message), String(re));
	await refused({ fact: "ratio", is: "≥", value: 0.9996 }, /ratio/);
	await refused({ fact: "seeding_days", is: "≥", value: 13.5 }, /seeding_days/);
	await refused({ fact: "bytes", is: "≤", value: 1.5 }, /bytes/);
});

test("only the owner approves; at most five are active; approval posts one notice", async (t) => {
	const w = await world(t);
	const d = await w.draft();
	for (const actor of ["agent:t1", "job:r1", PLUGIN, "channel:telegram", "mcp:claude"]) await assert.rejects(runOperation(w.app, "standing.approve", { id: d.id }, { actor }), (e: ReelixError) => e.code === "owner_only", actor);
	const a = await w.approve(d.id);
	assert.equal(a.state, "active");
	assert.ok(a.expires_at && Math.abs(Date.parse(a.expires_at) - Date.now() - 90 * DAY * 1000) < 60_000, "90 days by default");
	assert.equal(listInbox(w.app).filter((i) => i.payload?.standing === d.id && i.title.startsWith("Standing approval in force")).length, 1);
	await assert.rejects(w.approve(d.id), (e: ReelixError) => e.code === "not_draft");
	// The yes is bound to the code that was loaded, also for a plugin no install record pins (this one is named at start).
	const bound = (w.app.db.prepare("SELECT plugin_hash FROM standing_approvals WHERE id = ?").get(d.id) as { plugin_hash: string | null }).plugin_hash;
	assert.match(String(bound), /^[0-9a-f]{64}$/);
	assert.equal(bound, w.app.plugins!.codeHash("finished-cleanup"));
	for (let i = 0; i < 4; i++) await w.approve((await w.draft()).id);
	await assert.rejects(w.approve((await w.draft()).id), /At most 5/);
});

test("using a rule: only for its plugin's steps that match; counted before the downloader is called; the day's limits hold", async (t) => {
	const w = await world(t);
	const rule = await w.approve((await w.draft({ per_day: 2, bytes_per_day: 5 * GB })).id);
	const [a, b, c, young] = [w.add({ days: 20 }), w.add({ days: 30 }), w.add({ days: 15 }), w.add({ days: 3 })];

	await assert.rejects(w.remove(young.hash), (e: ReelixError) => e.code === "approval_required", "seeded too little");
	await assert.rejects(w.remove(a.hash, false), (e: ReelixError) => e.code === "approval_required", "the rule's mode is to delete the data");
	await assert.rejects(w.remove(a.hash, true, "plugin:other"), (e: ReelixError) => e.code === "approval_required", "another plugin");
	await assert.rejects(runOperation(w.app, "download.remove", { hash: a.hash, delete_data: true }, { actor: PLUGIN }), (e: ReelixError) => e.code === "approval_required", "only through a proposal");
	assert.equal(w.removed.length, 0);

	await w.remove(a.hash);
	await w.remove(b.hash);
	assert.deepEqual(w.removed, [a.hash, b.hash]);
	assert.deepEqual(w.rule(rule.id).today, { count: 2, bytes: 2 * (2 * GB + 1000) });
	await assert.rejects(w.remove(c.hash), (e: ReelixError) => e.code === "approval_required", "the third of the day");
	await assert.rejects(w.remove(c.hash), (e: ReelixError) => e.code === "approval_required");
	assert.equal(listInbox(w.app).filter((i) => i.title.startsWith("Standing approval at its daily limit")).length, 1, "one notice a day");
	assert.equal(listInbox(w.app).filter((i) => i.title.startsWith("First use")).length, 1, "the first use posts one notice, later uses none");

	// The ledger keeps the plugin as the actor; Activity names the rule and lists its uses.
	const uses = (await runOperation(w.app, "activity", { standing: rule.id }, OWNER)).output as { actor: string; standing_words: string }[];
	assert.deepEqual(uses.map((u) => [u.actor, u.standing_words]), [[PLUGIN, "Cleanup after two weeks"], [PLUGIN, "Cleanup after two weeks"]]);
	assert.equal(standingSummaryLine(w.app, new Date(Date.now() - DAY * 1000).toISOString()), "Standing approvals: Cleanup after two weeks: 2 torrents removed, 4.0 GB.");
});

test("the byte limit counts the whole torrent", async (t) => {
	const w = await world(t);
	await w.approve((await w.draft({ bytes_per_day: 5 * GB })).id);
	const [a, b] = [w.add({ days: 20, gb: 3 }), w.add({ days: 20, gb: 2 })];
	await w.remove(a.hash);
	await assert.rejects(w.remove(b.hash), (e: ReelixError) => e.code === "approval_required", "3 GB + 1000 bytes and 2 GB + 1000 bytes is more than 5 GB");
});

test("removals under a rule run one at a time: concurrent proposals cannot pass the limit", async (t) => {
	const w = await world(t);
	const rule = await w.approve((await w.draft({ per_day: 3 })).id);
	const torrents = Array.from({ length: 6 }, () => w.add({ days: 20 }));
	let open!: () => void;
	w.failing.hold = new Promise<void>((r) => (open = r));
	const runs = torrents.map((x) => w.remove(x.hash).then(() => "ran", (e: ReelixError) => e.code));
	setTimeout(() => open(), 50);
	const outcomes = await Promise.all(runs);
	assert.equal(outcomes.filter((o) => o === "ran").length, 3);
	assert.equal(outcomes.filter((o) => o === "approval_required").length, 3);
	assert.equal(w.rule(rule.id).today.count, 3);
});

test("an unknown outcome keeps counting, a failure is given back; two in a row pause the rule", async (t) => {
	const w = await world(t);
	const rule = await w.approve((await w.draft({ per_day: 5 })).id);
	const [a, b, c] = [w.add({ days: 20 }), w.add({ days: 20 }), w.add({ days: 20 })];
	w.failing.next = "unknown";
	await assert.rejects(w.remove(a.hash), (e: ReelixError) => e.code === "outcome_unknown" && /no answer/.test(e.message));
	assert.equal(w.rule(rule.id).today.count, 1, "unknown counts");
	w.failing.next = "failed";
	await assert.rejects(w.remove(b.hash), /said no/);
	const paused = w.rule(rule.id);
	assert.equal(paused.today.count, 1, "a failed use is given back");
	assert.equal(paused.state, "paused");
	assert.equal(paused.why, "failures");
	assert.ok(listInbox(w.app).some((i) => i.title === "Standing approval paused: Cleanup after two weeks"));
	await assert.rejects(w.remove(c.hash), (e: ReelixError) => e.code === "approval_required", "a paused rule allows nothing");
});

test("an answer lost after the downloader acted is not a failure: the use stays charged until it is known", async (t) => {
	const w = await world(t);
	const rule = await w.approve((await w.draft({ per_day: 5 })).id);
	const [a, b, c] = [w.add({ days: 20 }), w.add({ days: 20 }), w.add({ days: 20 })];
	const status = (hash: string) => (w.app.db.prepare("SELECT status FROM actions WHERE op = 'download.remove' AND input_json LIKE ? ORDER BY id DESC").get(`%${hash}%`) as { status: string }).status;

	// Removed, and the answer was lost: Reelix looks, finds it gone, and counts it.
	w.failing.next = "lost";
	await w.remove(a.hash);
	assert.equal(status(a.hash), "succeeded");
	assert.equal(w.rule(rule.id).today.count, 1);

	// No answer in time: the downloader may still act on it, so nothing is given back.
	w.failing.next = "timeout";
	await assert.rejects(w.remove(b.hash), (e: ReelixError) => e.code === "outcome_unknown");
	assert.equal(status(b.hash), "unknown");
	assert.equal(w.rule(rule.id).today.count, 2, "a timed-out removal stays charged");

	// The downloader stopped answering: whether it removed the torrent cannot be read.
	w.failing.next = "down";
	await assert.rejects(w.remove(c.hash), (e: ReelixError) => e.code === "outcome_unknown");
	assert.equal(status(c.hash), "unknown");
	const after = w.rule(rule.id);
	assert.equal(after.today.count, 3, "an unreadable outcome stays charged");
	assert.deepEqual([after.state, after.why], ["paused", "failures"]);
});

test("a rule revoked, or whose plugin changed, while the downloader is being read allows nothing", async (t) => {
	const w = await world(t);
	for (const stop of ["revoke", "plugin"] as const) {
		const rule = await w.approve((await w.draft()).id);
		const a = w.add({ days: 20 });
		let open!: () => void;
		w.failing.holdGet = new Promise<void>((r) => (open = r));
		const run = w.remove(a.hash).then(() => "ran", (e: ReelixError) => e.code);
		await new Promise((r) => setTimeout(r, 20));
		if (stop === "revoke") await runOperation(w.app, "standing.revoke", { id: rule.id }, OWNER);
		else w.app.db.prepare("UPDATE standing_approvals SET plugin_hash = 'approved-before' WHERE id = ?").run(rule.id);
		w.failing.holdGet = undefined;
		open();
		assert.equal(await run, "approval_required", stop);
		assert.ok(w.transfers.has(a.hash), stop);
		assert.equal(w.rule(rule.id).total.count, 0, stop);
		assert.equal(w.rule(rule.id).state, stop === "revoke" ? "revoked" : "paused", stop);
	}
});

test("pause, resume and revoke; expiry, a changed plugin and an uninstall stop a rule by themselves", async (t) => {
	const w = await world(t);
	const id = (await w.approve((await w.draft()).id)).id;
	const a = w.add({ days: 20 });

	// The assistant may pull the brake; only the owner resumes.
	assert.equal(((await runOperation(w.app, "standing.pause", { id }, { actor: "agent:t1" })).output as StandingRule).why, "assistant");
	await assert.rejects(w.remove(a.hash), (e: ReelixError) => e.code === "approval_required");
	await assert.rejects(runOperation(w.app, "standing.resume", { id }, { actor: "agent:t1" }), (e: ReelixError) => e.code === "owner_only");
	await assert.rejects(runOperation(w.app, "standing.pause", { id }, { actor: PLUGIN }), (e: ReelixError) => e.code === "owner_only", "a plugin can run none");
	await assert.rejects(runOperation(w.app, "standing.list", {}, { actor: PLUGIN }), (e: ReelixError) => e.code === "owner_only");
	assert.equal(((await runOperation(w.app, "standing.resume", { id }, OWNER)).output as StandingRule).state, "active");

	// The code the owner trusted is not the code that runs: paused, with a notice.
	w.app.db.prepare("UPDATE standing_approvals SET plugin_hash = 'approved-before' WHERE id = ?").run(id);
	assert.equal(w.rule(id).why, "plugin_changed");
	assert.ok(listInbox(w.app).some((i) => i.body.includes("updated or its files changed")));
	await runOperation(w.app, "standing.resume", { id }, OWNER);
	assert.equal(w.rule(id).state, "active", "resuming trusts the code that runs now");
	// A rule bound to no code covers nothing.
	w.app.db.prepare("UPDATE standing_approvals SET plugin_hash = NULL WHERE id = ?").run(id);
	await assert.rejects(w.remove(a.hash), (e: ReelixError) => e.code === "approval_required");
	assert.equal(w.rule(id).why, "plugin_changed");
	await runOperation(w.app, "standing.resume", { id }, OWNER);

	w.app.db.prepare("UPDATE standing_approvals SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), id);
	assert.equal(w.rule(id).state, "expired");
	await assert.rejects(w.remove(a.hash), (e: ReelixError) => e.code === "approval_required");

	const other = await w.approve((await w.draft()).id);
	assert.equal(((await runOperation(w.app, "standing.revoke", { id: other.id }, OWNER)).output as StandingRule).state, "revoked");
	const third = await w.approve((await w.draft()).id);
	revokePluginRules(w.app, "finished-cleanup");
	assert.deepEqual([w.rule(third.id).state, w.rule(third.id).why], ["revoked", "uninstalled"]);
});

test("a proposal: covered steps run at once under the plugin's name, the rest becomes the card; only the plugin's own proposals are covered", async (t) => {
	const w = await world(t);
	await w.approve((await w.draft()).id);
	// What set off a proposal: the plugin's own operation, run by each of these actors.
	w.app.operations.add({ name: "finished-cleanup.test_propose", plugin: "finished-cleanup", summary: "test", effect: "write", input: Type.Unknown(), run: async (_ctx, i: any) => createProposal(w.app, "finished-cleanup", ["download.remove"], i) });
	const proposal = (key: string, steps: { hash: string; delete_data: boolean }[]) => ({ key, title: "Remove finished downloads", why: "", steps: steps.map((input) => ({ operation: "download.remove", input })) });
	const propose = async (actor: string, steps: { hash: string; delete_data: boolean }[]) => (await runOperation(w.app, "finished-cleanup.test_propose", proposal(actor, steps), { actor })).output as ReturnType<typeof getProposal>;
	/** The plugin's own job, as Reelix starts it. */
	const ownJob = <T>(fn: () => T) => originatedBy(PLUGIN, fn);

	const [old, young, kept] = [w.add({ days: 20 }), w.add({ days: 2 }), w.add({ days: 20 })];
	const p = await ownJob(() => propose(PLUGIN, [{ hash: old.hash, delete_data: true }, { hash: young.hash, delete_data: true }, { hash: kept.hash, delete_data: false }]));
	assert.equal(p.status, "open");
	assert.deepEqual(p.steps.map((s) => s.result?.status ?? null), ["succeeded", null, null]);
	assert.equal(p.steps[0]!.standing?.words, "Cleanup after two weeks");
	assert.match(p.summary, /proposes 2 steps/, "the card is about the steps left");
	const item = listInbox(w.app).find((i) => i.payload?.proposal === p.id)!;
	assert.match(item.body, /1 step was already done under a standing approval/);
	assert.doesNotMatch(item.body, new RegExp(`Film\\.1\\.`), "a covered step is not on the card");
	assert.deepEqual(w.removed, [old.hash]);
	await assert.rejects(runOperation(w.app, "proposal.decide", { id: p.id, approve: true, steps: [0] }, OWNER), /already ran under a standing approval/);
	const decided = (await runOperation(w.app, "proposal.decide", { id: p.id, approve: true }, OWNER)).output as typeof p;
	assert.deepEqual(decided.steps.map((s) => s.result?.status), ["succeeded", "succeeded", "succeeded"]);
	assert.equal(decided.steps[1]!.standing, undefined, "the owner approved that one");

	// Every step covered: decided at once, nothing in the Inbox.
	const all = await propose("owner:web", [{ hash: w.add({ days: 20 }).hash, delete_data: true }]);
	assert.equal(all.status, "approved");
	assert.equal(all.decided_by, "standing");
	assert.ok(!listInbox(w.app).some((i) => i.payload?.proposal === all.id));

	const uncovered = async (what: string, make: (x: { hash: string }) => Promise<ReturnType<typeof getProposal>>) => {
		const x = w.add({ days: 20 });
		const q = await make(x);
		assert.equal(q.status, "open", what);
		assert.equal(q.steps[0]!.result, undefined, what);
		assert.ok(w.transfers.has(x.hash), what);
	};
	// Set off by the agent, a job (a plugin's own agent turn runs as one), or a chat channel: nothing is covered,
	// from the top or inside the plugin's own job.
	for (const actor of ["agent:t1", "job:r1", "channel:telegram"]) {
		await uncovered(actor, (x) => propose(actor, [{ hash: x.hash, delete_data: true }]));
		await uncovered(`${actor} in the plugin's job`, (x) => ownJob(() => propose(actor, [{ hash: x.hash, delete_data: true }])));
		await uncovered(`a turn of ${actor}`, (x) => originatedBy(actor, () => propose(PLUGIN, [{ hash: x.hash, delete_data: true }])));
	}
	const x = w.add({ days: 20 });
	await assert.rejects(propose("mcp:claude-desktop", [{ hash: x.hash, delete_data: true }]), /not available to other agents/);
	assert.ok(w.transfers.has(x.hash));
});

test("no rule covers a proposal nobody is known to stand behind", async (t) => {
	const w = await world(t);
	await w.approve((await w.draft()).id);
	const made: Promise<ReturnType<typeof getProposal>>[] = [];
	const proposeNow = (key: string) => {
		const x = w.add({ days: 20 });
		made.push(createProposal(w.app, "finished-cleanup", ["download.remove"], { key, title: "Remove finished downloads", why: "", steps: [{ operation: "download.remove", input: { hash: x.hash, delete_data: true } }] }));
	};
	const nothingRan = async (what: string) => {
		assert.ok(made.length, what);
		for (const q of await Promise.all(made.splice(0))) {
			assert.equal(q.status, "open", what);
			assert.equal(q.steps[0]!.result, undefined, what);
		}
		assert.deepEqual(w.removed, [], what);
	};
	w.app.operations.add({ name: "finished-cleanup.test_propose", plugin: "finished-cleanup", summary: "test", effect: "write", input: Type.Unknown(), run: async () => proposeNow("run") });

	// Where the host named nobody: a route, a listener, a timer of the plugin's own.
	proposeNow("bare");
	await nothingRan("no chain at all");
	// The plugin running its own operation from there stands on nothing either.
	await runOperation(w.app, "finished-cleanup.test_propose", {}, { actor: PLUGIN });
	await nothingRan("the plugin's operation, run by the plugin from nowhere");
	// What it started while it was loaded, or calls from its process on its own.
	await unattributed(() => runOperation(w.app, "finished-cleanup.test_propose", {}, { actor: PLUGIN }));
	await nothingRan("unattributed");
	await unattributed(() => runOperation(w.app, "finished-cleanup.test_propose", {}, OWNER)).catch(() => undefined);
	await nothingRan("unattributed, then the owner's name");

	// The callbacks of an operation the agent runs are the agent's doing, like its run: the preview shown for an
	// approval, the text of a result, what the ledger keeps.
	w.app.operations.add({
		name: "finished-cleanup.test_callbacks",
		plugin: "finished-cleanup",
		summary: "test",
		effect: "destructive",
		input: Type.Unknown(),
		run: async () => ({}),
		preview: async () => (proposeNow("preview"), { text: "x", target: null }),
		toText: () => (proposeNow("toText"), "done"),
		recordInput: (i) => (proposeNow("recordInput"), i),
		recordOutput: (o) => (proposeNow("recordOutput"), o),
		titleOf: () => (proposeNow("titleOf"), undefined),
	});
	// Inside the plugin's own job, where the chain around the agent's call would qualify by itself.
	await originatedBy(PLUGIN, () => runOperation(w.app, "finished-cleanup.test_callbacks", {}, { actor: "job:r1" })).catch((e: ReelixError) => assert.equal(e.code, "approval_required"));
	assert.ok(made.length >= 3, "what the ledger keeps of the input, the title and the preview each proposed");
	await nothingRan("a preview for the agent's approval");
	w.app.operations.add({ name: "finished-cleanup.test_text", plugin: "finished-cleanup", summary: "test", effect: "write", input: Type.Unknown(), run: async () => ({}), toText: () => (proposeNow("toText"), "done"), recordInput: (i) => (proposeNow("recordInput"), i), recordOutput: (o) => (proposeNow("recordOutput"), o), titleOf: () => (proposeNow("titleOf"), undefined) });
	await originatedBy(PLUGIN, () => runOperation(w.app, "finished-cleanup.test_text", {}, { actor: "job:r1" }));
	assert.equal(made.length, 5, "what the ledger keeps of the input and the output, the title twice, the text");
	await nothingRan("the callbacks of an operation a job ran");
	w.app.operations.add({ name: "finished-cleanup.test_read", plugin: "finished-cleanup", summary: "test", effect: "read", input: Type.Unknown(), run: async () => ({}), toText: () => (proposeNow("read"), "done") });
	await originatedBy(PLUGIN, () => runOperation(w.app, "finished-cleanup.test_read", {}, { actor: "agent:t1" }));
	await nothingRan("the text of what the agent read");
});
