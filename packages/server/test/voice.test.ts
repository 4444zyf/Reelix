import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ReelixError } from "@reelix/core";
import { pcmWav, wavInfo } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import { tempApp } from "../../core/test/helpers.ts";
import { startFakeSpeech } from "../../../plugins/speech-api/test/fake-speech.ts";
import { AgentHost, REPO_ROOT } from "../src/agent/host.ts";
import { webApp } from "../src/http.ts";
import { pluginFetch } from "../src/plugins/http.ts";
import { toWav } from "../src/voice.ts";

const SPEECH_PLUGIN = join(import.meta.dirname, "../../../plugins/speech-api");
/** A recording that is easy to find again: these 16-bit samples spell "REELIX-VOICE!" in every file they might land in. */
const MARK = new Int16Array(new Uint8Array(Buffer.from("REELIX-VOICE!!")).buffer);
const recording = (seconds: number) => pcmWav(Int16Array.from({ length: 16_000 * seconds }, (_, i) => MARK[i % MARK.length]!));

function files(dir: string): string[] {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => join(e.parentPath, e.name));
}

/** The web API with the speech service at a fake server, and a host whose threads can have a question waiting. */
async function world() {
	const w = tempApp();
	const speech = await startFakeSpeech({ text: "get the new Villeneuve film in 4K" });
	const t = await startPlugins([SPEECH_PLUGIN], { app: w.app, settings: { "speech-api": { url: speech.url, listen_model: "whisper-1" } } });
	w.app.setConfig("speech", "speech-api");
	const pending = new Map<string, { id: string; question: string; kind: string }>();
	const sent: { id: string; text: string; chatOnly: boolean }[] = [];
	const host = {
		getThread: (id: string) => (id === "t1" || id === "t2" ? { id } : undefined),
		pendingQuestion: (id: string) => pending.get(id),
		listThreads: () => [],
		// As AgentHost.send: words that may only be chat are refused when a question waits; anything else answers it.
		async send(id: string, text: string, opts: { chatOnly?: boolean }) {
			if (opts.chatOnly && pending.has(id)) throw new ReelixError("question_waiting", "A question is waiting.");
			sent.push({ id, text, chatOnly: !!opts.chatOnly });
			return pending.delete(id) ? { answered: true } : { runId: "run_1" };
		},
	};
	const api = webApp({ app: w.app, host: host as any, jobs: {} as any });
	const req = (path: string, init: RequestInit = {}) => api.request(`http://reelix.local${path}`, { ...init, headers: { host: "reelix.local", "content-type": "application/json", ...(init.headers as any) } });
	const cookie = (await req("/api/setup-password", { method: "POST", body: JSON.stringify({ password: "correct horse" }) })).headers.get("set-cookie")!.split(";")[0]!;
	const hear = (body: Uint8Array, thread = "t1", headers: Record<string, string> = {}) => req(`/api/voice/listen?thread=${thread}`, { method: "POST", body: new Uint8Array(body), headers: { cookie, "content-type": "audio/wav", ...headers } });
	return {
		...w,
		speech,
		pending,
		sent,
		hear,
		say: (text: string, thread = "t1") => req(`/api/threads/${thread}/messages`, { method: "POST", body: JSON.stringify({ text }), headers: { cookie } }),
		req,
		async close() {
			await t.close();
			w.app.close();
			await speech.close();
		},
	};
}

test("listening: the words come back for the composer; nothing reaches the agent, no file and no ledger row is written", async () => {
	const w = await world();
	try {
		const before = new Set(files(w.root));
		const actions = (w.app.db.prepare("SELECT COUNT(*) n FROM actions").get() as { n: number }).n;
		const r = await w.hear(recording(2));
		assert.equal(r.status, 200);
		assert.deepEqual(await r.json(), { text: "get the new Villeneuve film in 4K" });
		assert.equal(w.speech.requests.length, 1);
		assert.equal((w.app.db.prepare("SELECT COUNT(*) n FROM actions").get() as { n: number }).n, actions, "no ledger row");
		const marker = Buffer.from("REELIX-VOICE!!");
		for (const f of files(w.root)) assert.ok(!readFileSync(f).includes(marker), `the audio is not in ${f}`);
		assert.deepEqual(files(w.root).filter((f) => !before.has(f) && !/\.db-(wal|shm)$/.test(f)), [], "no new file");
	} finally {
		await w.close();
	}
});

