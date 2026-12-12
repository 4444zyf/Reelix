import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { AddOptions, Transfer } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import { Type } from "typebox";
import { adoptScan } from "../src/adopt.ts";
import { answerInbox, getInbox, listInbox } from "../src/inbox.ts";
import { runOperation } from "../src/registry.ts";
import { removalFacts } from "../src/standing.ts";
import { type OfferStep, type StrategyStatus, type StrategyTickState, heldHash, requiredHours, strategyStatus, strategyTick } from "../src/strategy.ts";
import { parseTorrent } from "../src/torrent.ts";
import { makeTorrent } from "./fakes/bencode.ts";
import { tempApp } from "./helpers.ts";

const GB = 1024 ** 3;
const HOUR = 3_600_000;
const SITE = "https://pt.example.org";
const OTHER = "https://other.example.org";
const PLUGIN = { actor: "plugin:sites" };
const OWNER = { actor: "owner:web" };
const hashOf = (n: number) => n.toString(16).padStart(40, "0");
const later = (h: number) => new Date(Date.now() + h * HOUR).toISOString();

type Fake = Transfer;

/** Reelix with the strategy's settings, a downloader whose answers the test controls and an indexer "sites" that hands out .torrent files. */
async function world(t: TestContext, o: { limit?: boolean; uploadKib?: number; budgetGb?: number; max?: number } = {}) {
	const w = tempApp();
	const started = await startPlugins([], { app: w.app });
	const folder = join(w.media, "strategy");
	w.app.setConfig("media_root", w.media);
	w.app.setConfig("strategy", { folder, budget_gb: o.budgetGb ?? 10, keep_free_gb: 0.001, max_torrents: o.max ?? 10, upload_kib: o.uploadKib ?? 0 });
	const transfers = new Map<string, Fake>();
	const calls: { method: string; ids: string[]; extra?: unknown }[] = [];
	const behave: {
		ignoreStop?: boolean;
		placeIn?: string;
		limitAnswer?: (n: number) => number;
		unreachable?: boolean;
		duplicate?: boolean;
		onAdd?: () => void;
		/** The add is applied, but its answer never comes. */
		addLost?: boolean;
		/** The add is not applied and fails. */
		addRefused?: boolean;
		/** The downloader starts the transfer although it was asked to add it paused. */
		addRunning?: boolean;
		/** Someone adds the same torrent first: the transfer that appears is theirs, unmarked, in the download folder. */
		raced?: boolean;
		getFails?: boolean;
		/** Called on every `get`, before it answers. */
		onGet?: (id: string) => void;
		removeFails?: boolean;
		startFails?: boolean;
		onStart?: () => Promise<void>;
		onFetch?: () => Promise<void>;
	} = {};
	const fail = () => {
		if (behave.unreachable) throw new Error("connection refused");
	};
	const provider: Record<string, unknown> = {
		id: "qbittorrent",
		label: "Fake",
		async add(src: { torrent: Uint8Array }, opts: AddOptions) {
			fail();
			const info = parseTorrent(src.torrent);
			calls.push({ method: "add", ids: [info.infoHash], extra: opts });
			if (behave.duplicate || transfers.has(info.infoHash)) return { id: info.infoHash, duplicate: true };
			if (behave.addRefused) throw new Error("add refused");
			const size = info.files.reduce((n, f) => n + f.size, 0);
			const base = { id: info.infoHash, name: info.name, hasMetadata: true, done: false, progress: 0, size, left: size, addedAt: new Date().toISOString(), etaSeconds: 600, uploaded: 0 };
			if (behave.raced) transfers.set(info.infoHash, { ...base, state: "downloading", folder: w.downloads, marks: [] });
			else transfers.set(info.infoHash, { ...base, state: behave.addRunning ? "downloading" : "stopped", folder: behave.placeIn ?? opts.folder ?? w.downloads, marks: [opts.mark] });
			behave.onAdd?.();
			if (behave.addLost) throw new Error("the answer was lost");
			return { id: info.infoHash, duplicate: false };
		},
		get: async (id: string) => {
			fail();
			if (behave.getFails) throw new Error("no answer");
			behave.onGet?.(id);
			return transfers.get(id);
		},
		list: async (q: { ids?: string[]; mark?: string }) => (fail(), [...transfers.values()].filter((x) => (!q.ids || q.ids.includes(x.id)) && (!q.mark || x.marks.includes(q.mark)))),
		files: async () => [],
		setWanted: async () => undefined,
		async start(ids: string[]) {
			fail();
			calls.push({ method: "start", ids });
			await behave.onStart?.();
			if (behave.startFails) throw new Error("no answer to the start");
			for (const id of ids) transfers.get(id)!.state = "downloading";
		},
		async stop(ids: string[]) {
			fail();
			calls.push({ method: "stop", ids });
			if (!behave.ignoreStop) for (const id of ids) if (transfers.has(id)) transfers.get(id)!.state = "stopped";
		},
		async remove(ids: string[], r: { deleteFiles: boolean }) {
			calls.push({ method: "remove", ids, extra: r });
			if (behave.removeFails) throw new Error("remove refused");
			for (const id of ids) transfers.delete(id);
		},
		addMark: async (ids: string[], mark: string) => {
			calls.push({ method: "addMark", ids, extra: mark });
		},
		freeSpace: async () => undefined,
		defaultFolder: async () => w.downloads,
	};
	if (o.limit !== false)
		provider.setUploadLimit = async (ids: string[], bps: number) => {
			calls.push({ method: "setUploadLimit", ids, extra: bps });
			return ids.map(() => (behave.limitAnswer ? behave.limitAnswer(bps) : bps));
		};
	const stop = new AbortController();
	const owner = (plugin: string) => ({ plugin, builtIn: true, order: 0, track: <T>(fn: () => T) => fn(), isOpen: () => true, signal: stop.signal, onFailure: () => undefined });
	w.app.seams.register("reelix:downloader@1", provider as never, owner("qbittorrent"));
	/** The site's .torrent files, by its torrent id. */
	const torrents = new Map<string, Buffer>();
	w.app.seams.register(
		"reelix:indexer@1",
		{
			id: "sites",
			label: "Tracker accounts",
			kinds: ["movie"],
			sites: async () => [{ id: SITE, name: "pt", private: true }],
			search: async () => ({ hits: [], sites: [] }),
			fetch: async (ref: string) => {
				await behave.onFetch?.();
				const [, id] = JSON.parse(ref) as [string, string];
				const b = torrents.get(id);
				return b ? { torrent: new Uint8Array(b) } : { outcome: "unavailable" as const, message: "no such torrent" };
			},
		} as never,
		owner("sites"),
	);
	t.after(async () => {
		stop.abort();
		await started.close();
		w.app.close();
		rmSync(w.root, { recursive: true, force: true });
	});
	const enable = (site = SITE) => w.app.db.prepare("INSERT OR REPLACE INTO strategy_sites (site, enabled, updated_at) VALUES (?, 1, datetime('now'))").run(site);
	enable();
	let n = 0;
	/** A torrent on the site: its id, and the .torrent it serves. */
	const siteTorrent = (gb = 1) => {
		const id = String(100 + ++n);
		const bytes = makeTorrent(`Free.Film.${n}.1080p`, [{ path: [`film${n}.mkv`], length: Math.round(gb * GB) }]);
		torrents.set(id, bytes);
		return { id, hash: parseTorrent(bytes).infoHash, size: Math.round(gb * GB) };
	};
	const step = (x: { id: string; size: number }, more: Partial<OfferStep> = {}): OfferStep => ({ torrent_id: x.id, name: `Torrent ${x.id}`, size: x.size, free_until: later(48), hnr: false, card_version: 1, min_seed_hours: 72, within_days: 14, why: "Many leechers.", ...more });
	const offer = (steps: OfferStep[], site = SITE) => runOperation(w.app, "strategy.offer", { site, facts: { goal: { kind: "ratio", target: 1.5 } }, steps }, PLUGIN).then((r) => r.output as StrategyStatus["plans"][number]);
	const decide = (id: string, steps?: number[], approve = true, by = OWNER) => runOperation(w.app, "strategy.decide", { id, approve, steps }, by).then((r) => r.output as StrategyStatus["plans"][number]);
	const seenOf = (x: { size: number }, more: Record<string, unknown> = {}) => ({ free: true, free_until: later(48), size: x.size, hnr: false, card_version: 1, ...more });
	const take = (stepId: string, seen: Record<string, unknown>) => runOperation(w.app, "strategy.take", { step: stepId, seen }, PLUGIN).then((r) => r.output as { hash?: string; started: boolean; already?: boolean });
	/** One torrent offered, approved and taken. */
	const hold = async (gb = 1) => {
		const x = siteTorrent(gb);
		const p = await offer([step(x)]);
		await decide(p.id);
		await take(p.steps[0]!.id, seenOf(x));
		w.app.db.prepare("UPDATE strategy_plans SET created_at = '2000-01-01T00:00:00.000Z', state = CASE WHEN state = 'open' THEN 'declined' ELSE state END").run(); // the next plan is not "one a day"
		w.app.db.prepare("UPDATE strategy_steps SET state = 'used'").run();
		return x;
	};
	const row = (hash: string) => w.app.db.prepare("SELECT * FROM strategy_torrents WHERE hash = ?").get(hash) as Record<string, any>;
	const status = () => strategyStatus(w.app);
	const tick = (state: StrategyTickState = {}) => strategyTick(w.app, state);
	/** Another downloader plugin, running beside the first. */
	const otherDownloader = () => w.app.seams.register("reelix:downloader@1", { ...provider, id: "other", label: "Other", get: async () => undefined, list: async () => [], stop: async () => undefined } as never, owner("other"));
	const fresh = () => w.app.db.prepare("UPDATE strategy_plans SET created_at = '2000-01-01T00:00:00.000Z', state = CASE WHEN state = 'open' THEN 'declined' ELSE state END").run();
	/** One torrent offered and approved, not yet taken. */
	const approved = async (gb = 1) => {
		fresh();
		const x = siteTorrent(gb);
		const p = await offer([step(x)]);
		await decide(p.id);
		return { x, step: p.steps[0]!.id };
	};
	return { ...w, folder, transfers, calls, behave, enable, otherDownloader, approved, siteTorrent, step, offer, decide, seenOf, take, hold, row, status, tick };
}

