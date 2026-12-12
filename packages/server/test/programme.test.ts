import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Reelix, addInbox, checkProse, dismissInbox, getProgramme, inboxNeedsOwner, listProgrammes, nowIso, programmeKey, programmeWindow, pruneProgrammes, runOperation, saveProgramme, suggestionBasis } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { send, startServer } from "../../core/test/fakes/server.ts";
import { insertTitle, tempApp, touch } from "../../core/test/helpers.ts";
import { JobRunner, nextRunAt } from "../src/jobs.ts";
import { makeProgramme, registerProgramme } from "../src/programme.ts";

/** Tuesday 8 December 2026, 10:00: the issue's key is Sunday 6 December (programme day sun, 09:00). */
const NOW = new Date(2026, 11, 8, 10, 0);
const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h, 0).toISOString();

/** A stand-in for the agent host: a scripted model and the background cap. */
function stubHost(answer: () => string = () => "") {
	const calls: { system: string; user: string }[] = [];
	const host = {
		calls,
		reached: false,
		spendToday: () => ({ usd: 0, tokens: 0, capUsd: 0, capTokens: 0, reached: host.reached }),
		router: {
			async complete(_role: string, system: string, user: string) {
				calls.push({ system, user });
				return { text: answer(), model: "test/model", skipped: [] };
			},
		},
	};
	return host;
}

/** A week with something in every part: two arrivals, an episode next week, a file leaving the trash, a "For you" list. */
function busyWeek(app: Reelix, root: string) {
	insertTitle(app, { id: "tv:1", kind: "tv", tmdb_id: 1, name: "Frieren", year: 2023 });
	insertTitle(app, { id: "movie:2", kind: "movie", tmdb_id: 2, name: "Sintel", year: 2010 });
	const dl = app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, size, added_at, filed_at) VALUES (?, ?, ?, 'filed', ?, ?, ?)");
	dl.run("h1", "tv:1", "Frieren.S02E05.1080p", 2_000_000_000, at(2026, 12, 2), at(2026, 12, 3));
	dl.run("h2", "movie:2", "Sintel.2010.2160p", 5_000_000_000, at(2026, 12, 1), at(2026, 12, 4));
	dl.run("h3", null, "Some.Concert.2026", 1_000_000_000, at(2026, 12, 1), at(2026, 12, 5));
	// Filed before the week and after it: not this issue's.
	dl.run("h4", "movie:2", "Sintel.old", 1, at(2026, 11, 20), at(2026, 11, 29, 8));
	dl.run("h5", "movie:2", "Sintel.new", 1, at(2026, 12, 6), at(2026, 12, 6, 10));
	const file = app.db.prepare("INSERT INTO files (title_id, download_hash, dest, kind, created_at) VALUES (?, ?, ?, 'video', ?) RETURNING id");
	const f1 = (file.get("tv:1", "h1", join(root, "lib/Frieren S02E05.mkv"), nowIso()) as { id: number }).id;
	const f2 = (file.get("tv:1", "h1", join(root, "lib/Frieren S02E06.mkv"), nowIso()) as { id: number }).id;
	file.get("movie:2", "h2", join(root, "lib/Sintel (2010) 2160p.mkv"), nowIso());
	app.db.prepare("INSERT INTO file_episodes (file_id, season, episode) VALUES (?, 2, 5), (?, 2, 6)").run(f1, f2);
	app.db.prepare("INSERT INTO follows (id, title_id, instruction, active, created_at) VALUES ('f1', 'tv:1', 'every episode', 1, ?)").run(nowIso());
	const ep = app.db.prepare("INSERT INTO follow_episodes (follow_id, season, episode, air_date) VALUES ('f1', 2, ?, ?)");
	ep.run(7, "2026-12-08");
	ep.run(8, "2026-12-15"); // the week after next
	const trash = touch(join(root, "trash/Sintel.mkv"), 4096);
	const removed = app.db.prepare("INSERT INTO removed (title_id, dest, kind, trash_path, removed_at, expires_at) VALUES ('movie:2', ?, 'video', ?, ?, ?)");
	removed.run(join(root, "lib/Sintel (2010).mkv"), trash, at(2026, 11, 26), at(2026, 12, 10, 3));
	removed.run(join(root, "lib/Other.mkv"), touch(join(root, "trash/Other.mkv"), 1024), at(2026, 12, 7), at(2026, 12, 21, 3));
	forYou(app, [
		{ id: "movie:2", name: "Sintel", reason: "in the library already" },
		{ id: "movie:900", name: "Arrival", year: 2016, reason: "You keep quiet science fiction." },
		{ id: "tv:901", name: "Mushishi", year: 2005, reason: "Calm like Frieren." },
	]);
}

