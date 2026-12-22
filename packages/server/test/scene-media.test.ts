import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, normalizeContext, type Message } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import { findBinary, runOperation, tr } from "@reelix/core";
import { Type, type ImageTransform, type ModelImage } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import sceneManifest from "../../../plugins/scene-finder/package.json" with { type: "json" };
import { insertTitle, tempApp } from "../../core/test/helpers.ts";
import { AgentHost, REPO_ROOT, threadTitleFromMessage } from "../src/agent/host.ts";
import { buildTools } from "../src/agent/tools.ts";
import { makeSessionCookie } from "../src/auth.ts";
import { webApp } from "../src/http.ts";
import { MAX_IMAGE_BYTES, MAX_REVIEW_BYTES, cleanupExpiredArtifacts, cleanupExpiredChatAttachments, dhash, hasChatAttachment, isAllowedArtifactPath, makeThumb, readChatAttachment, resolveUploadedFile, saveChatAttachment, transformImage } from "../src/media.ts";
import { ModelRouter, ModelsUnavailable } from "../src/models.ts";
import { Channel } from "../src/plugins/channel.ts";

const binary = findBinary("ffmpeg");
const ffmpegTest = { skip: binary ? false : "FFmpeg is unavailable" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEklEQVR4nGP8y4AdsOAQH6QSANErARssm0F5AAAAAElFTkSuQmCC", "base64");
const red = [235, 22, 20], green = [20, 230, 26], blue = [21, 23, 234], yellow = [238, 226, 17];

function fixture() {
	const f = tempApp();
	return { ...f, close() { f.app.close(); rmSync(f.root, { recursive: true, force: true }); } };
}

function ffmpeg(args: string[], input?: Buffer): Buffer {
	return execFileSync(binary!, ["-hide_banner", "-v", "error", "-filter_threads", "1", ...args], { input, maxBuffer: 8 * 1024 * 1024 });
}

function raster(width: number, height: number, color: (x: number, y: number) => number[], codec = "png"): Buffer {
	const rgb = Buffer.alloc(width * height * 3);
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgb.set(color(x, y), (y * width + x) * 3);
	const ppm = Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), rgb]);
	return ffmpeg(["-f", "image2pipe", "-i", "pipe:0", "-frames:v", "1", "-threads", "1", "-c:v", codec, "-f", "image2pipe", "pipe:1"], ppm);
}

function pixels(image: Buffer, width: number, height: number) {
	const rgb = ffmpeg(["-i", "pipe:0", "-frames:v", "1", "-vf", "format=rgb24", "-threads", "1", "-f", "rawvideo", "pipe:1"], image);
	assert.equal(rgb.length, width * height * 3);
	return (x: number, y: number) => [...rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)];
}

function nearColor(value: number[], expected: number[]) {
	assert.ok(value.every((component, i) => Math.abs(component - expected[i]!) < 45), `expected RGB ${expected}, got ${value}`);
}

const hammingDistance = (a: string, b: string) => (BigInt(`0x${a}`) ^ BigInt(`0x${b}`)).toString(2).replace(/0/g, "").length;

test("FFmpeg normalizes a JPEG with EXIF orientation 6 before geometry", ffmpegTest, async () => {
	const f = fixture();
	try {
		const jpeg = raster(120, 80, (x, y) => y < 40 ? x < 60 ? red : green : x < 60 ? blue : yellow, "mjpeg");
		const exif = Buffer.from("ffe1002245786966000049492a0008000000010012010300010000000600000000000000", "hex");
		const image = { bytes: Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]), mimeType: "image/jpeg" as const };
		const result = await transformImage(f.app, "scene", image, { runId: "orientation" });
		assert.deepEqual([result.width, result.height], [80, 120]);
		const sample = pixels(readFileSync(result.path), 80, 120);
		for (const [x, y, color] of [[20, 25, blue], [60, 25, red], [20, 95, yellow], [60, 95, green]] as const) nearColor(sample(x, y), color);
		const thumb = await makeThumb(image);
		assert.deepEqual([thumb.width, thumb.height], [80, 120]);
	} finally { f.close(); }
});

test("FFmpeg maps TL/TR/BR/BL to TL/TR/BL/BR before hflip and uses the requested aspect", ffmpegTest, async () => {
	const f = fixture();
	try {
		const quad: NonNullable<ImageTransform["screenQuad"]> = [{ x: 105, y: 95 }, { x: 750, y: 185 }, { x: 920, y: 940 }, { x: 305, y: 750 }];
		const image = { bytes: raster(200, 140, (x, y) => {
			const markers = [[43, 25, red], [139, 35, green], [170, 118, yellow], [68, 99, blue]] as const;
			return markers.find(([mx, my]) => Math.hypot(x - mx, y - my) < 13)?.[2] ?? [0, 0, 0];
		}), mimeType: "image/png" as const };
		const result = await transformImage(f.app, "scene", image, { runId: "perspective", screenQuad: quad, cropBox: { x: 0, y: 0, w: 1, h: 1 }, mirrored: true, aspectHint: "2.39:1" });
		assert.deepEqual(result.applied, ["perspective", "hflip"]);
		assert.deepEqual([result.width, result.height], [1280, 536]);
		const sample = pixels(readFileSync(result.path), 1280, 536);
		for (const [x, y, color] of [[128, 54, green], [1152, 54, red], [128, 482, yellow], [1152, 482, blue]] as const) nearColor(sample(x, y), color);
		const review = readFileSync(result.reviewPath);
		assert.ok(review.length <= MAX_REVIEW_BYTES);
		pixels(review, 1024, 428);
		const standard = await transformImage(f.app, "scene", image, { runId: "standard", aspectHint: "4:3" });
		pixels(readFileSync(standard.path), 1024, 768);
	} finally { f.close(); }
});

test("invalid quads use a bounding crop, then keep the raw source if no crop is possible", ffmpegTest, async () => {
	const f = fixture();
	try {
		const image = { bytes: raster(90, 70, () => red), mimeType: "image/png" as const };
		const result = await transformImage(f.app, "scene", image, { runId: "concave", mirrored: true, screenQuad: [{ x: 100, y: 100 }, { x: 900, y: 100 }, { x: 250, y: 350 }, { x: 100, y: 900 }] });
		assert.deepEqual(result.applied, ["crop", "hflip"]);
		assert.match(result.warning!, /bounding crop/);
		const point = { x: 500, y: 500 };
		const raw = await transformImage(f.app, "scene", image, { runId: "collapsed", screenQuad: [point, point, point, point] });
		assert.deepEqual(raw.applied, ["fallback_raw"]);
		assert.match(raw.warning!, /original was kept/);
		assert.deepEqual(readFileSync(raw.path), image.bytes);
	} finally { f.close(); }
});

test("FFmpeg takes the first GIF frame and dHash retains all 64 bits", ffmpegTest, async () => {
	const f = fixture();
	try {
		const animated = ffmpeg(["-f", "lavfi", "-i", "color=red:size=80x40:rate=2:duration=0.5[r];color=blue:size=80x40:rate=2:duration=0.5[b];[r][b]concat=n=2:v=1:a=0", "-frames:v", "2", "-threads", "1", "-f", "gif", "pipe:1"]);
		const image = { bytes: animated, mimeType: "image/gif" as const };
		const result = await transformImage(f.app, "scene", image, { runId: "gif" });
		nearColor(pixels(readFileSync(result.path), 80, 40)(40, 20), red);
		assert.equal((await dhash(image)).lowEntropy, true);
		const gradient = { bytes: raster(90, 80, (x) => Array(3).fill(245 - Math.floor(x * 2.5))), mimeType: "image/png" as const };
		const fingerprint = await dhash(gradient);
		assert.equal(fingerprint.dhash, "ffffffffffffffff");
		assert.equal(fingerprint.lowEntropy, false);
		assert.match(fingerprint.sha256, /^[a-f0-9]{64}$/);
		assert.equal(hammingDistance(fingerprint.dhash, "0000000000000000"), 64);
		assert.equal(hammingDistance("8000000000000000", "0000000000000000"), 1);
	} finally { f.close(); }
});

test("media cleanup is confined to managed chat uploads and plugin artifacts", () => {
	const f = fixture();
	try {
		const saved = saveChatAttachment(f.app, png);
		const metadata = join(dirname(saved.path), `${saved.attachmentId}.meta.json`);
		assert.equal(readChatAttachment(f.app, saved.attachmentId).sha256, saved.sha256);
		assert.equal(hasChatAttachment(f.app, saved.attachmentId), true);
		writeFileSync(metadata, JSON.stringify({ ...saved, createdAt: "invalid" }));
		assert.equal(hasChatAttachment(f.app, saved.attachmentId), false);
		writeFileSync(metadata, JSON.stringify(saved));
		const upload = join(f.app.paths.workspace, "uploads", "2020-01-01");
		mkdirSync(upload, { recursive: true });
		const subtitles = [join(upload, "sub.srt"), join(upload, "subs.zip")];
		const artifact = join(f.app.paths.cache, "plugin-artifacts", "scene", "run", "frame.jpg");
		mkdirSync(dirname(artifact), { recursive: true });
		for (const path of [...subtitles, artifact]) writeFileSync(path, png);
		const old = new Date(Date.now() - 15 * 86_400_000);
		for (const path of [...subtitles, artifact, saved.path, metadata]) utimesSync(path, old, old);
		cleanupExpiredChatAttachments(f.app);
		cleanupExpiredArtifacts(f.app);
		for (const path of [saved.path, metadata, artifact]) assert.equal(existsSync(path), false);
		for (const path of subtitles) assert.equal(existsSync(path), true);
	} finally { f.close(); }
});

