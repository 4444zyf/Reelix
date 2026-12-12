import { type AttemptRow, type FilmNightPlan, type Reelix, attemptAt, attemptOfJob, attemptsOf, capText, decide, dropOldDrafts, endPlan, errorMessage, family, filmName, filmNightView, filmOnDisk, getDownload, getTitle, giveUp, listDownloads, markNotified, notice, notifiedOf, nowIso, openPlans, playTarget, runOperation, tr, wantedLanguages, withPlan, AFTER_START_MS, FILM_FETCH_CUTOFF_MS } from "@reelix/core";
import type { AgentHost } from "./agent/host.ts";
import type { JobRunner } from "./jobs.ts";

/*
 * Film night's tick (docs/film-night.md §6.2): by code, every 5 minutes while a plan is not over. It closes the vote
 * at its deadline, makes one attempt per film with one agent job to choose a release, follows the download, gives
 * up and falls back, and says when the film is ready. It decides nothing that needs taste. The plan, the count and
 * the checks are core's (packages/core/src/film-night.ts).
 */

const TICK = "film_night_tick";
/** A download whose estimate ends later than this before the evening is too slow. */
const SLOW_MARGIN_MS = 3600_000;
/** The estimate is read only after this much downloading. */
const SLOW_AFTER_MS = 20 * 60_000;
const ENDED_RUNS = new Set(["succeeded", "failed", "interrupted"]);
const GIVE_UP_STATES = new Set(["stalled", "gone", "needs_agent", "removed"]);

type Jobs = Pick<JobRunner, "enqueue">;
type Host = { spendToday(): { reached: boolean } };

const at = (iso: string) => Date.parse(iso);

/** The words a film night's agent job gets: choose a release, add it with film_night_fetch, nothing else (§6.1). */
function choosePrompt(app: Reelix, p: FilmNightPlan, a: AttemptRow): string {
	const t = getTitle(app, a.title_id);
	const by = new Date(at(p.starts_at) - FILM_FETCH_CUTOFF_MS).toISOString();
	return [
		`Film night ${p.id}: the film for the evening of ${p.starts_at} is ${t?.name ?? a.title_id} (${t?.year ?? "?"}) [${a.title_id}]. It must be downloaded and filed before ${by}.`,
		`Run release_search title_id=${a.title_id}, choose one release per the owner's preferences note that can finish in time (enough seeders, a sensible size), and add it with film_night_fetch plan=${p.id} handle=<its handle>. Never use download_add for it.`,
		"If no release is acceptable, say why in one sentence and end: Reelix then moves on to the next film by itself. Do not ask the owner.",
	].join("\n");
}

/** Queue the one agent job of an attempt and write its run on the row. */
function startAttempt(app: Reelix, jobs: Jobs, p: FilmNightPlan, position: number, titleId: string): void {
	app.db.exec("BEGIN");
	try {
		const res = app.db.prepare("INSERT INTO film_night_attempts (plan, position, title_id, state, created_at) VALUES (?, ?, ?, 'choosing', ?) ON CONFLICT(plan, position) DO NOTHING RETURNING *").get(p.id, position, titleId, nowIso()) as AttemptRow | undefined;
		if (res) {
			const run = jobs.enqueue("agent", { prompt: choosePrompt(app, p, res), title: tr(app, "film_night.jobTitle", { name: getTitle(app, titleId)?.name ?? titleId }), title_id: titleId });
			app.db.prepare("UPDATE film_night_attempts SET job_run_id = ? WHERE id = ?").run(run, res.id);
		}
		app.db.exec("COMMIT");
	} catch (error) {
		app.db.exec("ROLLBACK");
		throw error;
	}
}

/** The next film with no attempt: the count's order, then the reserves in theirs; after the point of no return only one in the library (§6.2). */
function nextFilm(app: Reelix, p: FilmNightPlan, late: boolean): { position: number; title_id: string } | undefined {
	const tried = new Set(attemptsOf(app, p.id).map((a) => a.position));
	const films = filmNightView(app, p.id).candidates;
	const order = p.order ?? [];
	for (const position of [...order, ...films.map((f) => f.position).filter((n) => !order.includes(n))]) {
		const c = films.find((f) => f.position === position);
		if (!c || tried.has(position)) continue;
		if (late && !filmOnDisk(app, c.title_id)) continue;
		return { position, title_id: c.title_id };
	}
	return undefined;
}