/** A fresh "For you" list, as the Trends page keeps it. */
function forYou(app: Reelix, items: { id: string; name: string; year?: number; reason: string }[]) {
	mkdirSync(app.paths.cache, { recursive: true });
	const list = items.map((i) => ({ ...i, kind: i.id.startsWith("tv:") ? "tv" : "movie", tmdb_id: Number(i.id.split(":")[1]), overview: `${i.name}, an overview.`, poster_path: null, in_library: false }));
	writeFileSync(join(app.paths.cache, "suggestions.json"), JSON.stringify({ made_at: nowIso(), language: "en", state: "ok", items: list, basis: suggestionBasis(app, undefined) }));
}

const ANSWER = JSON.stringify({ headline: "{tv:1} returns", lead: "A calm week: {tv:1} is back and {movie:2} arrived.", pick: { id: "movie:900", why: "Quiet, thoughtful, like {tv:1}." } });

const inboxOf = (app: Reelix, key: string) => app.db.prepare("SELECT * FROM inbox WHERE json_extract(payload_json, '$.programme') = ?").all(key) as { id: string; title: string; body: string; summary: string | null; kind: string; status: string }[];

test("weekly schedules: the next run on the day and time; a changed schedule takes effect at once", () => {
	const thu = new Date(2026, 11, 10, 10, 0);
	assert.equal(nextRunAt("weekly sun 09:00", thu), new Date(2026, 11, 13, 9, 0).toISOString());
	assert.equal(nextRunAt("weekly thu 11:30", thu), new Date(2026, 11, 10, 11, 30).toISOString(), "later the same day");
	assert.equal(nextRunAt("weekly thu 10:00", thu), new Date(2026, 11, 17, 10, 0).toISOString(), "a week on at the very time");
	assert.throws(() => nextRunAt("weekly xyz 09:00", thu), /bad schedule/);

	const { app } = tempApp();
	const jobs = new JobRunner(app, stubHost() as any);
	const next = () => (app.db.prepare("SELECT next_run_at FROM jobs WHERE id = 'x'").get() as { next_run_at: string }).next_run_at;
	jobs.schedule("x", "nightly", "daily 03:30");
	app.db.prepare("UPDATE jobs SET next_run_at = '2099-01-01T00:00:00.000Z' WHERE id = 'x'").run();
	jobs.schedule("x", "nightly", "daily 03:30");
	assert.equal(next(), "2099-01-01T00:00:00.000Z", "the same schedule keeps its next run");
	jobs.schedule("x", "nightly", "daily 05:00");
	assert.equal(new Date(next()).getHours(), 5);
	assert.ok(Date.parse(next()) - Date.now() <= 86_400_000, "the new time, not after the old one");

	// The programme's job follows its settings: scheduled weekly, gone when off.
	const schedule = registerProgramme(app, jobs, stubHost() as any);
	const job = () => app.db.prepare("SELECT schedule FROM jobs WHERE id = 'programme'").get() as { schedule: string } | undefined;
	assert.equal(job()?.schedule, "weekly sun 09:00");
	app.setConfig("schedule.programme_day", "wed");
	app.setConfig("schedule.programme_at", "18:15");
	schedule();
	assert.equal(job()?.schedule, "weekly wed 18:15");
	app.setConfig("schedule.programme_day", "off");
	schedule();
	assert.equal(job(), undefined);
	assert.throws(() => app.setConfig("schedule.programme_at", "9am"));
	app.close();
});

/** Run with the server's clock in another time zone (the scheduler runs on the process's local time). */
function inZone<T>(zone: string, fn: () => T): T {
	const before = process.env.TZ;
	process.env.TZ = zone;
	try {
		return fn();
	} finally {
		if (before === undefined) delete process.env.TZ;
		else process.env.TZ = before;
	}
}

