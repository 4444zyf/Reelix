import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { Script } from "node:vm";
import { type Reelix, doctor, filmNightView, guestInvite, listInbox, nowIso, replaceInvitations } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { makeTorrent } from "../../core/test/fakes/bencode.ts";
import { insertTitle, tempApp, touch } from "../../core/test/helpers.ts";
import { startFakeQb } from "../../../plugins/qbittorrent/test/fake-qbittorrent.ts";
import { filmNightTick } from "../src/film-night.ts";
import { GuestListener, guestApp } from "../src/film-night-guest.ts";
import { webApp } from "../src/http.ts";

process.chdir(tmpdir()); // never run a binary from .tools/

const HOUR = 3_600_000;
const FILMS = [
	{ id: "movie:1", name: "Paddle Bear" },
	{ id: "movie:2", name: "Hotel Budapesto" },
	{ id: "movie:3", name: "Signals" },
];

/** A film night written straight into the tables: three films with their stored facts, four people, voting by default. */
function plan(app: Reelix, o: { state?: string; startsIn?: number; closesIn?: number; order?: number[] } = {}) {
	const id = `fn_${Math.random().toString(36).slice(2, 8)}`;
	const starts = Date.now() + (o.startsIn ?? 72 * HOUR);
	app.db
		.prepare("INSERT INTO film_nights (id, sentence, starts_at, closes_at, guests, limits_json, pool_json, left_out_json, state, revision, order_json, current, created_at) VALUES (?, 'Friday', ?, ?, 4, '{}', '[]', '{}', ?, 1, ?, ?, ?)")
		.run(id, new Date(starts).toISOString(), new Date(Date.now() + (o.closesIn ?? 48 * HOUR)).toISOString(), o.state ?? "voting", o.order ? JSON.stringify(o.order) : null, o.order ? o.order[0]! : null, nowIso());
	FILMS.forEach((f, i) => {
		if (!app.db.prepare("SELECT 1 FROM titles WHERE id = ?").get(f.id)) insertTitle(app, { id: f.id, kind: "movie", tmdb_id: i + 1, name: f.name, year: 2019, runtime_min: 100 });
		const words = (l: string) => ({ title: `${f.name} ${l}`, overview: `About ${f.name} in ${l}.`, genres: ["Comedy"] });
		const facts = { year: 2019, runtime: 100, poster_path: null, langs: { en: words("en"), zh: words("zh"), fr: words("fr"), ru: words("ru") } };
		app.db.prepare("INSERT INTO film_night_candidates (plan, position, title_id, reason, owned, available, facts_json) VALUES (?, ?, ?, 'the agent''s secret reason', 0, 'yes', ?)").run(id, i + 1, f.id, JSON.stringify(facts));
	});
	for (let n = 0; n < 4; n++) app.db.prepare("INSERT INTO film_night_invites (plan, number) VALUES (?, ?)").run(id, n);
	return id;
}

