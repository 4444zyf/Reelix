import { outsideLine } from "@reelix/plugin";
import { type DueOutcome, FOLLOWS_TO_AGENT, type Follow, type Reelix, adoptApply, approvedReviewAnswer, errorMessage, followTick, getRegisterScan, getScan, getTitle, nowIso, refreshFollow, registerApply, tr } from "@reelix/core";
import type { AgentHost } from "./agent/host.ts";
import type { JobRunner } from "./jobs.ts";

/** Follows (§5.7) and the answers to adoption and folder registration reviews (§5.4). Waking is code; deciding is the agent. */
export function startFollows({ app, host, jobs }: { app: Reelix; host: AgentHost; jobs: JobRunner }): void {
	jobs.schedule("follows", "follow_tick", "every 10m");
	jobs.schedule("follows-refresh", "follow_refresh", "daily 05:00");
	jobs.register("follow_refresh", async () => {
		let added = 0;
		const failures: { follow: string; error: string }[] = [];
		for (const f of app.db.prepare("SELECT * FROM follows WHERE active = 1").all() as Follow[]) {
			try {
				added += await refreshFollow(app, f);
			} catch (e) {
				const error = errorMessage(e);
				failures.push({ follow: f.id, error });
				console.warn(`follow_refresh failed for ${f.id}: ${app.redact(error)}`);
			}
		}
		const failureText = failures.length ? ` ${failures.length} failed: ${failures.map((x) => `${x.follow} (${x.error})`).join("; ")}.` : "";
		return { state: "succeeded", summary: `Episode lists refreshed; ${added} new episodes.${failureText}` };
	});
	// Due episodes the code could not take go to the agent, from the schedule and from "Check now" alike.
	app.events.on("event", (e: { type: string; outcomes?: DueOutcome[] }) => {
		if (e.type !== FOLLOWS_TO_AGENT) return;
		for (const o of e.outcomes ?? []) {
			// The follow may have been removed or paused while its search ran.
			const f = app.db.prepare("SELECT * FROM follows WHERE id = ? AND active = 1").get(o.follow) as Follow | undefined;
			if (!f) continue;
			const t = getTitle(app, f.title_id);
			jobs.enqueue(
				"agent",
				{
					// The job's conversation is about this title, so what it lists is scoped to it (#21).
					title_id: f.title_id,
					title: tr(app, "jobTitles.follow", { name: t?.name ?? f.title_id, episode: `S${o.season}E${o.episode}` }),
					prompt: `A followed show has a new episode to choose: ${outsideLine(t?.name ?? "")} (${f.title_id}) S${o.season}E${o.episode}.\nThe owner's standing instruction: "${f.instruction}"\nCandidates found by code (handles): ${o.candidates?.join(", ")}. Run release_search title_id=${f.title_id} season=${o.season} episode=${o.episode} to see them.\nChoose per the instruction and the preferences note, add it with download_add (episodes=[{season:${o.season},episode:${o.episode}}]). If the instruction asks to be told about something (e.g. a Blu-ray batch), notify. Then, if this choice is the kind that will repeat weekly, record a quick-accept pattern so code can take the next one without you: reelix follow set ${f.id} --quick-accept "group X, 1080p, WEB".`,
				},
				{ dedupe: `follow:${o.follow}:${o.season}:${o.episode}` },
			);
		}
	});
	jobs.register("follow_tick", async () => {
		const out = await followTick(app);
		const grabbed = out.filter((x) => x.result === "grabbed").length;
		return { state: "succeeded", summary: out.length ? `${out.length} due: ${grabbed} grabbed by quick-accept, ${out.filter((x) => x.result === "needs_agent").length} to the agent.` : "Nothing due." };
	});
	// Answers to the review items of adopting downloads and registering library folders: approve the confident rows, or review in chat.
	app.events.on("event", (e: any) => {
		if (e.type !== "inbox" || e.status !== "answered") return;
		const payload = e.item?.payload ?? {};
		const flow = payload.adoptScan ? { key: "adopt", scan: payload.adoptScan as string } : payload.registerScan ? { key: "register", scan: payload.registerScan as string } : undefined;
		if (!flow) return;
		// Only an explicit structured approval applies confident rows; everything else opens review in chat.
		if (approvedReviewAnswer(e.item)) {
			const confident = (rows: { n: number; confident: boolean; status: string }[]) => rows.filter((r) => r.confident && r.status === "pending").map((r) => r.n);
			if (flow.key === "adopt") void adoptApply(app, flow.scan, confident(getScan(app, flow.scan).rows)).catch((err) => console.error("adopt", errorMessage(err)));
			else {
				try {
					registerApply(app, flow.scan, confident(getRegisterScan(app, flow.scan).rows));
				} catch (err) {
					console.error("register", errorMessage(err));
				}
			}
		} else {
			const t = host.createThread(tr(app, `${flow.key}.reviewThread`, { date: nowIso().slice(0, 10) }), "chat");
			void host.send(t.id, tr(app, `${flow.key}.reviewPrompt`, { scan: flow.scan }), { from: "inbox" });
		}
	});
}
