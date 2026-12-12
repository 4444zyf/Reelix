import { type Call, OperationError, type Outcome, type PluginCheck, type PluginContext, SETTINGS, Type, definePlugin, isOutcome, pcmWav, wavInfo } from "@reelix/plugin";

/*
 * Listening through the transcription API that OpenAI defined and many others copied (docs/voice.md §4.2):
 * `POST {url}/audio/transcriptions`. The audio and the key go to the address the owner typed and nowhere else.
 */
const LISTEN_TIMEOUT_MS = 90_000;
/** A transcription is text: an answer larger than this is not one. */
const ANSWER_MAX_BYTES = 1024 * 1024;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Where the audio goes, or why it may not go there. */
type Route = { base: string; host: string; home: boolean } | { problem: "bad_url" | "needs_https" | "proxy_home"; host?: string };

function multipart(fields: Record<string, string>, file: { name: string; filename: string; type: string; bytes: Uint8Array }) {
	const boundary = `reelix${crypto.randomUUID().replaceAll("-", "")}`;
	const chunks: Buffer[] = [];
	for (const [name, value] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
	chunks.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\ncontent-type: ${file.type}\r\n\r\n`), Buffer.from(file.bytes), Buffer.from(`\r\n--${boundary}--\r\n`));
	return { body: new Uint8Array(Buffer.concat(chunks)), type: `multipart/form-data; boundary=${boundary}` };
}

/** Seconds listened today (local date), kept in the plugin's store. */
async function today(ctx: PluginContext): Promise<{ day: string; seconds: number }> {
	const day = new Date().toLocaleDateString("sv");
	const kept = await ctx.kv.get<{ day: string; seconds: number }>("listened");
	return kept?.day === day ? kept : { day, seconds: 0 };
}

/** The changes to today's seconds, one after another: recordings heard at the same time each see the other's. */
let counting: Promise<unknown> = Promise.resolve();
function counted<T>(change: () => Promise<T>): Promise<T> {
	const done = counting.then(change, change);
	counting = done.catch(() => undefined);
	return done;
}

export default definePlugin({
	config: Type.Object(
		{
			url: Type.Optional(Type.String({ [SETTINGS.required]: true })),
			listen_model: Type.Optional(Type.String({ [SETTINGS.required]: true })),
			daily_minutes: Type.Number({ default: 0, minimum: 0 }),
		},
		{ [SETTINGS.buttons]: ["test", "status"] },
	),
	async activate(ctx, settings) {
		const key = await ctx.secret.get("api_key");
		const model = settings.listen_model?.trim();

		/** The connection rules (docs/voice.md §4.2): https outside the home; at home, no proxy in between. */
		async function route(): Promise<Route> {
			let u: URL;
			try {
				u = new URL(settings.url ?? "");
			} catch {
				return { problem: "bad_url" };
			}
			if (u.protocol !== "http:" && u.protocol !== "https:") return { problem: "bad_url" };
			const home = await ctx.http.home(u.href);
			if (!home && u.protocol !== "https:") return { problem: "needs_https", host: u.host };
			if (home && (await ctx.reelix.read.proxy()).url) return { problem: "proxy_home", host: u.host };
			return { base: `${u.origin}${u.pathname.replace(/\/+$/, "")}`, host: u.host, home };
		}

		const problemText = (r: Extract<Route, { problem: string }>) => ctx.t(`problem.${r.problem}`, { host: r.host ?? "" });

		async function listen(audio: Uint8Array, o: { language?: string }, call: Pick<Call, "signal">): Promise<{ text: string } | Outcome> {
			if (!settings.url || !model) return { outcome: "unavailable", message: ctx.t("problem.not_set_up") };
			const r = await route();
			if ("problem" in r) return { outcome: "unavailable", message: problemText(r) };
			const seconds = wavInfo(audio)?.seconds ?? 0;
			// The seconds are counted before the audio is sent and given back when the service did not hear it, so a
			// recording heard meanwhile is counted against this one's admission and the day's total keeps both.
			const day = await counted(async () => {
				const used = await today(ctx);
				if (settings.daily_minutes > 0 && used.seconds >= settings.daily_minutes * 60) return undefined;
				await ctx.kv.set("listened", { day: used.day, seconds: used.seconds + seconds });
				return used.day;
			});
			if (!day) return { outcome: "unavailable", message: ctx.t("problem.daily", { minutes: settings.daily_minutes }) };
			let heard = false;
			try {
				const form = multipart({ model, response_format: "json", ...(o.language ? { language: o.language } : {}) }, { name: "file", filename: "speech.wav", type: "audio/wav", bytes: audio });
				return await send(r, form, call, () => (heard = true));
			} finally {
				if (!heard)
					await counted(async () => {
						const used = await today(ctx);
						if (used.day === day) await ctx.kv.set("listened", { day, seconds: Math.max(0, used.seconds - seconds) });
					});
			}
		}

		/** One recording to the service; `heard` once it took it, whatever it made of it. */
		async function send(r: Extract<Route, { base: string }>, form: ReturnType<typeof multipart>, call: Pick<Call, "signal">, heard: () => void): Promise<{ text: string } | Outcome> {
			const sent = ctx.http.fetch(`${r.base}/audio/transcriptions`, {
				method: "POST",
				headers: { "content-type": form.type, ...(key ? { authorization: `Bearer ${key}` } : {}) },
				body: form.body,
				// A redirect is a failure: the audio and the key go to the address the owner typed and nowhere else.
				redirect: "manual",
				// The rules of `route` again, by Reelix, at the address the connection really goes to and the proxy it really uses.
				confidential: true,
				timeoutMs: LISTEN_TIMEOUT_MS,
				maxBytes: ANSWER_MAX_BYTES,
				signal: call.signal,
			});
			let res: Awaited<typeof sent>;
			try {
				res = await sent;
			} catch (e) {
				// The service away, slow or too talkative is an outcome, not a broken plugin.
				if ((e as { code?: unknown } | null)?.code === "network_refused") return { outcome: "unavailable", message: ctx.t("problem.refused", { host: r.host }) };
				if (/^network/.test(String((e as { code?: unknown } | null)?.code ?? ""))) return { outcome: "unavailable", message: ctx.t("problem.unreachable", { host: r.host, error: message(e) }) };
				throw e;
			}
			if (res.status >= 300 && res.status < 400) return { outcome: "unavailable", message: ctx.t("problem.redirect", { host: r.host, to: res.headers.location ?? "?" }) };
			if (res.status === 401 || res.status === 403) return { outcome: "needs_auth" };
			if (res.status === 429) return { outcome: "rate_limited" };
			const body = Buffer.from(res.bytes).toString();
			if (!res.ok) return { outcome: "unavailable", message: ctx.t("problem.answered", { host: r.host, status: res.status, body: body.slice(0, 200) }) };
			// The service heard it: these seconds count, whatever it made of them.
			heard();
			let text: unknown;
			try {
				text = (JSON.parse(body) as { text?: unknown }).text;
			} catch {
				/* not JSON */
			}
			if (typeof text !== "string") return { outcome: "unavailable", message: ctx.t("problem.unreadable", { host: r.host }) };
			return { text: text.trim() };
		}

		if (settings.url && model) await ctx.provide("reelix:speech@1", { id: "speech-api", label: ctx.t("label"), listen });

		/** Where the audio goes and how much was listened today, in words. */
		async function status() {
			const r = settings.url ? await route() : undefined;
			const used = await today(ctx);
			const minutes = Math.round((used.seconds / 60) * 10) / 10;
			const way = !r ? ctx.t("way.none") : "problem" in r ? problemText(r) : ctx.t(r.home ? "way.home" : "way.outside", { host: r.host });
			return { minutes_today: minutes, daily_minutes: settings.daily_minutes, way };
		}

		await ctx.operation({
			name: "status",
			summary: "Where the voice recordings go, and the minutes listened today",
			effect: "read",
			input: Type.Object({}),
			run: status,
			toText: (o: Awaited<ReturnType<typeof status>>) => `${o.way} ${ctx.t(o.daily_minutes ? "today.limit" : "today.plain", { minutes: o.minutes_today, limit: o.daily_minutes })}`,
		});

		await ctx.operation({
			name: "test",
			summary: "Send one second of silence to the speech service and report what it answered",
			effect: "write",
			input: Type.Object({}),
			async run() {
				if (!settings.url || !model) throw new OperationError("not_configured", ctx.t("problem.not_set_up"));
				const r = await listen(pcmWav(new Int16Array(16_000)), {}, { signal: ctx.signal }).catch((e: unknown) => ({ outcome: "unavailable" as const, message: message(e) }));
				if (isOutcome(r)) throw new OperationError(r.outcome === "needs_auth" ? "needs_auth" : "unavailable", r.outcome === "unavailable" ? r.message : r.outcome === "needs_auth" ? ctx.t("problem.key") : ctx.t("problem.rate_limited"));
				return { text: r.text };
			},
			toText: (o: { text: string }) => (o.text ? ctx.t("test.words", { text: o.text }) : ctx.t("test.silence")),
		});

		await ctx.check("speech-api", async (): Promise<PluginCheck> => {
			if (!settings.url) return { state: "not_used", cause: { key: "checks.not_set_up" }, action: { label: { key: "checks.set_up" }, setting: "url" }, raw: "not configured (optional)", cause_id: "setup" };
			if (!model) return { state: "failed", cause: { key: "checks.no_model" }, impact: { key: "checks.off" }, action: { label: { key: "checks.set_up" }, setting: "listen_model" }, raw: "no listen_model", cause_id: "setup" };
			const r = await route();
			if ("problem" in r) return { state: "failed", cause: { key: `problem.${r.problem}`, values: { host: r.host ?? "" } }, impact: { key: "checks.off" }, action: { label: { key: "checks.set_up" }, setting: "url" }, raw: settings.url, cause_id: "setup" };
			return { state: "not_tested", cause: { key: "checks.ready", values: { host: r.host } }, action: { label: { key: "checks.test" }, operation: "test" }, raw: `${r.base}/audio/transcriptions, model ${model}${key ? ", with a key" : ", no key"}` };
		});
	},
});