test("a clock change on one day does not move the hour of a run on another; the issue's key follows the run", () => {
	inZone("America/New_York", () => {
		// Sunday 8 March 2026: 02:00 becomes 03:00. Monday is an ordinary day.
		const springSunday = new Date("2026-03-08T16:00:00Z");
		assert.equal(nextRunAt("weekly mon 02:30", springSunday), "2026-03-09T06:30:00.000Z", "Monday 02:30, not 03:30");
		assert.equal(nextRunAt("daily 02:30", springSunday), "2026-03-09T06:30:00.000Z");
		assert.equal(nextRunAt("weekly sun 02:30", new Date("2026-03-07T17:00:00Z")), "2026-03-08T07:30:00.000Z", "a time the day skips comes after the gap");
		assert.equal(nextRunAt("weekly sun 02:30", new Date("2026-03-08T07:30:00Z")), "2026-03-15T06:30:00.000Z", "and the week after is at 02:30 again");
		assert.equal(nextRunAt("daily 02:30", new Date("2026-03-08T07:30:00Z")), "2026-03-09T06:30:00.000Z");
		// Sunday 1 November 2026: 02:00 becomes 01:00, so 01:30 comes twice. The run is at the first, once.
		assert.equal(nextRunAt("weekly sun 01:30", new Date("2026-10-31T16:00:00Z")), "2026-11-01T05:30:00.000Z");
		assert.equal(nextRunAt("weekly sun 01:30", new Date("2026-11-01T05:30:00Z")), "2026-11-08T06:30:00.000Z", "not again an hour later");
		assert.equal(nextRunAt("daily 01:30", new Date("2026-11-01T05:30:00Z")), "2026-11-02T06:30:00.000Z");
		assert.equal(nextRunAt("weekly mon 01:30", new Date("2026-11-01T17:00:00Z")), "2026-11-02T06:30:00.000Z");
		assert.equal(nextRunAt("daily 03:30", new Date("2026-11-01T05:30:00Z")), "2026-11-01T08:30:00.000Z", "03:30 on the long day is 03:30 by the clock");

		// The key of a run is the day it was due, across both changes.
		const mon = { day: "mon" as const, at: "02:30" };
		assert.equal(programmeKey(mon, new Date(nextRunAt("weekly mon 02:30", springSunday))), "2026-03-09");
		assert.equal(programmeKey(mon, new Date("2026-03-09T06:29:00Z")), "2026-03-02", "a minute before the programme time");
		const sun = { day: "sun" as const, at: "02:30" };
		assert.equal(programmeKey(sun, new Date("2026-03-08T07:30:00Z")), "2026-03-08", "the skipped 02:30 is 03:30 that day");
		assert.equal(programmeKey(sun, new Date("2026-03-08T07:29:00Z")), "2026-03-01");
		assert.equal(programmeKey({ day: "sun", at: "01:30" }, new Date("2026-11-01T05:30:00Z")), "2026-11-01");
		assert.equal(programmeKey({ day: "sun", at: "01:30" }, new Date("2026-11-01T05:29:00Z")), "2026-10-25");
		assert.equal(programmeKey(mon, new Date("2026-11-02T07:30:00Z")), "2026-11-02");
		// The week ends at the programme time on the key's date, whatever the clock did inside it.
		assert.deepEqual(programmeWindow("2026-03-09", "02:30").week, { from: "2026-03-02T07:30:00.000Z", to: "2026-03-09T06:30:00.000Z" });
		assert.deepEqual(programmeWindow("2026-11-02", "01:30").week, { from: "2026-10-26T05:30:00.000Z", to: "2026-11-02T06:30:00.000Z" });
	});
});

test("an issue's key and week come from the programme day, not from when the job ran", () => {
	const s = { day: "sun" as const, at: "09:00" };
	assert.equal(programmeKey(s, new Date(2026, 11, 6, 8, 59)), "2026-11-29");
	assert.equal(programmeKey(s, new Date(2026, 11, 6, 9, 0)), "2026-12-06");
	assert.equal(programmeKey(s, NOW), "2026-12-06");
	assert.equal(programmeKey(s, new Date(2026, 11, 12, 23, 0)), "2026-12-06", "a late run, the Saturday after");
	const w = programmeWindow("2026-12-06", "09:00");
	assert.deepEqual(w, {
		week: { from: new Date(2026, 10, 29, 9, 0).toISOString(), to: new Date(2026, 11, 6, 9, 0).toISOString() },
		next: { from: new Date(2026, 11, 6, 9, 0).toISOString(), to: new Date(2026, 11, 13, 9, 0).toISOString() },
	});
});

