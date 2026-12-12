import { Type } from "typebox";
import {
	type Programme,
	type ProgrammeFacts,
	type ProgrammePick,
	type ProgrammeProse,
	type Reelix,
	ReelixError,
	addInbox,
	checkProse,
	daysBetween,
	errorMessage,
	gatherFacts,
	getProgramme,
	ownerLanguage,
	programmeCandidates,
	programmeDigest,
	programmeHeadline,
	programmeKey,
	programmeLead,
	programmePrompt,
	programmeSchedule,
	previousIssue,
	pruneProgrammes,
	readSuggestions,
	saveProgramme,
	setProgrammeInbox,
	suggestionsStale,
	watchHistory,
} from "@reelix/core";
import type { AgentHost } from "./agent/host.ts";
import type { JobRunner } from "./jobs.ts";
import { posterFile } from "./posters.ts";
import { refreshSuggestions } from "./suggestions.ts";

/*
 * The weekly programme's job and its one model call (docs/weekly-programme.md §4.3). The facts, the prompt, the
 * checks and the table are core's (packages/core/src/programme.ts). Every step is safe to repeat.
 */

type Host = Pick<AgentHost, "router" | "spendToday">;

/** "Asked": the owner's `programme.make`, which remakes an issue once; "scheduled": the job, which never remakes. */
type How = "scheduled" | "asked";

/** The candidates for the pick: the "For you" list, made again first when it is stale, by its own rule and budget. */
async function candidates(app: Reelix, host: Host, key: string): Promise<ProgrammePick[]> {
	let kept = readSuggestions(app);
	if (await suggestionsStale(app, kept).catch(() => false)) kept = await refreshSuggestions(app, host.router).catch(() => kept);
	return programmeCandidates(app, key, kept, await watchHistory(app).catch(() => undefined));
}

/** The commentary: one call, no tools, under the background caps; without a model, the first candidate and no words. */
async function commentary(app: Reelix, host: Host, facts: ProgrammeFacts, cands: ProgrammePick[]): Promise<{ prose: ProgrammeProse | null; pick?: ProgrammePick; model: string | null }> {
	const plain = { prose: null, pick: cands[0], model: null };
	// `complete` does not check the background caps: the job does.
	if (host.spendToday().reached) return plain;
	try {
		const { system, user } = programmePrompt(app, facts, cands);
		const answer = await host.router.complete("background", system, user, { scope: "background" });
		return { ...checkProse(answer.text, facts, cands), model: answer.model };
	} catch (e) {
		console.warn(`Programme: no commentary (${app.redact(errorMessage(e))})`);
		return plain;
	}
}

/** The Inbox item, once per issue, whatever became of an earlier one; the pick's poster with it. */
async function announce(app: Reelix, p: Programme): Promise<void> {
	const item = () => (app.db.prepare("SELECT id FROM inbox WHERE json_extract(payload_json, '$.programme') = ?").get(p.id) as { id: string } | undefined)?.id;
	let inboxId = item();
	if (!inboxId) {
		const lang = ownerLanguage(app);
		const poster = p.facts.pick?.poster_path ? await posterFile(app, p.facts.pick.poster_path).catch(() => undefined) : undefined;
		// Looked for again after the wait and added in the same step; the database allows one item per issue too.
		inboxId = item() ?? addInbox(app, { kind: "summary", title: programmeHeadline(p, lang), body: programmeDigest(p, lang), summary: programmeLead(p), image_path: poster, payload: { programme: p.id } }).id;
	}
	setProgrammeInbox(app, p.id, inboxId);
}

/** The making under way or last finished: issues are made one after another. */
const making = new WeakMap<Reelix, Promise<unknown>>();

/**
 * Make the issue of the week `now` falls in: the key, the facts, the candidates and the commentary, the row, the
 * Inbox item, then the oldest issues go. A quiet week is recorded and announced to no one; an issue is announced
 * once. The job passes the time its run was due, so a run that starts late makes the issue it was for.
 *
 * One at a time: the job and the owner's `programme.make` asked together make one issue with one commentary and one
 * Inbox item. Only a `make` asked when the issue already existed makes it again.
 */
