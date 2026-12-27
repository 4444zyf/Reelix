import { copyFileSync, existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Reelix, LOW_DOWNLOAD_SPACE, addInbox, cleanupEstimate, downloadFreeSpace, downloader, emptyExpiredTrash, errorMessage, forgetOldBallots, sameData, humanBytes, indexerHealth, markOutside, nowIso, reconcileExpiringTrash, shorten, standingSummaryLine, tr } from "@reelix/core";
import type { JobRunner } from "./jobs.ts";

/** Back up the database and config to /data/backups, keeping 14 days. */
export function backup(app: Reelix): string {
	const day = nowIso().slice(0, 10);
	const dir = app.paths.backups;
	const stamp = `${process.pid}.${Date.now()}`;
	const dbOut = join(dir, `reelix-${day}.db`);
	const dbTmp = join(dir, `reelix-${day}.db.tmp.${stamp}`);
	try {
		app.db.exec(`VACUUM INTO '${dbTmp.replace(/'/g, "''")}'`);
		if (!existsSync(dbTmp) || statSync(dbTmp).size === 0) throw new Error("backup file is empty or missing");
		renameSync(dbTmp, dbOut);
	} catch (e) {
		if (existsSync(dbTmp)) rmSync(dbTmp, { force: true });
		throw e;
	}
	if (existsSync(app.paths.config)) {
		const cfgOut = join(dir, `config-${day}.yaml`);
		const cfgTmp = join(dir, `config-${day}.yaml.tmp.${stamp}`);
		try {
			copyFileSync(app.paths.config, cfgTmp);
			renameSync(cfgTmp, cfgOut);
		} catch (e) {
			if (existsSync(cfgTmp)) rmSync(cfgTmp, { force: true });
			throw e;
		}
	}
	const cutoff = Date.now() - 14 * 86400_000;
	for (const n of readdirSync(dir)) {
		const m = /^(?:reelix-(\d{4}-\d{2}-\d{2})\.db|config-(\d{4}-\d{2}-\d{2})\.yaml)$/.exec(n);
		const date = m?.[1] ?? m?.[2];
		if (date && Date.parse(date) < cutoff) rmSync(join(dir, n));
	}
	return dbOut;
}

/**
 * The nightly tidy-up and morning summary (§5.9): code first; the agent only if code found
 * something; one summary to the Inbox every night, which reaches the owner's devices only when something is
 * wrong or waiting (`payload.urgent`). Returns the step that schedules it again.
 */