test("an ordinary week: facts by code, the checked commentary, one Inbox item with the digest", async () => {
	const { app, root } = tempApp();
	busyWeek(app, root);
	app.plugins = { list: () => [{ id: "sites", state: "active", screen: { title: "Tracker accounts", badge: 1 } }] } as any;
	const host = stubHost(() => ANSWER);
	const { issue } = await makeProgramme(app, host as any, "scheduled", NOW);
	assert.ok(issue);
	assert.equal(issue.id, "2026-12-06");
	assert.equal(issue.number, 1);
	const f = issue.facts;
	assert.equal(f.quiet, false);
	assert.deepEqual(
		f.arrived.map((a) => [a.id, a.name, a.episodes.map((e) => `${e.season}x${e.episode}`)]),
		[
			["tv:1", "Frieren", ["2x5", "2x6"]],
			["movie:2", "Sintel", []],
			[undefined, "Some.Concert.2026", []],
		],
	);
	assert.deepEqual(f.airing, [{ title_id: "tv:1", name: "Frieren", season: 2, episode: 7, air_date: "2026-12-08" }]);
	assert.deepEqual(f.leaving.map((e) => [e.name, e.file, e.bytes]), [["Sintel", "Sintel (2010).mkv", 4096]]);
	assert.equal(f.house.downloaded, 8_000_000_000, "bytes downloaded: what was fetched");
	assert.equal(f.house.trash_bytes, 4096 + 1024);
	assert.equal(f.house.trackers, 1);
	assert.equal(f.pick?.id, "movie:900", "the model's pick; the title already in the library is not a candidate");
	assert.deepEqual(issue.prose, { headline: "{tv:1} returns", lead: "A calm week: {tv:1} is back and {movie:2} arrived.", why: "Quiet, thoughtful, like {tv:1}.", names: { "tv:1": "Frieren", "movie:2": "Sintel" } });
	assert.equal(issue.model, "test/model");

	// What the model was given: ids and names, weekdays, the candidates; no sizes, episodes, release names or trash.
	const sent = host.calls[0]!.user;
	assert.match(sent, /tv:1 \| Frieren \| 2023 \| show/);
	assert.match(sent, /tv:1 \| Frieren \| Tuesday/);
	assert.match(sent, /movie:900 \| Arrival \| 2016/);
	assert.doesNotMatch(sent, /Some\.Concert|Frieren\.S02E05|S02E07|4096|Sintel \(2010\)\.mkv|8000000000|Tracker/);

	const items = inboxOf(app, issue.id);
	assert.equal(items.length, 1);
	assert.equal(items[0]!.kind, "summary");
	assert.equal(items[0]!.title, "Frieren returns");
	assert.equal(items[0]!.summary, "A calm week: Frieren is back and Sintel arrived.");
	assert.equal(items[0]!.body, ["A calm week: Frieren is back and Sintel arrived.", "", "Arrived: 3 titles", "Tue: Frieren S02E07", "One for you: Arrival", "Leaving the trash from Dec 10: 1 file, about 4.0 KB", "Tracker accounts: 1 needs you"].join("\n"));
	assert.equal(getProgramme(app, issue.id)!.inbox_id, items[0]!.id);

	// Asked again by the job: nothing new.
	await makeProgramme(app, host as any, "scheduled", NOW);
	assert.equal(host.calls.length, 1);
	assert.equal(inboxOf(app, issue.id).length, 1);
	app.close();
});

test("a quiet week is recorded with the house lines: no pick, no model call, no Inbox item", async () => {
	const { app } = tempApp();
	forYou(app, [{ id: "movie:900", name: "Arrival", reason: "r" }]);
	const host = stubHost(() => ANSWER);
	const { issue } = await makeProgramme(app, host as any, "scheduled", NOW);
	assert.equal(issue?.facts.quiet, true);
	assert.equal(issue?.facts.pick, undefined);
	assert.equal(issue?.prose, null);
	assert.ok(issue?.facts.house.free !== undefined);
	assert.equal(host.calls.length, 0);
	assert.equal(inboxOf(app, "2026-12-06").length, 0);
	assert.deepEqual(listProgrammes(app).map((p) => [p.id, p.headline, p.quiet]), [["2026-12-06", "A quiet week", true]]);
	app.close();
});

/** Findings the collection curator showed, at these times. */
function shown(app: Reelix, times: string[]) {
	const ins = app.db.prepare("INSERT INTO curator_findings (key, kind, title_id, facts_json, state, first_seen, shown_at) VALUES (?, 'collection_gap', ?, '{}', 'shown', ?, ?)");
	times.forEach((t, i) => ins.run(`collection:1:${i}`, `movie:${i}`, t, t));
}