const refused = async (p: Promise<unknown>, pattern: RegExp) => {
	await assert.rejects(p, (e: Error) => {
		assert.match(e.message, pattern);
		return true;
	});
};

// ---------------------------------------------------------------- settings

test("the folder: inside the media folder, apart from the download folder and every library folder, or saving is refused", async (t) => {
	const w = await world(t);
	assert.throws(() => w.app.setConfig("strategy.folder", "/elsewhere/strategy"), /inside the media folder/);
	assert.throws(() => w.app.setConfig("strategy.folder", w.media), /inside the media folder/, "the media folder itself");
	assert.throws(() => w.app.setConfig("strategy.folder", join(w.downloads, "strategy")), /apart from the download folder/);
	assert.throws(() => w.app.setConfig("strategy.folder", join(w.library, "Movies", "x")), /apart from/);
	assert.throws(() => w.app.setConfig("strategy.folder", w.library), /apart from/, "one that holds a library folder");
	w.app.setConfig("strategy.folder", join(w.media, "seeding"));
	await refused(runOperation(w.app, "config.set", { path: "strategy.budget_gb", value: 500 }, { actor: "agent:t1" }), /owner's to change/);
});

test("off until the folder, the budget and the free space to keep are set", async (t) => {
	const w = await world(t);
	w.app.setConfig("strategy.keep_free_gb", undefined);
	const s = w.status();
	assert.equal(s.on, false);
	assert.deepEqual(s.missing, ["keep_free_gb"]);
	await refused(w.offer([w.step(w.siteTorrent())]), /off until the owner sets keep_free_gb/);
});

// ---------------------------------------------------------------- the fence (§3)

test("the fence: every entry point refuses a held hash, by the record, whatever its marks", async (t) => {
	const w = await world(t);
	const held = hashOf(7);
	mkdirSync(w.folder, { recursive: true });
	w.app.db.prepare("INSERT INTO strategy_torrents (downloader, hash, site, torrent_id, step, name, size, state, min_seed_hours, within_days, required_hours, added_at) VALUES ('qbittorrent', ?, ?, '1', 's', 'Held', 100, 'seeding', 72, 14, 96, datetime('now'))").run(held, SITE);
	// Without its mark, in the download folder: the record decides.
	w.transfers.set(held, { id: held, name: "Held", state: "seeding", hasMetadata: true, done: true, progress: 1, size: 100, left: 0, folder: w.downloads, contentPath: join(w.downloads, "Held"), marks: [], addedAt: new Date().toISOString() });
	for (const [op, input] of [
		["download.pause", { hash: held }],
		["download.resume", { hash: held }],
		["download.remove", { hash: held, delete_data: true }],
		["download.file", { hash: held }],
		["download.pause", { hash: held.slice(0, 8) }],
		["organise", { mode: "plan", hash: held }],
		["download.adopt", { hash: held, title_id: "movie:1" }],
		["download.add", { magnet: `magnet:?xt=urn:btih:${held}` }],
	] as const) await refused(runOperation(w.app, op, input, { actor: "owner:web" }), /belongs to the tracker strategy/);
	assert.ok(!w.calls.some((c) => ["stop", "start", "remove", "addMark", "add"].includes(c.method)), "nothing reached the downloader");
	// A path in the strategy's folder is refused for filing by hand.
	await refused(runOperation(w.app, "organise", { mode: "apply", title_id: "movie:1", items: [{ source: join(w.folder, "x.mkv"), dest: join(w.library, "Movies", "X (2000)", "X (2000).mkv"), kind: "video" }] }, OWNER), /belongs to the tracker strategy/);
	await refused(runOperation(w.app, "organise", { mode: "plan", title_id: "movie:1", path: join(w.folder, "x") }, OWNER), /belongs to the tracker strategy/);
	// A standing approval never covers one.
	const facts = await removalFacts(w.app, { hash: held, delete_data: true });
	assert.equal("refused" in facts && facts.refused, "it belongs to the tracker strategy");
	// Once removed it is no longer held.
	w.app.db.prepare("UPDATE strategy_torrents SET state = 'removed'").run();
	assert.equal(heldHash(w.app, held), undefined);
});

test("the fence: the adoption scan leaves out held hashes, the strategy's mark and its folder; a row given by hand is refused", async (t) => {
	const w = await world(t);
	const base = { state: "seeding" as const, hasMetadata: true, done: true, progress: 1, size: 100, left: 0, addedAt: new Date().toISOString() };
	w.transfers.set(hashOf(1), { ...base, id: hashOf(1), name: "Marked", folder: w.downloads, marks: ["reelix-strategy"] });
	w.transfers.set(hashOf(2), { ...base, id: hashOf(2), name: "In.Its.Folder", folder: w.folder, marks: [] });
	w.transfers.set(hashOf(3), { ...base, id: hashOf(3), name: "Recorded", folder: w.downloads, marks: [] });
	w.app.db.prepare("INSERT INTO strategy_torrents (downloader, hash, site, torrent_id, step, name, size, state, min_seed_hours, within_days, required_hours, added_at) VALUES ('qbittorrent', ?, ?, '1', 's', 'Recorded', 100, 'seeding', 72, 14, 96, datetime('now'))").run(hashOf(3), SITE);
	w.transfers.set(hashOf(4), { ...base, id: hashOf(4), name: "Owners.Own.2001", folder: w.downloads, marks: [] });
	const scan = await adoptScan(w.app);
	assert.deepEqual(scan.rows.map((r) => r.name), ["Owners.Own.2001"]);
	// A row settled by hand that points at a held torrent: apply refuses it.
	scan.rows.push({ n: 9, hash: hashOf(3), name: "Recorded", content_path: join(w.downloads, "Recorded"), complete: true, confident: true, title_id: "movie:1", plan: { items: [{ source: join(w.downloads, "Recorded"), dest: join(w.library, "Movies", "R (2000)", "R.mkv"), kind: "video" }] }, problems: [], status: "pending" });
	w.app.db.prepare("UPDATE kv SET v = ? WHERE k = ?").run(JSON.stringify(scan), `adopt:${scan.id}`);
	const out = (await runOperation(w.app, "adopt.apply", { rows: [9] }, OWNER)).output as { status: string; error?: string }[];
	assert.equal(out[0]!.status, "failed");
	assert.match(out[0]!.error!, /belongs to the tracker strategy/);
	assert.ok(!w.calls.some((c) => c.method === "addMark"));
});

// ---------------------------------------------------------------- plans and decisions

test("offer: the sites plugin only; untimed, ending-soon and unreachable-hours torrents are refused; one plan a day", async (t) => {
	const w = await world(t);
	const x = w.siteTorrent();
	await refused(runOperation(w.app, "strategy.offer", { site: SITE, facts: {}, steps: [w.step(x)] }, { actor: "agent:t1" }), /only by the Tracker accounts plugin/);
	await refused(runOperation(w.app, "strategy.offer", { site: SITE, facts: {}, steps: [w.step(x)] }, { actor: "plugin:finished-cleanup" }), /only by the Tracker accounts plugin/);
	await refused(w.offer([w.step(x, { free_until: "until further notice" })]), /no stated end/);
	await refused(w.offer([w.step(x, { free_until: later(23) })]), /within 24 hours/);
	await refused(w.offer([w.step(x, { min_seed_hours: 300, within_days: 14 })]), /could not seed the 375 hours/);
	await refused(w.offer([w.step(x, { size: 11 * GB })]), /more than the 10\.0 GB left/);
	await refused(w.offer([w.step(x)], OTHER), /switched off for other\.example\.org/);
	const p = await w.offer([w.step(x)]);
	assert.equal(p.steps[0]!.required_hours, requiredHours(72));
	assert.equal(requiredHours(72), 96, "72 + 24 > 72 × 1.25");
	assert.equal(requiredHours(200), 250, "200 × 1.25 > 200 + 24");
	assert.ok(Date.parse(p.steps[0]!.expires_at!) <= Date.now() + 12 * HOUR + 1000, "a step lives 12 hours at most");
	await refused(w.offer([w.step(w.siteTorrent())]), /already has an open plan/);
	await w.decide(p.id, undefined, false);
	await refused(w.offer([w.step(w.siteTorrent())]), /at most one a day/);
	// The plan's card is in the Inbox, and only strategy.decide decides it.
	const item = listInbox(w.app, { status: "all" }).find((i) => i.payload?.strategyPlan === p.id)!;
	assert.equal(item.kind, "plan");
	assert.deepEqual(item.options, [], "no buttons: Telegram cannot approve it");
});

test("decide: the owner in the web app only; the Inbox, chat and the CLI cannot", async (t) => {
	const w = await world(t);
	const p = await w.offer([w.step(w.siteTorrent())]);
	const item = listInbox(w.app).find((i) => i.payload?.strategyPlan === p.id)!;
	assert.throws(() => answerInbox(w.app, item.id, "Approve", "owner:web"), /decides it in its card in the web app/);
	assert.throws(() => answerInbox(w.app, item.id, "Approve", "channel:telegram"), /decides it in its card in the web app/);
	await refused(w.decide(p.id, undefined, true, { actor: "agent:t1" }), /owner only/);
	await refused(w.decide(p.id, undefined, true, { actor: "plugin:sites" }), /plugins can never run it/);
	await refused(w.decide(p.id, undefined, true, { actor: "owner:cli" }), /web app only/);
	await refused(w.decide(p.id, undefined, true, { actor: "owner:telegram" }), /web app only/);
	const d = await w.decide(p.id);
	assert.equal(d.state, "approved");
	assert.equal(getInbox(w.app, item.id)!.status, "answered");
	await refused(w.decide(p.id), /already approved/);
});

test("the budget is reserved at approval in one transaction: two plans cannot both fit; the count of torrents too", async (t) => {
	const w = await world(t, { budgetGb: 5, max: 3 });
	w.enable(OTHER);
	const a = await w.offer([w.step(w.siteTorrent(3)), w.step(w.siteTorrent(1))]);
	const b = await w.offer([w.step(w.siteTorrent(3))], OTHER);
	await w.decide(a.id, [1]);
	assert.equal(w.status().reserved, 3 * GB, "counted at full size from approval");
	await refused(w.decide(b.id), /take 3\.0 GB, but only 2\.0 GB of the budget is left/);
	assert.equal(w.status().plans.find((x) => x.id === b.id)!.state, "open", "nothing of it was approved");
	assert.equal(w.status().reserved, 3 * GB);
	const unticked = w.status().plans.find((x) => x.id === a.id)!.steps.find((s) => s.n === 2)!;
	assert.equal(unticked.state, "unticked");
});

test("the number of torrents is a limit too", async (t) => {
	const w = await world(t, { max: 1 });
	const p = await w.offer([w.step(w.siteTorrent()), w.step(w.siteTorrent())]);
	await refused(w.decide(p.id), /At most 1 torrents/);
});

// ---------------------------------------------------------------- using a step

test("take: one approved step, used once whatever happens; any other actor, an unapproved or expired step is refused", async (t) => {
	const w = await world(t);
	const x = w.siteTorrent();
	const p = await w.offer([w.step(x)]);
	const s = p.steps[0]!.id;
	await refused(w.take(s, w.seenOf(x)), /not approved/);
	await w.decide(p.id);
	await refused(runOperation(w.app, "strategy.take", { step: s, seen: w.seenOf(x) }, { actor: "agent:t1" }), /only by the Tracker accounts plugin/);
	await refused(runOperation(w.app, "strategy.take", { step: s, seen: w.seenOf(x) }, OWNER), /only by the Tracker accounts plugin/);
	// What the page says now is worse than what was approved: refused, and the step is used up.
	await refused(w.take(s, w.seenOf(x, { free: false })), /no longer says it is free/);
	await refused(w.take(s, w.seenOf(x)), /already used/);
	assert.equal(w.transfers.size, 0);
	// An expired step.
	w.app.db.prepare("UPDATE strategy_plans SET created_at = '2000-01-01T00:00:00.000Z', state = CASE WHEN state = 'open' THEN 'declined' ELSE state END").run();
	const y = w.siteTorrent();
	const q = await w.offer([w.step(y)]);
	await w.decide(q.id);
	w.app.db.prepare("UPDATE strategy_steps SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), q.steps[0]!.id);
	await refused(w.take(q.steps[0]!.id, w.seenOf(y)), /expired/);
	assert.equal(w.status().reserved, 0, "an expired step no longer counts against the budget");
});

test("take: what the page shows now is checked against the approved step", async (t) => {
	const w = await world(t);
	for (const [seen, why] of [
		[{ free_until: later(30) }, /ends earlier/],
		[{ free_until: undefined }, /ends earlier|cannot be read/],
		[{ size: 2 * GB }, /larger size/],
		[{ size: undefined }, /larger size/],
		[{ hnr: true }, /Hit-and-Run mark/],
		[{ card_version: 2 }, /rule card changed/],
	] as const) {
		w.app.db.prepare("UPDATE strategy_plans SET created_at = '2000-01-01T00:00:00.000Z', state = CASE WHEN state = 'open' THEN 'declined' ELSE state END").run();
		const x = w.siteTorrent();
		const p = await w.offer([w.step(x)]);
		await w.decide(p.id);
		await refused(w.take(p.steps[0]!.id, { ...w.seenOf(x), ...seen }), why);
	}
	assert.equal(w.transfers.size, 0, "nothing was added");
});

test("take: the size comes from the .torrent; the free space is measured at the folder", async (t) => {
	const w = await world(t);
	const x = w.siteTorrent(2);
	const p = await w.offer([w.step({ ...x, size: 1 * GB })]);
	await w.decide(p.id);
	await refused(w.take(p.steps[0]!.id, w.seenOf({ size: 1 * GB })), /\.torrent is 2\.0 GB, more than the 1\.0 GB approved/);
	w.app.db.prepare("UPDATE strategy_plans SET created_at = '2000-01-01T00:00:00.000Z', state = CASE WHEN state = 'open' THEN 'declined' ELSE state END").run();
	w.app.setConfig("strategy.keep_free_gb", 1_000_000);
	const y = w.siteTorrent();
	const q = await w.offer([w.step(y)]);
	await w.decide(q.id);
	await refused(w.take(q.steps[0]!.id, w.seenOf(y)), /less than .* would remain/);
	assert.equal(w.transfers.size, 0);
});

test("take: added paused with the strategy's mark in its folder, the upload cap read back, then started; one download at a time", async (t) => {
	const w = await world(t, { uploadKib: 100 });
	const x = w.siteTorrent();
	const y = w.siteTorrent();
	const p = await w.offer([w.step(x), w.step(y)]);
	await w.decide(p.id);
	const out = await w.take(p.steps[0]!.id, w.seenOf(x));
	assert.equal(out.started, true);
	const tr = w.transfers.get(x.hash)!;
	assert.deepEqual(tr.marks, ["reelix-strategy"]);
	assert.equal(tr.folder, w.folder);
	assert.ok(existsSync(join(w.folder, ".ignore")), "Jellyfin skips the folder");
	const add = w.calls.find((c) => c.method === "add")!;
	assert.equal((add.extra as AddOptions).paused, true);
	const order = w.calls.map((c) => c.method);
	assert.ok(order.indexOf("setUploadLimit") < order.indexOf("start"), "the cap is read back before the start");
	assert.equal(w.row(x.hash).upload_limit, 100 * 1024);
	assert.equal(w.row(x.hash).state, "downloading");
	assert.equal(w.row(x.hash).size, x.size);
	// The second step waits: one strategy torrent downloads at a time.
	await refused(w.take(p.steps[1]!.id, w.seenOf(y)), /one at a time/);
	assert.ok(!w.app.db.prepare("SELECT 1 FROM downloads").get(), "never a row in downloads");
});

test("take: a cap the downloader did not take, or a downloader without caps, never starts", async (t) => {
	const w = await world(t, { uploadKib: 100 });
	w.behave.limitAnswer = () => 0;
	const x = w.siteTorrent();
	const p = await w.offer([w.step(x)]);
	await w.decide(p.id);
	await refused(w.take(p.steps[0]!.id, w.seenOf(x)), /did not confirm the upload limit/);
	assert.equal(w.transfers.size, 0, "removed again");
	assert.ok(!w.calls.some((c) => c.method === "start"));
	assert.equal(w.row(x.hash), undefined, "the record released");
});

test("take: a downloader with no upload caps cannot hold strategy torrents while a limit is set", async (t) => {
	const w = await world(t, { uploadKib: 100, limit: false });
	const x = w.siteTorrent();
	const p = await w.offer([w.step(x)]);
	await w.decide(p.id);
	await refused(w.take(p.steps[0]!.id, w.seenOf(x)), /cannot cap upload speed/);
	assert.ok(!w.calls.some((c) => c.method === "add"));
});

test("take: a torrent the downloader already has is left untouched: no mark, no folder, no start", async (t) => {
	const w = await world(t);
	const x = w.siteTorrent();
	w.transfers.set(x.hash, { id: x.hash, name: "Owners", state: "stopped", hasMetadata: true, done: false, progress: 0.4, size: x.size, left: 1, folder: w.downloads, marks: [], addedAt: new Date().toISOString() });
	const p = await w.offer([w.step(x)]);
	await w.decide(p.id);
	const out = await w.take(p.steps[0]!.id, w.seenOf(x));
	assert.equal(out.already, true);
	assert.deepEqual(w.calls.map((c) => c.method), [], "nothing reached it");
	assert.deepEqual(w.transfers.get(x.hash)!.marks, []);
	assert.equal(w.row(x.hash), undefined, "no record");
	// The same when add answers duplicate.
	w.app.db.prepare("UPDATE strategy_plans SET created_at = '2000-01-01T00:00:00.000Z', state = CASE WHEN state = 'open' THEN 'declined' ELSE state END").run();
	const y = w.siteTorrent();
	w.behave.duplicate = true;
	const q = await w.offer([w.step(y)]);
	await w.decide(q.id);
	assert.equal((await w.take(q.steps[0]!.id, w.seenOf(y))).already, true);
	assert.deepEqual(w.calls.map((c) => c.method), ["add"]);
});

test("take: a transfer saved elsewhere is removed without its files", async (t) => {
	const w = await world(t);
	w.behave.placeIn = w.downloads;
	const x = w.siteTorrent();
	const p = await w.offer([w.step(x)]);
	await w.decide(p.id);
	await refused(w.take(p.steps[0]!.id, w.seenOf(x)), /not in .*strategy; it was removed without its files/);
	const rm = w.calls.find((c) => c.method === "remove")!;
	assert.deepEqual(rm.extra, { deleteFiles: false });
	assert.ok(!w.calls.some((c) => c.method === "start"));
});

test("take: the record is written before the add, and a stop during the add wins over the start", async (t) => {
	const w = await world(t);
	const x = w.siteTorrent();
	const p = await w.offer([w.step(x)]);
	await w.decide(p.id);
	w.behave.onAdd = () => {
		assert.equal(w.row(x.hash).state, "adding", "the record exists when the transfer appears");
		assert.equal(heldHash(w.app, x.hash), x.hash, "already fenced");
		w.app.db.prepare("INSERT INTO kv (k, v) VALUES ('strategy.stopped', ?)").run(JSON.stringify({ why: "owner", by: "owner:web", at: new Date().toISOString() }));
	};
	await refused(w.take(p.steps[0]!.id, w.seenOf(x)), /stopped while the torrent was being added/);
	assert.ok(!w.calls.some((c) => c.method === "start"), "never started");
	assert.equal(w.transfers.size, 0);
});

// ---------------------------------------------------------------- watching and stopping (§5.2)

test("tick: a slow download (no estimate, or one past half the free time) is stopped, the stop confirmed, and never started again", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	await w.tick();
	assert.equal(w.row(x.hash).stop_wanted, 0, "the first 10 minutes are not judged");
	w.app.db.prepare("UPDATE strategy_torrents SET started_at = ?").run(new Date(Date.now() - 11 * 60_000).toISOString());
	w.transfers.get(x.hash)!.etaSeconds = 30 * 3600; // 30 h against 48 h of free time left: more than half
	await w.tick();
	const r = w.row(x.hash);
	assert.equal(r.stop_wanted, 1);
	assert.equal(r.stop_why, "slow");
	assert.ok(r.stop_confirmed_at);
	assert.equal(r.state, "stopped");
	assert.equal(w.transfers.get(x.hash)!.state, "stopped");
	assert.ok(listInbox(w.app).some((i) => /strategy download was stopped/.test(i.title)));
	const starts = w.calls.filter((c) => c.method === "start").length;
	await w.tick();
	await runOperation(w.app, "strategy.resume", {}, OWNER);
	await w.tick();
	assert.equal(w.calls.filter((c) => c.method === "start").length, starts, "never started again");
	// No estimate at all is a stop too.
	w.app.db.prepare("DELETE FROM strategy_torrents").run();
	w.transfers.clear();
	const y = await w.hold();
	w.app.db.prepare("UPDATE strategy_torrents SET started_at = ?").run(new Date(Date.now() - 11 * 60_000).toISOString());
	delete w.transfers.get(y.hash)!.etaSeconds;
	await w.tick();
	assert.equal(w.row(y.hash).stop_why, "slow");
});

test("tick: still downloading 30 minutes before the free time ends is a stop; a stop that does not take is repeated and reported", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	w.behave.ignoreStop = true;
	w.app.db.prepare("UPDATE strategy_torrents SET free_until = ?").run(new Date(Date.now() + 20 * 60_000).toISOString());
	await w.tick();
	assert.equal(w.row(x.hash).stop_why, "ending");
	assert.equal(w.row(x.hash).stop_confirmed_at, null, "not confirmed while the downloader shows it running");
	assert.ok(listInbox(w.app).some((i) => /does not stop/.test(i.title)));
	const asked = w.calls.filter((c) => c.method === "stop").length;
	await w.tick();
	assert.ok(w.calls.filter((c) => c.method === "stop").length > asked, "the tick repeats the stop");
	w.behave.ignoreStop = false;
	await w.tick();
	assert.ok(w.row(x.hash).stop_confirmed_at);
});