export function registerNightly(app: Reelix, jobs: JobRunner): () => void {
	const schedule = () => jobs.schedule("nightly", "nightly", `daily ${app.config.schedule.nightly_at}`, {}, app.config.schedule.timezone);
	schedule();
	jobs.register("nightly", async (ctx) => {
		const lines: string[] = [];
		const problems: string[] = [];
		// What the summary counts (#7): the problems by kind, not their error texts.
		const failed = { backup: false, downloader: false, space: false, indexers: 0, downloads: 0 };
		try {
			backup(app);
			lines.push(tr(app, "nightly.backedUp"));
		} catch (e) {
			failed.backup = true;
			problems.push(tr(app, "nightly.backupFailed", { error: errorMessage(e) }));
		}
		const trash = emptyExpiredTrash(app);
		reconcileExpiringTrash(app);
		if (trash.deleted) lines.push(tr(app, "nightly.trash", { count: trash.deleted, size: humanBytes(trash.bytes) }));
		// Guests' names and ballots go 30 days after their film night (docs/film-night.md §8).
		forgetOldBallots(app);

		const since = new Date(Date.now() - 86400_000).toISOString();
		const standing = standingSummaryLine(app, since);
		if (standing) lines.push(standing);
		const filed = app.db.prepare("SELECT name FROM downloads WHERE filed_at > ?").all(since) as { name: string }[];
		const added = app.db.prepare("SELECT name FROM downloads WHERE added_at > ?").all(since) as { name: string }[];
		const waiting = app.db.prepare("SELECT hash, name, state, note FROM downloads WHERE state IN ('stalled','needs_agent','gone')").all() as any[];
		const unfiled = app.db.prepare("SELECT hash, name FROM downloads WHERE state = 'complete' AND completed_at < ?").all(new Date(Date.now() - 6 * 3600_000).toISOString()) as any[];
		for (const w of waiting) problems.push(`${w.name}: ${w.state}${w.note ? ` (${w.note})` : ""}`);
		for (const u of unfiled) problems.push(tr(app, "nightly.notFiled", { name: u.name }));
		failed.downloads = waiting.length + unfiled.length;
		// The downloader is how anything gets here: a broken one is the morning's first problem.
		try {
			await downloader(app).call("defaultFolder", []);
		} catch (e) {
			failed.downloader = true;
			problems.push(tr(app, "nightly.downloaderFailing", { error: errorMessage(e) }));
		}
		const { free_bytes: free } = await downloadFreeSpace(app);
		if (free !== undefined && free < LOW_DOWNLOAD_SPACE) {
			failed.space = true;
			problems.push(tr(app, "nightly.lowSpace", { size: humanBytes(free) }));
		}
		try {
			for (const o of (await indexerHealth(app)).filter((x) => !x.ok)) {
				failed.indexers++;
				problems.push(tr(app, "nightly.indexerFailing", { name: o.name, error: o.error }));
			}
		} catch (e) {
			failed.indexers++;
			problems.push(tr(app, "nightly.indexerCheckFailed", { error: errorMessage(e) }));
		}
		const openQuestions = (app.db.prepare("SELECT COUNT(*) n FROM inbox WHERE status = 'open' AND kind != 'notice' AND kind != 'summary'").get() as { n: number }).n;

		let agentText = "";
		let agentSummary = "";
		if (problems.length) {
			try {
				const r = await ctx.agent(
					`Nightly tidy-up. Code found these problems:\n${markOutside("the nightly checks", `- ${problems.join("\n- ")}`)}\n\nLook into each with your tools. Fix what is safe and routine (re-file, re-check, retry). For anything destructive or a real decision, prepare a question with notify (options as buttons, wait=false) — do not wait. End with a short plain summary of what you did and what is waiting for the owner.`,
					tr(app, "jobTitles.nightly"),
				);
				agentText = r.text;
				// The prompt asks it to end with a short plain summary: its last paragraph.
				agentSummary = shorten(r.text.trim().split(/\n\s*\n/).pop() ?? "", 400);
			} catch (e) {
				agentText = tr(app, "nightly.agentSkipped", { error: errorMessage(e) });
			}
		}
		// The assistant's summary leads; the counted results stand in when it did not run.
		const summary =
			agentSummary ||
			[
				tr(app, failed.backup ? "nightly.summary.backupFailed" : "nightly.summary.backedUp"),
				failed.indexers ? tr(app, "nightly.summary.indexers", { count: failed.indexers }) : "",
				failed.downloader ? tr(app, "nightly.summary.downloader") : "",
				failed.downloads ? tr(app, "nightly.summary.downloads", { count: failed.downloads }) : "",
				failed.space ? tr(app, "nightly.summary.space") : "",
				openQuestions ? tr(app, "nightly.waiting", { count: openQuestions }) : "",
				problems.length ? tr(app, "nightly.summary.next") : tr(app, "nightly.summary.allWell"),
			]
				.filter(Boolean)
				.join(" ");
		const body = [
			agentText ? `${agentText}\n` : "",
			added.length ? tr(app, "nightly.added", { names: added.map((a) => a.name).join("; ") }) : "",
			filed.length ? tr(app, "nightly.filed", { names: filed.map((f) => f.name).join("; ") }) : "",
			...lines,
			problems.length ? `${tr(app, "nightly.problems")}\n- ${problems.join("\n- ")}` : tr(app, "nightly.noProblems"),
			openQuestions ? tr(app, "nightly.waiting", { count: openQuestions }) : "",
		]
			.filter(Boolean)
			.join("\n");
		const cleanup = failed.space ? cleanupEstimate(app) : undefined;
		const item = addInbox(app, { kind: "summary", title: tr(app, "nightly.title", { date: nowIso().slice(0, 10) }), body, summary,
			payload: { urgent: problems.length > 0 || openQuestions > 0, ...(cleanup?.count ? { cleanup } : {}) },
			dedupeKey: `summary:${nowIso().slice(0, 10)}` });
		const actionable = cleanup?.count ? cleanup : undefined;
		if (!sameData(item.payload.cleanup, actionable)) {
			app.db.prepare("UPDATE inbox SET payload_json = ? WHERE id = ? AND status = 'open'")
				.run(JSON.stringify({ ...item.payload, cleanup: actionable }), item.id);
			app.emit({ type: "inbox", id: item.id, status: "updated" });
		}
		return { state: "succeeded", summary: body.slice(0, 2000) };
	});
	return schedule;
}