test("the collection's line: findings shown since the previous issue, in the house part and the digest; never to the model; a quiet issue has it on its page only", async () => {
	const { app, root } = tempApp();
	// A first issue (key 29 November) counts its week: from 22 November, 09:00.
	shown(app, [at(2026, 11, 20), at(2026, 11, 23), at(2026, 11, 24)]);
	const quiet = (await makeProgramme(app, stubHost(() => ANSWER) as any, "scheduled", new Date(2026, 10, 30, 10, 0))).issue!;
	assert.equal(quiet.facts.quiet, true, "the line never makes an issue by itself");
	assert.equal(quiet.facts.house.collection, 2);
	assert.equal(inboxOf(app, quiet.id).length, 0);

	busyWeek(app, root);
	app.db.prepare("UPDATE curator_findings SET shown_at = ? WHERE key = 'collection:1:0'").run(nowIso());
	const host = stubHost(() => ANSWER);
	const { issue } = await makeProgramme(app, host as any, "scheduled", NOW);
	assert.equal(issue!.facts.house.collection, 1, "only what was shown after the previous issue was made");
	assert.match(inboxOf(app, issue!.id)[0]!.body, /\nCollection: 1 new$/);
	assert.doesNotMatch(host.calls[0]!.user, /Collection|collection/);
	app.close();
});

test("a late run makes the same week; the owner's remake keeps key, week and number, announces nothing, and happens once", async () => {
	const { app, root } = tempApp();
	busyWeek(app, root);
	const host = stubHost(() => ANSWER);
	const late = new Date(2026, 11, 12, 22, 0);
	const first = (await makeProgramme(app, host as any, "scheduled", late)).issue!;
	assert.equal(first.id, "2026-12-06");
	assert.equal(first.facts.week.from, new Date(2026, 10, 29, 9, 0).toISOString());
	assert.equal(first.facts.arrived.length, 3, "what was filed after the programme time is next week's");
	dismissInbox(app, inboxOf(app, first.id)[0]!.id);

	const remade = (await makeProgramme(app, host as any, "asked", late)).issue!;
	assert.equal(remade.id, first.id);
	assert.equal(remade.number, first.number);
	assert.equal(remade.remade, true);
	assert.deepEqual(remade.facts.week, first.facts.week);
	assert.equal(host.calls.length, 2, "at most two model calls a week");
	assert.equal(inboxOf(app, first.id).length, 1, "no second Inbox item");
	await assert.rejects(makeProgramme(app, host as any, "asked", late), /already made again/);
	app.close();
});

test("a moved day: no issue until a week after the last", async () => {
	const { app, root } = tempApp();
	busyWeek(app, root);
	const host = stubHost(() => ANSWER);
	await makeProgramme(app, host as any, "scheduled", NOW);
	app.setConfig("schedule.programme_day", "wed");
	const wed = new Date(2026, 11, 9, 10, 0);
	assert.match((await makeProgramme(app, host as any, "scheduled", wed)).text, /at least a week/);
	await assert.rejects(makeProgramme(app, host as any, "asked", wed), /at least a week/);
	assert.equal(getProgramme(app, "2026-12-09"), undefined);
	const next = (await makeProgramme(app, host as any, "scheduled", new Date(2026, 11, 16, 10, 0))).issue!;
	assert.equal(next.id, "2026-12-16");
	assert.equal(next.number, 2);
	app.setConfig("schedule.programme_day", "off");
	assert.match((await makeProgramme(app, host as any, "scheduled", NOW)).text, /off/);
	app.close();
});

test("the checks: unknown ids and digits drop a field, a pick outside the candidates falls back, an answer that is not JSON is refused", () => {
	const facts = { arrived: [{ id: "tv:1", name: "Frieren", episodes: [] }], airing: [], leaving: [] } as any;
	const cands = [
		{ id: "movie:900", name: "Arrival", kind: "movie", reason: "For you's reason" },
		{ id: "tv:901", name: "Mushishi", kind: "tv", reason: "Another" },
	] as any;
	const r = checkProse(JSON.stringify({ headline: "{tv:2} is here", lead: "Season 2 of {tv:1}", pick: { id: "tv:901", why: "Like {tv:1}" } }), facts, cands);
	assert.equal(r.prose.headline, undefined, "an id it was not given");
	assert.equal(r.prose.lead, undefined, "a digit outside the braces");
	assert.equal(r.prose.why, "Like {tv:1}");
	assert.equal(r.pick?.id, "tv:901");
	assert.equal(checkProse(JSON.stringify({ headline: "Fine {movie:900}", lead: "x".repeat(601) }), facts, cands).prose.lead, undefined, "too long");
	assert.equal(checkProse(JSON.stringify({ headline: "{tv:1} {broken", lead: "", pick: { id: "movie:9999", why: "w" } }), facts, cands).prose.headline, undefined, "a stray brace");
	const outside = checkProse(JSON.stringify({ pick: { id: "movie:9999", why: "Lovely" } }), facts, cands);
	assert.equal(outside.pick?.id, "movie:900", "the first candidate");
	assert.equal(outside.prose.why, undefined, "with For you's reason");
	assert.throws(() => checkProse("Sorry, I cannot help.", facts, cands), /JSON/);
	assert.equal(checkProse(JSON.stringify({ headline: "Чудесная неделя {tv:1}" }), facts, cands).prose.headline, "Чудесная неделя {tv:1}");
	assert.equal(checkProse(JSON.stringify({ headline: "第٣周" }), facts, cands).prose.headline, undefined, "any script's digits");
});

