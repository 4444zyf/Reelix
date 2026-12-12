import assert from "node:assert/strict";
import { test } from "node:test";
import { kvSet, lookSchedule, runOperation } from "@reelix/core";
import { tempApp } from "../../core/test/helpers.ts";
import { JobRunner } from "../src/jobs.ts";
import { lookAtCollection, registerCurator } from "../src/curator.ts";

/** A stand-in for the agent host: a model that is never needed here, and the background cap. */
function stubHost() {
	const host = {
		calls: 0,
		reached: false,
		spendToday: () => ({ usd: 0, tokens: 0, capUsd: 0, capTokens: 0, reached: host.reached }),
		router: {
			async complete() {
				host.calls++;
				return { text: '{"picks":[]}', model: "test/model", skipped: [] };
			},
		},
	};
	return host;
}

test("one look in seven days, whoever starts it: Look now, then the schedule in the same week, does nothing", async () => {
	const { app } = tempApp();
	const host = stubHost();
	try {
		const jobs = new JobRunner(app, host as any);
		registerCurator(app, jobs, host as any);
		assert.equal((app.db.prepare("SELECT schedule FROM jobs WHERE id = 'curator'").get() as { schedule: string }).schedule, "daily 04:30");

		const first = await runOperation(app, "collection.check", {}, { actor: "owner:web" });
		assert.equal((first.output as { counted: boolean }).counted, true);
		assert.equal(lookSchedule(app).due, false);
		await assert.rejects(runOperation(app, "collection.check", {}, { actor: "owner:web" }), /next is due on/, "Look now is refused within the week");
		const scheduled = await lookAtCollection(app, host as any, "scheduled");
		assert.deepEqual([scheduled.counted, scheduled.text.startsWith("The last look was on")], [false, true], "the scheduled job ends at once");

		// Seven days on, by the calendar: due again.
		const weekAgo = new Date();
		weekAgo.setDate(weekAgo.getDate() - 7);
		weekAgo.setHours(23, 59, 0, 0);
		kvSet(app.db, "curator.looked_at", weekAgo.toISOString());
		assert.equal(lookSchedule(app).due, true);
		weekAgo.setDate(weekAgo.getDate() + 1);
		kvSet(app.db, "curator.looked_at", weekAgo.toISOString());
		assert.equal(lookSchedule(app).due, false, "six days ago is not a week");
		assert.equal(host.calls, 0, "nothing to choose from: no model call");
	} finally {
		app.close();
	}
});