test("tick: a finished torrent seeds, its upload is measured, its hours count; release plan and removal with files", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	const tr = w.transfers.get(x.hash)!;
	Object.assign(tr, { done: true, progress: 1, left: 0, state: "seeding", completedAt: new Date(Date.now() - 100 * HOUR).toISOString(), seedingSeconds: 50 * 3600, uploaded: 3 * GB, ratio: 0.1 });
	await w.tick();
	let r = w.row(x.hash);
	assert.equal(r.state, "seeding");
	assert.equal(r.uploaded, 3 * GB, "bytes from the downloader, not a ratio");
	assert.equal(w.status().torrents[0]!.releasable, false, "50 of 96 hours");
	// Early removal names the rule; a goal reached offers no release of it yet.
	const early = (await runOperation(w.app, "strategy.remove", { hashes: [x.hash] }, OWNER)).output as { removed: boolean; why?: string }[];
	assert.equal(early[0]!.removed, false);
	assert.match(early[0]!.why!, /50 of its 96 hours \(the site's rule: 72 hours within 14 days/);
	await refused(runOperation(w.app, "strategy.remove", { hashes: [x.hash] }, { actor: "agent:t1" }), /owner only/);
	assert.equal((await runOperation(w.app, "strategy.record", { site: SITE, goal_reached: true }, PLUGIN)).output && w.status().plans.filter((p) => p.kind === "release").length, 0);
	tr.seedingSeconds = 97 * 3600;
	await w.tick();
	// The site's own record, where it shows one, must agree.
	await runOperation(w.app, "strategy.record", { site: SITE, seeded: [{ torrent_id: x.id, hours: 60 }] }, PLUGIN);
	assert.equal(w.status().torrents[0]!.releasable, false, "the site says 60 of its 72");
	await runOperation(w.app, "strategy.record", { site: SITE, seeded: [{ torrent_id: x.id, hours: 80 }] }, PLUGIN);
	const rec = (await runOperation(w.app, "strategy.record", { site: SITE, goal_reached: true }, PLUGIN)).output as { release?: string };
	assert.ok(rec.release);
	await refused(w.decide(rec.release!, undefined, true, { actor: "owner:cli" }), /web app only/);
	const done = await w.decide(rec.release!);
	assert.equal(done.steps[0]!.state, "used");
	assert.deepEqual(w.calls.find((c) => c.method === "remove")!.extra, { deleteFiles: true });
	r = w.row(x.hash);
	assert.equal(r.state, "removed");
	assert.equal(w.status().used, 0);
});

test("tick: past its hours by two weeks and idle for a week, a torrent is offered for release", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	Object.assign(w.transfers.get(x.hash)!, { done: true, progress: 1, left: 0, state: "seeding", completedAt: new Date(Date.now() - 30 * 24 * HOUR).toISOString(), seedingSeconds: 29 * 24 * 3600, uploaded: 0 });
	await w.tick();
	w.app.db.prepare("UPDATE strategy_torrents SET uploaded_at = ?").run(new Date(Date.now() - 8 * 24 * HOUR).toISOString());
	await w.tick();
	const plans = w.status().plans.filter((p) => p.kind === "release");
	assert.equal(plans.length, 1);
	assert.equal(plans[0]!.facts.reason, "idle");
});