test("without commentary: an answer that is not JSON, no model, a cap reached; the issue is made from the facts", async () => {
	for (const how of ["not json", "no model", "cap"] as const) {
		const { app, root } = tempApp();
		busyWeek(app, root);
		const host = stubHost(() => "Here is your programme!");
		if (how === "no model")
			host.router.complete = async () => {
				throw new Error("No model is set");
			};
		if (how === "cap") host.reached = true;
		const issue = (await makeProgramme(app, host as any, "scheduled", NOW)).issue!;
		assert.equal(issue.prose, null, how);
		assert.equal(issue.model, null, how);
		assert.equal(issue.facts.pick?.id, "movie:900", `${how}: the first candidate`);
		assert.equal(host.calls.length, how === "not json" ? 1 : 0, how);
		const item = inboxOf(app, issue.id)[0]!;
		assert.equal(item.title, "Programme: the week of November 29", how);
		assert.equal(item.body.split("\n")[0], "Arrived: 3 titles", `${how}: no lead`);
		app.close();
	}
});

test("interrupted between saving and announcing: the next run announces once; an item in any state counts", async () => {
	const { app, root } = tempApp();
	busyWeek(app, root);
	const host = stubHost(() => ANSWER);
	const key = "2026-12-06";
	const { facts } = (await makeProgramme(app, host as any, "scheduled", NOW)).issue!;
	// As if the process stopped after the row was saved.
	app.db.prepare("DELETE FROM inbox").run();
	app.db.prepare("UPDATE programmes SET inbox_id = NULL").run();
	await makeProgramme(app, host as any, "scheduled", NOW);
	assert.equal(host.calls.length, 1, "the commentary is not written again");
	assert.equal(inboxOf(app, key).length, 1);
	// An item that was dismissed before its id was saved.
	dismissInbox(app, inboxOf(app, key)[0]!.id);
	app.db.prepare("UPDATE programmes SET inbox_id = NULL").run();
	await makeProgramme(app, host as any, "scheduled", NOW);
	assert.equal(inboxOf(app, key).length, 1);
	assert.equal(getProgramme(app, key)!.inbox_id, inboxOf(app, key)[0]!.id);
	assert.ok(facts);
	app.close();
});

test("26 issues are kept; the pick is not repeated within eight", async () => {
	const { app, root } = tempApp();
	busyWeek(app, root);
	const facts = { quiet: true, arrived: [], airing: [], leaving: [], house: { downloaded: 0, trash_bytes: 0, waiting: 0 }, week: { from: "", to: "" }, next: { from: "", to: "" } };
	for (let i = 0; i < 28; i++) {
		const d = new Date(2026, 4, 24 + 7 * i);
		const id = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
		saveProgramme(app, { id, language: "en", facts: { ...facts, arrived_more: 0, pick: i === 25 ? ({ id: "movie:900" } as any) : undefined }, prose: null, model: null, remade: false });
	}
	pruneProgrammes(app);
	const kept = listProgrammes(app);
	assert.equal(kept.length, 26);
	assert.equal(kept.at(-1)!.number, 3, "the oldest went");
	const host = stubHost(() => JSON.stringify({ pick: { id: "movie:900", why: "again" } }));
	const issue = (await makeProgramme(app, host as any, "scheduled", NOW)).issue!;
	assert.equal(issue.facts.pick?.id, "tv:901", "Arrival was picked three issues ago");
	app.close();
});

test("what reaches the owner's devices: problems and the programme; a quiet morning summary stays in the Inbox", () => {
	assert.equal(inboxNeedsOwner({ kind: "summary", payload: { urgent: false } }), false);
	assert.equal(inboxNeedsOwner({ kind: "summary", payload: { urgent: true } }), true);
	assert.equal(inboxNeedsOwner({ kind: "summary", payload: { programme: "2026-12-06" } }), true);
	assert.equal(inboxNeedsOwner({ kind: "notice", payload: {} }), false);
	assert.equal(inboxNeedsOwner({ kind: "question", payload: {} }), true);
});