/** The guest listener's app, asked as a browser at http://nas:7879 would. */
function guests(app: Reelix) {
	const api = guestApp(app);
	return (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => api.request(`http://nas:7879${path}`, { ...init, headers: { host: "nas:7879", ...init.headers } });
}

test("the guest page: four routes, nothing of the web app, the headers and the policy, no cookie", async () => {
	const { app } = tempApp();
	try {
		const id = plan(app);
		const [inv] = replaceInvitations(app, id);
		const req = guests(app);
		const page = await req("/");
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.match(html, /<main id="app"/);
		assert.ok(!html.includes(inv!.token) && !html.includes(id) && !html.includes("Paddle"), "the page carries no plan and no token");
		for (const [h, v] of [["cache-control", "no-store"], ["referrer-policy", "no-referrer"], ["x-robots-tag", "noindex"], ["x-content-type-options", "nosniff"]]) assert.equal(page.headers.get(h), v, h);
		const csp = page.headers.get("content-security-policy")!;
		assert.match(csp, /default-src 'none'; script-src 'sha256-[A-Za-z0-9+/=]+'; style-src 'sha256-[A-Za-z0-9+/=]+'; img-src blob:; connect-src 'self'/);
		assert.equal(page.headers.get("set-cookie"), null);
		// Its script and style are the ones the policy names: nothing else would run.
		const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
		assert.doesNotThrow(() => new Script(script));
		const { createHash } = await import("node:crypto");
		assert.ok(csp.includes(`'sha256-${createHash("sha256").update(script).digest("base64")}'`));

		const headers = { "x-reelix-vote": inv!.token };
		for (const path of ["/api/session", "/api/login", "/api/op/film_night.show", "/api/events", "/api/film-night/x/invitations", "/_astro/app.js", "/index.html", "/sw.js", "/login", "/film-night/" + id, "/poster/4", "/poster/0", "/vote/1", "/vote?id=" + id, "/api/poster?path=/x.jpg"]) {
			const r = await req(path, { headers });
			if (path.startsWith("/vote?")) continue; // the vote route takes no id: the query is ignored
			assert.equal(r.status, 404, path);
		}
		for (const method of ["PUT", "DELETE", "PATCH"]) assert.equal((await req("/vote", { method, headers })).status, 404, method);
		const withId = await (await req(`/vote?id=fn_other&number=2`, { headers })).json();
		assert.deepEqual(withId.ballot.ticks, [], "an id or number in the query selects nothing");
	} finally {
		app.close();
	}
});

test("a guest token reaches only its own ballot; replaced, unknown, malformed and dead tokens answer alike", async () => {
	const { app } = tempApp();
	try {
		const id = plan(app);
		const other = plan(app, { state: "voting" });
		const [a, b] = replaceInvitations(app, id);
		const [c] = replaceInvitations(app, other);
		const req = guests(app);
		const write = (token: string, body: unknown) => req("/vote", { method: "POST", body: JSON.stringify(body), headers: { "x-reelix-vote": token, origin: "http://nas:7879", "content-type": "application/json" } });
		assert.equal((await write(a!.token, { name: "Mia", ticks: [1, 2], favourite: 2 })).status, 200);
		const seenA = await (await req("/vote?lang=fr", { headers: { "x-reelix-vote": a!.token } })).json();
		assert.deepEqual([seenA.ballot.name, seenA.ballot.ticks, seenA.ballot.favourite], ["Mia", [1, 2], 2]);
		assert.equal(seenA.films[0].title, "Paddle Bear fr");
		const text = JSON.stringify(seenA);
		for (const hidden of ["movie:1", "secret reason", id, "Friday", "token"]) assert.ok(!text.includes(hidden), hidden);
		const seenB = await (await req("/vote", { headers: { "x-reelix-vote": b!.token } })).json();
		assert.deepEqual(seenB.ballot, { name: null, ticks: [], favourite: null, cast_at: null }, "B sees only its own");
		const seenC = await (await req("/vote", { headers: { "x-reelix-vote": c!.token } })).json();
		assert.deepEqual(seenC.ballot.ticks, [], "another plan's invitation is apart");
		// The body cannot name another ballot.
		assert.equal((await write(b!.token, { ticks: [3], number: 1, plan: other, token: a!.token })).status, 200);
		assert.deepEqual(filmNightView(app, id).ballots.map((x) => x.ticks), [[], [1, 2], [3], []]);

		// Every dead or unknown token: the same 404 and the same body.
		const [a2] = replaceInvitations(app, id);
		const cancelled = plan(app);
		const [d] = replaceInvitations(app, cancelled);
		app.db.prepare("UPDATE film_nights SET state = 'cancelled' WHERE id = ?").run(cancelled);
		const answers = new Set<string>();
		for (const token of [a!.token, "A".repeat(22), "short", "", d!.token]) {
			const r = await req("/vote", { headers: token ? { "x-reelix-vote": token } : {} });
			assert.equal(r.status, 404, token);
			answers.add(await r.text());
			assert.equal((await req("/poster/1", { headers: { "x-reelix-vote": token } })).status, 404);
			assert.equal((await write(token, { ticks: [1] })).status, 404);
		}
		assert.equal(answers.size, 1);
		assert.equal((await req("/vote", { headers: { "x-reelix-vote": a2!.token } })).status, 200, "the new one works");
		// The ballot belongs to the invitation, not to the token: the new token shows the same ballot.
		assert.equal((await (await req("/vote", { headers: { "x-reelix-vote": a2!.token } })).json()).ballot.name, "Mia");
	} finally {
		app.close();
	}
});

test("writes need the listener's own Origin; forwarded headers change nothing; a body is at most 1 KB", async () => {
	const { app } = tempApp();
	try {
		app.setConfig("web.allowed_origins", ["http://allowed.example"]);
		const id = plan(app);
		const [a] = replaceInvitations(app, id);
		const req = guests(app);
		const post = (headers: Record<string, string>, body = JSON.stringify({ ticks: [1] })) => req("/vote", { method: "POST", body, headers: { "x-reelix-vote": a!.token, "content-type": "application/json", ...headers } });
		assert.equal((await post({})).status, 403, "no Origin");
		assert.equal((await post({ origin: "http://evil.example" })).status, 403);
		assert.equal((await post({ origin: "http://allowed.example" })).status, 403, "the web app's allowed origins do not count");
		assert.equal((await post({ origin: "http://nas:7878" })).status, 403, "the web app's own address is another origin");
		assert.equal((await post({ origin: "http://evil.example", "x-forwarded-host": "evil.example", forwarded: "host=evil.example", "x-forwarded-for": "127.0.0.1", "x-forwarded-proto": "https" })).status, 403);
		assert.equal((await post({ origin: "null" })).status, 403);
		assert.equal((await post({ origin: "http://nas:7879", cookie: "reelix_session=whatever" })).status, 200);
		assert.equal((await post({ origin: "https://nas:7879" })).status, 403, "scheme is part of the origin");
		app.setConfig("web.guest_url", "https://vote.example.com");
		assert.equal((await post({ origin: "https://vote.example.com" })).status, 200, "the guest address the owner set");
		assert.equal((await post({ origin: "http://nas:7879" }, JSON.stringify({ ticks: [1], name: "x".repeat(1100) }))).status, 413);
		assert.equal((await post({ origin: "http://nas:7879" }, "not json")).status, 400);
		assert.equal((await post({ origin: "http://nas:7879" }, JSON.stringify({ ticks: [7] }))).status, 400);
		assert.equal((await post({ origin: "http://nas:7879" }, JSON.stringify({ ticks: [1], name: "<script>" }))).status, 400);
		app.db.prepare("UPDATE film_nights SET state = 'decided', order_json = '[1,2,3]', current = 1 WHERE id = ?").run(id);
		assert.equal((await post({ origin: "http://nas:7879" })).status, 409, "decided: the result is shown, no vote is taken");
		const view = await (await req("/vote", { headers: { "x-reelix-vote": a!.token } })).json();
		assert.equal(view.result.winner, 1);
	} finally {
		app.close();
	}
});

test("rotating invitations during a streamed vote revokes the writer", async () => {
	const { app } = tempApp();
	try {
		const id = plan(app);
		const [old] = replaceInvitations(app, id);
		let started!: () => void;
		let finish!: () => void;
		const reading = new Promise<void>((resolve) => { started = resolve; });
		const resume = new Promise<void>((resolve) => { finish = resolve; });
		const body = new ReadableStream({ async pull(controller) {
			started();
			await resume;
			controller.enqueue(new TextEncoder().encode('{"name":"Old token","ticks":[2]}'));
			controller.close();
		} }, { highWaterMark: 0 });
		const request = new Request("http://nas:7879/vote", { method: "POST", headers: { host: "nas:7879", origin: "http://nas:7879", "x-reelix-vote": old!.token }, body, ...{ duplex: "half" } });
		const pending = guestApp(app).fetch(request);
		await reading;
		const [current] = replaceInvitations(app, id);
		finish();
		assert.equal((await pending).status, 404);
		const response = await guests(app)("/vote", { headers: { "x-reelix-vote": current!.token } });
		assert.deepEqual((await response.json()).ballot, { name: null, ticks: [], favourite: null, cast_at: null });
	} finally {
		app.close();
	}
});

test("the limits: 30 a minute per invitation, 600 an hour per plan, 20 wrong tokens a minute for the listener", async (t) => {
	const { app } = tempApp();
	try {
		let now = Date.now();
		t.mock.method(Date, "now", () => now);
		const id = plan(app);
		const [a, b] = replaceInvitations(app, id);
		const req = guests(app);
		const get = (token: string, ip = "10.0.0.1") => req("/vote", { headers: { "x-reelix-vote": token, "x-forwarded-for": ip } });
		for (let i = 0; i < 30; i++) assert.equal((await get(a!.token, `10.0.0.${i}`)).status, 200);
		assert.equal((await get(a!.token, "10.9.9.9")).status, 429, "a forged address does not reset the count");
		assert.equal((await get(b!.token)).status, 200, "another invitation has its own count");
		for (let i = 0; i < 20; i++) assert.equal((await get("Z".repeat(22))).status, 404);
		assert.equal((await get("Y".repeat(22), "10.1.1.1")).status, 429, "unknown tokens wait");
		assert.equal((await get(b!.token)).status, 200, "a working invitation still works");
		// The plan's own limit: 600 an hour across its invitations.
		const second = guests(app);
		const tokens = replaceInvitations(app, id);
		for (let minute = 0; minute < 20; minute++) {
			for (const { token } of tokens) {
				for (let n = 0; n < 10; n++) assert.equal((await second("/vote", { headers: { "x-reelix-vote": token } })).status, 200);
			}
			now += 60_000;
		}
		assert.equal((await second("/vote", { headers: { "x-reelix-vote": tokens[0]!.token } })).status, 429);
		now += HOUR;
		assert.equal((await second("/vote", { headers: { "x-reelix-vote": tokens[0]!.token } })).status, 200);
	} finally {
		app.close();
	}
});

test("the port is closed with no live plan; the owner's cookie is useless there and a token useless on the web app", async () => {
	const { app } = tempApp();
	app.setConfig("web.host", "127.0.0.1");
	const reserved = createServer().listen(0, "127.0.0.1");
	await once(reserved, "listening");
	const address = reserved.address();
	assert.ok(address && typeof address !== "string");
	reserved.close();
	await once(reserved, "close");
	app.setConfig("web.guest_port", address.port);
	const listener = new GuestListener(app);
	try {
		await listener.sync();
		assert.equal(listener.listening, undefined, "no plan: closed");
		const draft = plan(app, { state: "draft" });
		await listener.sync();
		assert.equal(listener.listening, undefined, "a draft is not live");
		app.db.prepare("UPDATE film_nights SET state = 'voting' WHERE id = ?").run(draft);
		app.emit({ type: "film_night", id: draft, state: "voting" });
		await listener.sync();
		const port = listener.listening!;
		assert.ok(port > 0);
		const [inv, other] = replaceInvitations(app, draft);
		const guestUrl = `http://127.0.0.1:${port}`;
		assert.equal((await doctor(app, { quick: true })).find((c) => c.name === "film night")?.state, "passed");
		assert.equal((await fetch(`${guestUrl}/`, { headers: { "x-reelix-vote": inv!.token } })).status, 200);
		app.db.prepare("UPDATE film_night_candidates SET facts_json = json_set(facts_json, '$.poster_path', '/vote-test.jpg') WHERE plan = ? AND position = 1").run(draft);
		const poster = touch(join(app.paths.cache, "posters", "w342_vote-test.jpg"));
		const image = await fetch(`${guestUrl}/poster/1`, { headers: { "x-reelix-vote": inv!.token } });
		assert.equal(image.status, 200);
		assert.equal(image.headers.get("content-type"), "image/jpeg");
		assert.deepEqual(Buffer.from(await image.arrayBuffer()), readFileSync(poster));
		assert.equal((await fetch(`${guestUrl}/poster/1?token=${inv!.token}`)).status, 404);
		const r = await fetch(`http://127.0.0.1:${port}/vote`, { headers: { "x-reelix-vote": inv!.token } });
		assert.equal(r.status, 200);

		// The web app: its sign-in is needed, a token counts for nothing, and the guest page is not there.
		const api = webApp({ app, host: { listThreads: () => [] } as any, jobs: {} as any });
		const web = (path: string, init: RequestInit = {}) => api.request(`http://nas:7878${path}`, { ...init, headers: { host: "nas:7878", "content-type": "application/json", ...(init.headers as any) } });
		assert.equal((await web("/api/op/film_night.show", { method: "POST", body: JSON.stringify({ id: draft }), headers: { "x-reelix-vote": inv!.token } })).status, 401);
		assert.equal((await web(`/api/film-night/${draft}/invitations`, { method: "POST", headers: { "x-reelix-vote": inv!.token } })).status, 401);
		assert.equal((await web("/vote", { headers: { "x-reelix-vote": inv!.token } })).headers.get("content-type")?.includes("json"), false, "the web app has no vote route");
		const setup = await web("/api/setup-password", { method: "POST", body: JSON.stringify({ password: "correct horse" }) });
		const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
		const both = { cookie, "x-reelix-vote": inv!.token };
		for (const path of ["/api/session", "/api/setup-password", "/api/login", "/api/threads", "/api/op/film_night.show", "/api/events", "/api/themes", `/api/film-night/${draft}/invitations`, "/mcp", "/assets/main.js", "/page.js", "/film-night-guest/locales/en.json", "/poster/4", "/vote/other"])
			for (const method of ["GET", "POST", "OPTIONS"]) assert.equal((await fetch(`${guestUrl}${path}`, { method, headers: both })).status, 404, `${method} ${path}`);
		assert.equal((await fetch(`${guestUrl}/vote`, { method: "POST", body: '{"ticks":[2]}', headers: { ...both, origin: guestUrl } })).status, 200);
		const ballot = await fetch(`${guestUrl}/vote`, { headers: { "x-reelix-vote": other!.token } }).then((r) => r.json());
		assert.deepEqual(ballot.ballot.ticks, []);
		// The owner's cookie on the guest port: no ballot without a token.
		assert.equal((await fetch(`http://127.0.0.1:${port}/vote`, { headers: { cookie } })).status, 404);
		assert.equal((await fetch(`http://127.0.0.1:${port}/api/threads`, { headers: { cookie } })).status, 404);
		// Copying invitations: signed in only; new tokens, the old ones dead; the address is the guest port of the owner's host.
		const copiedResponse = await web(`/api/film-night/${draft}/invitations`, { method: "POST", headers: { cookie, origin: "http://nas:7878" } });
		assert.equal(copiedResponse.headers.get("cache-control"), "no-store");
		const copied = await copiedResponse.json();
		assert.equal(copied.invitations.length, 3);
		assert.match(copied.invitations[0].url, new RegExp(`^http://nas:${port}/#[A-Za-z0-9_-]{22}$`));
		assert.equal(guestInvite(app, inv!.token), undefined);
		assert.equal((await web(`/api/film-night/${draft}/invitations`, { method: "POST", headers: { cookie, origin: "http://evil.example" } })).status, 403);
		app.setConfig("web.guest_url", "https://vote.example.com/");
		const viaUrl = await (await web(`/api/film-night/${draft}/invitations`, { method: "POST", headers: { cookie } })).json();
		assert.match(viaUrl.invitations[0].url, /^https:\/\/vote\.example\.com\/#/);
		// No token ever reaches the ledger.
		assert.ok(!JSON.stringify(app.db.prepare("SELECT * FROM actions").all()).includes(viaUrl.invitations[0].url.split("#")[1]));

		app.db.prepare("UPDATE film_nights SET state = 'cancelled' WHERE id = ?").run(draft);
		app.emit({ type: "film_night", id: draft, state: "cancelled" });
		await listener.sync();
		assert.equal(listener.listening, undefined);
		await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "the port is closed");
		assert.equal((await doctor(app, { quick: true })).some((c) => c.name === "film night"), false);
	} finally {
		await listener.close();
		app.close();
	}
});

test("the guest page's strings exist in four languages with the same placeholders", () => {
	const dir = join(import.meta.dirname, "../src/film-night-guest/locales");
	const load = (l: string) => JSON.parse(readFileSync(join(dir, `${l}.json`), "utf8")) as Record<string, string>;
	const en = load("en");
	const vars = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort().join(",");
	assert.deepEqual(readdirSync(dir).sort(), ["en.json", "fr.json", "ru.json", "zh.json"]);
	for (const l of ["zh", "fr", "ru"]) {
		const other = load(l);
		assert.deepEqual(Object.keys(other).sort(), Object.keys(en).sort(), l);
		for (const k of Object.keys(en)) {
			assert.ok(other[k]!.trim(), `${l}.${k}`);
			assert.equal(vars(other[k]!), vars(en[k]!), `${l}.${k}`);
		}
	}
});

// ------------------------------------------------------------------ the tick (§6.2)

/** Jobs as the tick sees them: queued runs recorded here, their end written by the test. */
function stubJobs(app: Reelix) {
	const queued: { id: string; payload: any }[] = [];
	return {
		queued,
		enqueue(kind: string, payload: Record<string, unknown>) {
			const id = `job_${queued.length + 1}_${Math.random().toString(36).slice(2, 6)}`;
			app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, created_at) VALUES (?, ?, ?, 'queued', ?)").run(id, kind, JSON.stringify(payload), nowIso());
			queued.push({ id, payload });
			return id;
		},
	};
}
const host = (reached = false) => ({ spendToday: () => ({ reached }) });
const noticesOf = (app: Reelix, id: string) => listInbox(app, { status: "all" }).filter((i) => i.payload?.filmNight === id);
const endRun = (app: Reelix, id: string, summary: string) => app.db.prepare("UPDATE job_runs SET state = 'succeeded', summary = ?, finished_at = ? WHERE id = ?").run(summary, nowIso(), id);