/** The film given up: move to the next, or say plainly that nothing will be ready. */
function fallBack(app: Reelix, p: FilmNightPlan, from: AttemptRow, now: number): number | undefined {
	const late = now >= at(p.starts_at) - FILM_FETCH_CUTOFF_MS;
	const next = nextFilm(app, p, late);
	const kept = from.hash ? tr(app, "film_night.downloadKept") : "";
	if (next) {
		app.db.prepare("UPDATE film_nights SET current = ? WHERE id = ?").run(next.position, p.id);
		notice(app, p.id, `fell_back:${from.position}`, { title: tr(app, "film_night.fellBackTitle", { name: filmName(app, p.id, next.position) }), body: `${tr(app, "film_night.fellBackBody", { from: filmName(app, p.id, from.position), why: from.why ?? "", to: filmName(app, p.id, next.position) })}${kept ? `\n\n${kept}` : ""}` });
	} else {
		app.db.prepare("UPDATE film_nights SET current = NULL, why = ? WHERE id = ?").run(tr(app, "film_night.nothingWhy"), p.id);
		const thread = from.job_run_id && app.db.prepare("SELECT 1 FROM threads WHERE job_run_id = ?").get(from.job_run_id);
		notice(app, p.id, "nothing", { title: tr(app, "film_night.nothingTitle"), body: `${tr(app, "film_night.nothingBody", { name: filmName(app, p.id, from.position), why: from.why ?? "" })}${kept ? `\n\n${kept}` : ""}`, urgent: true, jobRunId: thread ? from.job_run_id ?? undefined : undefined });
	}
	app.emit({ type: "film_night", id: p.id, state: "decided" });
	return next?.position;
}

function setReady(app: Reelix, p: FilmNightPlan, a: AttemptRow): void {
	app.db.prepare("UPDATE film_night_attempts SET state = 'filed', ended_at = COALESCE(ended_at, ?) WHERE id = ?").run(nowIso(), a.id);
	app.db.prepare("UPDATE film_nights SET state = 'ready' WHERE id = ? AND state = 'decided'").run(p.id);
	app.emit({ type: "film_night", id: p.id, state: "ready" });
}

/** Whether a subtitle in the owner's first wanted language is next to the film. */
function hasSubtitle(app: Reelix, titleId: string): boolean {
	const want = wantedLanguages(app)[0];
	const rows = app.db.prepare("SELECT language FROM subtitles WHERE title_id = ?").all(titleId) as { language: string | null }[];
	return rows.some((r) => !!r.language && family(r.language as never) === want);
}

/** A decided plan's current film, one step: make the attempt, follow it, give up and fall back, or make it ready. */
async function stepDecided(app: Reelix, jobs: Jobs, host: Host, p: FilmNightPlan, now: number): Promise<void> {
	if (p.current === null) return; // nothing left; the owner was told
	const late = now >= at(p.starts_at) - FILM_FETCH_CUTOFF_MS;
	const film = filmNightView(app, p.id).candidates.find((c) => c.position === p.current);
	if (!film) return;
	let a = attemptAt(app, p.id, p.current);
	if (!a) {
		if (filmOnDisk(app, film.title_id)) {
			app.db.prepare("INSERT INTO film_night_attempts (plan, position, title_id, state, why, created_at, ended_at) VALUES (?, ?, ?, 'filed', ?, ?, ?)").run(p.id, p.current, film.title_id, tr(app, "film_night.whyOwned"), nowIso(), nowIso());
			setReady(app, p, attemptAt(app, p.id, p.current)!);
			return;
		}
		if (late) {
			app.db.prepare("INSERT INTO film_night_attempts (plan, position, title_id, state, why, created_at, ended_at) VALUES (?, ?, ?, 'gave_up', ?, ?, ?)").run(p.id, p.current, film.title_id, tr(app, "film_night.whyOutOfTime"), nowIso(), nowIso());
			const next = fallBack(app, p, attemptAt(app, p.id, p.current)!, now);
			if (next !== undefined) await stepDecided(app, jobs, host, { ...p, current: next }, now);
			return;
		}
		startAttempt(app, jobs, p, p.current, film.title_id);
		app.emit({ type: "film_night", id: p.id, state: p.state });
		return;
	}
	if (a.state === "filed") return setReady(app, p, a);
	let why: string | undefined;
	if (a.state === "choosing") {
		const run = a.job_run_id ? (app.db.prepare("SELECT state, summary FROM job_runs WHERE id = ?").get(a.job_run_id) as { state: string; summary: string | null } | undefined) : undefined;
		if (late) {
			why = tr(app, "film_night.whyOutOfTime");
			// The daily limit held the job: say so once, naming the limit; it is not gone around (§9).
			if (run?.state === "queued" && host.spendToday().reached) {
				why = tr(app, "film_night.whyCap");
				notice(app, p.id, "cap", { title: tr(app, "film_night.capTitle"), body: tr(app, "film_night.capBody", { name: film.name, limit: capText(app) }), urgent: true });
			}
		} else if (!run || ENDED_RUNS.has(run.state)) why = run?.summary?.trim().slice(0, 300) || tr(app, "film_night.whyNoDownload");
	} else if (a.state === "downloading" && a.hash) {
		const d = getDownload(app, a.hash);
		if (d?.state === "filed" && filmOnDisk(app, a.title_id)) return setReady(app, p, a);
		if (!d || GIVE_UP_STATES.has(d.state)) why = tr(app, `film_night.whyDownload.${d?.state ?? "gone"}`) + (d?.note ? ` (${d.note})` : "");
		else if (late) why = tr(app, "film_night.whyOutOfTime");
		else if (now - at(d.added_at) >= SLOW_AFTER_MS) {
			const live = (await listDownloads(app, { hash: a.hash }).catch(() => []))[0]?.live;
			if (live?.etaSeconds !== undefined && now + live.etaSeconds * 1000 > at(p.starts_at) - SLOW_MARGIN_MS) why = tr(app, "film_night.whyTooSlow");
		}
	}
	// An attempt already given up is one Reelix stopped on before moving on (a restart): it moves on now.
	if (a.state !== "gave_up") {
		if (!why || !giveUp(app, a.id, why)) return;
		a = attemptAt(app, p.id, a.position)!;
	}
	const next = fallBack(app, p, a, now);
	if (next !== undefined) await stepDecided(app, jobs, host, { ...p, current: next }, now);
}