test("a thread with a question waiting gets no transcript: refused before any audio is sent", async () => {
	const w = await world();
	try {
		w.pending.set("t1", { id: "q_1", question: "Delete season 1?", kind: "choice" });
		const r = await w.hear(recording(2));
		assert.equal(r.status, 409);
		assert.equal((await r.json()).code, "question_waiting");
		assert.equal(w.speech.requests.length, 0, "the speech service heard nothing");
		w.pending.set("t1", { id: "q_s", question: "Your key?", kind: "secret" });
		assert.equal((await w.hear(recording(2))).status, 409, "a secret question too: one rule, no exceptions");
		assert.equal((await w.hear(recording(2), "t2")).status, 200, "another thread is free");
		assert.equal((await w.hear(recording(2), "")).status, 200, "a new chat has no thread yet, so nothing can be waiting");
		assert.equal((await w.hear(recording(2), "nope")).status, 404);
	} finally {
		await w.close();
	}
});

test("words the server heard never answer a question that opens before they are sent, whatever the page says", async () => {
	const w = await world();
	try {
		assert.equal((await w.hear(recording(2))).status, 200);
		// The agent asks while the draft waits; the page has not heard of the question and sends ordinary text.
		w.pending.set("t1", { id: "q_1", question: "Delete season 1?", kind: "choice" });
		const r = await w.say("yes delete it");
		assert.deepEqual([r.status, (await r.json()).code], [409, "question_waiting"]);
		assert.equal(w.sent.length, 0, "the question is not answered");
		assert.equal(w.pending.has("t1"), true);
		// Typed in another conversation, text still answers there: only the thread that was dictated into is held.
		w.pending.set("t2", { id: "q_2", question: "Which?", kind: "text" });
		assert.deepEqual(await (await w.say("the second", "t2")).json(), { answered: true });
		// Once the question is answered with its own field, the dictated words go as chat, and typing is free again.
		w.pending.delete("t1");
		assert.equal((await w.say("yes delete it")).status, 200);
		w.pending.set("t1", { id: "q_3", question: "Sure?", kind: "text" });
		assert.deepEqual(await (await w.say("typed answer")).json(), { answered: true });
		assert.deepEqual(w.sent.map((m) => [m.id, m.chatOnly]), [["t2", false], ["t1", true], ["t1", false]]);
	} finally {
		await w.close();
	}
});

test("the agent host refuses chat-only words at the moment they would answer a question", async () => {
	const { app } = tempApp();
	const host = new AgentHost(app, { piDir: app.paths.pi, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => assert.fail("unexpected notification") });
	const fake = createFauxCore({ provider: "voice-test", models: [{ id: "scripted" }] });
	const model = fake.getModel();
	host.modelFor = () => ({ spec: `${model.provider}/${model.id}`, model });
	host.runtime = await ModelRuntime.create({ authPath: join(app.paths.pi, "auth.json"), refreshOnCreate: false });
	host.runtime.registerProvider(model.provider, { api: model.api, apiKey: "test-key", baseUrl: "http://127.0.0.1:1", models: [model], streamSimple: fake.streamSimple });
	try {
		const thread = host.createThread("Voice");
		const rt = await host.load(thread.id);
		const answers: unknown[] = [];
		rt.pendingAsk = { req: { id: "q_1", question: "Delete season 1?", kind: "choice", options: ["Yes", "No"] }, resolve: (v) => void answers.push(v), reject: () => undefined };
		await assert.rejects(host.send(thread.id, "yes", { chatOnly: true }), (e: any) => e.code === "question_waiting");
		assert.deepEqual(answers, []);
		assert.equal(host.pendingQuestion(thread.id)?.id, "q_1", "the question still waits");
		assert.deepEqual(await host.send(thread.id, "Yes"), { answered: true });
		assert.deepEqual(answers, [{ value: "Yes", by: "owner:web" }], "typed text answers as before");
	} finally {
		for (const id of host.threads.keys()) host.unload(id);
		app.close();
	}
});

