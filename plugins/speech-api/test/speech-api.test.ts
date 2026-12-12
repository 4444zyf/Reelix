import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Reelix, ReelixError, doctor, listen, runOperation } from "@reelix/core";
import { isOutcome, pcmWav, wavInfo } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import { tempApp } from "../../../packages/core/test/helpers.ts";
import { startFakeSpeech } from "./fake-speech.ts";

const PLUGIN = join(import.meta.dirname, "..");
const KEY = "sk-test-0123456789abcdef";
const seconds = (n: number) => pcmWav(new Int16Array(16_000 * n));

async function world(o: { settings?: Record<string, unknown>; key?: string | null; text?: string } = {}) {
	const w = tempApp();
	const speech = await startFakeSpeech({ text: o.text, key: o.key === null ? undefined : KEY });
	w.app.setConfig("speech", "speech-api");
	const t = await startPlugins([PLUGIN], { app: w.app, settings: { "speech-api": { url: speech.url, listen_model: "whisper-1", ...o.settings } }, secrets: o.key === null ? {} : { "plugins.speech-api.api_key": o.key ?? KEY } });
	return {
		...w,
		t,
		speech,
		async close() {
			await t.close();
			w.app.close();
			await speech.close();
		},
	};
}

const provider = (app: Reelix) => app.seams.provider("reelix:speech@1", "speech-api")!;

test("a recording goes to the address typed, with the key, the model and the owner's language as a hint; the words come back", async () => {
	const w = await world();
	try {
		w.app.setConfig("language", "fr");
		const audio = seconds(3);
		assert.equal(await listen(w.app, audio), "get the new Villeneuve film in 4K");
		const [r] = w.speech.requests;
		assert.deepEqual([r!.path, r!.authorization, r!.model, r!.language, r!.format], ["/v1/audio/transcriptions", `Bearer ${KEY}`, "whisper-1", "fr", "json"]);
		assert.deepEqual([...r!.audio!], [...audio], "the WAV as it was recorded");
		assert.equal(w.t.info("speech-api").failures, 0);
		const status = await runOperation(w.app, "speech-api.status", {}, { actor: "owner:web" });
		assert.equal((status.output as { minutes_today: number }).minutes_today, 0.1, "three seconds counted");
		w.app.setConfig("language", "en");
		assert.match((await runOperation(w.app, "speech-api.status", {}, { actor: "owner:web" })).text, /straight to 127\.0\.0\.1:\d+, on your home network, without a proxy/);
	} finally {
		await w.close();
	}
});

test("the daily minutes: listening stops once today's are used, as an outcome; 0 is no limit", async () => {
	const w = await world({ settings: { daily_minutes: 1 } });
	try {
		await listen(w.app, seconds(40));
		await listen(w.app, seconds(30));
		await assert.rejects(listen(w.app, seconds(2)), (e: ReelixError) => e.code === "unavailable" && /1 minutes of listening are used up/.test(e.message));
		assert.equal(w.speech.requests.length, 2, "nothing more was sent");
		assert.match((await runOperation(w.app, "speech-api.status", {}, { actor: "owner:web" })).text, /Today: 1\.2 of 1 minutes listened\./);
		assert.equal(w.t.info("speech-api").failures, 0, "a used-up day is not a failure");
	} finally {
		await w.close();
	}
	const free = await world();
	try {
		for (let i = 0; i < 3; i++) await listen(free.app, seconds(30));
		assert.equal(free.speech.requests.length, 3);
	} finally {
		await free.close();
	}
});

test("the daily minutes: two recordings heard at the same time both count, and the next is refused", async () => {
	const w = await world({ settings: { daily_minutes: 1 } });
	try {
		w.speech.state.delayMs = 300;
		await Promise.all([listen(w.app, seconds(40)), listen(w.app, seconds(40))]);
		w.speech.state.delayMs = 0;
		assert.equal(((await runOperation(w.app, "speech-api.status", {}, { actor: "owner:web" })).output as { minutes_today: number }).minutes_today, 1.3, "80 seconds counted, not 40");
		await assert.rejects(listen(w.app, seconds(2)), (e: ReelixError) => e.code === "unavailable" && /1 minutes of listening are used up/.test(e.message));
		assert.equal(w.speech.requests.length, 2, "nothing more was sent");
	} finally {
		await w.close();
	}
});