test("record: a page that no longer says free stops the download; an earlier end moves it nearer, never later", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	const end = w.row(x.hash).free_until;
	await runOperation(w.app, "strategy.record", { site: SITE, pages: [{ torrent_id: x.id, free: true, free_until: later(200) }] }, PLUGIN);
	assert.equal(w.row(x.hash).free_until, end, "never later");
	await runOperation(w.app, "strategy.record", { site: SITE, pages: [{ torrent_id: x.id, free: true, free_until: later(0.2) }] }, PLUGIN);
	assert.equal(w.row(x.hash).stop_why, "ending", "nearer: the tick's rule applies at once");
	w.app.db.prepare("DELETE FROM strategy_torrents").run();
	w.transfers.clear();
	const y = await w.hold();
	await runOperation(w.app, "strategy.record", { site: SITE, pages: [{ torrent_id: y.id, free: false }] }, PLUGIN);
	assert.equal(w.row(y.hash).stop_why, "not_free");
	assert.ok(w.row(y.hash).stop_confirmed_at);
	await refused(runOperation(w.app, "strategy.record", { site: SITE, pages: [] }, { actor: "agent:t1" }), /only by the Tracker accounts plugin/);
});

// ---------------------------------------------------------------- the kill switch (§7.3)

test("stop: anyone may stop; open plans withdrawn, approved steps cancelled, the download stopped, finished ones keep seeding; only the owner resumes", async (t) => {
	const w = await world(t);
	const seeding = await w.hold();
	Object.assign(w.transfers.get(seeding.hash)!, { done: true, progress: 1, left: 0, state: "seeding", completedAt: new Date().toISOString(), seedingSeconds: 3600 });
	await w.tick();
	const down = await w.hold();
	const a = w.siteTorrent();
	const p = await w.offer([w.step(a)]).catch(() => undefined);
	assert.equal(p, undefined, "no plan while one downloads");
	await runOperation(w.app, "strategy.stop", {}, { actor: "agent:t1" });
	const s = w.status();
	assert.equal(s.stopped!.why, "assistant");
	assert.equal(w.transfers.get(down.hash)!.state, "stopped");
	assert.equal(w.transfers.get(seeding.hash)!.state, "seeding", "finished ones keep seeding");
	const report = listInbox(w.app).find((i) => i.title === "The tracker strategy stopped")!;
	assert.ok(report.payload.urgent);
	assert.match(report.body, /the assistant stopped it/);
	assert.match(report.body, /Nothing was deleted/);
	assert.ok(!w.calls.some((c) => c.method === "remove"), "nothing deleted");
	await refused(runOperation(w.app, "strategy.resume", {}, { actor: "agent:t1" }), /owner only/);
	await refused(runOperation(w.app, "strategy.resume", {}, PLUGIN), /plugins can never run it/);
	await refused(w.offer([w.step(a)]), /stopped/);
	// Pausing seeding can break a site's rule: the owner's own call only, never the assistant's or a plugin's.
	await refused(runOperation(w.app, "strategy.stop", { pause_seeding: true }, { actor: "agent:t1" }), /Only the owner pauses finished/);
	await refused(runOperation(w.app, "strategy.stop", { pause_seeding: true }, PLUGIN), /Only the owner pauses finished/);
	assert.equal(w.transfers.get(seeding.hash)!.state, "seeding");
	await runOperation(w.app, "strategy.stop", { pause_seeding: true }, OWNER);
	assert.equal(w.transfers.get(seeding.hash)!.state, "stopped");
	await runOperation(w.app, "strategy.resume", {}, OWNER);
	assert.equal(w.status().stopped, null);
});