test("the programme's own notice: the digest, no reply, a tap opens the page", async () => {
	const root = mkdtempSync(join(tmpdir(), "reelix-programme-"));
	const dir = join(root, "notifier");
	mkdirSync(join(dir, "src"), { recursive: true });
	const seam = "reelix:notifier@1";
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p-notifier", version: "1.0.0", type: "module", reelix: { api: 0, id: "notifier", entry: "./src/index.ts", runtime: "in-process", uses: { provides: [seam] } } }));
	writeFileSync(
		join(dir, "src/index.ts"),
		`import { definePlugin } from "@reelix/plugin";
		const log = globalThis.__programmeNotices = [];
		export default definePlugin({ async activate(ctx) {
			await ctx.provide("${seam}", { id: "n", label: "n", can: { images: true, update: false, answers: true }, send: async (n) => { log.push(n); return { ref: "r" }; } });
		} });`,
	);
	const t = await startPlugins([dir]);
	const log = (globalThis as any).__programmeNotices as any[];
	try {
		addInbox(t.app, { kind: "summary", title: "Morning summary", body: "All well.", payload: { urgent: false } });
		addInbox(t.app, { kind: "summary", title: "Morning summary, a problem", body: "Backup failed.", payload: { urgent: true } });
		const p = addInbox(t.app, { kind: "summary", title: "Frieren returns", body: "A calm week.\n\nArrived: 3 titles", summary: "A calm week.", payload: { programme: "2026-12-06" } });
		for (let i = 0; i < 200 && log.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(log.map((n) => n.title), ["Morning summary, a problem", "Frieren returns"]);
		const n = log[1];
		assert.equal(n.inboxId, p.id);
		assert.equal(n.body, "A calm week.\n\nArrived: 3 titles");
		assert.deepEqual(n.answer, { kind: "none", options: [] });
		assert.equal(n.path, "/programme/2026-12-06");
		assert.equal(n.urgent, false);
	} finally {
		await t.close();
		rmSync(root, { recursive: true, force: true });
		delete (globalThis as any).__programmeNotices;
	}
});

test("programme.show and programme.list answer from the kept issues", async () => {
	const { app, root } = tempApp();
	busyWeek(app, root);
	await assert.rejects(runOperation(app, "programme.show", {}, { actor: "agent:t1" }), /no programme yet/);
	await makeProgramme(app, stubHost(() => ANSWER) as any, "scheduled", NOW);
	const r = await runOperation(app, "programme.show", {}, { actor: "agent:t1" });
	assert.match(r.text, /Programme No\. 1 \(2026-12-06\): Frieren returns/);
	assert.match(r.text, /Next week: 2026-12-08 Frieren S02E07/);
	assert.match(r.text, /One for you: Arrival \(2016\) \[movie:900\]: Quiet, thoughtful, like Frieren\./);
	const list = await runOperation(app, "programme.list", {}, { actor: "owner:web" });
	assert.equal(list.text, "2026-12-06 | No. 1 | Frieren returns");
	app.close();
});

/** Wait until a condition holds. */
async function until(done: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
	assert.ok(done(), "timed out");
}

test("the job and the owner's make asked together: one issue, one commentary, one Inbox item, sent once", async () => {
	const { app, root } = tempApp();
	busyWeek(app, root);
	// The pick has a poster TMDB is slow to give: both makers would be waiting for it.
	const tmdb = await startServer((_req, res) => void setTimeout(() => send(res, 200, "jpeg"), 100));
	app.setConfig("tmdb.image_base_url", tmdb.url);
	forYou(app, [{ id: "movie:900", name: "Arrival", year: 2016, reason: "You keep quiet science fiction." }]);
	const file = join(app.paths.cache, "suggestions.json");
	writeFileSync(file, readFileSync(file, "utf8").replace('"poster_path":null', '"poster_path":"/arrival.jpg"'));
	const opened: string[] = [];
	app.events.on("event", (e: { type: string; status?: string; id?: string }) => e.type === "inbox" && e.status === "open" && opened.push(e.id!));
	const host = stubHost(() => ANSWER);
	try {
		const [job, asked] = await Promise.all([makeProgramme(app, host as any, "scheduled", NOW), makeProgramme(app, host as any, "asked", NOW)]);
		assert.equal(job.issue!.facts.pick?.poster_path, "/arrival.jpg");
		assert.equal(host.calls.length, 1, "the commentary is written once");
		assert.equal(inboxOf(app, "2026-12-06").length, 1);
		assert.equal(opened.length, 1, "one notification");
		assert.equal(asked.issue!.remade, false, "a make asked before the issue existed is not its one remake");
		assert.equal(asked.issue!.inbox_id, opened[0]);
		// The database holds to it too, whoever writes.
		assert.throws(() => addInbox(app, { kind: "summary", title: "again", payload: { programme: "2026-12-06" } }), /UNIQUE/);
		addInbox(app, { kind: "summary", title: "another issue", payload: { programme: "2026-12-13" } });
		addInbox(app, { kind: "notice", title: "no programme" });
		addInbox(app, { kind: "notice", title: "no programme either" });
	} finally {
		app.close();
		await tmdb.close();
	}
});

test("a run that starts late makes the issue of the day it was due; the run and the schedule's next time are written together", async () => {
	const { app, root } = tempApp();
	busyWeek(app, root);
	const host = stubHost(() => ANSWER);
	const jobs = new JobRunner(app, host as any);
	registerProgramme(app, jobs, host as any);
	try {
		// Due on Sunday 6 December 2026 at 09:00; the NAS was off until some later week.
		const due = new Date(2026, 11, 6, 9, 0).toISOString();
		app.db.prepare("UPDATE jobs SET next_run_at = ? WHERE id = 'programme'").run(due);
		const state = () => app.db.prepare("SELECT state, due_at, summary FROM job_runs WHERE kind = 'programme'").all() as { state: string; due_at: string; summary: string }[];
		// A failure while queuing leaves the schedule where it was: the run is not lost.
		const prepare = app.db.prepare.bind(app.db);
		app.db.prepare = ((sql: string) => {
			if (sql.startsWith("UPDATE jobs SET next_run_at")) throw new Error("disk full");
			return prepare(sql);
		}) as typeof app.db.prepare;
		await assert.rejects(jobs.tick(), /disk full/);
		app.db.prepare = prepare;
		assert.deepEqual(state(), [], "no run without its schedule moved on");
		assert.equal((app.db.prepare("SELECT next_run_at FROM jobs WHERE id = 'programme'").get() as { next_run_at: string }).next_run_at, due);

		await jobs.tick();
		assert.ok((app.db.prepare("SELECT next_run_at FROM jobs WHERE id = 'programme'").get() as { next_run_at: string }).next_run_at > nowIso(), "the schedule moved on");
		await until(() => state()[0]?.state === "succeeded");
		assert.equal(state()[0]!.due_at, due);
		assert.match(state()[0]!.summary, /\(2026-12-06\)/);
		assert.deepEqual(listProgrammes(app).map((p) => p.id), ["2026-12-06"], "the missed week's issue, not the week the NAS came back in");
		assert.equal(getProgramme(app, "2026-12-06")!.facts.arrived.length, 3);

		// A missed run after a later issue was made makes nothing.
		saveProgramme(app, { id: "2026-12-20", language: "en", facts: getProgramme(app, "2026-12-06")!.facts, prose: null, model: null, remade: false });
		assert.match((await makeProgramme(app, host as any, "scheduled", new Date(2026, 11, 13, 9, 0))).text, /2026-12-13 was missed/);
		assert.equal(getProgramme(app, "2026-12-13"), undefined);
	} finally {
		jobs.stop();
		app.close();
	}
});

test("a quiet morning summary that a later run of the day finds a problem for is rewritten and sent once", async () => {
	const { app } = tempApp();
	const opened: { id: string; urgent: boolean }[] = [];
	app.events.on("event", (e: { type: string; status?: string; item?: { id: string; payload: { urgent?: boolean } } }) => e.type === "inbox" && e.status === "open" && opened.push({ id: e.item!.id, urgent: !!e.item!.payload.urgent }));
	const summary = (title: string, urgent: boolean) => addInbox(app, { kind: "summary", title, body: `${title}.`, summary: title, payload: { urgent }, dedupeKey: "summary:2026-12-08" });
	const quiet = summary("All well", false);
	assert.equal(inboxNeedsOwner(quiet), false);
	assert.equal(summary("Still well", false).title, "All well", "a second quiet one changes nothing");
	const raised = summary("Low disk space", true);
	assert.deepEqual([raised.id, raised.title, raised.body, raised.summary, raised.payload.urgent, raised.created_at], [quiet.id, "Low disk space", "Low disk space.", "Low disk space", true, quiet.created_at], "the same item, now the problem");
	assert.equal(inboxNeedsOwner(raised), true);
	assert.equal(summary("Low disk space, again", true).title, "Low disk space", "an urgent one is not sent twice");
	assert.deepEqual(opened, [
		{ id: quiet.id, urgent: false },
		{ id: quiet.id, urgent: true },
	]);
	assert.equal((app.db.prepare("SELECT COUNT(*) n FROM inbox").get() as { n: number }).n, 1);
	app.close();
});