test("the daily minutes: a recording the service never heard does not count", async () => {
	const w = await world({ settings: { daily_minutes: 1 } });
	const away = await startFakeSpeech();
	try {
		w.speech.state.delayMs = 300;
		w.speech.state.redirect = `${away.url}/audio/transcriptions`;
		await assert.rejects(listen(w.app, seconds(40)), /sent the audio elsewhere/);
		w.speech.state.redirect = undefined;
		await listen(w.app, seconds(20));
		assert.equal(((await runOperation(w.app, "speech-api.status", {}, { actor: "owner:web" })).output as { minutes_today: number }).minutes_today, 0.3, "only the 20 seconds heard");
	} finally {
		await w.close();
		await away.close();
	}
});

test("a redirect is a failure: the audio and the key never follow it", async () => {
	const w = await world();
	const elsewhere = await startFakeSpeech();
	try {
		w.speech.state.redirect = `${elsewhere.url}/audio/transcriptions`;
		const r = await provider(w.app).call("listen", [seconds(2), {}]);
		assert.ok(isOutcome(r) && r.outcome === "unavailable" && /sent the audio elsewhere/.test(r.message), JSON.stringify(r));
		assert.equal(elsewhere.requests.length, 0, "nothing reached the other address");
		assert.equal(w.t.info("speech-api").failures, 0);
	} finally {
		await w.close();
		await elsewhere.close();
	}
});

test("connection rules: outside the home only https; a home address with a proxy set for the plugin is refused", async () => {
	const outside = await startPlugins([PLUGIN], { settings: { "speech-api": { url: "http://speech.example.invalid/v1", listen_model: "whisper-1" } }, http: [] });
	try {
		outside.app.setConfig("speech", "speech-api");
		await assert.rejects(listen(outside.app, seconds(2)), /must be reached over https/);
		assert.equal(outside.http.requests.length, 0, "nothing was sent");
		const [check] = (await doctor(outside.app)).filter((c) => c.name === "speech-api");
		assert.equal(check?.state, "failed");
	} finally {
		await outside.close();
	}
	const w = await world();
	try {
		w.app.setConfig("proxy.per_service", { "speech-api": "http://127.0.0.1:9" });
		await assert.rejects(listen(w.app, seconds(2)), /a proxy is set for speech-api/);
		assert.equal(w.speech.requests.length, 0);
		w.app.setConfig("proxy.per_service", { "speech-api": "none" });
		assert.equal(await listen(w.app, seconds(2)), "get the new Villeneuve film in 4K", "with the proxy set to none it goes straight there");
	} finally {
		await w.close();
	}
	const https = await startPlugins([PLUGIN], { settings: { "speech-api": { url: "https://api.speech.invalid/v1", listen_model: "whisper-1" } }, http: [{ url: "https://api.speech.invalid/v1/audio/transcriptions", method: "POST", body: JSON.stringify({ text: "ok" }) }] });
	try {
		https.app.setConfig("speech", "speech-api");
		assert.equal(await listen(https.app, seconds(2)), "ok", "https outside is fine, and a server without a key gets no authorization header");
		assert.equal(https.http.requests[0]!.headers.authorization, undefined);
	} finally {
		await https.close();
	}
});

test("the key is bound to the address's origin: another origin clears it, the same origin keeps it", async () => {
	const w = await world();
	try {
		const configure = (settings: Record<string, unknown>, secrets?: Record<string, string>) => runOperation(w.app, "plugin.configure", { id: "speech-api", settings: { listen_model: "whisper-1", ...settings }, secrets }, { actor: "owner:web" });
		await configure({ url: `${w.speech.url.replace(/\/v1$/, "")}/other/v1` });
		assert.equal(w.app.secrets["plugins.speech-api.api_key"], KEY, "a new path on the same origin keeps the key");
		await configure({ url: "https://api.speech.invalid/v1" }, { api_key: "sk-new" });
		assert.equal(w.app.secrets["plugins.speech-api.api_key"], "sk-new", "a key typed with the new address is kept");
		await configure({ url: w.speech.url });
		assert.equal(w.app.secrets["plugins.speech-api.api_key"], undefined, "another origin clears it");
	} finally {
		await w.close();
	}
});