test("stop: approved steps are cancelled and cannot be used", async (t) => {
	const w = await world(t);
	const x = w.siteTorrent();
	const p = await w.offer([w.step(x)]);
	await w.decide(p.id);
	await runOperation(w.app, "strategy.stop", {}, OWNER);
	await refused(w.take(p.steps[0]!.id, w.seenOf(x)), /not approved/);
	assert.equal(w.status().reserved, 0);
});

test("tick: a held transfer gone, moved, or without its mark trips the kill switch; one with the mark and no record is left alone", async (t) => {
	for (const how of ["gone", "moved", "unmarked"] as const) {
		const w = await world(t);
		const x = await w.hold();
		if (how === "gone") w.transfers.delete(x.hash);
		if (how === "moved") w.transfers.get(x.hash)!.folder = w.downloads;
		if (how === "unmarked") w.transfers.get(x.hash)!.marks = [];
		await w.tick();
		assert.equal(w.status().stopped?.why, { gone: "missing", moved: "misplaced", unmarked: "unmarked" }[how]);
	}
	const w = await world(t);
	const stranger = hashOf(99);
	w.transfers.set(stranger, { id: stranger, name: "Someone.Elses", state: "downloading", hasMetadata: true, done: false, progress: 0.1, size: 5, left: 4, folder: w.downloads, marks: ["reelix-strategy"], addedAt: new Date().toISOString() });
	await w.tick();
	assert.equal(w.status().stopped, null);
	assert.ok(listInbox(w.app).some((i) => /strategy's mark/.test(i.title)));
	assert.deepEqual(w.calls, [], "left alone");
});

test("tick: an add cut off by a restart keeps its record while it may still arrive; with the strategy's transfer it is stopped, with the owner's it is let go", async (t) => {
	const w = await world(t);
	const ins = w.app.db.prepare("INSERT INTO strategy_torrents (downloader, hash, site, torrent_id, step, name, size, state, min_seed_hours, within_days, required_hours, added_at) VALUES ('qbittorrent', ?, ?, ?, 's', ?, 100, 'adding', 72, 14, 96, ?)");
	mkdirSync(w.folder, { recursive: true });
	const now = new Date().toISOString();
	ins.run(hashOf(1), SITE, "1", "Cut.Off.Long.Ago", new Date(Date.now() - 16 * 60_000).toISOString());
	ins.run(hashOf(2), SITE, "2", "Added.Paused", now);
	ins.run(hashOf(3), SITE, "3", "Cut.Off.Just.Now", now);
	ins.run(hashOf(4), SITE, "4", "The.Owners.Own", now);
	const base = { hasMetadata: true, done: false, progress: 0, size: 100, left: 100, addedAt: now };
	w.transfers.set(hashOf(2), { ...base, id: hashOf(2), name: "Added.Paused", state: "stopped", folder: w.folder, marks: ["reelix-strategy"] });
	w.transfers.set(hashOf(4), { ...base, id: hashOf(4), name: "The.Owners.Own", state: "downloading", folder: w.downloads, marks: [] });
	await w.tick();
	assert.equal(w.row(hashOf(1)), undefined, "no transfer for 15 minutes: released");
	assert.equal(w.row(hashOf(2)).state, "stopped");
	assert.equal(w.row(hashOf(2)).stop_why, "interrupted");
	assert.equal(w.row(hashOf(3)).state, "adding", "it may still arrive: the record, the budget and the slot are kept");
	assert.equal(w.status().reserved, 200);
	await refused(w.offer([w.step(w.siteTorrent())]), /one at a time/);
	assert.equal(w.row(hashOf(4)), undefined, "a transfer without the strategy's mark is the owner's: not held");
	assert.equal(w.transfers.get(hashOf(4))!.state, "downloading", "and not touched");
	assert.ok(!w.calls.some((c) => c.method === "start" || c.method === "remove"));
	assert.deepEqual(w.calls.filter((c) => c.method === "stop").flatMap((c) => c.ids), [hashOf(2)], "only the strategy's own is stopped");
});

test("tick: a change of the active downloader, an unreachable downloader for 15 minutes, and a full disk trip the kill switch", async (t) => {
	let w = await world(t);
	await w.hold();
	w.app.db.prepare("UPDATE strategy_torrents SET downloader = 'transmission'").run();
	await w.tick();
	assert.equal(w.status().stopped?.why, "downloader_changed");

	w = await world(t);
	await w.hold();
	w.behave.unreachable = true;
	const state: StrategyTickState = {};
	await w.tick(state);
	assert.equal(w.status().stopped, null, "not at once");
	state.unreachableSince = Date.now() - 16 * 60_000;
	await w.tick(state);
	assert.equal(w.status().stopped?.why, "unreachable");

	w = await world(t);
	await w.hold();
	w.app.setConfig("strategy.keep_free_gb", 1_000_000);
	await w.tick();
	assert.equal(w.status().stopped?.why, "disk");
});

test("tick: the upload cap is split among the torrents held", async (t) => {
	const w = await world(t, { uploadKib: 100 });
	const a = await w.hold();
	Object.assign(w.transfers.get(a.hash)!, { done: true, progress: 1, left: 0, state: "seeding", completedAt: new Date().toISOString() });
	await w.tick();
	const b = await w.hold();
	assert.equal(w.row(a.hash).upload_limit, 50 * 1024);
	assert.equal(w.row(b.hash).upload_limit, 50 * 1024);
});

// ---------------------------------------------------------------- the site's switch and the tripwire

test("the site's switch: on only from the owner's own call; off and the tripwire by the plugin", async (t) => {
	const w = await world(t);
	w.app.db.prepare("DELETE FROM strategy_sites").run();
	await refused(runOperation(w.app, "strategy.site", { site: SITE, enabled: true }, PLUGIN), /Only the owner switches/);
	await refused(runOperation(w.app, "strategy.site", { site: SITE, enabled: true }, { actor: "agent:t1" }), /only by the Tracker accounts plugin/);
	// As the plugin's owner-only operation runs it: the owner's call, then the plugin's.
	const off = w.app.operations.add({ name: "test.switch", summary: "", effect: "admin", input: Type.Object({ on: Type.Boolean() }), run: async (_ctx, i) => (await runOperation(w.app, "strategy.site", { site: SITE, enabled: i.on }, PLUGIN)).output });
	t.after(off);
	await runOperation(w.app, "test.switch", { on: true }, OWNER);
	assert.equal(w.status().sites[0]!.enabled, true);
	await refused(runOperation(w.app, "test.switch", { on: true }, { actor: "agent:t1" }), /owner only/);
	const x = await w.hold();
	await refused(runOperation(w.app, "strategy.stop", { site: SITE, trip: { kind: "downloaded", before: 1, after: 2 } }, { actor: "agent:t1" }), /only by the Tracker accounts plugin/);
	await runOperation(w.app, "strategy.stop", { site: SITE, trip: { kind: "downloaded", before: 509 * GB, after: 510 * GB } }, PLUGIN);
	const s = w.status();
	assert.equal(s.sites[0]!.enabled, false);
	assert.equal(s.sites[0]!.tripped?.kind, "downloaded");
	assert.equal(s.stopped, null, "only its own site");
	assert.equal(w.transfers.get(x.hash)!.state, "stopped");
	const n = listInbox(w.app).find((i) => /switched off/.test(i.title))!;
	assert.ok(n.payload.urgent);
	assert.match(n.body, /grew from 509 GB to 510 GB/);
	await refused(w.offer([w.step(w.siteTorrent())]), /switched off/);
	await runOperation(w.app, "test.switch", { on: true }, OWNER);
	assert.equal(w.status().sites[0]!.tripped, null, "the owner switched it back on");
});

// ---------------------------------------------------------------- uncertain outcomes: nothing deleted, the record kept (§3)

test("take: when the transfer cannot be read back after the add, nothing is removed and the record is kept for the tick", async (t) => {
	const w = await world(t);
	const a = await w.approved();
	w.behave.onAdd = () => (w.behave.getFails = true);
	await refused(w.take(a.step, w.seenOf(a.x)), /no answer/);
	assert.ok(!w.calls.some((c) => c.method === "remove"), "its placement was never verified: no removal, with or without files");
	assert.ok(!w.calls.some((c) => c.method === "start"));
	assert.equal(w.row(a.x.hash).state, "adding", "the record stays");
	assert.equal(w.status().reserved, a.x.size, "and keeps counting against the budget");
	assert.ok(listInbox(w.app).some((i) => /may or may not have been added/.test(i.title) && i.payload.urgent));
	// The tick finds the strategy's transfer: held, stopped, never started, nothing deleted.
	w.behave.getFails = false;
	await w.tick();
	assert.equal(w.row(a.x.hash).state, "stopped");
	assert.ok(w.row(a.x.hash).stop_confirmed_at);
	assert.ok(w.transfers.has(a.x.hash));
	assert.ok(!w.calls.some((c) => c.method === "remove" || c.method === "start"));
});

test("take: a transfer saved elsewhere whose removal fails is never removed with its files", async (t) => {
	const w = await world(t);
	const a = await w.approved();
	w.behave.placeIn = w.downloads;
	w.behave.removeFails = true;
	await refused(w.take(a.step, w.seenOf(a.x)), /could not be removed\. Its record is kept and its files are not touched/);
	assert.deepEqual(w.calls.filter((c) => c.method === "remove").map((c) => c.extra), [{ deleteFiles: false }], "one attempt, without files");
	assert.equal(w.row(a.x.hash).state, "stopped");
	assert.equal(w.row(a.x.hash).stop_wanted, 1);
	await w.tick();
	assert.equal(w.status().stopped?.why, "misplaced", "reported to the owner");
	// By hand it is not removed with its files either, while it is outside the strategy's folder.
	w.behave.removeFails = false;
	const out = (await runOperation(w.app, "strategy.remove", { hashes: [a.x.hash] }, OWNER)).output as { removed: boolean; why?: string }[];
	assert.equal(out[0]!.removed, false);
	assert.match(out[0]!.why!, /does not delete its files/);
	assert.ok(w.transfers.has(a.x.hash));
});

test("take: an add whose answer is lost keeps the fence, the budget and the slot; a refused one too, until the downloader has shown nothing for 15 minutes", async (t) => {
	const w = await world(t);
	const a = await w.approved();
	w.behave.addLost = true;
	await refused(w.take(a.step, w.seenOf(a.x)), /the answer was lost/);
	assert.equal(w.row(a.x.hash).state, "adding");
	assert.equal(heldHash(w.app, a.x.hash), a.x.hash, "still fenced");
	await refused(runOperation(w.app, "download.resume", { hash: a.x.hash }, OWNER), /belongs to the tracker strategy/);
	assert.equal(w.status().reserved, a.x.size);
	assert.ok(!w.calls.some((c) => c.method === "remove"));
	// By hand it cannot be removed before the tick has compared it with the downloader.
	const early = (await runOperation(w.app, "strategy.remove", { hashes: [a.x.hash], early: true }, OWNER)).output as { removed: boolean; why?: string }[];
	assert.match(early[0]!.why!, /still being added/);
	await w.tick();
	assert.equal(w.row(a.x.hash).state, "stopped", "the transfer that did arrive is held, stopped");
	assert.equal(w.transfers.get(a.x.hash)!.state, "stopped");

	const v = await world(t);
	const b = await v.approved();
	v.behave.addRefused = true;
	await refused(v.take(b.step, v.seenOf(b.x)), /add refused/);
	await v.tick();
	assert.equal(v.row(b.x.hash).state, "adding", "nothing there yet: kept");
	v.app.db.prepare("UPDATE strategy_torrents SET added_at = ?").run(new Date(Date.now() - 16 * 60_000).toISOString());
	await v.tick();
	assert.equal(v.row(b.x.hash), undefined, "released");
	assert.equal(v.status().reserved, 0);
});

test("the fence: a transfer with the strategy's mark or in its folder is not paused, resumed or removed as a download, record or not", async (t) => {
	const w = await world(t);
	const base = { state: "stopped" as const, hasMetadata: true, done: false, progress: 0, size: 100, left: 100, addedAt: new Date().toISOString() };
	w.transfers.set(hashOf(1), { ...base, id: hashOf(1), name: "Marked", folder: w.downloads, marks: ["reelix-strategy"] });
	w.transfers.set(hashOf(2), { ...base, id: hashOf(2), name: "In.Its.Folder", folder: w.folder, marks: [] });
	for (const h of [hashOf(1), hashOf(2)])
		for (const [op, input] of [
			["download.pause", { hash: h }],
			["download.resume", { hash: h }],
			["download.remove", { hash: h, delete_data: true }],
		] as const) await refused(runOperation(w.app, op, input, OWNER), /belongs to the tracker strategy/);
	assert.deepEqual(w.calls, [], "nothing reached the downloader");
});

// ---------------------------------------------------------------- claiming a transfer (§3)

test("take: the owner's own add of the same torrent, racing the strategy's, is not claimed: no record, no start, no removal", async (t) => {
	const w = await world(t);
	const a = await w.approved();
	w.behave.raced = true;
	const out = await w.take(a.step, w.seenOf(a.x));
	assert.equal(out.already, true);
	assert.equal(w.row(a.x.hash), undefined);
	assert.deepEqual(w.calls.map((c) => c.method), ["add"], "nothing after the add touched it");
	assert.deepEqual([w.transfers.get(a.x.hash)!.state, w.transfers.get(a.x.hash)!.folder], ["downloading", w.downloads]);
});

test("take: a transfer the downloader did not add paused is stopped and kept, never started, never removed", async (t) => {
	const w = await world(t);
	const a = await w.approved();
	w.behave.addRunning = true;
	await refused(w.take(a.step, w.seenOf(a.x)), /did not add the torrent paused/);
	assert.deepEqual(w.calls.map((c) => c.method), ["add", "stop"]);
	assert.equal(w.transfers.get(a.x.hash)!.state, "stopped");
	assert.equal(w.row(a.x.hash).state, "stopped");
});

// ---------------------------------------------------------------- a stop always wins over a start (§7.3)

test("stop: one that arrives while the start is in flight stops the torrent at once, and the step does not report a start", async (t) => {
	const w = await world(t);
	const a = await w.approved();
	w.behave.onStart = async () => void (await runOperation(w.app, "strategy.stop", {}, { actor: "agent:t1" }));
	await refused(w.take(a.step, w.seenOf(a.x)), /stopped while the torrent was starting/);
	assert.equal(w.transfers.get(a.x.hash)!.state, "stopped", "not left running until the next tick");
	const r = w.row(a.x.hash);
	assert.deepEqual([r.state, r.stop_wanted, !!r.stop_confirmed_at], ["stopped", 1, true]);
	assert.ok(!w.calls.some((c) => c.method === "remove"), "kept: the owner decides");
});

test("stop: a start whose answer is lost is followed by a stop", async (t) => {
	const w = await world(t);
	const a = await w.approved();
	w.behave.startFails = true;
	await refused(w.take(a.step, w.seenOf(a.x)), /no answer to the start/);
	assert.equal(w.calls.at(-1)!.method, "stop");
	assert.equal(w.row(a.x.hash).stop_wanted, 1);
	assert.ok(w.row(a.x.hash).stop_confirmed_at);
});

test("stop: after a change of downloader the download is stopped in the downloader that has it, and is stopped again after switching back", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	w.otherDownloader();
	w.app.setConfig("downloader", "other");
	await w.tick();
	assert.equal(w.status().stopped?.why, "downloader_changed");
	assert.equal(w.transfers.get(x.hash)!.state, "stopped", "stopped where it runs");
	assert.deepEqual([w.row(x.hash).stop_wanted, w.row(x.hash).state], [1, "stopped"]);
	const starts = w.calls.filter((c) => c.method === "start").length;
	w.app.setConfig("downloader", "qbittorrent");
	await w.tick();
	assert.equal(w.transfers.get(x.hash)!.state, "stopped");
	assert.equal(w.calls.filter((c) => c.method === "start").length, starts, "Reelix never starts it again");
});

test("stop: a download that was missing and comes back is stopped, not recorded as stopped while it runs", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	const tr = w.transfers.get(x.hash)!;
	w.transfers.delete(x.hash);
	await w.tick();
	assert.equal(w.row(x.hash).state, "missing");
	w.transfers.set(x.hash, tr);
	assert.equal(tr.state, "downloading");
	await w.tick();
	assert.equal(tr.state, "stopped");
	assert.deepEqual([w.row(x.hash).state, !!w.row(x.hash).stop_confirmed_at], ["stopped", true]);
});

