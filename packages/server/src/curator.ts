import { Type } from "typebox";
import { type LookResult, type Reelix, ReelixError, curatorLook, lookSchedule } from "@reelix/core";
import type { AgentHost } from "./agent/host.ts";
import type { JobRunner } from "./jobs.ts";

/*
 * The collection curator's job and its one model call (docs/collection-curator.md §4.4). The findings, the prompt,
 * the checks and the table are core's (packages/core/src/curator.ts).
 */

type Host = Pick<AgentHost, "router" | "spendToday">;

/** One look at a time, whoever started it. */
let looking: Promise<LookResult> | undefined;

/** A look when one is due (seven or more days after the last); `asked` is the owner's Look now, refused when none is. */
export async function lookAtCollection(app: Reelix, host: Host, how: "scheduled" | "asked"): Promise<LookResult> {
	if (looking) {
		if (how === "asked") throw new ReelixError("busy", "Reelix is looking at the collection now.");
		return { counted: false, shown: [], text: "A look is already running." };
	}
	const s = lookSchedule(app);
	if (!s.due) {
		const text = `The last look was on ${s.looked_at!.slice(0, 10)}; the next is due on ${s.next_look!.slice(0, 10)}.`;
		if (how === "asked") throw new ReelixError("too_soon", text);
		return { counted: false, shown: [], text };
	}
	looking = curatorLook(app, {
		// `complete` does not check the background caps: the look does, before the call.
		capReached: () => host.spendToday().reached,
		complete: (system, user) => host.router.complete("background", system, user, { scope: "background" }),
	}).finally(() => {
		looking = undefined;
	});
	return looking;
}

/** The `curator` job, daily at 04:30 after the nightly, and `collection.check`. */
export function registerCurator(app: Reelix, jobs: JobRunner, host: Host): void {
	jobs.schedule("curator", "curator", "daily 04:30");
	jobs.register("curator", async () => ({ state: "succeeded", summary: (await lookAtCollection(app, host, "scheduled")).text }));
	app.operations.add({
		name: "collection.check",
		tool: "collection_check",
		summary: "The collection curator's weekly look, now: refused when one was made in the last seven days",
		effect: "write",
		input: Type.Object({}),
		async run() {
			return lookAtCollection(app, host, "asked");
		},
		toText: (o: LookResult) => o.text,
	});
}