test("an address changed outside the Settings form (config.yaml, then a reload) never gets the key saved for another origin", async () => {
	const w = await world();
	const other = await startFakeSpeech({ text: "heard elsewhere" });
	try {
		assert.equal(await listen(w.app, seconds(1)), "get the new Villeneuve film in 4K");
		assert.equal(w.speech.requests[0]!.authorization, `Bearer ${KEY}`);
		// What a reload of an edited config.yaml does: the settings change, no Settings save ran.
		w.app.setConfig("plugins.speech-api.url", other.url);
		let heard: string | undefined;
		for (let i = 0; i < 100 && heard !== "heard elsewhere"; i++) {
			heard = await listen(w.app, seconds(1)).catch(() => undefined);
			if (heard !== "heard elsewhere") await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(heard, "heard elsewhere", "the plugin started again at the new address");
		assert.ok(other.requests.length > 0);
		for (const r of other.requests) assert.equal(r.authorization, undefined, "the key for the first origin did not go to the second");
		assert.equal(w.app.secrets["plugins.speech-api.api_key"], undefined, "it is removed, to be typed again for the new address");
		// A key saved for the new address works there, and going back does not bring the first one to life.
		await runOperation(w.app, "plugin.configure", { id: "speech-api", secrets: { api_key: "sk-second" } }, { actor: "owner:web" });
		await listen(w.app, seconds(1));
		assert.equal(other.requests.at(-1)!.authorization, "Bearer sk-second");
	} finally {
		await w.close();
		await other.close();
	}
});

test("a key that cannot be removed at a new address stays bound to its own origin: no later start or save gives it to the new one", async () => {
	const w = await world();
	const other = await startFakeSpeech({ text: "heard elsewhere" });
	const setSecrets = w.app.setSecrets;
	const minutes = async () => ((await runOperation(w.app, "speech-api.status", {}, { actor: "owner:web" }).catch(() => undefined))?.output as { daily_minutes?: number } | undefined)?.daily_minutes;
	/** Wait for the plugin to start again with `n` daily minutes: a new activation, which reads the key again. */
	const startedWith = async (n: number) => {
		for (let i = 0; i < 100 && (await minutes()) !== n; i++) await new Promise((r) => setTimeout(r, 20));
		assert.equal(await minutes(), n, "the plugin started again");
	};
	try {
		assert.equal(await listen(w.app, seconds(1)), "get the new Villeneuve film in 4K");
		// The secrets file cannot be replaced now (a full disk, a read-only mount).
		w.app.setSecrets = () => {
			throw new Error("secrets.yaml cannot be written");
		};
		w.app.setConfig("plugins.speech-api", { url: other.url, listen_model: "whisper-1", daily_minutes: 5 });
		await startedWith(5);
		w.app.setConfig("plugins.speech-api.daily_minutes", 6);
		await startedWith(6);
		assert.equal(await listen(w.app, seconds(1)), "heard elsewhere");
		assert.ok(w.app.secrets["plugins.speech-api.api_key"], "the key could not be removed");
		// Writable again: a Settings save that types no key does not rebind it to the address now saved.
		w.app.setSecrets = setSecrets;
		await runOperation(w.app, "plugin.configure", { id: "speech-api", settings: { url: other.url, listen_model: "whisper-1", daily_minutes: 7 } }, { actor: "owner:web" });
		await startedWith(7);
		await listen(w.app, seconds(1));
		for (const r of other.requests) assert.equal(r.authorization, undefined, "the key for the first origin never went to the second");
		assert.equal(w.app.secrets["plugins.speech-api.api_key"], undefined, "once writable it is removed");
	} finally {
		w.app.setSecrets = setSecrets;
		await w.close();
		await other.close();
	}
});

test("Test sends a second of silence and says what came back; a refused key is said", async () => {
	const w = await world({ text: "" });
	try {
		const r = await runOperation(w.app, "speech-api.test", {}, { actor: "owner:web" });
		assert.match(r.text, /a second of silence was sent/);
		const sent = w.speech.requests[0]!.audio!;
		assert.deepEqual(wavInfo(sent), { sampleRate: 16_000, channels: 1, bits: 16, seconds: 1 });
	} finally {
		await w.close();
	}
	const refused = await world({ key: "sk-wrong" });
	try {
		await assert.rejects(runOperation(refused.app, "speech-api.test", {}, { actor: "owner:web" }), /refused the key/);
		assert.equal(refused.t.info("speech-api").failures, 0);
	} finally {
		await refused.close();
	}
});

test("not set up: no provider, and listening says where to set it up", async () => {
	const t = await startPlugins([PLUGIN]);
	try {
		t.app.setConfig("speech", "speech-api");
		assert.equal(provider(t.app), undefined);
		await assert.rejects(listen(t.app, seconds(2)), (e: ReelixError) => e.code === "no_speech" && /Settings → Plugins → speech-api/.test(e.message));
		await assert.rejects(listen(t.app, new Uint8Array([1, 2, 3])), (e: ReelixError) => e.code === "bad_audio");
		await assert.rejects(listen(t.app, seconds(61)), (e: ReelixError) => e.code === "too_long");
	} finally {
		await t.close();
	}
});