test("the site's switch: switching off stops its download at once", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	await runOperation(w.app, "strategy.site", { site: SITE, enabled: false }, PLUGIN);
	assert.equal(w.transfers.get(x.hash)!.state, "stopped");
});

// ---------------------------------------------------------------- the reservation is never let go (§4)

test("take: while the .torrent is fetched the step still counts against the budget and holds the one download slot", async (t) => {
	const w = await world(t, { budgetGb: 10 });
	w.enable(OTHER);
	const a = w.siteTorrent(6);
	const b = w.siteTorrent(6);
	const c = w.siteTorrent(1);
	const first = await w.offer([w.step(a), w.step(c)]);
	const second = await w.offer([w.step(b)], OTHER);
	await w.decide(first.id);
	const seen: unknown[] = [];
	w.behave.onFetch = async () => {
		w.behave.onFetch = undefined;
		seen.push(w.status().reserved);
		// A second plan cannot be approved into the space of the step being used.
		await refused(w.decide(second.id), /only 3\.0 GB of the budget is left/);
		// A second step cannot be used beside it, and is not used up by the attempt.
		await refused(w.take(first.steps[1]!.id, w.seenOf(c)), /one at a time/);
		// The same step cannot be used twice.
		await refused(w.take(first.steps[0]!.id, w.seenOf(a)), /already used/);
	};
	const out = await w.take(first.steps[0]!.id, w.seenOf(a));
	assert.equal(out.started, true);
	assert.deepEqual(seen, [7 * GB]);
	assert.equal(w.status().reserved, 7 * GB);
	assert.equal(w.status().plans.find((p) => p.id === first.id)!.steps[1]!.state, "approved", "the waiting step keeps its approval");
	assert.equal(w.calls.filter((x) => x.method === "add").length, 1);
});