test("tick: voting closes at the deadline, one attempt and one agent job per film, a job that ends without a download falls back", async () => {
	const { app } = tempApp();
	try {
		const id = plan(app, { closesIn: -60_000 });
		const jobs = stubJobs(app);
		await filmNightTick(app, jobs, host());
		const v = filmNightView(app, id);
		assert.equal(v.plan.state, "decided");
		assert.equal(v.plan.nobody_voted, true);
		assert.deepEqual(noticesOf(app, id).map((n) => n.title), ["Film night: Paddle Bear won"]);
		assert.equal(jobs.queued.length, 1);
		assert.equal(jobs.queued[0]!.payload.title_id, "movie:1");
		assert.match(jobs.queued[0]!.payload.prompt, /film_night_fetch plan=fn_\w+ handle=<its handle>\. Never use download_add/);
		assert.deepEqual(v.attempts.map((a) => [a.position, a.state, a.job_run_id]), [[1, "choosing", jobs.queued[0]!.id]]);
		await filmNightTick(app, jobs, host());
		assert.equal(jobs.queued.length, 1, "one job per attempt, however often the tick runs");
		endRun(app, jobs.queued[0]!.id, "No acceptable release: only CAM copies.");
		await filmNightTick(app, jobs, host());
		const after = filmNightView(app, id);
		assert.deepEqual(after.attempts.map((a) => [a.position, a.state, a.why]), [[1, "gave_up", "No acceptable release: only CAM copies."], [2, "choosing", null]]);
		assert.equal(after.plan.current, 2);
		assert.match(noticesOf(app, id).find((n) => n.title === "Film night: Hotel Budapesto instead")!.body, /Paddle Bear cannot be ready in time \(No acceptable release/);
		// A film tried is never tried again: with every film given up, nothing is left.
		endRun(app, jobs.queued[1]!.id, "none");
		await filmNightTick(app, jobs, host());
		app.db.prepare("INSERT INTO threads (id, name, kind, job_run_id, created_at, updated_at) VALUES ('t_last', 'Last film', 'job', ?, ?, ?)").run(jobs.queued[2]!.id, nowIso(), nowIso());
		endRun(app, jobs.queued[2]!.id, "none");
		await filmNightTick(app, jobs, host());
		const end = filmNightView(app, id);
		assert.equal(end.plan.current, null);
		assert.equal(end.plan.state, "decided");
		const nothing = noticesOf(app, id).find((n) => n.title === "Film night: nothing will be ready")!;
		assert.equal(nothing.payload.urgent, true);
		assert.equal(nothing.job_run_id, jobs.queued[2]!.id, "Continue in chat opens the last job's conversation");
		await filmNightTick(app, jobs, host());
		assert.equal(jobs.queued.length, 3);
		assert.equal(noticesOf(app, id).length, 4, "decided, two fallbacks, nothing: each once");
	} finally {
		app.close();
	}
});

test("tick: a restart between giving a film up and moving on does not strand the plan", async () => {
	const { app } = tempApp();
	try {
		// The attempt was given up and Reelix stopped before the plan moved to the next film.
		const id = plan(app, { state: "decided", order: [1, 2, 3] });
		app.db.prepare("INSERT INTO film_night_attempts (plan, position, title_id, state, why, created_at, ended_at) VALUES (?, 1, 'movie:1', 'gave_up', 'stalled', ?, ?)").run(id, nowIso(), nowIso());
		const jobs = stubJobs(app);
		await filmNightTick(app, jobs, host());
		const v = filmNightView(app, id);
		assert.equal(v.plan.current, 2);
		assert.deepEqual(v.attempts.map((a) => [a.position, a.state]), [[1, "gave_up"], [2, "choosing"]]);
		assert.match(noticesOf(app, id).find((n) => n.title === "Film night: Hotel Budapesto instead")!.body, /Paddle Bear cannot be ready in time \(stalled\)/);
		await filmNightTick(app, jobs, host());
		assert.equal(noticesOf(app, id).length, 1, "said once");
		assert.equal(jobs.queued.length, 1);
	} finally {
		app.close();
	}
});

test("tick: when the three voted films fail, the reserves follow in their order", async () => {
	const { app, library } = tempApp();
	try {
		const id = plan(app, { state: "decided", order: [2, 1, 3] });
		for (const [position, name] of [[4, "Reserve One"], [5, "Reserve Two"]] as const) {
			insertTitle(app, { id: `movie:${position}`, kind: "movie", tmdb_id: position, name, year: 2019, runtime_min: 100 });
			app.db.prepare("INSERT INTO film_night_candidates (plan, position, title_id, reason, owned, available) VALUES (?, ?, ?, 'a reserve', ?, ?)").run(id, position, `movie:${position}`, position === 5 ? 1 : 0, position === 5 ? "owned" : "yes");
		}
		app.db.prepare("INSERT INTO files (title_id, dest, kind, created_at) VALUES ('movie:5', ?, 'video', ?)").run(touch(join(library, "Movies/Reserve Two (2019)/Reserve Two (2019).mkv")), nowIso());
		const jobs = stubJobs(app);
		for (let n = 0; n < 4; n++) {
			await filmNightTick(app, jobs, host());
			assert.equal(jobs.queued.length, n + 1);
			endRun(app, jobs.queued[n]!.id, "none");
		}
		assert.deepEqual(jobs.queued.map((q) => q.payload.title_id), ["movie:2", "movie:1", "movie:3", "movie:4"], "the count's order, then the first reserve");
		await filmNightTick(app, jobs, host());
		const v = filmNightView(app, id);
		assert.deepEqual(v.attempts.map((a) => [a.position, a.state]), [[2, "gave_up"], [1, "gave_up"], [3, "gave_up"], [4, "gave_up"], [5, "filed"]]);
		assert.deepEqual([v.plan.state, v.plan.current], ["ready", 5]);
		assert.equal(jobs.queued.length, 4, "the reserve in the library needs no job");
		assert.ok(!noticesOf(app, id).some((n) => n.title === "Film night: nothing will be ready"));
		assert.ok(noticesOf(app, id).some((n) => n.title === "Film night: Reserve Two is ready"));
	} finally {
		app.close();
	}
});

test("tick: a stalled download is given up and kept; a filed one makes the plan ready, with one notice and one later for the subtitle", async () => {
	const { app, library } = tempApp();
	try {
		const id = plan(app, { state: "decided", order: [1, 2, 3] });
		const jobs = stubJobs(app);
		await filmNightTick(app, jobs, host());
		app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, added_at) VALUES ('aaaa', 'movie:1', 'Paddle.Bear', 'stalled', ?)").run(nowIso());
		app.db.prepare("UPDATE film_night_attempts SET state = 'downloading', hash = 'aaaa' WHERE plan = ? AND position = 1").run(id);
		await filmNightTick(app, jobs, host());
		let v = filmNightView(app, id);
		assert.deepEqual(v.attempts.map((a) => [a.position, a.state]), [[1, "gave_up"], [2, "choosing"]]);
		assert.match(v.attempts[0]!.why!, /stalled/);
		assert.match(noticesOf(app, id).at(-1)!.body, /left as it is/);
		assert.equal((app.db.prepare("SELECT state FROM downloads WHERE hash = 'aaaa'").get() as { state: string }).state, "stalled", "the download is left as it is");

		const video = touch(join(library, "Movies/Hotel Budapesto (2019)/Hotel Budapesto (2019).mkv"));
		app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, added_at, filed_at) VALUES ('bbbb', 'movie:2', 'Hotel', 'filed', ?, ?)").run(nowIso(), nowIso());
		app.db.prepare("INSERT INTO files (title_id, download_hash, dest, kind, created_at) VALUES ('movie:2', 'bbbb', ?, 'video', ?)").run(video, nowIso());
		app.db.prepare("UPDATE film_night_attempts SET state = 'downloading', hash = 'bbbb' WHERE plan = ? AND position = 2").run(id);
		await filmNightTick(app, jobs, host());
		v = filmNightView(app, id);
		assert.equal(v.plan.state, "ready");
		const ready = noticesOf(app, id).find((n) => n.title === "Film night: Hotel Budapesto is ready")!;
		assert.match(ready.body, /No subtitle in your language yet/);
		await filmNightTick(app, jobs, host());
		app.db.prepare("INSERT INTO subtitles (title_id, video_path, path, language, created_at) VALUES ('movie:2', ?, ?, 'en', ?)").run(video, `${video}.en.srt`, nowIso());
		await filmNightTick(app, jobs, host());
		await filmNightTick(app, jobs, host());
		assert.equal(noticesOf(app, id).filter((n) => /ready|subtitle/.test(n.title)).length, 2, "ready once, the subtitle once");
		// Six hours after the evening began: over, and its invitations with it.
		app.db.prepare("UPDATE film_nights SET starts_at = ? WHERE id = ?").run(new Date(Date.now() - 7 * HOUR).toISOString(), id);
		await filmNightTick(app, jobs, host());
		assert.equal(filmNightView(app, id).plan.state, "done");
	} finally {
		app.close();
	}
});