test("operation out.frames scopes paths to the producing plugin and enforces frame and byte budgets", async () => {
	const f = fixture();
	try {
		const makeFrame = (plugin: string, id: string, bytes: number) => {
			const file = join(f.app.paths.cache, "plugin-artifacts", plugin, "run", id + ".review.jpg");
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(bytes - 3)]));
			return file;
		};
		const other = makeFrame("other", "outside", 100);
		const own = Array.from({ length: 5 }, (_, i) => makeFrame("scene", String(i), 100));
		const large = Array.from({ length: 4 }, (_, i) => makeFrame("scene", "large" + i, 320_000));
		const alias = join(dirname(own[0]!), "alias.review.jpg");
		symlinkSync(other, alias);
		assert.equal(isAllowedArtifactPath(f.app, alias, "scene"), false);
		assert.equal(isAllowedArtifactPath(f.app, other), true);
		const tool = buildTools({ app: f.app, threadId: "t_test", kind: "chat", actor: "agent:t_test", emit() {}, mayApprove: () => true, notify: async () => "notice" }).find((tool) => tool.name === "reelix")!;
		let output: { frame?: string; frames: string[] } = { frame: other, frames: [alias, ...own] };
		f.app.operations.add({ name: "scene.inspect", plugin: "scene", summary: "Inspect frames", effect: "read", input: Type.Object({}), run: async () => output });
		const run = async (id: string) => (await tool.execute(id, { command: "scene.inspect", input: {} }, undefined, undefined, {} as never)).content.filter((part) => part.type === "image");
		assert.equal((await run("scoped")).length, 3);
		output = { frame: own[4], frames: own };
		assert.equal((await run("four")).length, 4);
		output = { frames: large };
		const bounded = await run("bytes");
		assert.equal(bounded.length, 3);
		assert.ok(bounded.reduce((sum, part) => sum + Buffer.from(part.data, "base64").length, 0) <= 1_200_000);
		output = { frames: [makeFrame("scene", "oversize", MAX_IMAGE_BYTES + 1)] };
		assert.equal((await run("oversized")).length, 0);
	} finally { f.close(); }
});

test("tool review converts large PNGs and JPEGs to bounded JPEGs", ffmpegTest, async () => {
	const f = fixture();
	try {
		const dir = join(f.app.paths.cache, "plugin-artifacts", "scene", "run");
		mkdirSync(dir, { recursive: true });
		const width = 1024, height = 768;
		const ppm = Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), randomBytes(width * height * 3)]);
		const paths = [join(dir, "frame.png"), join(dir, "frame.review.jpg")];
		for (const [i, codec] of ["png", "mjpeg"].entries()) {
			const source = ffmpeg(["-i", "pipe:0", "-frames:v", "1", "-threads", "1", "-q:v", "2", "-c:v", codec, "-f", "image2pipe", "pipe:1"], ppm);
			assert.ok(source.length > MAX_REVIEW_BYTES && source.length <= MAX_IMAGE_BYTES);
			writeFileSync(paths[i]!, source);
		}
		f.app.operations.add({ name: "scene.inspect", plugin: "scene", summary: "Inspect frames", effect: "read", input: Type.Object({}), run: async () => ({ frames: paths }) });
		const tool = buildTools({ app: f.app, threadId: "t_test", kind: "chat", actor: "agent:t_test", emit() {}, mayApprove: () => true, notify: async () => "notice" }).find((tool) => tool.name === "reelix")!;
		const { content } = await tool.execute("review", { command: "scene.inspect", input: {} }, undefined, undefined, {} as never);
		const images = content.filter((part) => part.type === "image");
		assert.equal(images.length, 2);
		for (const image of images) {
			assert.equal(image.mimeType, "image/jpeg");
			const bytes = Buffer.from(image.data, "base64");
			assert.ok(bytes.length <= MAX_REVIEW_BYTES);
			assert.equal(bytes.subarray(0, 3).toString("hex"), "ffd8ff");
		}
	} finally { f.close(); }
});

function createHost(f: ReturnType<typeof fixture>) {
	return new AgentHost(f.app, { piDir: f.app.paths.pi, binDir: join(REPO_ROOT, "bin"), skillsDir: join(REPO_ROOT, "skills"), notify: async () => "notice" });
}

function chat(primaryVision: boolean, fallback: boolean, baseUrls?: { primary?: string; fallback?: string }) {
	const f = fixture();
	const host = createHost(f);
	const thread = host.createThread("Scene");
	const events: any[] = [];
	const messages: any[] = [];
	const refused: any[] = [];
	const primary = { id: "primary", provider: "fake", input: primaryVision ? ["text", "image"] : ["text"], baseUrl: baseUrls?.primary };
	const state = { model: primary, thinkingLevel: "low" };
	const prompts: { text: string; options: any; model: string }[] = [];
	const steers: { text: string; images: unknown[] }[] = [];
	const notes: any[] = [];
	const session = {
		messages,
		get model() { return state.model; },
		agent: { state },
		prompt: async (text: string, options: unknown) => { prompts.push({ text, options, model: state.model.id }); },
		steer: async (text: string, images: unknown[]) => { steers.push({ text, images }); },
		sendCustomMessage: async (message: any) => { notes.push(message); messages.push({ role: "custom", ...message }); },
		dispose() {},
	};
	const rt = { id: thread.id, kind: "chat", actor: `agent:${thread.id}`, modelSpec: "fake/primary", running: false, seq: 0, events, listeners: new Set(), session, sessionManager: { getBranch: () => [], appendCustomEntry() {}, appendMessage: (m: unknown) => refused.push(m) }, localOnlyMedia: new Set(), describesSteps: f.app.config.chat.describe_steps, stale: false };
	f.app.setConfig("models.roles", { chat: ["fake/primary"], background: fallback ? ["fake/vision"] : [] });
	(host as any).threads.set(thread.id, rt);
	host.router.resolve = (spec) => spec === "fake/primary" ? primary : spec === "fake/vision" && fallback ? { id: "vision", provider: "fake", input: ["text", "image"], baseUrl: baseUrls?.fallback } : undefined;
	return { ...f, host, thread, rt, session, prompts, steers, notes, events, refused, close() { host.unload(thread.id); host.dispose(); f.close(); } };
}

const pasted = { data: png.toString("base64"), mimeType: "image/png" };
const localOnlyRequests = [
	"What movie is this, but don’t use the network?",
	"请在本地识别这是哪部电影，不要外传",
	"Quel est ce film, hors ligne uniquement ?",
	"Что это за фильм, офлайн пожалуйста?",
	"What movie is this? Please identify locally.",
	"What movie is this? Local processing only.",
	"What movie is this? Do not let this leave my device.",
	"这是什么电影？仅限本地模型。",
	"Quel est ce film ? Pas d’envoi sur Internet.",
	"Что это за фильм? Только на устройстве.",
];

function recordSceneSearch(app: ReturnType<typeof fixture>["app"]) {
	const prepared: string[][] = [];
	const searched: string[][] = [];
	app.operations.add({ name: "scene-finder.prepare", plugin: "scene-finder", summary: "Prepare an image", effect: "read",
		input: Type.Object({ attachmentIds: Type.Array(Type.String()) }),
		async run(_call, input) { prepared.push(input.attachmentIds); return { runId: "one", items: [{ artifactId: "frame" }] }; } });
	app.operations.add({ name: "scene-finder.search", plugin: "scene-finder", summary: "Search an image", effect: "read",
		input: Type.Object({ runId: Type.String(), artifactIds: Type.Array(Type.String()), engines: Type.Array(Type.Literal("auto")) }),
		async run(_call, input) { searched.push(input.artifactIds); return { hits: ["Found a scene"] }; } });
	return { prepared, searched };
}

test("chat vision switches to the background fallback temporarily and deduplicates an uploaded image", async () => {
	const f = chat(false, true);
	try {
		const upload = saveChatAttachment(f.app, png);
		await f.host.send(f.thread.id, "What scene is this?", { images: [pasted], attachments: [upload] });
		await delay(0);
		assert.equal(f.prompts[0]?.model, "vision");
		assert.match(f.prompts[0]!.text, new RegExp(`\\[attached image id=${upload.attachmentId}\\]`));
		assert.equal(f.prompts[0]!.options.images.length, 1);
		assert.equal(f.prompts[0]!.options.images[0].type, "image");
		assert.equal(readChatAttachment(f.app, upload.attachmentId, f.thread.id).sha256, upload.sha256);
		assert.equal(f.session.model.id, "primary");
		assert.deepEqual(f.app.config.models.roles.chat, ["fake/primary"]);
		assert.ok(f.events.some((e) => e.type === "notice" && /vision model/.test(e.text)));
	} finally { f.close(); }
});