test("tick: a step whose use was cut off before its record was written is used up and its reservation given back", async (t) => {
	const w = await world(t);
	const a = await w.approved();
	w.app.db.prepare("UPDATE strategy_steps SET state = 'taking' WHERE id = ?").run(a.step);
	assert.equal(w.status().reserved, a.x.size);
	await w.tick();
	assert.equal(w.status().reserved, 0);
	await refused(w.take(a.step, w.seenOf(a.x)), /already used/);
});

// ---------------------------------------------------------------- removal by hand, on fresh state (§7.2)

test("remove: a torrent that finished since the last tick is bound by the site's rule; an unfinished one is not", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	// The record still says downloading; the downloader shows it finished.
	Object.assign(w.transfers.get(x.hash)!, { done: true, progress: 1, left: 0, state: "seeding", completedAt: new Date().toISOString(), seedingSeconds: 60 });
	assert.equal(w.row(x.hash).done_at, null);
	const out = (await runOperation(w.app, "strategy.remove", { hashes: [x.hash] }, OWNER)).output as { removed: boolean; needs_early?: Record<string, number> }[];
	assert.equal(out[0]!.removed, false);
	assert.deepEqual(out[0]!.needs_early, { hours: 0, required: 96, min: 72, days: 14 });
	assert.ok(w.transfers.has(x.hash));
	assert.ok(w.row(x.hash).done_at, "what the downloader shows is recorded");

	// A record that says "stopped before it finished", while the transfer has finished.
	w.app.db.prepare("UPDATE strategy_torrents SET state = 'stopped', done_at = NULL, stop_wanted = 1").run();
	const stale = (await runOperation(w.app, "strategy.remove", { hashes: [x.hash] }, OWNER)).output as { removed: boolean; needs_early?: unknown }[];
	assert.equal(stale[0]!.removed, false);
	assert.ok(stale[0]!.needs_early);
	// The explicit decision removes it.
	const forced = (await runOperation(w.app, "strategy.remove", { hashes: [x.hash], early: true }, OWNER)).output as { removed: boolean }[];
	assert.equal(forced[0]!.removed, true);
	assert.deepEqual(w.calls.find((c) => c.method === "remove")!.extra, { deleteFiles: true });

	// An unfinished download is not counted by the rule: removed without the early decision.
	const y = await w.hold();
	const plain = (await runOperation(w.app, "strategy.remove", { hashes: [y.hash] }, OWNER)).output as { removed: boolean }[];
	assert.equal(plain[0]!.removed, true);

	// When the downloader cannot be read, nothing is removed and the record stays.
	const z = await w.hold();
	w.behave.getFails = true;
	const blind = (await runOperation(w.app, "strategy.remove", { hashes: [z.hash], early: true }, OWNER)).output as { removed: boolean }[];
	assert.equal(blind[0]!.removed, false);
	assert.equal(w.row(z.hash).state, "downloading");
});