test("tick: a download too slow to finish an hour before the evening is given up", async () => {
	const w = tempApp();
	const qb = await startFakeQb({ downloadsDir: w.downloads, password: "pw" });
	w.app.setConfig("plugins.qbittorrent", { url: qb.url });
	w.app.setSecret("plugins.qbittorrent.password", "pw");
	w.app.setConfig("path_maps.downloaders.qbittorrent", [{ theirs: qb.theirsRoot, ours: w.downloads }]);
	const t = await startPlugins([join(import.meta.dirname, "../../../plugins/qbittorrent")], { app: w.app });
	try {
		const { app } = w;
		const id = plan(app, { state: "decided", order: [1, 2, 3], startsIn: 5 * HOUR });
		const jobs = stubJobs(app);
		await filmNightTick(app, jobs, host());
		const hash = qb.addOutside(makeTorrent("Paddle.Bear.2019", [{ path: ["Paddle.Bear.2019.mkv"], length: 1000 }]));
		const added = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
		app.db.prepare("INSERT INTO downloads (hash, title_id, name, state, added_at, downloader) VALUES (?, 'movie:1', 'Paddle.Bear', 'downloading', ?, 'qbittorrent')").run(hash, added(10));
		app.db.prepare("UPDATE film_night_attempts SET state = 'downloading', hash = ? WHERE plan = ? AND position = 1").run(hash, id);
		qb.torrents.get(hash)!.eta = 5 * 3600;
		await filmNightTick(app, jobs, host());
		assert.equal(filmNightView(app, id).attempts[0]!.state, "downloading", "the estimate is read only after 20 minutes");
		app.db.prepare("UPDATE downloads SET added_at = ? WHERE hash = ?").run(added(25), hash);
		qb.torrents.get(hash)!.eta = 30 * 60;
		await filmNightTick(app, jobs, host());
		assert.equal(filmNightView(app, id).attempts[0]!.state, "downloading", "it will finish in time");
		qb.torrents.get(hash)!.eta = 5 * 3600;
		await filmNightTick(app, jobs, host());
		const v = filmNightView(app, id);
		assert.deepEqual([v.attempts[0]!.state, v.attempts[0]!.why], ["gave_up", "too slow to finish an hour before the evening"]);
		assert.equal(v.plan.current, 2);
	} finally {
		await t.close();
		w.app.close();
		await qb.close();
	}
});