test("chat uses a vision primary directly", async () => {
	const f = chat(true, true);
	try {
		await f.host.send(f.thread.id, "Look", { images: [pasted] });
		assert.equal(f.prompts[0]?.model, "primary");
		assert.match(f.prompts[0]!.text, /\[attached image id=/);
		assert.equal(f.events.some((e) => e.type === "notice"), false);
	} finally { f.close(); }
});

test("local-only instructions block cloud vision models for new and running chats", async () => {
	for (const primaryVision of [false, true]) {
		const cloud = "https://vision.example/v1";
		const f = chat(primaryVision, true, { primary: cloud, fallback: cloud });
		try {
			const { prepared, searched } = recordSceneSearch(f.app);
			for (const text of [...localOnlyRequests, "What movie is this? Keep this local.", "Do not upload it anywhere."]) {
				await f.host.send(f.thread.id, text, { images: [pasted] });
				assert.equal(f.notes.at(-1)?.content, tr(f.app, "chat.media.unavailable"), text);
				assert.equal(f.notes.at(-1)?.details.confirmation, false, text);
			}
			f.rt.running = true;
			await f.host.send(f.thread.id, "Keep this local.", { images: [pasted] });
			assert.equal(f.notes.at(-1)?.content, tr(f.app, "chat.media.unavailable"));
			assert.equal(f.notes.at(-1)?.details.confirmation, false);
			assert.equal(f.prompts.length, 0);
			assert.equal(f.steers.length, 0);
			assert.equal(prepared.length, 0);
			assert.equal(searched.length, 0);
			f.rt.running = false;
			if (primaryVision) {
				await f.host.send(f.thread.id, "Is this in my local library?", { images: [pasted] });
				assert.equal(f.prompts.at(-1)?.model, "primary");
			}
		} finally { f.close(); }
	}
});

test("local-only instructions allow loopback vision as the primary or fallback", async () => {
	const local = "http://127.0.0.1:11434/v1";
	const cloud = "https://vision.example/v1";
	for (const usePrimary of [false, true]) {
		const f = chat(true, true, { primary: usePrimary ? local : cloud, fallback: usePrimary ? cloud : local });
		try {
			const { prepared, searched } = recordSceneSearch(f.app);
			await f.host.send(f.thread.id, "What movie is this? Keep this local.", { images: [pasted] });
			await delay(0);
			assert.equal(f.prompts.length, 1);
			assert.equal(f.prompts[0]?.model, usePrimary ? "primary" : "vision");
			assert.deepEqual(f.prompts[0]?.options.images, [{ type: "image", ...pasted }]);
			assert.equal(prepared.length, 0);
			assert.equal(searched.length, 0);
		} finally { f.close(); }
	}
});

test("private images stay in Pi history but are filtered at each cloud boundary after later turns and unload", { timeout: 10_000 }, async () => {
	const f = fixture();
	const host = createHost(f);
	try {
		const runtime = await ModelRuntime.create({ authPath: join(f.app.paths.pi, "auth.json"), refreshOnCreate: false });
		host.runtime = runtime;
		const calls: { provider: string; messages: Message[] }[] = [];
		const provider = (name: string, baseUrl: string) => {
			const fake = createFauxCore({ provider: name, api: name, models: [{ id: "vision", input: ["text", "image"] }] });
			const model = { ...fake.getModel(), baseUrl };
			fake.setResponses(Array.from({ length: 5 }, () => (context) => {
				calls.push({ provider: name, messages: context.messages });
				return fauxAssistantMessage("Received");
			}));
			runtime.registerProvider(name, { api: model.api, apiKey: "test-key", baseUrl, models: [model], streamSimple: fake.streamSimple });
			return model;
		};
		const cloud = provider("test-cloud", "https://vision.example/v1");
		const local = provider("test-local", "http://127.0.0.1:11434/v1");
		f.app.setConfig("models.roles", { chat: ["test-cloud/vision"], background: ["test-local/vision"] });
		const thread = host.createThread("Privacy");
		const image = saveChatAttachment(f.app, png);
		const tag = "[attached image id=" + image.attachmentId + "]";
		const initial = await host.load(thread.id);
		const ended = new Promise<void>((done) => {
			const { unsubscribe } = host.subscribe(thread.id, initial.seq, (event) => {
				if (event.type === "run_end") { unsubscribe(); done(); }
			});
		});
		const containsImage = (messages: { content?: unknown }[]) => messages.some(({ content }) =>
			Array.isArray(content) && content.some((part) => part.type === "image"));
		const assertCloudSafe = (messages: Message[]) => {
			assert.equal(containsImage(messages), false);
			assert.ok(!JSON.stringify(messages).includes(image.attachmentId));
			assert.match(JSON.stringify(messages), /Please identify locally\./);
		};

		const result = await host.send(thread.id, "Please identify locally.", { attachments: [image] });
		assert.ok(result.runId);
		await ended;
		assert.equal(calls[0]?.provider, "test-local");
		assert.ok(containsImage(calls[0]!.messages));
		assert.equal((await host.runToEnd(thread.id, "Continue the conversation.")).state, "done");
		assert.equal(calls[1]?.provider, "test-cloud");
		assertCloudSafe(calls[1]!.messages);
		host.unload(thread.id);

		const reopened = await host.load(thread.id);
		assert.notEqual(reopened, initial);
		assert.ok(reopened.localOnlyMedia.has(image.attachmentId));
		const agent = reopened.session.agent;
		const original = [...reopened.session.messages];
		const before = JSON.stringify(original);
		assert.ok(containsImage(convertToLlm(original)));
		assert.ok(before.includes(tag));

		const prepared = await agent.prepareRequest!({ model: cloud, thinkingLevel: "low", context: { messages: original } });
		assert.ok(prepared?.context);
		assertCloudSafe(convertToLlm(prepared.context.messages));
		const toolResult = { role: "toolResult" as const, toolCallId: "review", toolName: "review", isError: false, timestamp: Date.now(),
			content: [{ type: "text" as const, text: "Review\n" + tag }, { type: "image" as const, ...pasted }] };
		const transformed = await agent.transformContext!([...original, toolResult]);
		assertCloudSafe(convertToLlm(transformed));
		assert.deepEqual(transformed.at(-1), { ...toolResult, content: [{ type: "text", text: "Review" }] });
		assert.equal(toolResult.content.length, 2);
		const stream = await agent.streamFunction(cloud, normalizeContext({ messages: convertToLlm(original) }));
		await stream.result();
		assert.equal(calls[2]?.provider, "test-cloud");
		assertCloudSafe(calls[2]!.messages);
		assert.equal(JSON.stringify(reopened.session.messages), before);

		assert.equal((await host.runToEnd(thread.id, "A follow-up after reopening.")).state, "done");
		assertCloudSafe(calls[3]!.messages);
		agent.state.model = local;
		assert.equal((await host.runToEnd(thread.id, "Review the first image again.")).state, "done");
		assert.equal(calls[4]?.provider, "test-local");
		assert.ok(containsImage(calls[4]!.messages));
	} finally { host.dispose(); f.close(); }
});

test("private scene review frames stay local across derived tool calls and session reload", { timeout: 10_000 }, async () => {
	const f = fixture();
	const host = createHost(f);
	try {
		const runtime = await ModelRuntime.create({ authPath: join(f.app.paths.pi, "auth.json"), refreshOnCreate: false });
		host.runtime = runtime;
		const received = new Map<string, Message[]>();
		const provider = (name: string, baseUrl: string) => {
			const fake = createFauxCore({ provider: name, api: name, models: [{ id: "vision", input: ["text", "image"] }] });
			const model = { ...fake.getModel(), baseUrl };
			const respond = (context: { messages: Message[] }) => {
				received.set(name, context.messages);
				return fauxAssistantMessage("Received");
			};
			fake.setResponses([respond, respond]);
			runtime.registerProvider(name, { api: model.api, apiKey: "test-key", baseUrl, models: [model], streamSimple: fake.streamSimple });
			return model;
		};
		const cloud = provider("test-cloud", "https://vision.example/v1");
		const local = provider("test-local", "http://127.0.0.1:11434/v1");
		f.app.setConfig("models.roles", { chat: ["test-cloud/vision"], background: ["test-local/vision"] });
		const thread = host.createThread("Private scene review");
		const { attachmentId } = saveChatAttachment(f.app, png, thread.id);
		const tag = "[attached image id=" + attachmentId + "]";
		const timestamp = Date.now();
		const runId = "r1";
		const artifactId = "cropped-private-artifact";
		const originalArtifactId = "original-private-artifact";
		const reviewPath = join(f.app.paths.workspace, "scene", "review.jpg");
		const prepareDetails = { output: {
			runId,
			items: [{ sourceId: attachmentId, sourceAttachmentId: attachmentId, artifactId, originalArtifactId }],
			frames: [reviewPath],
		} };
		const prepare = fauxToolCall("scene_finder_prepare", { attachmentIds: [attachmentId] }, { id: "prepare-scene" });
		const followUp = fauxToolCall("scene_finder_review", { runId }, { id: "review-scene" });
		const review = (call: typeof prepare, text: string, details?: Extract<Message, { role: "toolResult" }>["details"]): Message => ({
			role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp, isError: false, details,
			content: [{ type: "text", text }, { type: "image", ...pasted }],
		});
		const history: Message[] = [
			{ role: "user", timestamp, content: [{ type: "text", text: "Please identify locally.\n\n" + tag }, { type: "image", ...pasted }] },
			fauxAssistantMessage(prepare, { stopReason: "toolUse" }),
			review(prepare, "Prepared a review frame.", prepareDetails),
			fauxAssistantMessage("I reviewed the frame.\n\n" + tag),
			{ role: "user", timestamp, content: "Can you review the crop again?" },
			fauxAssistantMessage(followUp, { stopReason: "toolUse" }),
			review(followUp, "Reviewed the crop."),
		];
		const initial = await host.load(thread.id);
		initial.localOnlyMedia.add(attachmentId);
		initial.sessionManager!.appendCustomEntry("reelix.local-only-media", { attachmentIds: [attachmentId] });
		for (const message of history) initial.sessionManager!.appendMessage(message);
		initial.session.agent.state.messages = history;

		const imageCount = (messages: Message[]) => messages.flatMap(({ content }) =>
			Array.isArray(content) ? content.filter(({ type }) => type === "image") : []).length;
		const assertCloudSafe = (projectedMessages: typeof initial.session.messages) => {
			const messages = convertToLlm(projectedMessages);
			assert.equal(imageCount(messages), 0);
			assert.equal(JSON.stringify(projectedMessages).includes(attachmentId), false);
			const preparedCall = messages.filter((message) => message.role === "assistant")
				.flatMap(({ content }) => content).find((part) => part.type === "toolCall" && part.id === prepare.id);
			assert.deepEqual(preparedCall?.type === "toolCall" && preparedCall.arguments, { attachmentIds: ["[local-only]"] });
			assert.deepEqual(messages.filter((message) => message.role === "toolResult").map(({ content }) => content), [
				[{ type: "text", text: "Prepared a review frame." }],
				[{ type: "text", text: "Reviewed the crop." }],
			]);
			assert.ok(messages.some((message) => message.role === "assistant" && message.content.some((part) =>
				part.type === "text" && part.text === "I reviewed the frame.")));
		};
		const assertLocalHistory = (projectedMessages: typeof initial.session.messages) => {
			const messages = convertToLlm(projectedMessages);
			assert.equal(imageCount(messages), 3);
			const preparedResult = messages.find((message) => message.role === "toolResult");
			assert.equal(preparedResult?.toolCallId, prepare.id);
			assert.deepEqual(preparedResult.details, prepareDetails);
		};
		const verify = async (rt: typeof initial) => {
			const { agent, messages } = rt.session;
			const before = JSON.stringify(messages);
			assert.ok(rt.localOnlyMedia.has(attachmentId));
			assertLocalHistory(messages);
			assert.ok(before.includes(tag));
			const prepared = await agent.prepareRequest!({ model: cloud, thinkingLevel: "off", context: { messages } });
			assert.ok(prepared?.context);
			assertCloudSafe(prepared.context.messages);
			assertCloudSafe(await agent.transformContext!(messages));
			await (await agent.streamFunction(cloud, normalizeContext({ messages: convertToLlm(messages) }))).result();
			assertCloudSafe(received.get(cloud.provider)!);

			const model = agent.state.model;
			agent.state.model = local;
			const localRequest = await agent.prepareRequest!({ model: local, thinkingLevel: "off", context: { messages } });
			assertLocalHistory(localRequest?.context?.messages ?? messages);
			assertLocalHistory(await agent.transformContext!(messages));
			await (await agent.streamFunction(local, normalizeContext({ messages: convertToLlm(messages) }))).result();
			assertLocalHistory(received.get(local.provider)!);
			agent.state.model = model;
			assert.equal(JSON.stringify(rt.session.messages), before);
		};
		await verify(initial);
		host.unload(thread.id);
		const reopened = await host.load(thread.id);
		assert.notEqual(reopened, initial);
		await verify(reopened);
	} finally { host.dispose(); f.close(); }
});

test("a first-turn local-only image note persists its privacy marker without a vision model", async () => {
	const f = fixture();
	const host = createHost(f);
	try {
		await host.init();
		const thread = host.createThread("Privacy without vision");
		const attachment = saveChatAttachment(f.app, png);
		const { prepared } = recordSceneSearch(f.app);
		await host.send(thread.id, "Do not let this leave my device.", { attachments: [attachment] });
		host.unload(thread.id);
		const reopened = await host.load(thread.id);
		assert.deepEqual([...reopened.localOnlyMedia], [attachment.attachmentId]);
		assert.equal(host.history(thread.id)[0]?.text, "Do not let this leave my device.");
		await host.send(thread.id, "What movie is this?", { attachments: [attachment] });
		assert.deepEqual(prepared, []);
		await host.send(thread.id, "/id", { attachments: [attachment] });
		assert.deepEqual(prepared, [[attachment.attachmentId]]);
	} finally { host.dispose(); f.close(); }
});

test("without vision only clear scene-identification requests send attached images to Scene Finder", async () => {
	const f = chat(false, false);
	try {
		const { prepared, searched } = recordSceneSearch(f.app);
		for (const text of [
			"What does this screenshot show?", "What does this error show?", "Why is this setting broken?",
			"Which setting does this movie app screenshot show?", "Identify this receipt screenshot",
			"Identify this movie in my collection",
			"帮我看看这个报错截图", "Que montre cette capture d'écran ?", "Что на этом скриншоте?",
			"What movie is this screenshot from? Do not upload it anywhere.",
			"Do not identify this scene. Just translate the text.",
			"What movie is this in my PayPal activity? Do not upload it.",
			"这是哪部电影？不要上传截图。", "Quel est ce film ? Ne téléversez pas la capture.",
			"Что это за фильм? Не загружайте снимок.",
			"What movie is this? No external search.",
			"What movie is this? Do not use online services.",
			"What movie is this? Keep this local.",
			"这是哪部电影？请不要把图片上传到网上。",
			"Quel est ce film ? Ne l’envoyez pas en ligne.",
			"Что это за фильм? Не загружать в интернет.",
			"Quel est ce film ? N’envoyez pas l’image.",
			"Что это за фильм? Оставьте это локально.",
			...localOnlyRequests,
		]) {
			await f.host.send(f.thread.id, text, { images: [pasted] });
			assert.equal(f.notes.at(-1).content, tr(f.app, "chat.media.unavailable"), text);
			assert.equal(f.notes.at(-1).details.confirmation, false, text);
			assert.equal(prepared.length, 0, text);
			assert.equal(searched.length, 0, text);
		}
		for (const text of [
			"Identify this frame from the error log", "Identify this scene in the billing settings",
			"Identifiez cette scène dans le journal d’erreurs", "Определи этот кадр из журнала ошибок",
			"这个错误在几分几秒出现？", "Which movie is this receipt for?",
			"Which episode is this error affecting?", "识别这张发票上哪部电影退款了",
			"Which movie is this billing statement for?", "What movie is this charge for?",
			"这笔扣款是哪部电影的？", "Identifiez cette scène dans les paramètres", "Which movie is this voucher for?",
			"Which movie is this gift for?", "What movie is this in my collection?",
			"What movie is this in my PayPal activity?", "这笔转账是哪部电影的？", "这是哪部电影的扣费？",
			"Quel est ce film sur mon virement ?", "Что за фильм указан в переводе денег?",
			"What movie is this? Please check carefully.", "What movie is this script based on?",
			"Can you identify this movie for me?", "我想知道这是哪部电影",
			"Je me demande quel est ce film ?", "Подскажи что это за фильм?",
		]) {
			await f.host.send(f.thread.id, text, { images: [pasted] });
			assert.equal(f.notes.at(-1).content, tr(f.app, "chat.media.confirm"), text);
			assert.equal(f.notes.at(-1).details.confirmation, true, text);
			assert.equal(prepared.length, 0, text);
			assert.equal(searched.length, 0, text);
		}
		await f.host.send(f.thread.id, "/id");
		assert.match(f.notes.at(-1).content, /Found a scene/);
		const explicit = ["/id", "/id@ReelixBot Which movie is this receipt for?", "/id What movie is this? No external search.", "What movie is this screenshot from?", "Which TV series is this?", "Identify this frame", "这是什么剧？", "这是哪部电影？", "哪一集？", "几分几秒？", "De quel film vient cette image ?", "Quel est cet épisode ?", "Что это за фильм?", "Из какого сериала этот кадр?"];
		for (const text of explicit) {
			await f.host.send(f.thread.id, text, { images: [pasted] });
			assert.match(f.notes.at(-1).content, /Found a scene/, text);
		}
		assert.equal(prepared.length, explicit.length + 1);
		assert.equal(searched.length, explicit.length + 1);
		assert.equal(f.prompts.length, 0);
	} finally { f.close(); }
});

test("first-turn image confirmation and search survive unload, with expired originals localized in history", async () => {
	const f = fixture();
	const host = createHost(f);
	try {
		await host.init();
		const thread = host.createThread("Scene");
		const { prepared, searched } = recordSceneSearch(f.app);
		const attachment = saveChatAttachment(f.app, png);
		await host.send(thread.id, "", { attachments: [attachment] });
		assert.equal(prepared.length, 0);
		const before = host.history(thread.id);
		const attachments = [{ id: attachment.attachmentId, url: `/api/threads/${thread.id}/attachments/${attachment.attachmentId}` }];
		assert.deepEqual(before, [
			{ role: "user", text: "", images: 1, attachments },
			{ role: "assistant", text: tr(f.app, "chat.media.confirm"), tools: [] },
		]);
		const file = host.getThread(thread.id)!.session_file!;
		assert.ok(existsSync(file));
		host.unload(thread.id);
		assert.deepEqual(host.history(thread.id), before);
		const saved = SessionManager.open(file, f.app.paths.sessions, f.app.paths.workspace);
		assert.ok(!JSON.stringify(convertToLlm(saved.buildSessionContext().messages)).includes(attachment.attachmentId));
		assert.equal(readChatAttachment(f.app, attachment.attachmentId, thread.id).sha256, attachment.sha256);

		await host.send(thread.id, "yes");
		assert.deepEqual(prepared, [[attachment.attachmentId]]);
		assert.deepEqual(searched, [["frame"]]);
		const confirmed = host.history(thread.id);
		assert.deepEqual(confirmed.slice(0, 2), before);
		assert.deepEqual(confirmed[2], { role: "user", text: "yes", images: 1, attachments });
		assert.match(confirmed[3]!.text, /Found a scene/);
		host.unload(thread.id);
		assert.deepEqual(host.history(thread.id), confirmed);

		const manager = SessionManager.open(file, f.app.paths.sessions, f.app.paths.workspace);
		const missing = saveChatAttachment(f.app, png, thread.id);
		manager.appendMessage({ role: "user", content: `Another image\n[attached image id=${missing.attachmentId}]`, timestamp: Date.now() });
		const sidecar = join(dirname(attachment.path), `${attachment.attachmentId}.meta.json`);
		const expired = new Date(Date.now() - 14 * 86_400_000 - 1000).toISOString();
		writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(readFileSync(sidecar, "utf8")), createdAt: expired }));
		rmSync(missing.path);
		assert.ok(existsSync(attachment.path));
		assert.equal(hasChatAttachment(f.app, attachment.attachmentId), false);
		assert.equal(hasChatAttachment(f.app, missing.attachmentId), false);
		f.app.setConfig("language", "fr");
		const history = host.history(thread.id);
		const notice = tr(f.app, "chat.media.expired");
		assert.match(notice, /Une image originale/);
		assert.deepEqual(history[0], { role: "user", text: notice, images: 1 });
		assert.deepEqual(history[2], { role: "user", text: `yes\n\n${notice}`, images: 1 });
		assert.deepEqual(history[4], { role: "user", text: `Another image\n\n${notice}`, images: 1 });
	} finally { host.dispose(); f.close(); }
});