test("remove: a torrent that finishes while a removal by hand reads it is never deleted as unfinished", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	const tr = w.transfers.get(x.hash)!;
	let gets = 0;
	// The first read shows it unfinished; it has finished by any later read.
	w.behave.onGet = (id) => {
		if (id === x.hash && ++gets === 2) Object.assign(tr, { done: true, progress: 1, left: 0, state: "seeding", completedAt: new Date().toISOString(), seedingSeconds: 0 });
	};
	const out = (await runOperation(w.app, "strategy.remove", { hashes: [x.hash] }, OWNER)).output as { removed: boolean; needs_early?: unknown }[];
	// Without `early`, what is removed is what the read just before the removal showed unfinished.
	assert.equal(tr.done, false, "removed only as the unfinished download that was read");
	assert.equal(out[0]!.removed, true);
	assert.equal(gets, 1, "one read decides both whose it is and whether the rule binds it");
});

test("take: a transfer moved out of the folder while its cap is set is never removed with its files", async (t) => {
	const w = await world(t, { uploadKib: 100 });
	const a = await w.approved();
	// Moved while the cap is written, and the cap not taken.
	w.behave.limitAnswer = () => {
		w.transfers.get(a.x.hash)!.folder = w.downloads;
		return 0;
	};
	await refused(w.take(a.step, w.seenOf(a.x)), /did not confirm the upload limit/);
	assert.ok(!w.calls.some((c) => c.method === "remove"), "its placement changed: no removal");
	assert.ok(w.transfers.has(a.x.hash));
	assert.deepEqual([w.row(a.x.hash).state, w.row(a.x.hash).stop_wanted], ["stopped", 1], "the record is kept, its stop wanted");
	assert.ok(!w.calls.some((c) => c.method === "start"));

	// Unreadable at that moment: kept too.
	const v = await world(t, { uploadKib: 100 });
	const b = await v.approved();
	v.behave.limitAnswer = () => {
		v.behave.getFails = true;
		return 0;
	};
	await refused(v.take(b.step, v.seenOf(b.x)), /did not confirm the upload limit/);
	assert.ok(!v.calls.some((c) => c.method === "remove"));
	assert.equal(v.row(b.x.hash).stop_wanted, 1);
});

test("stop: a confirmed stop of a download that runs again is asked again, and the download holds the slot meanwhile", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	w.app.db.prepare("UPDATE strategy_torrents SET started_at = ?").run(new Date(Date.now() - 11 * 60_000).toISOString());
	w.transfers.get(x.hash)!.etaSeconds = 30 * 3600;
	await w.tick();
	assert.ok(w.row(x.hash).stop_confirmed_at, "stopped as slow");
	const a = await w.approved();
	// The downloader restarts and resumes it; the stop does not take at first.
	w.transfers.get(x.hash)!.state = "downloading";
	w.behave.ignoreStop = true;
	const asked = w.calls.filter((c) => c.method === "stop").length;
	await w.tick();
	assert.deepEqual([w.row(x.hash).state, w.row(x.hash).stop_confirmed_at], ["downloading", null]);
	assert.ok(w.calls.filter((c) => c.method === "stop").length > asked, "the stop is asked again");
	await refused(w.take(a.step, w.seenOf(a.x)), /one at a time/);
	w.behave.ignoreStop = false;
	await w.tick();
	assert.equal(w.transfers.get(x.hash)!.state, "stopped");
	assert.deepEqual([w.row(x.hash).state, !!w.row(x.hash).stop_confirmed_at], ["stopped", true]);
});

test("take: a stopped download whose stop is not yet confirmed holds the one download slot", async (t) => {
	const w = await world(t);
	const x = w.siteTorrent();
	const y = w.siteTorrent();
	const p = await w.offer([w.step(x), w.step(y)]);
	await w.decide(p.id);
	w.behave.addRunning = true;
	w.behave.ignoreStop = true;
	await refused(w.take(p.steps[0]!.id, w.seenOf(x)), /did not add the torrent paused/);
	assert.deepEqual([w.row(x.hash).state, w.row(x.hash).stop_confirmed_at], ["stopped", null]);
	w.behave.addRunning = false;
	await refused(w.take(p.steps[1]!.id, w.seenOf(y)), /one at a time/);
});

test("take: a torrent removed earlier can be held again on the same downloader, as a new record", async (t) => {
	const w = await world(t);
	const x = await w.hold();
	w.app.db.prepare("UPDATE strategy_torrents SET uploaded = 5, warned_json = '{\"deadline\":true}'").run();
	const gone = (await runOperation(w.app, "strategy.remove", { hashes: [x.hash] }, OWNER)).output as { removed: boolean }[];
	assert.equal(gone[0]!.removed, true);
	w.app.db.prepare("UPDATE strategy_plans SET created_at = '2000-01-01T00:00:00.000Z'").run();
	const p = await w.offer([w.step(x)]);
	await w.decide(p.id);
	const out = await w.take(p.steps[0]!.id, w.seenOf(x));
	assert.equal(out.started, true);
	const r = w.row(x.hash);
	assert.deepEqual([r.state, r.step, r.uploaded, r.warned_json, r.removed_at], ["downloading", p.steps[0]!.id, 0, "{}", null]);
});