/** A ready plan: the notice once, a later one for the subtitle, and the end six hours after the evening began. */
async function stepReady(app: Reelix, p: FilmNightPlan, now: number): Promise<void> {
	const film = p.current !== null ? filmNightView(app, p.id).candidates.find((c) => c.position === p.current) : undefined;
	if (!film) return;
	const subtitle = hasSubtitle(app, film.title_id);
	const play = await playTarget(app, film.title_id).catch(() => undefined);
	const link = play?.links[0];
	if (notice(app, p.id, "ready", {
		title: tr(app, "film_night.readyTitle", { name: film.name }),
		body: [tr(app, subtitle ? "film_night.readySubtitle" : "film_night.readyNoSubtitle", { name: film.name }), link ? `${link.label}: ${link.url}` : ""].filter(Boolean).join("\n\n"),
	})) {
		if (!subtitle) markNotified(app, p.id, "ready_without_subtitle");
		return;
	}
	// One later notice when the subtitle the ready notice missed arrives before the evening.
	if (subtitle && now < at(p.starts_at) && notifiedOf(app, p.id).ready_without_subtitle) notice(app, p.id, "subtitle", { title: tr(app, "film_night.subtitleTitle", { name: film.name }), body: tr(app, "film_night.subtitleBody", { name: film.name }) });
}

/** One tick over every plan not yet over. Returns a line for the job's record. */
export async function filmNightTick(app: Reelix, jobs: Jobs, host: Host, now = Date.now()): Promise<string> {
	dropOldDrafts(app);
	const lines: string[] = [];
	for (const p0 of openPlans(app)) {
		await withPlan(p0.id, async () => {
			const p = openPlans(app).find((x) => x.id === p0.id);
			if (!p) return;
			if (p.state !== "draft" && now >= at(p.starts_at) + AFTER_START_MS) {
				for (const a of attemptsOf(app, p.id)) giveUp(app, a.id, tr(app, "film_night.whyEnded"));
				endPlan(app, p.id, "done");
				lines.push(`${p.id}: done`);
				return;
			}
			if (p.state === "voting" && now >= at(p.closes_at) && decide(app, p.id)) lines.push(`${p.id}: decided`);
			const q = openPlans(app).find((x) => x.id === p.id)!;
			if (q.state === "decided") await stepDecided(app, jobs, host, q, now);
			const r = openPlans(app).find((x) => x.id === p.id)!;
			if (r.state === "ready") await stepReady(app, r, now);
			lines.push(`${p.id}: ${openPlans(app).find((x) => x.id === p.id)?.state ?? "over"}`);
		});
	}
	return lines.join("; ") || "No film night under way.";
}

/** The tick runs every 5 minutes while a plan is not over (§6.2); voting closed from a notice's Close now. */
export function registerFilmNight(app: Reelix, jobs: JobRunner, host: Host & Pick<AgentHost, "abort">): void {
	jobs.unmetered.add(TICK);
	jobs.register(TICK, async () => ({ state: "succeeded", summary: await filmNightTick(app, jobs, host) }));
	const schedule = () => {
		if (openPlans(app).length) jobs.schedule(TICK, TICK, "every 5m");
		else jobs.unschedule(TICK);
	};
	schedule();
	app.events.on("event", (e: any) => {
		if (e.type === "film_night") schedule();
		if (e.type === "job" && e.state === "interrupted" && attemptOfJob(app, `job:${e.id}`)?.state === "gave_up") {
			const thread = app.db.prepare("SELECT id FROM threads WHERE job_run_id = ?").get(e.id);
			if (typeof thread?.id === "string") void host.abort(thread.id).catch((err) => console.warn(`film night job ${e.id}: ${errorMessage(err)}`));
		}
		if (e.type !== "inbox" || e.status !== "answered") return;
		const id = e.item?.payload?.filmNightClose;
		// Only the owner closes: on the web, or on a channel that may approve (`owner:<channel>`).
		if (typeof id !== "string" || !String(e.by ?? "").startsWith("owner:") || e.item.answer !== e.item.options?.[0]) return;
		runOperation(app, "film_night.close", { id }, { actor: String(e.by) }).catch((err) => console.warn(`film night ${id}: not closed: ${errorMessage(err)}`));
	});
}