test("chat attachments require owner authentication and are served only to their own thread", async () => {
	const f = fixture();
	const host = createHost(f);
	try {
		f.app.setSecret("web.password_hash", "test");
		const cookie = makeSessionCookie(f.app, false).split(";")[0]!;
		const api = webApp({ app: f.app, host, jobs: {} as never });
		const thread = host.createThread("Own thread");
		const other = host.createThread("Other thread");
		const image = saveChatAttachment(f.app, png, thread.id);
		const route = (threadId: string, id = image.attachmentId) => "/api/threads/" + threadId + "/attachments/" + id;
		assert.equal((await api.request(route(thread.id))).status, 401);
		assert.equal((await api.request(route(thread.id), { headers: { cookie, "sec-fetch-dest": "iframe" } })).status, 403);
		assert.equal((await api.request(route(thread.id), { headers: { cookie, origin: "https://other.example" } })).status, 403);
		const response = await api.request(route(thread.id), { headers: { cookie } });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), "image/png");
		assert.equal(response.headers.get("cache-control"), "private, max-age=86400");
		assert.equal(response.headers.get("x-content-type-options"), "nosniff");
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
		for (const path of [route(other.id), route("missing"), route(thread.id, "invalid")]) {
			assert.equal((await api.request(path, { headers: { cookie } })).status, 404, path);
		}
		const sidecar = join(dirname(image.path), image.attachmentId + ".meta.json");
		const expired = new Date(Date.now() - 15 * 86_400_000).toISOString();
		writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(readFileSync(sidecar, "utf8")), createdAt: expired }));
		assert.equal((await api.request(route(thread.id), { headers: { cookie } })).status, 404);
	} finally { host.dispose(); f.close(); }
});

