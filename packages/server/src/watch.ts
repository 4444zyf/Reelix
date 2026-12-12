import { Type } from "typebox";
import { type ModelCall, type Reelix, type WatchAnswer, type WatchRecap, type WatchSession, addInbox, capText, clock, earlierStory, errorMessage, overCap, ownerLanguage, requireTitle, runOperation, spentToday, titleCredits, tr, watchAnswerText, watchAsk, watchNow, watchRecap, watchRecapText } from "@reelix/core";
import type { JobRunner } from "./jobs.ts";
import type { ModelRouter } from "./models.ts";

/** One call's time limit (docs/watch-along.md §7). */
const CALL_TIMEOUT_S = 60;

/**
 * Watch-along's operations (docs/watch-along.md §5). They need the model router, so the server adds them; the work
 * itself (sessions, the cut, the names, the requests, the summaries) is in core's watch.ts. Every model call is a
 * direct one with no tools, spent under the `watch` scope.
 */
export function startWatch({ app, router, jobs }: { app: Reelix; router: ModelRouter; jobs: JobRunner }): void {
	const call: ModelCall = (role, system, user, signal) => router.complete(role, system, user, { scope: "watch", signal, timeoutS: CALL_TIMEOUT_S });

	// The background limit counts the watch scope's spending too, so the summaries it starts stay inside it (§7).
	const limitReached = () => {
		const l = app.config.limits;
		const [bg, w] = [spentToday(app, "background"), spentToday(app, "watch")];
		return overCap(bg.usd + w.usd, l.background_daily_usd) || overCap(bg.tokens + w.tokens, l.background_daily_tokens);
	};

	jobs.unmetered.add("watch_summarise");
	jobs.register("watch_summarise", async (ctx) => {
		const t = requireTitle(app, String(ctx.payload.title_id));
		const before = { season: Number(ctx.payload.season), episode: Number(ctx.payload.episode) };
		let stopped = false;
		const story = await earlierStory(app, call, t, before, {
			make: Number.POSITIVE_INFINITY,
			beforeEach: () => {
				stopped = limitReached();
				return !stopped;
			},
		});
		if (stopped) addInbox(app, { kind: "notice", title: tr(app, "watch.limitTitle"), body: tr(app, "watch.limitBody", { made: story.made, left: story.missing, name: t.name, cap: capText(app) }), source: "watch", dedupeKey: `watch.limit:${t.id}` });
		return { state: "succeeded", summary: `Made ${story.made} summaries of ${t.name} before S${before.season}E${before.episode}; ${story.missing} left${stopped ? " (the daily limit is reached)" : ""}.` };
	});

	app.operations.add({
		name: "watch.now",
		summary: "What the people whose playback counts are playing on the media server now: a reference for each, the title, season and episode, the position, how old the player's report is (docs/watch-along.md)",
		effect: "read",
		input: Type.Object({}),
		tool: "watch_now",
		async run() {
			return watchNow(app);
		},
		toText: (o: { sessions: WatchSession[]; note?: string }) =>
			o.note ??
			(o.sessions
				.map((s) => `${s.ref} | ${s.name ?? "playing, but not a title Reelix has filed"}${s.season !== undefined ? ` S${s.season}E${s.episode}` : ""} | ${clock(s.position_s)}${s.paused ? " paused" : ""} | ${s.report_age_s === undefined ? "never reported" : `reported ${s.report_age_s} s ago`}${s.confirm ? " | confirm the position with the owner first" : ""}`)
				.join("\n") ||
				"Nothing is playing."),
	});

	app.operations.add({
		name: "watch.ask",
		summary: "Answer a question about what is being watched from only what was said before the position (subtitle lines that have ended, earlier episodes' summaries, the names used): give the answer to the owner as it is, add nothing",
		effect: "read",
		input: Type.Object({
			question: Type.String({ minLength: 1, description: "the owner's question, in their words" }),
			ref: Type.Optional(Type.String({ description: "a reference from watch.now" })),
			title_id: Type.Optional(Type.String({ description: "instead of a reference: the title the owner is watching" })),
			season: Type.Optional(Type.Integer({ minimum: 0 })),
			episode: Type.Optional(Type.Integer({ minimum: 0 })),
			position_s: Type.Optional(Type.Number({ minimum: 0, description: "the position the owner confirmed or gave, in seconds; needed when watch.now says to confirm, and with title_id" })),
		}),
		tool: "watch_ask",
		positional: ["question"],
		async run(ctx, i) {
			return watchAsk(app, call, i, ctx.signal);
		},
		toText: (a: WatchAnswer) => watchAnswerText(a),
	});

	app.operations.add({
		name: "watch.recap",
		summary: "The story of a show before an episode (\"previously on\"), from summaries of each earlier episode's own subtitle; without an episode, before the next one the viewer has not seen",
		effect: "read",
		input: Type.Object({
			title_id: Type.String(),
			season: Type.Optional(Type.Integer({ minimum: 1, description: "with episode: the recap stops before this episode" })),
			episode: Type.Optional(Type.Integer({ minimum: 1 })),
			user: Type.Optional(Type.String({ description: "whose next episode, when several people's playback counts" })),
		}),
		tool: "watch_recap",
		positional: ["title_id"],
		async run(ctx, i) {
			return watchRecap(app, call, i, ctx.signal);
		},
		toText: (r: WatchRecap) => watchRecapText(r),
	});

	app.operations.add({
		name: "watch.summarise",
		summary: "Make the missing episode summaries of a show before an episode, in the background, within the daily background limit (owner only)",
		effect: "admin",
		input: Type.Object({ title_id: Type.String(), season: Type.Integer({ minimum: 1 }), episode: Type.Integer({ minimum: 1 }) }),
		positional: ["title_id", "season", "episode"],
		async run(_ctx, i) {
			const t = requireTitle(app, i.title_id);
			const job = jobs.enqueue("watch_summarise", { title_id: t.id, season: i.season, episode: i.episode, title: tr(app, "watch.jobTitle", { name: t.name }) }, { dedupe: `watch_summarise:${t.id}:${i.season}:${i.episode}` });
			return { job, name: t.name, season: i.season, episode: i.episode };
		},
		toText: (o: { job: string; name: string; season: number; episode: number }) => `Making the missing summaries of ${o.name} before S${o.season}E${o.episode} in the background (job ${o.job}).`,
	});

	app.operations.add({
		name: "watch.cast",
		summary: "TMDB's full cast of a film or one episode, as it is: it may give things away (the watch panel's \"Show the full cast\")",
		effect: "read",
		input: Type.Object({ title_id: Type.String(), season: Type.Optional(Type.Integer({ minimum: 0 })), episode: Type.Optional(Type.Integer({ minimum: 0 })) }),
		async run(_ctx, i) {
			const t = requireTitle(app, i.title_id);
			return titleCredits(app, t, i.season !== undefined && i.episode !== undefined ? { season: i.season, episode: i.episode } : undefined);
		},
		toText: (o: { actor: string; character: string }[]) => o.map((c) => `${c.actor} as ${c.character}`).join("\n") || "TMDB lists no cast.",
	});
}

