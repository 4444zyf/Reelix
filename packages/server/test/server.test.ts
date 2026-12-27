import assert from "node:assert/strict";
import { test } from "node:test";
import { addInbox, answerInbox, nowIso, setTranslationWish } from "@reelix/core";
import { tempApp } from "../../core/test/helpers.ts";
import { startFollows } from "../src/follows.ts";
import { JobRunner, nextRunAt } from "../src/jobs.ts";
import { webApp } from "../src/http.ts";
import { startTranslation } from "../src/translation.ts";
import { Watcher } from "../src/watcher.ts";

/** A stand-in for the pi host: scripted agent turns, no model. */
function stubHost(app: any, script: (prompt: string, threadId: string) => { state: string; text: string; parkedOn?: string }) {
	const threads = new Map<string, any>();
	const prompts: string[] = [];
	let spend = { reached: false };
	return {
		prompts,
		setCap(v: boolean) {
			spend = { reached: v };
		},
		runtime: {},
		spendToday: () => ({ usd: 0, tokens: 0, capUsd: 1, capTokens: 1, ...spend }),
		createThread(name: string, kind: string, extra: any = {}) {
			const id = `t${threads.size + 1}`;
			const row = { id, name, kind, job_run_id: extra.job_run_id ?? null, session_file: null };
			threads.set(id, row);
			app.db.prepare("INSERT INTO threads (id, name, kind, job_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, kind, row.job_run_id, nowIso(), nowIso());
			return row;
		},
		getThread: (id: string) => app.db.prepare("SELECT * FROM threads WHERE id = ?").get(id),
		unload() {},
		async runToEnd(threadId: string, prompt: string) {
			prompts.push(prompt);
			return script(prompt, threadId);
		},
		globalListeners: new Set(),
	};
}

async function settle(app: any, id: string, want: string[]) {
	for (let i = 0; i < 100; i++) {
		const s = (app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(id) as any).state;
		if (want.includes(s)) return s;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("job did not settle");
}

test("a job parks on a question and resumes in the same conversation when answered", async () => {
	const { app } = tempApp();
	let inboxId = "";
	const host = stubHost(app, (prompt) => {
		if (prompt.startsWith("The owner answered")) return { state: "done", text: "Swapped the release." };
		inboxId = addInbox(app, { kind: "question", title: "Swap the stalled release?", options: ["Swap", "Wait"] }).id;
		return { state: "done", text: "Asked the owner.", parkedOn: inboxId };
	});
	const jobs = new JobRunner(app, host as any);
	jobs.start();
	try {
		const id = jobs.enqueue("agent", { prompt: "do the thing", title: "thing" });
		assert.equal(await settle(app, id, ["parked", "failed"]), "parked");
		app.db.prepare("UPDATE inbox SET job_run_id = ? WHERE id = ?").run(id, inboxId);
		answerInbox(app, inboxId, "Swap", "owner:telegram");
		assert.equal(await settle(app, id, ["succeeded", "failed"]), "succeeded");
		assert.match(host.prompts[1]!, /The owner answered your question "Swap the stalled release\?": Swap/);
		const threads = app.db.prepare("SELECT * FROM threads WHERE job_run_id = ?").all(id);
		assert.equal(threads.length, 1, "resumed in the same thread");
	} finally {
		await jobs.stop();
		app.close();
	}
});

test("spending cap: model work waits for tomorrow and one notice says so", async () => {
	const { app } = tempApp();
	const host = stubHost(app, () => ({ state: "done", text: "x" }));
	host.setCap(true);
	const jobs = new JobRunner(app, host as any);
	const a = jobs.enqueue("agent", { prompt: "a" });
	const b = jobs.enqueue("agent", { prompt: "b" });
	await jobs.tick();
	await new Promise((r) => setTimeout(r, 100));
	const rows = app.db.prepare("SELECT state, lease_until FROM job_runs WHERE id IN (?, ?)").all(a, b) as any[];
	assert.ok(rows.every((r) => r.state === "queued" && r.lease_until > nowIso()), "queued for later");
	assert.equal((app.db.prepare("SELECT COUNT(*) n FROM inbox WHERE title LIKE '%spending cap%'").get() as any).n, 1);
	assert.equal(host.prompts.length, 0, "no model call");
	app.close();
});

test("restart: a run left 'running' is taken up again; dedupe keys prevent double queuing", async () => {
	const { app } = tempApp();
	const host = stubHost(app, () => ({ state: "done", text: "ok" }));
	app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, attempts, created_at) VALUES ('j1', 'agent', '{\"prompt\":\"p\"}', 'running', 1, ?)").run(nowIso());
	const jobs = new JobRunner(app, host as any);
	assert.equal(jobs.enqueue("agent", { prompt: "x" }, { dedupe: "k" }), jobs.enqueue("agent", { prompt: "x" }, { dedupe: "k" }));
	jobs.start();
	assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE id = 'j1'").get() as any).state, "queued");
	await jobs.tick();
	assert.equal(await settle(app, "j1", ["succeeded"]), "succeeded");
	jobs.stop();
	app.close();
});

test("schedules", () => {
	const from = new Date("2026-11-17T10:00:00");
	assert.equal(new Date(nextRunAt("daily 03:30", from)).getHours(), 3);
	assert.ok(new Date(nextRunAt("daily 03:30", from)) > from);
	assert.equal(Date.parse(nextRunAt("every 10m", from)) - from.getTime(), 600_000);
});

test("web API: first-run password, login, cookie, cross-site refusal, rate limit", async () => {
	const { app } = tempApp();
	const deps = { app, host: { listThreads: () => [] } as any, jobs: {} as any };
	const api = webApp(deps);
	const req = (path: string, init: RequestInit = {}) => api.request(`http://reelix.local${path}`, { ...init, headers: { host: "reelix.local", "content-type": "application/json", ...(init.headers as any) } });
	assert.deepEqual(await (await req("/api/session")).json(), { authenticated: false, needsPassword: true, language: null });
	assert.equal((await req("/api/threads")).status, 401);
	const setup = await req("/api/setup-password", { method: "POST", body: JSON.stringify({ password: "correct horse" }) });
	const cookie = setup.headers.get("set-cookie")!;
	assert.match(cookie, /HttpOnly; SameSite=Strict/);
	const c = cookie.split(";")[0]!;
	assert.equal((await req("/api/threads", { headers: { cookie: c } })).status, 200);
	assert.equal((await req("/api/op/config.show", { method: "POST", body: "{}", headers: { cookie: c, origin: "http://evil.example" } })).status, 403);
	assert.equal((await req("/api/op/config.show", { method: "POST", body: "{}", headers: { cookie: c, origin: "http://reelix.local" } })).status, 200);
	assert.equal((await req("/api/setup-password", { method: "POST", body: JSON.stringify({ password: "again again" }) })).status, 409);
	for (let i = 0; i < 5; i++) assert.equal((await req("/api/login", { method: "POST", body: JSON.stringify({ password: "nope" }), headers: { "x-forwarded-for": "9.9.9.9" } })).status, 401);
	assert.equal((await req("/api/login", { method: "POST", body: JSON.stringify({ password: "correct horse" }), headers: { "x-forwarded-for": "9.9.9.9" } })).status, 429);
	assert.equal((await req("/api/login", { method: "POST", body: JSON.stringify({ password: "correct horse" }), headers: { "x-forwarded-for": "1.1.1.1" } })).status, 200);
	app.close();
});

test("status reports active downloads and transfers that need attention", async () => {
	const { app } = tempApp();
	const host = {
		router: { refreshMagpie: async () => {}, describe: () => ({}) },
		spendToday: () => ({ reached: false }), availableModels: () => [],
	};
	const jobs = { summary: () => ({}) };
	const api = webApp({ app, host: host as any, jobs: jobs as any });
	try {
		const setup = await api.request("http://reelix.local/api/setup-password", {
			method: "POST", headers: { host: "reelix.local", "content-type": "application/json" },
			body: JSON.stringify({ password: "status fixture password" }),
		});
		const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
		const status = async () => {
			const response = await api.request("http://reelix.local/api/status", { headers: { host: "reelix.local", cookie } });
			assert.equal(response.status, 200);
			return (await response.json() as { downloads: { active: number; attention: number } }).downloads;
		};
		assert.deepEqual(await status(), { active: 0, attention: 0 });
		const insert = app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES (?, ?, ?, ?)");
		for (const [i, state] of ["added", "downloading", "complete", "complete", "stalled", "needs_agent", "gone", "filed", "removed", "paused"].entries()) {
			insert.run(String(i), "Download", state, nowIso());
		}
		assert.deepEqual(await status(), { active: 4, attention: 3 });
	} finally {
		app.close();
	}
});

test("H2: startFollows rejects non-explicit approval answers like 'do not approve'", () => {
	const { app } = tempApp();
	const sent: { threadId: string; text: string }[] = [];
	const host = {
		createThread: () => ({ id: "t_review" }),
		send: async (threadId: string, text: string) => {
			sent.push({ threadId, text });
		},
	};
	const jobs = new JobRunner(app, host as any);
	try {
		startFollows({ app, host: host as any, jobs });
		const item = addInbox(app, {
			kind: "question",
			title: "Review scan",
			options: ["Approve confident", "Review in chat"],
			payload: { registerScan: "missing-scan" },
		});
		answerInbox(app, item.id, "do not approve", "owner:web");
		assert.equal(sent.length, 1, "ambiguous negative answer opens review in chat instead of applying");
		assert.match(sent[0]!.text, /missing-scan/);
	} finally {
		void jobs.stop();
		app.close();
	}
});

test("H10: enqueue before start() does not auto-dispatch; start() recovers stale running rows first", async () => {
	const { app } = tempApp();
	const order: string[] = [];
	const host = stubHost(app, (prompt) => {
		order.push(prompt);
		return { state: "done", text: prompt };
	});
	const jobs = new JobRunner(app, host as any);
	try {
		app.db
			.prepare("INSERT INTO job_runs (id, kind, payload_json, state, attempts, created_at) VALUES ('stale1', 'agent', ?, 'running', 1, '2026-01-01T00:00:00.000Z')")
			.run(JSON.stringify({ prompt: "stale" }));
		const qid = jobs.enqueue("agent", { prompt: "fresh" });
		await new Promise((r) => setTimeout(r, 30));
		assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE id = ?").get(qid) as any).state, "queued");
		assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE id = 'stale1'").get() as any).state, "running");
		assert.equal(order.length, 0, "no dispatch before jobs.start()");
		jobs.start();
		assert.equal(await settle(app, "stale1", ["succeeded", "failed"]), "succeeded");
		assert.equal(await settle(app, qid, ["succeeded", "failed"]), "succeeded");
		assert.deepEqual(order, ["stale", "fresh"]);
	} finally {
		await jobs.stop();
		app.close();
	}
});

test("H11 & M1: early answer resumes immediately, wrong inbox item is ignored, and resume_text respects concurrency and CapReached", async () => {
	const { app } = tempApp();
	let q1 = "";
	let earlyId = "";
	let earlyAnswered = false;
	const host = stubHost(app, (prompt) => {
		if (prompt.startsWith("The owner answered")) return { state: "done", text: "Resumed ok" };
		if (prompt === "early") {
			if (!earlyAnswered) {
				earlyAnswered = true;
				const item = addInbox(app, { kind: "question", title: "Early?", options: ["Yes", "No"] });
				earlyId = item.id;
				const row = app.db.prepare("SELECT id FROM job_runs WHERE json_extract(payload_json, '$.prompt') = 'early'").get() as { id: string };
				app.db.prepare("UPDATE inbox SET job_run_id = ? WHERE id = ?").run(row.id, earlyId);
				answerInbox(app, earlyId, "Yes", "owner:web");
			}
			return { state: "done", text: "Parking after answer", parkedOn: earlyId };
		}
		q1 = addInbox(app, { kind: "question", title: "First question?", options: ["Go", "Stop"] }).id;
		return { state: "done", text: "Waiting on q1", parkedOn: q1 };
	});
	const jobs = new JobRunner(app, host as any);
	try {
		jobs.start();
		// Early answer while run is still 'running' must resume immediately upon parking.
		const earlyRun = jobs.enqueue("agent", { prompt: "early", title: "Early" });
		assert.equal(await settle(app, earlyRun, ["succeeded", "failed"]), "succeeded");
		assert.ok(host.prompts.some((p) => p.includes('The owner answered your question "Early?": Yes')));

		// Park a second job on q1; answering an unrelated q2 must not resume it.
		const parkedRun = jobs.enqueue("agent", { prompt: "park-me", title: "Park" });
		assert.equal(await settle(app, parkedRun, ["parked", "failed"]), "parked");
		assert.equal((app.db.prepare("SELECT parked_inbox_id FROM job_runs WHERE id = ?").get(parkedRun) as any).parked_inbox_id, q1);
		app.db.prepare("UPDATE inbox SET job_run_id = ? WHERE id = ?").run(parkedRun, q1);
		const q2 = addInbox(app, { kind: "question", title: "Unrelated?", options: ["Ok", "No"] }).id;
		app.db.prepare("UPDATE inbox SET job_run_id = ? WHERE id = ?").run(parkedRun, q2);
		answerInbox(app, q2, "Ok", "owner:web");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal((app.db.prepare("SELECT state, parked_inbox_id FROM job_runs WHERE id = ?").get(parkedRun) as any).state, "parked");

		// Occupy both agent slots before answering q1: continuation queues and waits.
		let releaseSlots!: () => void;
		const hold = new Promise<void>((resolve) => {
			releaseSlots = resolve;
		});
		jobs.register("busy", async () => {
			await hold;
			return { state: "succeeded", summary: "done" };
		});
		const b1 = jobs.enqueue("busy", {});
		const b2 = jobs.enqueue("busy", {});
		await settle(app, b1, ["running"]);
		await settle(app, b2, ["running"]);

		answerInbox(app, q1, "Go", "owner:web");
		const queued = app.db.prepare("SELECT state, resume_text FROM job_runs WHERE id = ?").get(parkedRun) as { state: string; resume_text: string | null };
		assert.equal(queued.state, "queued");
		assert.match(queued.resume_text ?? "", /The owner answered your question "First question\?": Go/);

		// Hitting spending cap when a slot frees must preserve resume_text for the next attempt.
		host.setCap(true);
		releaseSlots();
		await settle(app, b1, ["succeeded"]);
		await settle(app, b2, ["succeeded"]);
		await new Promise((r) => setTimeout(r, 60));
		const capped = app.db.prepare("SELECT state, lease_until, resume_text FROM job_runs WHERE id = ?").get(parkedRun) as { state: string; lease_until: string | null; resume_text: string | null };
		assert.equal(capped.state, "queued");
		assert.ok(capped.lease_until && capped.lease_until > nowIso());
		assert.match(capped.resume_text ?? "", /The owner answered your question "First question\?": Go/);

		host.setCap(false);
		app.db.prepare("UPDATE job_runs SET lease_until = NULL WHERE id = ?").run(parkedRun);
		await jobs.tick();
		assert.equal(await settle(app, parkedRun, ["succeeded", "failed"]), "succeeded");
		const finished = app.db.prepare("SELECT parked_inbox_id, resume_text FROM job_runs WHERE id = ?").get(parkedRun) as { parked_inbox_id: string | null; resume_text: string | null };
		assert.equal(finished.parked_inbox_id, null);
		assert.equal(finished.resume_text, null);
	} finally {
		await jobs.stop();
		app.close();
	}
});

test("M2: Watcher.stop() does not schedule another tick after an in-flight tick finishes", async () => {
	const { app } = tempApp();
	const jobs = new JobRunner(app, stubHost(app, () => ({ state: "done", text: "ok" })) as any);
	const watcher = new Watcher(app, jobs);
	let releaseTick!: () => void;
	let ticks = 0;
	watcher.tick = async () => {
		ticks++;
		await new Promise<void>((resolve) => {
			releaseTick = resolve;
		});
	};
	const realSetTimeout = globalThis.setTimeout;
	const scheduled: (() => void)[] = [];
	globalThis.setTimeout = ((fn: (...args: any[]) => void, _ms?: number, ...args: any[]) => {
		scheduled.push(() => fn(...args));
		return { unref() {} } as unknown as NodeJS.Timeout;
	}) as typeof globalThis.setTimeout;
	try {
		watcher.start();
		assert.equal(scheduled.length, 1);
		scheduled[0]!();
		assert.equal(ticks, 1);
		const stopping = watcher.stop();
		releaseTick();
		await stopping;
		assert.equal(scheduled.length, 1, "no follow-up timer scheduled after stop()");
	} finally {
		globalThis.setTimeout = realSetTimeout;
		await jobs.stop();
		app.close();
	}
});

test("M3 & H8: Watcher.tick() enqueues unfiled complete downloads and file_download skips filed/removed rows", async () => {
	const { app } = tempApp();
	app.plugins = {} as any;
	const host = stubHost(app, () => ({ state: "done", text: "should not call agent" }));
	const jobs = new JobRunner(app, host as any);
	const watcher = new Watcher(app, jobs);
	const provider = {
		plugin: "fixture",
		builtIn: false,
		order: 0,
		signal: new AbortController().signal,
		track: <T>(fn: () => Promise<T>) => fn(),
		isOpen: () => true,
		onFailure() {},
	};
	const nothing = async () => {};
	const hash = "a".repeat(40);
	const detach = app.seams.register(
		"reelix:downloader@1",
		{
			id: "qbittorrent",
			label: "Test downloader",
			add: async () => ({ id: "0".repeat(40), duplicate: false }),
			get: async () => undefined,
			list: async () => [{ id: hash, name: "Unfiled Film", state: "seeding", progress: 1, done: true, size: 100, hasMetadata: true, left: 0, folder: "/downloads", marks: [], addedAt: nowIso() }],
			files: async () => [],
			start: nothing,
			stop: nothing,
			remove: nothing,
			setWanted: nothing,
			addMark: nothing,
			freeSpace: async () => 100 * 1024 ** 3,
			defaultFolder: async () => "/downloads",
		},
		provider,
	);
	try {
		app.db.prepare("INSERT INTO downloads (hash, name, state, added_at) VALUES (?, 'Unfiled Film', 'complete', ?)").run(hash, nowIso());
		await watcher.tick();
		const queued = app.db.prepare("SELECT id, kind, payload_json FROM job_runs WHERE kind = 'file_download'").all() as { id: string; kind: string; payload_json: string }[];
		assert.equal(queued.length, 1);
		assert.equal(JSON.parse(queued[0]!.payload_json).dedupe, `file:${hash}`);

		// If the download was already filed before the job executes, skip cleanly without calling the agent.
		app.db.prepare("UPDATE downloads SET state = 'filed' WHERE hash = ?").run(hash);
		await jobs.tick();
		assert.equal(await settle(app, queued[0]!.id, ["succeeded", "failed"]), "succeeded");
		const row = app.db.prepare("SELECT summary FROM job_runs WHERE id = ?").get(queued[0]!.id) as { summary: string };
		assert.match(row.summary, /Skipped: download already filed or removed/);
		assert.equal(host.prompts.length, 0);
	} finally {
		detach();
		await watcher.stop();
		await jobs.stop();
		app.close();
	}
});

test("M18: delayed translate_wish job skips cleanly when the wish is removed before running", async () => {
	const { app } = tempApp();
	const host = stubHost(app, () => ({ state: "done", text: "ok" }));
	const jobs = new JobRunner(app, host as any);
	const prevDelay = process.env.REELIX_WISH_DELAY_MS;
	process.env.REELIX_WISH_DELAY_MS = "60000";
	try {
		startTranslation({ app, host: host as any, jobs });
		setTranslationWish(app, "movie:1", "fr", { title_id: "movie:1", target: "French", code: "fr" });
		app.pluginEvents.emit("download.filed", { titleId: "movie:1", via: "download", paths: [] });
		const row = app.db.prepare("SELECT id, state, lease_until FROM job_runs WHERE kind = 'translate_wish'").get() as { id: string; state: string; lease_until: string | null } | undefined;
		assert.ok(row, "translate_wish job was enqueued");
		assert.equal(row.state, "queued");
		assert.ok(row.lease_until && Date.parse(row.lease_until) > Date.now() + 30_000, "delayed with notBefore");

		// Remove the wish and release the delay: job skips cleanly.
		setTranslationWish(app, "movie:1", "fr", undefined);
		app.db.prepare("UPDATE job_runs SET lease_until = NULL WHERE id = ?").run(row.id);
		await jobs.tick();
		assert.equal(await settle(app, row.id, ["succeeded", "failed"]), "succeeded");
		assert.equal((app.db.prepare("SELECT summary FROM job_runs WHERE id = ?").get(row.id) as any).summary, "Wish removed.");
	} finally {
		if (prevDelay === undefined) delete process.env.REELIX_WISH_DELAY_MS;
		else process.env.REELIX_WISH_DELAY_MS = prevDelay;
		await jobs.stop();
		app.close();
	}
});