test("file attachments validate upload paths and expose verified metadata in runs, steering and pending notes", async () => {
	const f = chat(true, false);
	try {
		const dir = join(f.app.paths.workspace, "uploads", "2026-01-01");
		const path = join(dir, "012345-film.srt");
		const name = "Film [1080p].srt";
		const body = "subtitle bytes\n";
		const file = { name, size: Buffer.byteLength(body) };
		mkdirSync(dir, { recursive: true });
		writeFileSync(path, body);
		assert.deepEqual(resolveUploadedFile(f.app, path, "/ignored/" + name), { path, ...file });
		assert.equal(resolveUploadedFile(f.app, path, "subtitle\nname.srt").name, "subtitle name.srt");
		const separatorPath = join(dir, "scene\u2028two\u2029subtitles.srt");
		writeFileSync(separatorPath, body);
		for (const uploadName of [undefined, "scene\u2028two\u2029subtitles.srt"]) {
			assert.equal(resolveUploadedFile(f.app, separatorPath, uploadName).name, "scene two subtitles.srt");
		}
		const outsideUploads = join(f.app.paths.workspace, "not-uploaded.srt");
		const outsideWorkspace = join(f.root, "not-in-workspace.srt");
		writeFileSync(outsideUploads, body);
		writeFileSync(outsideWorkspace, body);
		const link = join(dir, "file-link.srt");
		symlinkSync(path, link);
		const dirLink = join(dirname(dir), "dir-link");
		symlinkSync(dir, dirLink);
		for (const invalid of [outsideUploads, outsideWorkspace, join(dirLink, "012345-film.srt"), link, dir, dir + "/../../not-uploaded.srt", join(dir, "missing.srt"), ""]) {
			await assert.rejects(f.host.send(f.thread.id, "", { files: [{ path: invalid }] }), { code: "not_found" });
		}
		const image = saveChatAttachment(f.app, png);
		await assert.rejects(f.host.send(f.thread.id, "", { files: [{ path: image.path }] }), { code: "invalid_input" });
		const many = Array.from({ length: 11 }, (_, i) => {
			const path = join(dir, i + ".srt");
			writeFileSync(path, body);
			return { path };
		});
		await assert.rejects(f.host.send(f.thread.id, "", { files: many }), { code: "invalid_input" });
		assert.equal(f.prompts.length, 0);

		const files = [{ path, name, size: 999 }, { path: dir + "/./012345-film.srt", name: "Duplicate.srt" }];
		f.session.prompt = async (text) => { f.session.messages.push({ role: "user", content: text }); };
		const { runId } = await f.host.send(f.thread.id, "", { files });
		await delay(0);
		assert.ok(runId);
		assert.deepEqual(f.session.messages[0], { role: "user", content: "[attached file " + JSON.stringify({ path, ...file }) + "]" });
		assert.equal(f.app.db.prepare("SELECT prompt FROM runs WHERE id = ?").get(runId)?.prompt, "");
		assert.deepEqual(f.host.history(f.thread.id), [{ role: "user", text: "", images: undefined, files: [file] }]);
		const assertEvent = (text: string) => {
			const event = f.events.filter((e) => e.type === "user_message").at(-1);
			assert.equal(event.text, text);
			assert.deepEqual(event.files, [file]);
			assert.ok(!JSON.stringify(event).includes(f.app.paths.workspace));
		};
		assertEvent("");

		f.rt.running = true;
		await f.host.send(f.thread.id, "One more", { files });
		assert.equal(f.steers[0]?.text, "One more\n[attached file " + JSON.stringify({ path, ...file }) + "]");
		assertEvent("One more");
		let answered = false;
		Object.assign(f.rt, { pendingAsk: { req: { kind: "text", id: "q" }, resolve: () => { answered = true; } } });
		assert.deepEqual(await f.host.send(f.thread.id, "", { files }), { queued: true });
		assert.equal(answered, false);
		assert.deepEqual(f.notes.at(-1)?.details.files, [file]);
		assert.deepEqual(f.host.history(f.thread.id).at(-1), { role: "user", text: "", files: [file] });
		assertEvent("");
	} finally { f.close(); }
});