/**
 * `/watch`: what plays; `/watch [n] [at h:mm:ss] question`: a question about session n (the only one by default) cut at
 * the shown position, or the one given; `/watch summarise`: the missing summaries before the episode playing. Said
 * in the owner's language; a chat channel's `/watch` comes here, never to the agent (§5).
 */
export async function watchCommand(app: Reelix, by: string, rest: string): Promise<string> {
	const t = (key: string, vars?: Record<string, unknown>) => tr(app, `watch.${key}`, vars);
	try {
		const now = (await runOperation(app, "watch.now", {}, { actor: by })).output as { sessions: WatchSession[]; note?: string };
		if (now.note) return t("unavailable", { note: now.note });
		if (!now.sessions.length) return t("nothing");
		const what = (s: WatchSession) => `${s.name ?? t("notFiled")}${s.season !== undefined ? ` S${s.season}E${s.episode}` : ""} · ${clock(s.position_s)}`;
		const list = now.sessions.map((s, i) => `${i + 1}. ${what(s)}`).join("\n");
		if (!rest) return `${list}\n\n${t("usage")}`;
		const m = /^(?:(\d+)\s+)?(?:at\s+(\d{1,2}(?::\d{1,2}){1,2})\s+)?([\s\S]+)$/i.exec(rest)!;
		const n = m[1] ? Number(m[1]) : now.sessions.length === 1 ? 1 : 0;
		const s = now.sessions[n - 1];
		if (!s) return `${list}\n\n${t("several")}`;
		if (!s.title_id) return `${what(s)}\n${t("cannotAsk")}`;
		const position = m[2] ? m[2].split(":").reduce((a, x) => a * 60 + Number(x), 0) : undefined;
		const question = m[3]!.trim();
		if (/^summari[sz]e$/i.test(question)) {
			if (s.season === undefined) return t("summariseMovie");
			await runOperation(app, "watch.summarise", { title_id: s.title_id, season: s.season, episode: s.episode }, { actor: by });
			return t("summariseStarted", { name: s.name, season: s.season, episode: s.episode });
		}
		if (position === undefined && s.confirm) return s.report_age_s === undefined ? t("confirmNever", { question }) : t("confirm", { position: clock(s.position_s), minutes: Math.max(1, Math.round(s.report_age_s / 60)), question });
		const a = (await runOperation(app, "watch.ask", { ref: s.ref, question, ...(position !== undefined ? { position_s: position } : {}) }, { actor: by })).output as WatchAnswer;
		const lines = [a.text ?? t("nothingToAnswer", { why: a.no_lines ?? "" }), t("cut", { position: clock(a.cut_s) })];
		if (a.text && a.no_lines) lines.push(t("noDialogue", { why: a.no_lines }));
		if (a.people.length) lines.push(a.people.map((p) => t("as", { actor: p.actor, character: p.character })).join("\n"));
		if (a.earlier?.missing) lines.push(t("missing", { n: a.earlier.missing, tokens: a.earlier.tokens.toLocaleString(ownerLanguage(app)) }));
		return lines.join("\n");
	} catch (e) {
		return t("failed", { message: app.redact(errorMessage(e)) });
	}
}