export function makeProgramme(app: Reelix, host: Host, how: How, now = new Date()): Promise<{ issue?: Programme; text: string }> {
	const s = programmeSchedule(app);
	const remake = how === "asked" && !!s && !!getProgramme(app, programmeKey(s, now));
	const made = (making.get(app) ?? Promise.resolve()).then(() => make(app, host, how, remake, now));
	making.set(
		app,
		made.catch(() => undefined),
	);
	return made;
}

async function make(app: Reelix, host: Host, how: How, remake: boolean, now: Date): Promise<{ issue?: Programme; text: string }> {
	const s = programmeSchedule(app);
	if (!s) {
		if (how === "asked") throw new ReelixError("programme_off", "The weekly programme is off (Settings → Limits and schedule, schedule.programme_day).");
		return { text: "The weekly programme is off." };
	}
	const key = programmeKey(s, now);
	let issue = getProgramme(app, key);
	if (issue && remake && issue.remade) throw new ReelixError("already_remade", `Programme ${key} was already made again once; it is not made a third time.`);
	if (!issue) {
		// A run that was due long ago, and a later issue is made already: the missed one is not made after it.
		const latest = getProgramme(app);
		if (latest && latest.id > key) return { text: `Programme ${key} was missed; ${latest.id} is made already.` };
		// The owner moved the day: the next issue waits until a week after the last.
		const last = previousIssue(app, key);
		if (last && daysBetween(last.id, key) < 7) {
			const text = `The last programme was ${last.id}; the next comes at least a week after it.`;
			if (how === "asked") throw new ReelixError("too_soon", text);
			return { text };
		}
	}
	if (!issue || remake) {
		const facts = await gatherFacts(app, key, s.at);
		// Quiet is decided before the suggestions are looked at: no pick, no model call (§3.5).
		const c = facts.quiet ? { prose: null, pick: undefined, model: null } : await commentary(app, host, facts, await candidates(app, host, key));
		if (c.pick) facts.pick = c.pick;
		issue = saveProgramme(app, { id: key, language: ownerLanguage(app), facts, prose: c.prose, model: c.model, remade: !!issue });
	}
	if (!issue.facts.quiet && !issue.inbox_id) {
		await announce(app, issue);
		issue = getProgramme(app, key)!;
	}
	pruneProgrammes(app);
	return { issue, text: `Programme No. ${issue.number} (${key})${issue.facts.quiet ? ", a quiet week" : ""}: ${programmeHeadline(issue, ownerLanguage(app))}` };
}

/** The `programme` job on its weekly schedule, and `programme.make`. Returns the step that schedules it again after a settings change. */
export function registerProgramme(app: Reelix, jobs: JobRunner, host: Host): () => void {
	const schedule = () => {
		const s = programmeSchedule(app);
		if (s) jobs.schedule("programme", "programme", `weekly ${s.day} ${s.at}`);
		else jobs.unschedule("programme");
	};
	schedule();
	// The issue of the day the run was due, however late it starts; a run started by hand is for now.
	jobs.register("programme", async (ctx) => ({ state: "succeeded", summary: (await makeProgramme(app, host, "scheduled", ctx.run.due_at ? new Date(ctx.run.due_at) : new Date())).text }));
	app.operations.add({
		name: "programme.make",
		summary: "Make this week's programme now; when it exists, make it again once (same week and number, no second Inbox item or notification)",
		effect: "write",
		input: Type.Object({}),
		async run() {
			return (await makeProgramme(app, host, "asked")).issue;
		},
		toText: (p: Programme) => `Programme No. ${p.number} (${p.id}): ${programmeHeadline(p, ownerLanguage(app))}`,
	});
	return schedule;
}