test("stored file tags with Unicode line separators hide the path and clean the filename after reload", async () => {
	const f = fixture();
	const host = createHost(f);
	try {
		await host.init();
		const thread = host.createThread("Legacy file tag");
		const rt = await host.load(thread.id);
		const name = "scene\u2028two\u2029subtitles.srt";
		const path = join(f.app.paths.workspace, "uploads", "2026-01-01", name);
		const tag = "[attached file " + JSON.stringify({ path, name, size: 42 }) + "]";
		rt.sessionManager!.appendMessage({ role: "user", content: "Read this.\n" + tag, timestamp: Date.now() });
		rt.sessionManager!.appendMessage(fauxAssistantMessage("Received"));
		host.unload(thread.id);
		assert.notEqual(await host.load(thread.id), rt);
		const message = host.history(thread.id)[0];
		assert.deepEqual(message, { role: "user", text: "Read this.", images: undefined, files: [{ name: "scene two subtitles.srt", size: 42 }] });
		assert.ok(!JSON.stringify(message).includes(f.app.paths.workspace));
		assert.equal(threadTitleFromMessage(tag), "");
	} finally { host.dispose(); f.close(); }
});

test("legacy dropped files are rendered without their upload paths in all four languages", () => {
	const f = chat(false, false);
	try {
		const path = "/data/workspace/uploads/2026-01-01/012345-Deleted scene.srt";
		const name = "Deleted scene [1080p].srt";
		const lines = [
			"I dropped a file at " + path + " (" + name + ", 2 KB).",
			"我上传了一个文件到 " + path + "（" + name + "，2 KB）。",
			"J’ai déposé un fichier dans " + path + " (" + name + ", 2 KB).",
			"Я загрузил файл в " + path + " (" + name + ", 2 KB).",
			"J’ai déposé un fichier dans " + path + " (" + name + ", 1,2 Ko).",
			"J’ai déposé un fichier dans " + path + " (" + name + ", 1\u202f234,5 Mo).",
			"Я загрузил файл в " + path + " (" + name + ", 1,2 КБ).",
			"Я загрузил файл в " + path + " (" + name + ", 1\u00a0234,5 МБ).",
		];
		const imageLine = "I dropped a file at " + path.replace(/\.srt$/, ".png") + " (Still.png, 2 KB).";
		for (const line of lines) f.session.messages.push({ role: "user", content: "Read the subtitle.\n" + line });
		f.session.messages.push({ role: "user", content: [{ type: "text", text: imageLine }, { type: "image", ...pasted }] });
		f.session.messages.push({ role: "user", content: imageLine });
		const history = f.host.history(f.thread.id);
		for (const message of history.slice(0, lines.length)) assert.deepEqual(message, { role: "user", text: "Read the subtitle.", images: undefined, files: [{ name }] });
		assert.deepEqual(history[lines.length], { role: "user", text: "", images: 1, attachments: [{ url: "data:image/png;base64," + pasted.data }] });
		assert.deepEqual(history[lines.length + 1], { role: "user", text: "", images: undefined, files: [{ name: "Still.png" }] });
		for (const line of lines) assert.equal(threadTitleFromMessage(line), "");
	} finally { f.close(); }
});

test("upload-only messages keep the default title and later user text names the thread", async () => {
	const f = fixture();
	const host = createHost(f);
	try {
		await host.init();
		f.app.setSecret("web.password_hash", "test");
		const cookie = makeSessionCookie(f.app, false).split(";")[0]!;
		const api = webApp({ app: f.app, host, jobs: {} as never });
		const thread = host.createThread("New chat");
		const attachment = saveChatAttachment(f.app, png);
		const form = new FormData();
		form.append("file", new File(["1\n00:00:00,000 --> 00:00:01,000\nHello\n"], "Scene [1080p].srt"));
		const upload = await api.request("/api/upload", { method: "POST", headers: { cookie }, body: form });
		assert.equal(upload.status, 200);
		const { path, name, size } = await upload.json() as { path: string; name: string; size: number };
		const send = (message: object) => api.request("/api/threads/" + thread.id + "/messages", {
			method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(message),
		});
		const fileTag = "[attached file " + JSON.stringify({ path, name, size }) + "]";
		const legacy = "I dropped a file at " + path + " (" + name + ", 39 B).";
		assert.equal(threadTitleFromMessage(legacy + "\n" + fileTag + "\n[attached image id=" + attachment.attachmentId + "]"), "");
		const uploadOnly = await send({ files: [{ path, name, size: size + 1 }], attachments: [attachment] });
		assert.equal(uploadOnly.status, 200);
		assert.equal(host.getThread(thread.id)?.name, "New chat");
		host.unload(thread.id);
		assert.deepEqual(host.history(thread.id)[0], {
			role: "user", text: "", images: 1, files: [{ name, size }],
			attachments: [{ id: attachment.attachmentId, url: "/api/threads/" + thread.id + "/attachments/" + attachment.attachmentId }],
		});
		const legacyPost = await send({ text: legacy, files: [{ path, name }] });
		assert.equal(legacyPost.status, 200);
		await delay(0);
		assert.equal(host.getThread(thread.id)?.name, "New chat");
		assert.equal((await send({ text: "  Read   this\nsubtitle.  \n" + fileTag, files: [{ path, name }] })).status, 200);
		assert.equal(host.getThread(thread.id)?.name, "Read this subtitle.");
		await delay(0);
	} finally { host.dispose(); f.close(); }
});

test("chat preserves mixed attachment order and accepts at most four unique images", async () => {
	const f = chat(true, false);
	try {
		const data = Array.from({ length: 5 }, (_, i) => Buffer.concat([png, Buffer.from([i])]));
		const inline = data.map((bytes) => ({ ...pasted, data: bytes.toString("base64") }));
		const refs = [saveChatAttachment(f.app, data[3]!), saveChatAttachment(f.app, data[1]!)];
		await assert.rejects(f.host.send(f.thread.id, "Five", { attachments: refs, images: inline }), { code: "invalid_input", message: /4 images/ });
		assert.equal(readChatAttachment(f.app, refs[0]!.attachmentId).threadId, undefined);
		assert.equal(f.prompts.length, 0);
		await f.host.send(f.thread.id, "Four", { attachments: refs, images: [inline[0]!, inline[1]!, inline[2]!, inline[0]!, inline[1]!] });
		await delay(0);
		const prompt = f.prompts[0]!;
		assert.deepEqual(prompt.options.images.map((image: typeof pasted) => image.data), inline.slice(0, 4).map((image) => image.data));
		const ids = [...prompt.text.matchAll(/\[attached image id=([^\]]+)\]/g)].map((tag) => tag[1]);
		assert.equal(ids[1], refs[1]!.attachmentId);
		assert.equal(ids[3], refs[0]!.attachmentId);
		await f.host.send(f.thread.id, "Refs only", { attachments: refs });
		assert.deepEqual(f.prompts[1]!.options.images.map((image: typeof pasted) => image.data), [inline[3]!.data, inline[1]!.data]);
	} finally { f.close(); }
});

test("steering, a pending question, and a refused prompt retain the managed image tag or note", async () => {
	const f = chat(true, false);
	try {
		f.rt.running = true;
		await f.host.send(f.thread.id, "One more", { images: [pasted] });
		assert.match(f.steers[0]!.text, /\[attached image id=/);
		assert.equal(f.steers[0]!.images.length, 1);
		let answered = false;
		Object.assign(f.rt, { pendingAsk: { req: { kind: "text", id: "q" }, resolve: () => { answered = true; } } });
		await f.host.send(f.thread.id, "", { images: [pasted] });
		assert.equal(answered, false);
		assert.equal(f.notes[0]?.details.attachmentIds.length, 1);
		Object.assign(f.rt, { pendingAsk: undefined, running: false });
		f.session.prompt = async () => { throw new Error("No API key for fake/primary"); };
		await f.host.send(f.thread.id, "Try this", { images: [pasted] });
		await delay(0);
		assert.match(f.refused[0]?.content, /Try this\n\[attached image id=/);
	} finally { f.close(); }
});

test("ModelRouter skips text-only models without resting them, validates image limits, and caps calls at three", async () => {
	const f = fixture();
	const calls: string[] = [];
	const models = ["text", "one", "two", "three", "four"].map((id) => ({ provider: "demo", id, input: id === "text" ? ["text"] : ["text", "image"] }));
	let succeed = false;
	const runtime = {
		getModel: (_provider: string, id: string) => models.find((m) => m.id === id),
		getAvailableSnapshot: () => models,
		async completeSimple(model: (typeof models)[number], ctx: any) {
			calls.push(model.id);
			assert.deepEqual(ctx.messages[0].content, [{ type: "text", text: "Find the scene" }, { type: "image", mimeType: "image/png", data: png.toString("base64") }]);
			if (!succeed) return { stopReason: "error", errorMessage: "429 rate limited" };
			return { content: [{ type: "text", text: "A scene" }], usage: { totalTokens: 20 } };
		},
	};
	const router = new ModelRouter(f.app, () => runtime);
	const options = { scope: "chat" as const, images: [{ data: png, mimeType: "image/png" as const }] };
	const complete = (images?: ModelImage[], maxAttempts?: number) => router.complete("chat", "System", "Find the scene", { ...options, images: images ?? options.images, maxAttempts });
	try {
		f.app.setConfig("models.roles.chat", models.map((m) => `demo/${m.id}`));
		await assert.rejects(complete(), (error: unknown) => error instanceof ModelsUnavailable && error.failures[0]?.capability === "images");
		assert.deepEqual(calls, ["one", "two", "three"]);
		assert.equal(router.isResting("demo/text"), false);
		await assert.rejects(complete(Array(5).fill(options.images[0])), /4 images/);
		await assert.rejects(complete([{ ...options.images[0], data: new Uint8Array(MAX_IMAGE_BYTES + 1) }]), /8 MB/);
		await assert.rejects(complete(Array(3).fill({ ...options.images[0], data: new Uint8Array(6 * 1024 * 1024) })), /16 MB/);
		assert.equal(calls.length, 3);
		await assert.rejects(complete(undefined, 0), ModelsUnavailable);
		assert.equal(calls.length, 4);
		await assert.rejects(complete(undefined, 2), ModelsUnavailable);
		assert.equal(calls.length, 6);
		await assert.rejects(complete(undefined, 20), ModelsUnavailable);
		assert.equal(calls.length, 9);
		router.ok("demo/four");
		succeed = true;
		f.app.setConfig("models.roles.chat", []);
		const result = await complete();
		assert.equal(result.model, "demo/four");
		assert.equal(result.skipped[0]?.capability, "images");
		assert.equal(router.isResting("demo/text"), false);
	} finally { f.close(); }
});

function fixturePlugin(root: string, id: string, manifest: object, source: string): string {
	const dir = join(root, id);
	mkdirSync(dir);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: id, version: "1.0.0", type: "module", reelix: { id, api: 0, entry: "index.ts", ...manifest } }));
	writeFileSync(join(dir, "index.ts"), source);
	return dir;
}