test("tick: past the point of no return only a film in the library can be ready; the daily limit is named, not gone around", async () => {
	const { app, library } = tempApp();
	try {
		// Two hours before: film 1 is downloading, film 3 is owned.
		const id = plan(app, { state: "decided", order: [1, 2, 3], startsIn: 90 * 60_000 });
		const video = touch(join(library, "Movies/Signals (2019)/Signals (2019).mkv"));
		app.db.prepare("INSERT INTO files (title_id, dest, kind, created_at) VALUES ('movie:3', ?, 'video', ?)").run(video, nowIso());
		app.db.prepare("INSERT INTO film_night_attempts (plan, position, title_id, state, job_run_id, created_at) VALUES (?, 1, 'movie:1', 'choosing', 'job_late', ?)").run(id, nowIso());
		app.db.prepare("INSERT INTO job_runs (id, kind, payload_json, state, created_at) VALUES ('job_late', 'agent', '{}', 'queued', ?)").run(nowIso());
		const jobs = stubJobs(app);
		await filmNightTick(app, jobs, host(true));
		await filmNightTick(app, jobs, host(true));
		const v = filmNightView(app, id);
		assert.deepEqual(v.attempts.map((a) => [a.position, a.state]), [[1, "gave_up"], [3, "filed"]], "film 2 would need downloading: skipped for the owned film 3");
		assert.match(v.attempts[0]!.why!, /out of time: the daily limit/);
		assert.equal(v.plan.state, "ready");
		assert.equal(jobs.queued.length, 0);
		assert.equal((app.db.prepare("SELECT state FROM job_runs WHERE id = 'job_late'").get() as { state: string }).state, "interrupted", "the held job will not start later");
		const cap = noticesOf(app, id).find((n) => n.title === "Film night: stopped by the daily limit")!;
		assert.equal(cap.payload.urgent, true);
		assert.match(cap.body, /not gone around/);

		// With nothing in the library, nothing is left: said plainly.
		const late = plan(app, { state: "decided", order: [1, 2, 3], startsIn: 90 * 60_000 });
		app.db.prepare("DELETE FROM files").run();
		await filmNightTick(app, jobs, host());
		const lv = filmNightView(app, late);
		assert.deepEqual(lv.attempts.map((a) => [a.position, a.state, a.why]), [[1, "gave_up", "out of time"]]);
		assert.equal(lv.plan.current, null);
		assert.ok(noticesOf(app, late).some((n) => n.title === "Film night: nothing will be ready" && n.payload.urgent && n.payload.filmNightContinue && n.job_run_id === null));
	} finally {
		app.close();
	}
});