test("a confidential request is judged at the address it really connects to and the proxy it really uses", async () => {
	const { app } = tempApp();
	try {
		const manifest = { id: "speech-api", uses: { network: ["config:url"] } } as any;
		const sent: string[] = [];
		// A name that means one thing when `home` is asked and another when the connection is made.
		const going = (address: string) =>
			pluginFetch(app, manifest, { url: "http://speech.lan:8000/v1" }, async (req) => {
				req.checkAddress(address);
				sent.push(`${req.url} via ${req.proxy ?? "no proxy"} at ${address}`);
				return { status: 200, headers: new Headers(), url: req.url, bytes: new Uint8Array() };
			});
		const refused = (e: any) => e.code === "network_refused";
		await assert.rejects(going("93.184.216.34")("http://speech.lan:8000/v1/audio/transcriptions", { method: "POST", body: "AUDIO", confidential: true }), refused, "plain http to an address outside the home");
		await going("192.168.1.20")("http://speech.lan:8000/v1/audio/transcriptions", { method: "POST", body: "AUDIO", confidential: true });
		await going("93.184.216.34")("https://speech.lan:8000/v1/audio/transcriptions", { method: "POST", body: "AUDIO", confidential: true });
		app.setConfig("proxy.per_service", { "speech-api": "http://127.0.0.1:9" });
		await assert.rejects(going("192.168.1.20")("http://speech.lan:8000/v1/audio/transcriptions", { method: "POST", body: "AUDIO", confidential: true }), refused, "a proxy appeared on the way to a home address");
		await assert.rejects(going("192.168.1.20")("https://speech.lan:8000/v1/audio/transcriptions", { method: "POST", body: "AUDIO", confidential: true }), refused);
		assert.deepEqual(sent, ["http://speech.lan:8000/v1/audio/transcriptions via no proxy at 192.168.1.20", "https://speech.lan:8000/v1/audio/transcriptions via no proxy at 93.184.216.34"], "nothing else left");
	} finally {
		app.close();
	}
});

test("the route takes one audio type, at most 2.5 MB, one recording at a time per sign-in, only signed in", async () => {
	const w = await world();
	try {
		assert.equal((await w.hear(recording(2), "t1", { "content-type": "audio/webm" })).status, 415);
		assert.equal((await w.hear(new Uint8Array(2_500_001))).status, 413);
		const r = await w.hear(new Uint8Array([1, 2, 3, 4]));
		assert.deepEqual([r.status, (await r.json()).code], [415, "bad_audio"]);
		assert.equal((await w.hear(pcmWav(new Int16Array(16_000), 44_100))).status, 415, "16 kHz only");
		assert.equal((await w.hear(recording(61))).status, 413, "at most 60 seconds");
		assert.equal((await w.req("/api/voice/listen?thread=t1", { method: "POST", body: new Uint8Array(recording(1)), headers: { "content-type": "audio/wav" } })).status, 401);
		w.speech.state.delayMs = 200;
		const slow = w.speech.requests.length;
		const [a, b] = await Promise.all([w.hear(recording(1)), w.hear(recording(1))]);
		assert.deepEqual([a.status, b.status].sort(), [200, 429], "the second waits its turn");
		assert.equal(w.speech.requests.length, slow + 1);
		w.app.setConfig("speech", "");
		const off = await w.hear(recording(1));
		assert.deepEqual([off.status, (await off.json()).code], [503, "no_speech"]);
	} finally {
		await w.close();
	}
});

test("a chat app's audio becomes 16 kHz mono WAV through ffmpeg's pipes, stopped at 2.5 MB of output", async () => {
	const dir = mkdtempSync(join(tmpdir(), "reelix-ffmpeg-"));
	const before = process.env.REELIX_FFMPEG;
	try {
		const fake = (script: string) => {
			const path = join(dir, `ffmpeg-${Math.random().toString(36).slice(2)}`);
			writeFileSync(path, `#!/bin/sh\n${script}\n`);
			chmodSync(path, 0o755);
			process.env.REELIX_FFMPEG = path;
		};
		writeFileSync(join(dir, "one.wav"), pcmWav(new Int16Array(16_000)));
		// The arguments are written where the test can read them; stdin is the voice message.
		fake(`echo "$@" > "${dir}/args"; cat > "${dir}/stdin"; cat "${dir}/one.wav"`);
		const wav = await toWav(new Uint8Array([79, 103, 103, 83]));
		assert.equal(wavInfo(wav)?.seconds, 1);
		assert.equal(readFileSync(join(dir, "args"), "utf8").trim(), "-v error -i pipe:0 -t 60 -map_metadata -1 -ac 1 -ar 16000 -c:a pcm_s16le -f wav pipe:1");
		assert.deepEqual([...readFileSync(join(dir, "stdin"))], [79, 103, 103, 83], "the audio went in through the pipe");
		fake(`cat > /dev/null; head -c 3000000 /dev/zero`);
		await assert.rejects(toWav(new Uint8Array([1])), /more than 2500000 bytes/);
		fake(`cat > /dev/null; echo "Invalid data found when processing input" >&2; exit 1`);
		await assert.rejects(toWav(new Uint8Array([1])), /Invalid data found/);
	} finally {
		if (before === undefined) delete process.env.REELIX_FFMPEG;
		else process.env.REELIX_FFMPEG = before;
		rmSync(dir, { recursive: true, force: true });
	}
});