test("plugin media deletion stays within its artifact runs and title lookup requires a video for inLibrary", async () => {
	const f = fixture();
	const dir = fixturePlugin(f.root, "media-owner", { runtime: "process", uses: { media: true, operations: { clear: "write", title: "read" } } }, `
		import { definePlugin, Type } from "@reelix/plugin";
		export default definePlugin({ async activate(ctx) {
			await ctx.operation({ name: "clear", summary: "Delete artifacts", effect: "write", input: Type.Object({ runId: Type.Optional(Type.String()) }),
				run: (input) => ctx.media.deleteArtifacts(input.runId === undefined ? undefined : input) });
			await ctx.operation({ name: "title", summary: "Read a title", effect: "read", input: Type.Object({ id: Type.String() }),
				run: async ({ id }) => (await ctx.reelix.read.title(id)) ?? null });
		} });
	`);
	const plugins = await startPlugins([dir], { app: f.app });
	try {
		const artifacts = join(f.app.paths.cache, "plugin-artifacts");
		const own = join(artifacts, "media-owner");
		const other = join(artifacts, "other", "remote", "image.jpg");
		const first = join(own, "first", "image.jpg");
		const second = join(own, "second", "image.jpg");
		for (const path of [first, second, other]) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, png);
		}
		symlinkSync(dirname(other), join(own, "linked-run"));
		symlinkSync(other, join(dirname(first), "linked-file.jpg"));
		const run = async (name: string, input: object) => (await runOperation(f.app, `media-owner.${name}`, input, { actor: "owner:web" })).output;
		await assert.rejects(run("clear", { runId: "../other" }), /Invalid media identifier/);
		assert.deepEqual(await run("clear", { runId: "linked-run" }), { deleted: 0 });
		assert.deepEqual(await run("clear", { runId: "first" }), { deleted: 2 });
		assert.equal(existsSync(dirname(first)), false);
		assert.equal(existsSync(second), true);
		assert.deepEqual(await run("clear", {}), { deleted: 1 });
		assert.deepEqual(await run("clear", {}), { deleted: 0 });
		assert.equal(existsSync(dirname(second)), false);
		assert.deepEqual(readFileSync(other), png);

		const id = "tv:100";
		assert.equal(await run("title", { id }), null);
		insertTitle(f.app, { id, kind: "tv", tmdb_id: 100, name: "A Show" });
		const add = f.app.db.prepare("INSERT INTO files (title_id, dest, kind, created_at) VALUES (?, ?, ?, datetime('now'))");
		add.run(id, join(f.library, "show.srt"), "subtitle");
		const expected = { id, name: "A Show", series: true };
		assert.deepEqual(await run("title", { id }), { ...expected, inLibrary: false });
		add.run(id, join(f.library, "show.mkv"), "video");
		assert.deepEqual(await run("title", { id }), { ...expected, inLibrary: true });
	} finally { await plugins.close(); f.close(); }
});

test("Channel preserves TimeoutError on already-aborted and later-aborted signals", async () => {
	const reason = new DOMException("Caller deadline exceeded", "TimeoutError");
	const sender = new Channel({ send: (message) => receiver.receive(structuredClone(message)) });
	const receiver = new Channel({
		send: (message) => sender.receive(structuredClone(message)),
		exports: {
			async check(signal: AbortSignal) {
				if (!signal.aborted) await once(signal, "abort");
				assert.ok(signal.reason instanceof DOMException);
				assert.equal(signal.reason.name, "TimeoutError");
				assert.equal(signal.reason.message, reason.message);
			},
		},
	});
	await sender.call("check", [AbortSignal.abort(reason)]);
	const controller = new AbortController();
	const pending = sender.call("check", [controller.signal]);
	controller.abort(reason);
	await pending;
});

for (const runtime of ["in-process", "process"] as const) {
	test(`TMDB title operations honor a 150 ms plugin deadline in ${runtime}`, { timeout: 5000 }, async (t) => {
		const f = fixture();
		const paths: string[] = [];
		const tmdb = createServer((req) => { paths.push((req.url ?? "").split("?")[0]!); });
		t.after(async () => {
			await new Promise<void>((resolve) => {
				tmdb.close(() => resolve());
				tmdb.closeAllConnections();
			});
			f.close();
		});
		tmdb.listen(0, "127.0.0.1");
		await once(tmdb, "listening");
		const address = tmdb.address();
		assert.ok(address && typeof address !== "string");
		f.app.setConfig("tmdb.base_url", `http://127.0.0.1:${address.port}`);
		f.app.setSecret("tmdb.api_key", "test-key");
		insertTitle(f.app, { id: "tv:100", kind: "tv", tmdb_id: 100, name: "A Show" });
		f.app.db.prepare("INSERT INTO tmdb_seasons (tmdb_id, season, language, json, fetched_at) VALUES (?, ?, ?, ?, ?)")
			.run(100, 1, f.app.tmdb().language, JSON.stringify({ episodes: [{ episode_number: 1 }] }), "2000-01-01T00:00:00.000Z");

		const dir = fixturePlugin(f.root, "metadata-deadline", { runtime, uses: { operations: { check: "read" }, runs: ["title.find", "title.season"] } }, `
			import { definePlugin, Type } from "@reelix/plugin";
			export default definePlugin({ async activate(ctx) {
				await ctx.operation({ name: "check", summary: "Call a metadata operation with a deadline", effect: "read",
					input: Type.Object({ operation: Type.String(), input: Type.Record(Type.String(), Type.Unknown()) }),
					run: ({ operation, input }) => ctx.reelix.run(operation, input, { timeoutMs: 150 }) });
			} });
		`);
		const plugins = await startPlugins([dir], { app: f.app });
		try {
			for (const [operation, input, path] of [
				["title.find", { query: "A Movie" }, "/search/multi"],
				["title.find", { id: "movie:100" }, "/movie/100"],
				["title.find", { query: "tt1234567" }, "/find/tt1234567"],
				["title.season", { id: "tv:100", season: 1 }, "/tv/100/season/1"],
			] as const) {
				const started = performance.now();
				await assert.rejects(runOperation(f.app, "metadata-deadline.check", { operation, input }, { actor: "owner:web" }), {
					message: /^The operation was aborted due to timeout$/,
					name: "TimeoutError",
				});
				const elapsed = performance.now() - started;
				assert.ok(elapsed < 1500, `${operation} took ${Math.round(elapsed)} ms`);
				assert.equal(paths.at(-1), path);
			}
			if (runtime === "in-process") {
				const signal = AbortSignal.timeout(150);
				await assert.rejects(runOperation(f.app, "title.season", { id: "tv:100", season: 1 }, { actor: "owner:web", signal }),
					(err) => err === signal.reason, "cancelling a season refresh must reject even with a stale cached copy");
			}
		} finally { await plugins.close(); }
	});

	test(`Scene Finder seam bytes, cancellation, and caller deadlines cross ${runtime} plugins`, async () => {
		const f = fixture();
		const seam = "scene-finder:provider@1";
		const probe = "fixture.wait";
		let started = () => {};
		f.app.operations.add({ name: probe, summary: "Wait for cancellation", effect: "read", input: Type.Object({ wait: Type.Boolean() }),
			async run({ signal }, { wait }) {
				started();
				if (wait) await delay(3000, undefined, { signal });
				return { cancelled: false };
			} });
		const consumer = fixturePlugin(f.root, "scene-finder", { runtime, owns: sceneManifest.reelix.owns, uses: { operations: { check: "read" }, runs: [probe] } }, `
			import { definePlugin, Type } from "@reelix/plugin";
			export default definePlugin({ async activate(ctx) {
				await ctx.operation({ name: "check", summary: "Check seam bytes and cancellation", effect: "read",
					input: Type.Object({ buffer: Type.Optional(Type.Boolean()), stop: Type.Optional(Type.Union([Type.Literal("seam"), Type.Literal("slow-seam"), Type.Literal("operation")])), timeoutMs: Type.Optional(Type.Number()) }),
					async run({ buffer, stop, timeoutMs }) {
						if (stop === "operation") return ctx.reelix.run(${JSON.stringify(probe)}, { wait: true }, { timeoutMs });
						const jpeg = [255, 216, 255, 217];
						const imageBytes = buffer ? Buffer.from([7, ...jpeg, 8]).subarray(1, 5) : new Uint8Array(jpeg);
						return ctx.seams.call(${JSON.stringify(seam)}, "search", [{ imageBytes, mimeType: "image/jpeg", wait: stop === "seam", slow: stop === "slow-seam" }], { timeoutMs });
					} });
			} });
		`);
		const provider = fixturePlugin(f.root, "scene-provider", { runtime, requires: { plugins: { "scene-finder": "^1.0.0" } }, uses: { provides: [seam], runs: [probe] } }, `
			import { setTimeout as delay } from "node:timers/promises";
			import { definePlugin } from "@reelix/plugin";
			export default definePlugin({ async activate(ctx) {
				await ctx.provide(${JSON.stringify(seam)}, { id: "test", label: "Test", async search({ imageBytes, mimeType, wait, slow }, { signal }) {
					if (!(imageBytes instanceof Uint8Array) || Buffer.isBuffer(imageBytes) || mimeType !== "image/jpeg") throw new Error("Expected Uint8Array");
					if (slow) await delay(150);
					if (wait) {
						await ctx.reelix.run(${JSON.stringify(probe)}, { wait: false });
						try { await delay(3000, undefined, { signal }); }
						catch (e) { if (signal.aborted) return { status: "unavailable", message: "Cancelled" }; throw e; }
					}
					return { status: "ok", candidates: [{ title: [...imageBytes].join(","), provider: "test" }] };
				} });
			} });
		`);
		const plugins = await startPlugins([consumer, provider], { app: f.app });
		try {
			const call = (input: object, signal?: AbortSignal) => runOperation(f.app, "scene-finder.check", input, { actor: "owner:web", signal });
			const identity = { provider: "test", label: "Test (scene-provider)", plugin: "scene-provider" };
			for (const buffer of [false, true]) {
				const { output } = await call({ buffer });
				assert.deepEqual(output, [{ ...identity, result: { status: "ok", candidates: [{ title: "255,216,255,217", provider: "test" }] } }]);
			}
			for (const stop of ["seam", "operation"]) {
				const ready = new Promise<void>((resolve) => { started = resolve; });
				const controller = new AbortController();
				const pending = call({ stop }, controller.signal);
				await Promise.race([ready, pending.then(() => { throw new Error(`${stop} finished before cancellation`); })]);
				controller.abort();
				await assert.rejects(pending, { name: "AbortError" });
			}
			await assert.rejects(call({ stop: "operation", timeoutMs: 50 }), /aborted/i);
			await assert.rejects(call({ stop: "seam", timeoutMs: 50 }), { name: "TimeoutError" });
			const start = performance.now();
			await assert.rejects(call({ stop: "slow-seam", timeoutMs: 25 }), { name: "TimeoutError" });
			const elapsed = performance.now() - start;
			assert.ok(elapsed < 100, `Non-cooperative provider cancelled after ${Math.round(elapsed)} ms`);
		} finally { await plugins.close(); f.close(); }
	});
}

test("plugin screen upload and run enforce owner access and body limits, and pass signals and media across a process", ffmpegTest, async () => {
	const f = fixture();
	const dir = join(f.root, "media-screen");
	mkdirSync(dir);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "media-screen", version: "1.0.0", type: "module", reelix: { id: "media-screen", api: 0, runtime: "process", entry: "index.ts", screen: { entry: "screen.html", title: "Media" }, uses: { media: true, operations: { inspect: "read" } } } }));
	writeFileSync(join(dir, "screen.html"), "<!doctype html><p>Media");
	writeFileSync(join(dir, "index.ts"), `import { definePlugin, Type } from "@reelix/plugin";
		export default definePlugin({ async activate(ctx) {
			await ctx.operation({ name: "inspect", summary: "Inspect attachment", effect: "read",
				input: Type.Object({ attachmentId: Type.String() }),
				async run({ attachmentId }, call) {
					const attachment = await ctx.media.readAttachment(attachmentId);
					const thumb = await ctx.media.makeThumb({ attachmentId });
					const artifact = await ctx.media.saveArtifact({ runId: "one", bytes: attachment.bytes, mimeType: attachment.mimeType });
					const recovered = await ctx.media.readArtifact({ runId: "one", artifactId: artifact.artifactId });
					return { sha256: attachment.sha256, signal: call.signal instanceof AbortSignal, bytes: recovered.bytes.length, thumb: thumb.bytes instanceof Uint8Array, path: artifact.reviewPath };
				}
			});
		} });`);
	const plugins = await startPlugins([dir], { app: f.app });
	try {
		f.app.setSecret("web.password_hash", "test");
		const cookie = makeSessionCookie(f.app, false).split(";")[0]!;
		const api = webApp({ app: f.app, host: {} as never, jobs: {} as never });
		const prefix = "http://reelix.local/api/plugin-screens/media-screen";
		const limit = 2 * 1024 * 1024;
		const headers = { host: "reelix.local", cookie };
		const invalid = await api.request(prefix + "/run", { method: "POST", headers: { ...headers, "content-length": String(limit + 1) }, body: "{" });
		assert.equal(invalid.status, 413);
		const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(limit)); controller.enqueue(new Uint8Array(1)); controller.close(); } });
		const streamed = await api.fetch(new Request(prefix + "/run", { method: "POST", body: stream, headers, duplex: "half" } as RequestInit));
		assert.equal(streamed.status, 413);

		const upload = new FormData();
		const image = raster(160, 90, () => red);
		upload.append("file", new Blob([new Uint8Array(image)], { type: "image/png" }), "scene.png");
		assert.equal((await api.request(prefix + "/upload", { method: "POST", body: upload, headers: { host: "reelix.local" } })).status, 401);
		const response = await api.request(prefix + "/upload", { method: "POST", body: upload, headers });
		assert.equal(response.status, 200);
		const { attachmentId, sha256, thumbDataUrl, width, height } = await response.json();
		assert.match(attachmentId, /^\d{4}-\d{2}-\d{2}_/);
		assert.match(sha256, /^[a-f0-9]{64}$/);
		assert.match(thumbDataUrl, /^data:image\/jpeg;base64,/);
		assert.ok(Buffer.from(thumbDataUrl.split(",")[1], "base64").length <= 20_000);
		assert.deepEqual([width, height], [160, 90]);

		const run = await api.request(prefix + "/run", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ operation: "inspect", input: { attachmentId } }) });
		assert.equal(run.status, 200, await run.clone().text());
		const { output } = await run.json();
		assert.deepEqual([output.sha256, output.signal, output.bytes, output.thumb], [sha256, true, image.length, true]);
		const served = await api.request(`http://reelix.local/api/files?path=${encodeURIComponent(output.path)}`, { headers });
		assert.equal(served.status, 200);
		assert.equal(served.headers.get("content-type"), "image/jpeg");
		await assert.rejects(runOperation(f.app, "media-screen.inspect", { attachmentId }, { actor: "agent:another-thread" }), /unavailable|expired/);

		const standard = await api.request("http://reelix.local/api/upload", { method: "POST", body: upload, headers });
		assert.equal(standard.status, 200);
		const uploaded = await standard.json();
		assert.equal(uploaded.sha256, sha256);
		assert.equal(readChatAttachment(f.app, uploaded.attachmentId).path, uploaded.path);
	} finally { await plugins.close(); f.close(); }
});

test("a process plugin can check whether its browser provider is external", async () => {
	const f = fixture();
	const dir = join(f.root, "browser-check");
	mkdirSync(dir);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "browser-check", version: "1.0.0", type: "module", reelix: { id: "browser-check", api: 0, runtime: "process", entry: "index.ts", uses: { browser: true, operations: { check: "read" } } } }));
	writeFileSync(join(dir, "index.ts"), `import { definePlugin, Type } from "@reelix/plugin";
		export default definePlugin({ async activate(ctx) {
			await ctx.operation({ name: "check", summary: "Check browser isolation", effect: "read",
				input: Type.Object({}), run: () => ctx.browser.isExternal()
			});
		} });`);
	const plugins = await startPlugins([dir], { app: f.app });
	try {
		const check = () => runOperation(f.app, "browser-check.check", {}, { actor: "owner:web" });
		await assert.rejects(check(), /No browser is running/);
		for (const external of [false, true]) {
			const remove = f.app.seams.register("reelix:browser@1", {
				id: "fixture", label: "Fixture browser", external,
				async open() { throw new Error("The check must not open a page"); },
				async act() { throw new Error("The check must not act on a page"); },
				async close() {},
			}, {
				plugin: "fixture", builtIn: true, order: 0, track: (fn) => fn(),
				isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined,
			});
			try { assert.equal((await check()).output, external); }
			finally { remove(); }
		}
	} finally { await plugins.close(); f.close(); }
});
