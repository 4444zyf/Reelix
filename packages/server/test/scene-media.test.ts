import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, normalizeContext, toToolDeclaration, validateToolArguments, type Message } from "@earendil-works/pi-ai";
import { type ExtensionAPI, ModelRuntime, SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import { findBinary, prepareInput, runOperation, tr } from "@reelix/core";
import { Type, type ImageTransform, type ModelImage } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import sceneManifest from "../../../plugins/scene-finder/package.json" with { type: "json" };
import { insertTitle, tempApp } from "../../core/test/helpers.ts";
import { AgentHost, REPO_ROOT, threadTitleFromMessage } from "../src/agent/host.ts";
import { buildTools, providerCompatibleToolSchema, withProviderCompatibleSchema, withStepNote } from "../src/agent/tools.ts";
import { makeSessionCookie } from "../src/auth.ts";
import { webApp } from "../src/http.ts";
import { MAX_IMAGE_BYTES, MAX_REVIEW_BYTES, cleanupExpiredArtifacts, cleanupExpiredChatAttachments, dhash, hasChatAttachment, isAllowedArtifactPath, makeThumb, readChatAttachment, resolveUploadedFile, saveChatAttachment, transformImage } from "../src/media.ts";
import { ModelRouter, ModelsUnavailable } from "../src/models.ts";
import { Channel } from "../src/plugins/channel.ts";
import { sessionExtensions } from "../src/plugins/pi.ts";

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

function sceneToolContext(f: ReturnType<typeof fixture>) {
	return { app: f.app, threadId: "t_schema", kind: "chat" as const, actor: "agent:t_schema", emit() {}, mayApprove: () => true, notify: async () => "notice" };
}

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

async function registerRawTool(raw: RegisteredTool) {
	let registered: RegisteredTool | undefined;
	const [extension] = sessionExtensions([{
		plugin: "tuple", extension: (pi) => pi.registerTool(raw), isOpen: () => true, track: (fn) => fn(),
		onFailure(error) { throw error; },
	}], { threadId: "t_schema", kind: "chat", notice() {}, browser: () => undefined }, new Set(), withStepNote);
	await extension!.factory({ registerTool: (tool: RegisteredTool) => { registered = tool; } } as ExtensionAPI);
	assert.ok(registered);
	return registered;
}

function assertProviderSchema(value: unknown, path: string): void {
	if (Array.isArray(value)) {
		value.forEach((item, i) => assertProviderSchema(item, `${path}[${i}]`));
	} else if (value && typeof value === "object") {
		assert.equal(Array.isArray((value as { items?: unknown }).items), false, `${path}.items`);
		assert.equal(Object.hasOwn(value, "additionalItems"), false, `${path}.additionalItems`);
		assert.equal(Object.hasOwn(value, "prefixItems"), false, `${path}.prefixItems`);
		for (const [key, child] of Object.entries(value)) assertProviderSchema(child, `${path}.${key}`);
	}
}

function assertSceneToolDeclarations(tools: { name: string; parameters: any }[]) {
	for (const { name, parameters } of tools) assertProviderSchema(parameters, name);
	const properties = (name: string) => {
		const decl = tools.find((tool) => tool.name === `scene-finder_${name}`);
		assert.ok(decl, name);
		assert.equal(decl.parameters.properties.doing.type, "string");
		return decl.parameters.properties;
	};
	const memory = properties("memory");
	for (const range of [memory.best.properties.episodeRange, memory.candidates.items.properties.episodeRange]) {
		assert.deepEqual([range.type, range.minItems, range.maxItems], ["array", 2, 2]);
		assert.deepEqual([range.items.type, range.items.minimum], ["integer", 0]);
	}
	for (const quad of [memory.preset.properties.screenQuad, properties("prepare").screenQuad]) {
		assert.deepEqual([quad.type, quad.minItems, quad.maxItems], ["array", 4, 4]);
		assert.equal(quad.items.type, "object");
		assert.deepEqual([quad.items.properties.x.type, quad.items.properties.y.type], ["number", "number"]);
	}
	assert.ok(properties("search").cutBorders);
}

const TEST_SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const TEST_SUBSCHEMAS = new Set([
	"items", "prefixItems", "additionalItems", "unevaluatedItems", "contains", "additionalProperties",
	"unevaluatedProperties", "propertyNames", "contentSchema", "anyOf", "oneOf", "allOf", "not", "if", "then", "else",
]);
const TEST_BASE_URI = "https://json-schema.invalid/root.json";
const testDocumentOf = (uri: string) => {
	const h = uri.indexOf("#");
	return h < 0 ? uri : uri.slice(0, h);
};

function indexTestResources(root: unknown) {
	const byUri = new Map<string, { baseUri: string; root: any; anchors: Map<string, any>; dynamicAnchors: Map<string, any> }>();
	const byNode = new WeakMap<object, { baseUri: string; root: any; anchors: Map<string, any>; dynamicAnchors: Map<string, any> }>();
	const makeRes = (baseUri: string, node: any, prev?: { anchors: Map<string, any>; dynamicAnchors: Map<string, any> }) => {
		const res = {
			baseUri,
			root: node,
			anchors: new Map<string, any>(prev?.anchors),
			dynamicAnchors: new Map<string, any>(prev?.dynamicAnchors),
		};
		byUri.set(baseUri, res);
		if (node && typeof node === "object") byNode.set(node, res);
		return res;
	};
	const rawRootId = root && typeof root === "object" && typeof (root as any).$id === "string" ? (root as any).$id : undefined;
	const hasExplicitRootId = Boolean(rawRootId && !rawRootId.startsWith("#"));
	const rootUri = hasExplicitRootId ? new URL(rawRootId!, TEST_BASE_URI) : new URL(TEST_BASE_URI);
	const rootHash = rawRootId
		? (rawRootId.startsWith("#") ? rawRootId.slice(1) : (rootUri.hash.length > 1 ? rootUri.hash.slice(1) : ""))
		: "";
	const rootDocUri = testDocumentOf(rootUri.href);
	const rootRes = makeRes(rootDocUri, root);
	if (rootDocUri !== TEST_BASE_URI) byUri.set(TEST_BASE_URI, rootRes);
	if (rootHash && !rootHash.startsWith("/")) rootRes.anchors.set(rootHash, root);
	const visited = new WeakSet<object>();
	const walk = (value: unknown, context: "schema" | "map" | "data", res: typeof rootRes, isRoot: boolean) => {
		if (Array.isArray(value)) {
			value.forEach((item) => walk(item, context, res, false));
			return;
		}
		if (!value || typeof value !== "object" || context === "data") return;
		const obj = value as Record<string, unknown>;
		if (context === "schema") {
			if (visited.has(obj)) return;
			visited.add(obj);
		}
		let current = res;
		if (context === "schema" && !isRoot && typeof obj.$id === "string") {
			const url = new URL(obj.$id, res.baseUri);
			const hash = url.hash.length > 1 ? url.hash.slice(1) : "";
			const docUri = testDocumentOf(url.href);
			const existing = byUri.get(docUri);
			current = makeRes(docUri, obj, existing);
			if (hash && !hash.startsWith("/")) current.anchors.set(hash, obj);
		}
		if (context === "schema") {
			const anchorTarget = byUri.get(current.baseUri) ?? current;
			if (typeof obj.$anchor === "string" && obj.$anchor) anchorTarget.anchors.set(obj.$anchor, obj);
			if (typeof obj.$dynamicAnchor === "string" && obj.$dynamicAnchor) {
				anchorTarget.anchors.set(obj.$dynamicAnchor, obj);
				anchorTarget.dynamicAnchors.set(obj.$dynamicAnchor, obj);
			}
		}
		for (const [key, child] of Object.entries(obj)) {
			const next = context === "map" || (context === "schema" && TEST_SUBSCHEMAS.has(key)) ? "schema"
				: context === "schema" && TEST_SCHEMA_MAPS.has(key) ? "map" : "data";
			if (next !== "data") walk(child, next, current, false);
		}
	};
	walk(root, "schema", rootRes, true);
	return { rootRes, byUri, byNode };
}

function resolveTestRef(root: unknown, rawRef: string, fromUri?: string): unknown {
	const index = indexTestResources(root);
	const current = (fromUri && index.byUri.get(fromUri)) || index.rootRes;
	const url = new URL(rawRef, current.baseUri);
	const hash = url.hash;
	const docUri = testDocumentOf(url.href);
	const targetRes = index.byUri.get(rawRef.startsWith("#") ? current.baseUri : docUri) ?? (rawRef.startsWith("#") ? current : undefined);
	assert.ok(targetRes, `unresolved resource URI in ref: ${rawRef}`);
	if (!hash || hash === "#") return targetRes.root;
	const decoded = decodeURIComponent(hash.slice(1));
	if (decoded.startsWith("/")) {
		let target: any = targetRes.root;
		for (const raw of decoded.slice(1).split("/")) {
			const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
			assert.ok(target && typeof target === "object" && Object.hasOwn(target, key), `dangling pointer: ${rawRef}`);
			target = target[key];
		}
		return target;
	}
	const anchored = targetRes.anchors.get(decoded) ?? targetRes.dynamicAnchors.get(decoded);
	assert.ok(anchored !== undefined, `dangling anchor: ${rawRef}`);
	return anchored;
}

function assertRefsResolve(root: unknown, value: unknown = root, path = "schema"): void {
	const index = indexTestResources(root);
	const walk = (node: unknown, context: "schema" | "map" | "data", res: typeof index.rootRes, curPath: string) => {
		if (Array.isArray(node)) {
			node.forEach((item, i) => walk(item, context, res, `${curPath}[${i}]`));
			return;
		}
		if (!node || typeof node !== "object" || context === "data") return;
		const obj = node as Record<string, unknown>;
		const current = context === "schema" ? (index.byNode.get(obj) ?? res) : res;
		if (context === "schema") {
			for (const refKey of ["$ref", "$dynamicRef"] as const) {
				if (typeof obj[refKey] !== "string") continue;
				const rawRef = obj[refKey] as string;
				const target = resolveTestRef(root, rawRef, current.baseUri);
				assert.ok(target !== undefined, `${curPath}.${refKey} dangling: ${rawRef}`);
			}
		}
		for (const [key, child] of Object.entries(obj)) {
			const next = context === "map" || (context === "schema" && TEST_SUBSCHEMAS.has(key)) ? "schema"
				: context === "schema" && TEST_SCHEMA_MAPS.has(key) ? "map" : "data";
			if (next !== "data") walk(child, next, current, `${curPath}.${key}`);
		}
	};
	walk(value, "schema", index.rootRes, path);
}

test("Issue #32: Gemini and Qwen receive compatible schemas for all Scene Finder tools", { timeout: 10_000 }, async () => {
	const f = fixture();
	const plugins = await startPlugins([join(REPO_ROOT, "plugins/scene-finder")], { app: f.app });
	try {
		assert.equal(plugins.info("scene-finder").state, "active");
		const tuple = Type.Tuple([Type.Integer(), Type.String()]);
		const standalone = { type: "array", maxItems: 2 };
		const schema = Type.Object({
			rows: Type.Array(Type.Unknown(), { contains: tuple, minContains: 1, maxContains: 1 }),
			conditional: Type.Unsafe({ if: tuple, then: tuple, else: { not: tuple } }),
			standalone: Type.Unsafe({ ...standalone, additionalItems: false }),
			heterogeneousIndex: Type.Unsafe({ $ref: "#/$defs/heterogeneous/items/0" }),
			homogeneousIndex: Type.Unsafe({ $ref: "#/$defs/homogeneous/items/0" }),
		}, {
			$defs: { heterogeneous: tuple, homogeneous: Type.Tuple([Type.Integer(), Type.Integer()]) },
			dependentSchemas: { rows: { properties: { conditional: tuple } } },
			dependencies: { rows: ["conditional"], conditional: { properties: { rows: tuple } } },
		});
		const name = "tuple_schema";
		const normalized = providerCompatibleToolSchema(schema) as any;
		const normalizedTuple = { type: "array", items: { anyOf: [{ type: "integer" }, { type: "string" }] }, minItems: 2, maxItems: 2 };
		assertProviderSchema(normalized, name);
		assertRefsResolve(normalized, normalized, name);
		assert.deepEqual(normalized.properties.rows, { type: "array", items: {}, contains: normalizedTuple, minContains: 1 });
		assert.deepEqual(normalized.properties.conditional, { anyOf: [normalizedTuple, {}] });
		assert.deepEqual(normalized.properties.standalone, standalone);
		assert.deepEqual(resolveTestRef(normalized, normalized.properties.heterogeneousIndex.$ref), { type: "integer" });
		assert.deepEqual(resolveTestRef(normalized, normalized.properties.homogeneousIndex.$ref), { type: "integer" });
		assert.deepEqual(normalized.$defs.heterogeneous, normalizedTuple);
		assert.deepEqual(normalized.$defs.homogeneous, { ...normalizedTuple, items: { type: "integer" } });
		assert.deepEqual(normalized.dependentSchemas, { rows: { properties: { conditional: normalizedTuple } } });
		assert.deepEqual(normalized.dependencies, { rows: ["conditional"], conditional: { properties: { rows: normalizedTuple } } });
		f.app.operations.add({ name: "tuple.schema", tool: name, summary: "Check nested tuple schemas", effect: "read", input: schema, run: async () => "ok" });
		const raw = await registerRawTool({
			name: "tuple_raw", label: "Tuple", description: "Check nested tuple schemas", parameters: schema,
			execute: async () => ({ content: [], details: {} }),
		});

		const runtime = await ModelRuntime.create({ authPath: join(f.app.paths.pi, "auth.json"), refreshOnCreate: false });
		const tools = [...buildTools(sceneToolContext(f)).map(withStepNote), raw].map(toToolDeclaration);
		for (const [provider, id] of [["google", "gemini-4-hydrogen"], ["qwen-token-plan", "qwen4-max"], ["qwen-token-plan", "qwen3.6-plus"]] as const) {
			const model = runtime.getModel(provider, id);
			assert.ok(model, id);
			const controller = new AbortController();
			let payload: any;
			const result = await runtime.streamSimple(model, { messages: [{ role: "user", content: "What movie is this?", timestamp: 0 }], tools }, {
				apiKey: "test-key",
				signal: controller.signal,
				...(provider === "google" ? { reasoning: "low" as const } : {}),
				onPayload(body) {
					payload = body;
					controller.abort();
					throw new Error("Captured tool declarations before network");
				},
			}).result();
			assert.ok(payload, `${id}: ${result.errorMessage}`);
			const declarations = provider === "google"
				? payload.config.tools.flatMap((group: any) => group.functionDeclarations.map((tool: any) => ({ name: tool.name, parameters: tool.parametersJsonSchema })))
				: payload.tools.map((tool: any) => tool.function);
			assert.equal(declarations.length, tools.length, id);
			assertSceneToolDeclarations(declarations);
			for (const toolName of [name, raw.name]) {
				const declaration = declarations.find((tool: { name: string }) => tool.name === toolName);
				assert.ok(declaration, `${id}: ${toolName}`);
				assertRefsResolve(declaration.parameters, declaration.parameters, `${id}: ${toolName}`);
				assert.deepEqual(declaration.parameters.properties.rows.contains, normalizedTuple, id);
				assert.deepEqual(declaration.parameters.properties.standalone, standalone, id);
				assert.deepEqual(resolveTestRef(declaration.parameters, declaration.parameters.properties.heterogeneousIndex.$ref), { type: "integer" }, id);
				assert.deepEqual(resolveTestRef(declaration.parameters, declaration.parameters.properties.homogeneousIndex.$ref), { type: "integer" }, id);
				assert.equal(declaration.parameters.properties.doing.type, "string");
			}
		}
	} finally { await plugins.close(); f.close(); }
});

test("Issue #32: typed and raw plugin tools clone and normalize tuple schemas", async () => {
	const f = fixture();
	try {
		const schema = Type.Object({
			homogeneous: Type.Tuple([Type.Integer({ minimum: 0, maximum: 9 }), Type.Integer({ maximum: 9, minimum: 0 })]),
			heterogeneous: Type.Tuple([Type.Integer(), Type.String(), Type.Integer()]),
			empty: Type.Tuple([]),
			nested: Type.Unsafe({
				type: "object",
				patternProperties: { "^a": { allOf: [{ type: "array", prefixItems: [{ type: "integer" }], items: false }] } },
				additionalProperties: {
					oneOf: [
						{ type: "array", prefixItems: [{ type: "string" }, { type: "number" }], minItems: 1, maxItems: 3 },
						{ type: "array", items: { type: "boolean" }, additionalItems: false },
					],
				},
			}),
		});
		const original = JSON.stringify(schema);
		const expected = {
			homogeneous: { type: "array", items: { type: "integer", minimum: 0, maximum: 9 }, minItems: 2, maxItems: 2 },
			heterogeneous: { type: "array", items: { anyOf: [{ type: "integer" }, { type: "string" }] }, minItems: 3, maxItems: 3 },
			empty: { type: "array", items: {}, minItems: 0, maxItems: 0 },
			nested: {
				type: "object",
				patternProperties: { "^a": { allOf: [{ type: "array", items: { type: "integer" }, maxItems: 1 }] } },
				additionalProperties: {
					anyOf: [
						{ type: "array", items: {}, minItems: 1, maxItems: 3 },
						{ type: "array", items: { type: "boolean" } },
					],
				},
			},
		};
		const normalized = providerCompatibleToolSchema(schema);
		assert.notEqual(normalized, schema);
		assert.deepEqual(normalized.properties, expected);
		assert.deepEqual(providerCompatibleToolSchema(normalized), normalized);
		assert.deepEqual(providerCompatibleToolSchema({ type: "array", prefixItems: [], items: true }), { type: "array", items: {} });
		for (const value of [null, undefined, false, "string", new Date(0)]) {
			assert.equal(providerCompatibleToolSchema(value), value);
		}

		const name = "tuple_check";
		f.app.operations.add({ name: "tuple.check", tool: name, summary: "Check tuples", effect: "read", input: schema, run: async () => "ok" });
		const typed = buildTools(sceneToolContext(f)).find((tool) => tool.name === name);
		assert.ok(typed);
		assert.deepEqual(typed.parameters, normalized);
		const op = f.app.operations.get("tuple.check");
		assert.ok(op);
		assert.equal(op.input, schema);
		const input = { homogeneous: [0, 1], heterogeneous: [0, "title", 1], empty: [], nested: {} };
		assert.deepEqual(prepareInput(op, input), input);
		assert.throws(() => prepareInput(op, { ...input, heterogeneous: [0, "title", "invalid"] }), /heterogeneous/);

		const raw = { name, label: name, description: "Check tuples", parameters: schema, execute: async () => ({ content: [], details: {} }) };
		const registered = await registerRawTool(raw);
		const { doing, ...properties } = (registered.parameters as { properties: Record<string, unknown> }).properties;
		assert.ok(doing);
		assert.deepEqual(properties, expected);
		assert.notEqual(registered, raw);
		assert.equal(raw.parameters, schema);
		assert.equal(JSON.stringify(schema), original);
	} finally { f.close(); }
});

test("typed and raw plugin tools validate and coerce tuple positions before Pi validation with step notes enabled", async (t) => {
	const cases = [
		{ item: Type.Boolean(), invalid: [1, 1.5], invalidPosition: 1, input: [1, true], expected: [1, true] },
		{ item: Type.Number(), input: [1, "2.8"], expected: [1, 2.8] },
		{ item: Type.String(), invalid: ["title", "bad"], invalidPosition: 0, input: [1, "ok"], expected: [1, "ok"] },
	];
	const context = {} as Parameters<RegisteredTool["execute"]>[4];
	const doing = "Checking the tuple";
	for (const { item, invalid, invalidPosition, input, expected } of cases) {
		const f = fixture();
		try {
			const parameters = Type.Object({ tuple: Type.Tuple([Type.Integer(), item]) }, { additionalProperties: false });
			const run = t.mock.fn(async (_ctx: unknown, _params: unknown) => "ok");
			const execute = t.mock.fn(async (_id: string, _params: unknown) => ({ content: [], details: {} }));
			f.app.operations.add({ name: "tuple.check", tool: "tuple_typed", summary: "Check tuple positions", effect: "read", input: parameters, run });
			const typed = buildTools(sceneToolContext(f)).find((tool) => tool.name === "tuple_typed");
			assert.ok(typed);

			const registered = await registerRawTool({ name: "tuple_raw", label: "Tuple", description: "Check tuple positions", parameters, execute });

			for (const [tool, handler] of [[withStepNote(typed), run], [registered, execute]] as const) {
				assertProviderSchema(tool.parameters, tool.name);
				assert.ok(tool.prepareArguments, tool.name);
				if (invalid) {
					const invalidArgs = { tuple: invalid, doing };
					const error = new RegExp(`Validation failed[\\s\\S]*tuple\\.${invalidPosition}`);
					assert.throws(() => tool.prepareArguments!(invalidArgs), error, tool.name);
					assert.equal(handler.mock.callCount(), 0, tool.name);
					assert.throws(() => tool.execute("direct", invalidArgs, undefined, undefined, context), error, tool.name);
					assert.equal(handler.mock.callCount(), 0, tool.name);
				}

				const call = fauxToolCall(tool.name, { tuple: input, doing });
				const prepared = tool.prepareArguments(call.arguments);
				assert.deepEqual(prepared, { tuple: expected, doing }, tool.name);
				const validated = validateToolArguments(tool, { ...call, arguments: prepared });
				await tool.execute(call.id, validated, undefined, undefined, context);
				assert.equal(handler.mock.callCount(), 1, tool.name);
				assert.deepEqual(handler.mock.calls[0]?.arguments[1], { tuple: expected }, tool.name);
			}
		} finally { f.close(); }
	}
});

test("widened tuples and repaired references pass Pi validation with step notes enabled", async (t) => {
	const integerFirst = Type.Tuple([Type.Integer(), Type.String()]);
	const stringFirst = Type.Tuple([Type.String(), Type.Integer()]);
	const conditional = { if: stringFirst, then: { maxItems: 0 } };
	const cases = [
		{ name: "oneOf", schema: { oneOf: [integerFirst, stringFirst] }, valid: [[1, "title"], ["title", 1]], invalid: ["title", "bad"] },
		{ name: "not", schema: { not: stringFirst }, valid: [[1, "title"]], invalid: ["title", 1] },
		{ name: "if with else", schema: { ...conditional, else: {} }, valid: [[1, "title"]], invalid: ["title", 1] },
		{ name: "if without else", schema: conditional, valid: [[1, "title"]], invalid: ["title", 1] },
		{
			name: "not with a reference to properties",
			schema: { not: { $ref: "#/properties/pair" } },
			properties: { pair: Type.Optional(integerFirst) },
			valid: [["a", 1]],
			invalid: [1, "a"],
		},
		{
			name: "contains with maxContains",
			schema: { type: "array", contains: integerFirst, minContains: 1, maxContains: 1 },
			valid: [[[1, "a"], ["b", 2]]],
			invalid: [[1, "a"], [2, "b"]],
		},
		...([
			["heterogeneous", integerFirst],
			["homogeneous", Type.Tuple([Type.Integer(), Type.Integer()])],
		] as const).map(([kind, pair]) => ({
			name: `a reference to a ${kind} tuple item`,
			schema: { $ref: "#/$defs/pair/items/0" },
			definitions: { $defs: { pair } },
			valid: [1],
			invalid: "bad",
		})),
		...([
			{
				name: "not with a conflicting sibling minimum on a repaired tuple reference",
				schema: { not: { $ref: "#/$defs/pair/items/0", minimum: 1 } },
				valid: [2],
				invalid: 4,
			},
			{
				name: "contains/maxContains with a conflicting sibling minimum on a repaired tuple reference",
				schema: { type: "array", contains: { $ref: "#/$defs/pair/items/0", minimum: 1 }, minContains: 1, maxContains: 1 },
				valid: [[2, 3]],
				invalid: [3, 4],
			},
		]).map((entry) => ({
			...entry,
			definitions: { $defs: { pair: Type.Tuple([Type.Integer({ minimum: 3 }), Type.Integer({ minimum: 3 })]) } },
		})),
		...(["$defs", "definitions"] as const).map((key) => ({
			name: `not with a reference to ${key}`,
			schema: { not: { $ref: `#/${key}/stringFirst` } },
			definitions: { [key]: { stringFirst } },
			valid: [[1, "title"]],
			invalid: ["title", 1],
		})),
		{
			name: "repaired tuple reference with unevaluatedProperties",
			schema: { $ref: "#/$defs/pair/items/0", unevaluatedProperties: false },
			definitions: { $defs: { pair: Type.Tuple([Type.Object({ a: Type.Integer() }), Type.String()]) } },
			valid: [{ a: 4 }],
			invalid: { a: 4, b: 1 },
		},
		{
			name: "repaired tuple reference with unevaluatedItems",
			schema: { $ref: "#/$defs/pair/items/0", unevaluatedItems: false },
			definitions: { $defs: { pair: Type.Tuple([Type.Tuple([Type.Integer()]), Type.String()]) } },
			valid: [[4]],
			invalid: [4, 5],
		},
		{
			name: "if/then with unevaluatedProperties",
			schema: {
				type: "object",
				properties: { t: integerFirst },
				if: { properties: { t: integerFirst } },
				then: { properties: { extra: { type: "string" } } },
				unevaluatedProperties: false,
			},
			valid: [{ t: [1, "a"], extra: "hi" }],
			invalid: { t: [1, "a"], extra: "hi", bogus: 1 },
		},
		{
			name: "if/then/else with unevaluatedProperties",
			schema: {
				type: "object",
				if: { properties: { kind: integerFirst }, required: ["kind"] },
				then: { properties: { a: { type: "string" } } },
				else: { properties: { b: { type: "string" } } },
				unevaluatedProperties: false,
			},
			valid: [{ kind: [1, "a"], a: "ok" }],
			invalid: { kind: [1, "a"], a: "ok", bogus: 1 },
		},
		{
			name: "reference to sibling allOf index of repaired alias",
			schema: { $ref: "#/properties/alias/allOf/0" },
			properties: { alias: Type.Optional(Type.Unsafe({ $ref: "#/$defs/pair/items/0", allOf: [{ type: "integer", minimum: 1 }] })) },
			definitions: { $defs: { pair: Type.Tuple([Type.Integer({ minimum: 3 }), Type.String()]) } },
			valid: [2],
			invalid: 0,
		},
		...([
			["plain", "#/$defs/pair/items/anyOf/0"],
			["percent-encoded", "#/%24defs/pair/items/anyOf/0"],
		] as const).map(([label, ref]) => ({
			name: `${label} reference displaced by prefixItems + items.anyOf`,
			schema: { $ref: ref },
			definitions: {
				$defs: {
					pair: {
						type: "array",
						prefixItems: [{ type: "boolean" }],
						items: { anyOf: [{ type: "integer" }, { type: "string" }] },
					},
				},
			},
			valid: [4],
			invalid: "bad",
		})),
		...(["tuple-first", "plain-first"] as const).map((order) => ({
			name: `recursive widening deleting referenced not (${order})`,
			order,
			schema: { $ref: "#/properties/plain/not" },
			properties: { plain: Type.Optional(Type.Unsafe({ not: { $ref: "#/$defs/min" } })) },
			definitions: {
				$defs: {
					min: Type.Integer({ minimum: 3 }),
					cycle: Type.Tuple([Type.Object({ self: Type.Optional(Type.Unsafe({ $ref: "#/$defs/cycle/items/0" })) })]),
				},
			},
			valid: [4],
			invalid: 2,
		})),
		...(["tuple-first", "plain-first"] as const).map((order) => ({
			name: `vacuous bare recursive cycle deleting referenced not (${order})`,
			order,
			schema: { $ref: "#/properties/plain/not" },
			properties: { plain: Type.Optional(Type.Unsafe({ not: { $ref: "#/$defs/min" } })) },
			definitions: {
				$defs: {
					min: Type.Integer({ minimum: 3 }),
					cycle: Type.Tuple([Type.Unsafe({ $ref: "#/$defs/cycle/items/0" })]),
				},
			},
			valid: [4],
			invalid: 2,
		})),
		{
			name: "nested $id resource isolates local #/$defs/t/items/0 from root",
			schema: {
				$id: "https://example.com/sub",
				$defs: { t: Type.Tuple([Type.Integer(), Type.String()]) },
				$ref: "#/$defs/t/items/0",
			},
			definitions: {
				$id: "https://example.com/root",
				$defs: { t: Type.Tuple([Type.Integer({ minimum: 10 }), Type.String()]) },
			},
			valid: [1],
			invalid: "bad",
		},
		{
			name: "named $anchor inside open prefixItems tuple",
			schema: { $ref: "#item0" },
			definitions: {
				$defs: { pair: { type: "array", prefixItems: [{ $anchor: "item0", type: "integer", minimum: 2 }] } },
			},
			valid: [2],
			invalid: 1,
		},
		{
			name: "absolute URI pointing into root tuple",
			schema: { $ref: "https://example.com/root#/$defs/pair/items/0" },
			definitions: {
				$id: "https://example.com/root",
				$defs: { pair: Type.Tuple([Type.Integer({ minimum: 2 }), Type.String()]) },
			},
			valid: [2],
			invalid: 1,
		},
		{
			name: "absolute URI pointing into nested $id inside open prefixItems tuple",
			schema: { $ref: "https://example.com/nested#/$defs/val" },
			definitions: {
				$id: "https://example.com/root",
				$defs: {
					pair: {
						type: "array",
						prefixItems: [{
							$id: "https://example.com/nested",
							$defs: { val: { type: "integer", minimum: 2 } },
							$ref: "#/$defs/val",
						}],
					},
				},
			},
			valid: [2],
			invalid: 1,
		},
		{
			name: "$dynamicRef under not targeting heterogeneous tuple",
			schema: { not: { $dynamicRef: "#/$defs/pair" } },
			definitions: { $defs: { pair: integerFirst } },
			valid: [["ok", 1]],
			invalid: [1, "ok"],
		},
		{
			name: "$dynamicRef under not targeting $dynamicAnchor tuple",
			schema: { not: { $dynamicRef: "#node" } },
			definitions: {
				$defs: {
					node: {
						$dynamicAnchor: "node",
						type: "array",
						items: [{ type: "string" }, { type: "integer" }],
						additionalItems: false,
					},
				},
			},
			valid: [[1, "ok"]],
			invalid: ["ok", 1],
		},
		{
			name: "$dynamicRef targeting displaced tuple position",
			schema: { $dynamicRef: "#/$defs/pair/items/0" },
			definitions: { $defs: { pair: integerFirst } },
			valid: [1],
			invalid: 1.5,
		},
		{
			name: "$dynamicRef targeting displaced $dynamicAnchor inside open prefixItems",
			schema: { $dynamicRef: "#item0" },
			definitions: {
				$defs: { pair: { type: "array", prefixItems: [{ $dynamicAnchor: "item0", type: "integer", minimum: 2 }] } },
			},
			valid: [2],
			invalid: 1,
		},
		{
			name: "surviving relative $id child resource pointer",
			schema: { $ref: "child.json#/prefixItems/0" },
			definitions: {
				$defs: {
					c: { $id: "child.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false },
				},
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "hoisted relative $id child resource inside open prefixItems",
			typeboxUnsupported: true,
			schema: { $ref: "child.json#/prefixItems/0" },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "child.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
					},
				},
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "hoisted relative $id child resource root ref inside open prefixItems",
			schema: { $ref: "child.json" },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "child.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
					},
				},
			},
			valid: [[3]],
			invalid: [4],
		},
		{
			name: "cross-resource pointer into absolute nested $id preserves child scope",
			typeboxUnsupported: true,
			schema: { $ref: "#/$defs/c/prefixItems/0" },
			definitions: {
				$defs: {
					item: { const: 8 },
					c: {
						$id: "https://example.com/child",
						$defs: { item: { const: 3 } },
						type: "array",
						prefixItems: [{ $ref: "#/$defs/item" }],
						items: false,
					},
				},
			},
			valid: [3],
			invalid: 8,
		},
		{
			name: "cross-resource pointer into relative nested $id preserves child scope",
			typeboxUnsupported: true,
			schema: { $ref: "#/$defs/c/prefixItems/0" },
			definitions: {
				$defs: {
					item: { const: 8 },
					c: {
						$id: "child.json",
						$defs: { item: { const: 3 } },
						type: "array",
						prefixItems: [{ $ref: "#/$defs/item" }],
						items: false,
					},
				},
			},
			valid: [3],
			invalid: 8,
		},
		{
			name: "percent-encoded %2F separator on $ref",
			schema: { $ref: "#%2F$defs/p/prefixItems/0" },
			definitions: {
				$defs: { p: { type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "percent-encoded %2F separator on $dynamicRef",
			schema: { $dynamicRef: "#%2F$defs/p/prefixItems/0" },
			definitions: {
				$defs: { p: { type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "surviving relative $id: schema.json does not collide with synthetic root",
			schema: { $ref: "schema.json#/prefixItems/0" },
			definitions: {
				$defs: { c: { $id: "schema.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "hoisted relative $id: schema.json inside open prefixItems does not collide with synthetic root",
			typeboxUnsupported: true,
			schema: { $ref: "schema.json#/prefixItems/0" },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "schema.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
					},
				},
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "duplicate relative $id: dir/root.json on root and child does not re-resolve root",
			typeboxUnsupported: true,
			schema: { $ref: "#/$defs/c/prefixItems/0" },
			definitions: {
				$id: "dir/root.json",
				$defs: { c: { $id: "dir/root.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "detached hoisted relative $id: dir/root.json with nested grandchild does not re-resolve",
			typeboxUnsupported: true,
			schema: { $ref: "dir/root.json#/$defs/g/prefixItems/0" },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{
							$id: "dir/root.json",
							$defs: { g: { $id: "dir/root.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
						}],
					},
				},
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "surviving colon-in-filename relative $id: ./a:b.json emits ./ prefix",
			typeboxUnsupported: true,
			schema: { $ref: "#/$defs/c/prefixItems/0" },
			definitions: {
				$defs: { c: { $id: "./a:b.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			assertNormalized: (params: any) => assert.match(params.properties.tuple.$ref, /^\.\/a:b\.json#\/\$defs\//),
			valid: [3],
			invalid: 4,
		},
		{
			name: "hoisted colon-in-filename relative $id: ./a:b.json inside open prefixItems",
			typeboxUnsupported: true,
			schema: { $ref: "./a:b.json#/prefixItems/0" },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "./a:b.json", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
					},
				},
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "surviving query-only relative $id: ?v=1 preserves query prefix",
			typeboxUnsupported: true,
			schema: { $ref: "#/$defs/c/prefixItems/0" },
			definitions: {
				$defs: { c: { $id: "?v=1", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			assertNormalized: (params: any) => assert.match(params.properties.tuple.$ref, /^\?v=1#\/\$defs\//),
			valid: [3],
			invalid: 4,
		},
		{
			name: "hoisted query-only relative $id: ?v=1 inside open prefixItems preserves $id",
			typeboxUnsupported: true,
			schema: { $ref: "?v=1#/prefixItems/0" },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "?v=1", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
					},
				},
			},
			assertNormalized: (params: any) => {
				assert.match(params.properties.tuple.$ref, /^\?v=1#\/\$defs\//);
				const hoisted = Object.values(params.$defs).find((def: any) => def && typeof def === "object" && "$id" in def) as any;
				assert.equal(hoisted?.$id, "?v=1");
			},
			valid: [3],
			invalid: 4,
		},
		{
			name: "surviving bare-query relative $id: ? preserves query delimiter",
			typeboxUnsupported: true,
			schema: { $ref: "#/$defs/c/prefixItems/0" },
			definitions: {
				$defs: { c: { $id: "?", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			assertNormalized: (params: any) => assert.match(params.properties.tuple.$ref, /^\?#\/\$defs\//),
			valid: [3],
			invalid: 4,
		},
		{
			name: "surviving explicit empty query relative $id: child.json? preserves trailing ?",
			typeboxUnsupported: true,
			schema: { $ref: "#/$defs/c/prefixItems/0" },
			definitions: {
				$defs: { c: { $id: "child.json?", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			assertNormalized: (params: any) => assert.match(params.properties.tuple.$ref, /^child\.json\?#\/\$defs\//),
			valid: [3],
			invalid: 4,
		},
		{
			name: "hoisted explicit empty query relative $id: child.json? inside open prefixItems",
			typeboxUnsupported: true,
			schema: { $ref: "child.json?#/prefixItems/0" },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "child.json?", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
					},
				},
			},
			assertNormalized: (params: any) => {
				assert.match(params.properties.tuple.$ref, /^child\.json\?#\/\$defs\//);
				const hoisted = Object.values(params.$defs).find((def: any) => def && typeof def === "object" && "$id" in def) as any;
				assert.equal(hoisted?.$id, "child.json?");
			},
			valid: [3],
			invalid: 4,
		},
	];
	const context = {} as Parameters<RegisteredTool["execute"]>[4];
	const doing = "Checking the tuple";
	for (const entry of cases) {
		await t.test(entry.name, async (t) => {
			const f = fixture();
			t.after(() => f.close());
			const extraProps = ("properties" in entry ? entry.properties : {}) as Type.TProperties;
			const props: Type.TProperties = "order" in entry && entry.order === "plain-first"
				? { ...extraProps, tuple: Type.Unsafe(entry.schema) }
				: { tuple: Type.Unsafe(entry.schema), ...extraProps };
			const parameters = Type.Object(props, {
				additionalProperties: false, ...("definitions" in entry ? entry.definitions : {}),
			});
			const run = t.mock.fn(async (_ctx: unknown, _params: unknown) => "ok");
			const wrappedExec = t.mock.fn(async (_id: string, _params: unknown) => ({ content: [], details: {} }));
			const execute = t.mock.fn(async (_id: string, _params: unknown) => ({ content: [], details: {} }));
			f.app.operations.add({ name: "tuple.check", tool: "tuple_typed", summary: "Check tuple constraints", effect: "read", input: parameters, run });
			const typed = buildTools(sceneToolContext(f)).find((tool) => tool.name === "tuple_typed");
			assert.ok(typed);
			const raw = await registerRawTool({ name: "tuple_raw", label: "Tuple", description: "Check tuple constraints", parameters, execute });
			const typeboxUnsupported = "typeboxUnsupported" in entry && entry.typeboxUnsupported === true;
			const targets: readonly (readonly [RegisteredTool, typeof run | typeof execute | undefined])[] = typeboxUnsupported
				? [
						[withStepNote(typed), undefined],
						[withStepNote(withProviderCompatibleSchema({ name: "tuple_wrapped", label: "Tuple", description: "Check tuple constraints", parameters, execute: wrappedExec })), wrappedExec],
						[raw, execute],
					]
				: [[withStepNote(typed), run], [raw, execute]];

			for (const [tool, handler] of targets) {
				assertProviderSchema(tool.parameters, tool.name);
				assertRefsResolve(tool.parameters, tool.parameters, tool.name);
				assert.equal(JSON.stringify(tool.parameters).includes("reelix.local"), false, `${entry.name} (${tool.name}) leaked synthetic origin`);
				assert.equal(JSON.stringify(tool.parameters).includes("__reelix_root_"), false, `${entry.name} (${tool.name}) leaked synthetic root filename`);
				if ("assertNormalized" in entry && typeof entry.assertNormalized === "function") entry.assertNormalized(tool.parameters);
				assert.ok(tool.prepareArguments, tool.name);
				const invalidCall = fauxToolCall(tool.name, { tuple: entry.invalid as any, doing });
				assert.throws(() => tool.prepareArguments!(invalidCall.arguments), /Validation failed/, tool.name);
				if (handler) {
					assert.throws(() => tool.execute(invalidCall.id, invalidCall.arguments, undefined, undefined, context), /Validation failed/, tool.name);
					assert.equal(handler.mock.callCount(), 0, tool.name);
				}

				for (const tuple of entry.valid) {
					const call = fauxToolCall(tool.name, { tuple, doing });
					const prepared: unknown = tool.prepareArguments(call.arguments);
					assert.deepEqual(prepared, { tuple, doing }, tool.name);
					const preparedCall = { ...call, arguments: prepared as typeof call.arguments };
					const validated = validateToolArguments(tool, preparedCall);
					if (handler) await tool.execute(call.id, validated, undefined, undefined, context);
				}
				if (handler) assert.deepEqual(handler.mock.calls.map((call) => call.arguments[1]), entry.valid.map((tuple) => ({ tuple })), tool.name);
			}
		});
	}
});

test("tuple item references repair nested pointers and preserve sibling keywords", () => {
	const target = { type: "integer", minimum: 0 };
	const itemRef = "#/$defs/a~1b~0c/prefixItems/0";
	const nestedRef = { $ref: itemRef, minimum: 2 };
	const outerRef = "#/$defs/outer/items/0";
	const cycleRef = "#/$defs/cycle/items/0";
	const schema = {
		$defs: {
			"a/b~c": { type: "array", prefixItems: [target], items: false },
			outer: Type.Tuple([Type.Object({ item: Type.Unsafe(nestedRef) })]),
			cycle: Type.Tuple([Type.Unsafe({ $ref: cycleRef })]),
		},
		properties: {
			value: { $ref: outerRef },
			cycle: { $ref: cycleRef, description: "Recursive tuple item" },
		},
	};
	const normalized = providerCompatibleToolSchema(schema);
	assertProviderSchema(normalized, "nested reference");
	assertRefsResolve(normalized, normalized, "nested reference");
	const outer = resolveTestRef(normalized, normalized.properties.value.$ref) as any;
	assert.equal(outer.type, "object");
	assert.deepEqual(outer.required, ["item"]);
	assert.equal(outer.properties.item.minimum, 2);
	assert.deepEqual(resolveTestRef(normalized, outer.properties.item.$ref), target);
	assert.equal(normalized.properties.cycle.description, "Recursive tuple item");
	assert.deepEqual(resolveTestRef(normalized, normalized.properties.cycle.$ref), {});
});

test("Issue #32: detached hoisting does not pollute root displaced paths", () => {
	const schema = {
		$defs: {
			outer: {
				type: "array",
				prefixItems: [{
					type: "object",
					properties: { t: { type: "array", prefixItems: [{ type: "integer" }], items: false } },
				}],
				items: false,
			},
		},
		properties: {
			t: { type: "array", items: { type: "string" } },
			fromOuter: { $ref: "#/$defs/outer/prefixItems/0" },
			guarded: { not: { $ref: "#/properties/t/items" } },
		},
	};
	const normalized = providerCompatibleToolSchema(schema);
	assertProviderSchema(normalized, "detached_isolation");
	assertRefsResolve(normalized, normalized, "detached_isolation");
	assert.deepEqual(normalized.properties.guarded, { not: { $ref: "#/properties/t/items" } });
});

test("Issue #32: nested $id resource stays singular across multiple repair passes and root allocations", async () => {
	const f = fixture();
	try {
		const parameters = Type.Object({
			r0: Type.Unsafe({ $ref: "#/$defs/a/items/0" }),
			r1: Type.Unsafe({ $ref: "#/$defs/b/items/0" }),
			tuple: Type.Unsafe({
				$id: "https://example.com/sub",
				$defs: { t: Type.Tuple([Type.Integer(), Type.String()]) },
				$ref: "#/$defs/t/items/0",
			}),
		}, {
			$id: "https://example.com/root",
			$defs: {
				a: Type.Tuple([Type.Integer({ minimum: 10 }), Type.String()]),
				b: Type.Tuple([Type.Integer({ minimum: 10 }), Type.Boolean()]),
				t: Type.Tuple([Type.Integer({ minimum: 10 }), Type.String()]),
			},
			additionalProperties: false,
		});
		const normalized = providerCompatibleToolSchema(parameters);
		assertProviderSchema(normalized, "nested_id_singular");
		assertRefsResolve(normalized, normalized, "nested_id_singular");
		const occurrences = JSON.stringify(normalized).split('"https://example.com/sub"').length - 1;
		assert.equal(occurrences, 1, "expected nested $id resource to appear exactly once without duplicate hoisting");

		const context = {} as Parameters<RegisteredTool["execute"]>[4];
		const doing = "Checking nested resource";
		const run = async () => "ok";
		f.app.operations.add({ name: "nested.id", tool: "nested_id_typed", summary: "nested id", effect: "read", input: parameters, run });
		const typed = withStepNote(buildTools(sceneToolContext(f)).find((t) => t.name === "nested_id_typed")!);
		const raw = await registerRawTool({ name: "tuple_nested_id_raw", label: "NestedId", description: "nested id", parameters, execute: async () => ({ content: [], details: {} }) });
		for (const tool of [typed, raw]) {
			const ok = fauxToolCall(tool.name, { r0: 10, r1: 12, tuple: 1, doing });
			const prepared = tool.prepareArguments!(ok.arguments);
			const validated = validateToolArguments(tool, { ...ok, arguments: prepared as typeof ok.arguments });
			await tool.execute(ok.id, validated, undefined, undefined, context);
			assert.throws(() => tool.prepareArguments!({ r0: 10, r1: 12, tuple: "bad", doing }), /Validation failed/, tool.name);
			assert.throws(() => tool.prepareArguments!({ r0: 5, r1: 12, tuple: 1, doing }), /Validation failed/, tool.name);
		}
	} finally { f.close(); }
});

test("Issue #32: absolute-URI vacuous bare cycle breaks cleanly without dangling refs", () => {
	const schema = Type.Object({
		plain: Type.Optional(Type.Unsafe({ not: { $ref: "#/$defs/min" } })),
		x: Type.Unsafe({ $ref: "#/properties/plain/not" }),
	}, {
		$id: "https://example.com/root",
		$defs: {
			min: Type.Integer({ minimum: 3 }),
			cycle: Type.Tuple([Type.Unsafe({ $ref: "https://example.com/root#/$defs/cycle/items/0" })]),
		},
	});
	const normalized = providerCompatibleToolSchema(schema);
	assertProviderSchema(normalized, "abs_bare_cycle");
	assertRefsResolve(normalized, normalized, "abs_bare_cycle");
	assert.deepEqual(validateToolArguments({ name: "abs_cycle", description: "abs_cycle", parameters: normalized as any }, fauxToolCall("abs_cycle", { x: 4 })), { x: 4 });
});

test("Issue #32: provider-compatible wrapper matches original Pi validation and coercion", async (t) => {
	const integerFirst = Type.Tuple([Type.Integer(), Type.String()]);
	const stringFirst = Type.Tuple([Type.String(), Type.Integer()]);
	const doing = "Checking selective coercion";
	const context = {} as Parameters<RegisteredTool["execute"]>[4];
	const assistantMessage = fauxAssistantMessage([]);
	const runCase = async (
		tool: RegisteredTool,
		args: Record<string, unknown>,
	) => {
		const call = fauxToolCall(tool.name, { ...args, doing });
		return runToolCall(call, {
			tools: [{
				name: tool.name,
				label: tool.label,
				description: tool.description,
				parameters: tool.parameters,
				prepareArguments: tool.prepareArguments,
				execute: (id, params, signal, onUpdate) => tool.execute(id, params, signal, onUpdate, context),
			}],
			assistantMessage,
			context: { messages: [], tools: [] },
		});
	};

	const cases: {
		name: string;
		parameters: unknown;
		valid: { input: Record<string, unknown>; expected: Record<string, unknown> }[];
		invalid: Record<string, unknown>[];
	}[] = [
		{
			name: "widened oneOf alongside optional note, integer limit, and valid tuple",
			parameters: Type.Object({
				x: Type.Unsafe({ oneOf: [integerFirst, stringFirst] }),
				note: Type.Optional(Type.String()),
				limit: Type.Optional(Type.Integer()),
				pair: Type.Optional(Type.Tuple([Type.Integer(), Type.Number()])),
			}, { additionalProperties: false }),
			valid: [
				{ input: { x: [2, "ok"], note: null }, expected: { x: [2, "ok"] } },
				{ input: { x: [2, "ok"], limit: "3" }, expected: { x: [2, "ok"], limit: 3 } },
				{ input: { x: [2, "ok"] }, expected: { x: [2, "ok"] } },
				{ input: { x: [1, 2], note: null, limit: "3" }, expected: { x: [1, "2"], limit: 3 } },
				{ input: { x: [2, "ok"], note: null, limit: "3", pair: [1, "2.8"] }, expected: { x: [2, "ok"], limit: 3, pair: [1, 2.8] } },
			],
			invalid: [
				{ x: ["a", "b"] },
				{ x: ["a", "b"], note: null, limit: "3" },
			],
		},
		{
			name: "repaired $ref alongside optional note and integer limit",
			parameters: Type.Object({
				tuple: Type.Unsafe({ $ref: "#/$defs/pair/items/0" }),
				note: Type.Optional(Type.String()),
				limit: Type.Optional(Type.Integer()),
			}, { $defs: { pair: integerFirst }, additionalProperties: false }),
			valid: [
				{ input: { tuple: 1, note: null, limit: "3" }, expected: { tuple: 1, limit: 3 } },
			],
			invalid: [
				{ tuple: "bad", note: null, limit: "3" },
			],
		},
		{
			name: "optional widened oneOf property passed null",
			parameters: Type.Object({
				x: Type.Optional(Type.Unsafe({ oneOf: [integerFirst, stringFirst] })),
				limit: Type.Optional(Type.Integer()),
			}, { additionalProperties: false }),
			valid: [
				{ input: { x: null, limit: "3" }, expected: { limit: 3 } },
			],
			invalid: [
				{ x: ["a", "b"], limit: "3" },
			],
		},
		{
			name: "root-level object with sibling properties and widened oneOf",
			parameters: {
				type: "object",
				properties: {
					note: { type: "string" },
					limit: { type: "integer" },
				},
				oneOf: [
					{ properties: { x: integerFirst }, required: ["x"] },
					{ properties: { x: stringFirst }, required: ["x"] },
				],
			},
			valid: [
				{ input: { x: [2, "ok"], note: null, limit: "3" }, expected: { x: [2, "ok"], limit: 3 } },
			],
			invalid: [
				{ x: ["a", "b"], note: null, limit: "3" },
			],
		},
		{
			name: "not and contains/maxContains alongside optional note and integer limit",
			parameters: Type.Object({
				guarded: Type.Unsafe({ not: stringFirst }),
				rows: Type.Array(Type.Unknown(), { contains: integerFirst, minContains: 1, maxContains: 1 }),
				note: Type.Optional(Type.String()),
				limit: Type.Optional(Type.Integer()),
			}, { additionalProperties: false }),
			valid: [
				{
					input: { guarded: [1, "ok"], rows: [[1, "a"], ["b", 2]], note: null, limit: "3" },
					expected: { guarded: [1, "ok"], rows: [[1, "a"], ["b", 2]], limit: 3 },
				},
			],
			invalid: [
				{ guarded: ["ok", 1], rows: [[1, "a"]], note: null, limit: "3" },
				{ guarded: [1, "ok"], rows: [[1, "a"], [2, "b"]], note: null, limit: "3" },
			],
		},
		{
			name: "optional repaired $ref with type object rejects invalid null",
			parameters: {
				type: "object",
				properties: {
					a: { $ref: "#/$defs/p/items/0", type: "object", properties: {} },
				},
				$defs: { p: Type.Tuple([Type.Object({})]) },
			},
			valid: [{ input: { a: {} }, expected: { a: {} } }],
			invalid: [{ a: null }],
		},
		{
			name: "optional repaired $ref with type object rejects null and fractional integer while coercing inner and sibling properties",
			parameters: {
				type: "object",
				properties: {
					a: {
						$ref: "#/$defs/p/items/0",
						type: "object",
						properties: { opt: { type: "string" }, inner: { type: "integer" } },
					},
					limit: { type: "integer" },
				},
				$defs: { p: Type.Tuple([Type.Object({})]) },
			},
			valid: [{ input: { a: { opt: null, inner: "5" }, limit: "3" }, expected: { a: { inner: 5 }, limit: 3 } }],
			invalid: [{ a: null, limit: "3" }, { a: { inner: 5.5 }, limit: "3" }],
		},
		{
			name: "optional repaired $ref with additionalProperties integer coerces string and rejects null and fractional integer",
			parameters: {
				type: "object",
				properties: {
					a: {
						$ref: "#/$defs/p/items/0",
						type: "object",
						additionalProperties: { type: "integer" },
					},
					limit: { type: "integer" },
				},
				$defs: { p: Type.Tuple([Type.Object({})]) },
			},
			valid: [{ input: { a: { inner: "5" }, limit: "3" }, expected: { a: { inner: 5 }, limit: 3 } }],
			invalid: [{ a: null, limit: "3" }, { a: { inner: 5.5 }, limit: "3" }],
		},
		{
			name: "optional repaired $ref with nullable integer property coerces string and rejects null and fractional integer",
			parameters: {
				type: "object",
				properties: {
					a: {
						$ref: "#/$defs/p/items/0",
						type: "object",
						properties: { inner: { type: ["integer", "null"] } },
					},
					limit: { type: "integer" },
				},
				$defs: { p: Type.Tuple([Type.Object({})]) },
			},
			valid: [{ input: { a: { inner: "5" }, limit: "3" }, expected: { a: { inner: 5 }, limit: 3 } }],
			invalid: [{ a: null, limit: "3" }, { a: { inner: 5.5 }, limit: "3" }],
		},
		{
			name: "allOf object property coerces alongside not",
			parameters: {
				type: "object",
				properties: {},
				allOf: [{ type: "object", properties: { limit: { type: "integer" } } }],
				not: { required: ["x"], properties: { x: integerFirst } },
			},
			valid: [{ input: { limit: "3" }, expected: { limit: 3 } }],
			invalid: [{ x: [1, "a"], limit: "3" }],
		},
		{
			name: "allOf object property coerces alongside oneOf",
			parameters: {
				type: "object",
				properties: {},
				allOf: [{ type: "object", properties: { limit: { type: "integer" } } }],
				oneOf: [
					{ required: ["x"], properties: { x: integerFirst } },
					{ required: ["x"], properties: { x: stringFirst } },
				],
			},
			valid: [{ input: { x: [2, "ok"], limit: "3" }, expected: { x: [2, "ok"], limit: 3 } }],
			invalid: [{ x: ["a", "b"], limit: "3" }],
		},
		{
			name: "allOf object property with inner anyOf coerces alongside oneOf",
			parameters: {
				type: "object",
				properties: {},
				allOf: [{
					type: "object",
					properties: { limit: { type: "integer" } },
					anyOf: [{ required: ["limit"] }, { required: ["other"] }],
				}],
				oneOf: [
					{ required: ["x"], properties: { x: integerFirst } },
					{ required: ["x"], properties: { x: stringFirst } },
				],
			},
			valid: [{ input: { x: [2, "ok"], limit: "3" }, expected: { x: [2, "ok"], limit: 3 } }],
			invalid: [{ x: ["a", "b"], limit: "3" }, { x: [2, "ok"] }],
		},
		{
			name: "allOf object property with inner oneOf coerces alongside oneOf",
			parameters: {
				type: "object",
				properties: {},
				allOf: [{
					type: "object",
					properties: { limit: { type: "integer" } },
					oneOf: [{ required: ["limit"] }, { required: ["other"] }],
				}],
				oneOf: [
					{ required: ["x"], properties: { x: integerFirst } },
					{ required: ["x"], properties: { x: stringFirst } },
				],
			},
			valid: [{ input: { x: [2, "ok"], limit: "3" }, expected: { x: [2, "ok"], limit: 3 } }],
			invalid: [{ x: ["a", "b"], limit: "3" }, { x: [2, "ok"] }],
		},
		{
			name: "unevaluatedProperties target coerces alongside not",
			parameters: {
				type: "object",
				properties: {
					a: { properties: {}, not: integerFirst, unevaluatedProperties: { type: "integer" } },
					b: { $ref: "#/properties/a/unevaluatedProperties" },
				},
			},
			valid: [{ input: { b: "3" }, expected: { b: 3 } }],
			invalid: [{ a: [1, "a"], b: "3" }],
		},
		{
			name: "unevaluatedProperties target coerces alongside oneOf",
			parameters: {
				type: "object",
				properties: {
					a: { properties: {}, oneOf: [integerFirst, stringFirst], unevaluatedProperties: { type: "integer" } },
					b: { $ref: "#/properties/a/unevaluatedProperties" },
				},
			},
			valid: [{ input: { b: "3" }, expected: { b: 3 } }],
			invalid: [{ a: ["a", "b"], b: "3" }],
		},
		{
			name: "percent-encoded property key 50% remaps $ref alongside not",
			parameters: {
				type: "object",
				properties: {
					"50%": { not: integerFirst, allOf: [{ type: "integer" }] },
					b: { $ref: "#/properties/50%25/allOf/0" },
				},
			},
			valid: [{ input: { b: "3" }, expected: { b: 3 } }],
			invalid: [{ "50%": [1, "a"], b: "3" }],
		},
		{
			name: "percent-encoded property key 50% remaps $ref alongside oneOf",
			parameters: {
				type: "object",
				properties: {
					"50%": { oneOf: [integerFirst, stringFirst], allOf: [{ type: "integer" }] },
					b: { $ref: "#/properties/50%25/allOf/0" },
				},
			},
			valid: [{ input: { b: "3" }, expected: { b: 3 } }],
			invalid: [{ "50%": ["a", "b"], b: "3" }],
		},
		{
			name: "percent-encoded property key 50% remaps $dynamicRef to null alongside not",
			parameters: {
				type: "object",
				properties: {
					"50%": { not: integerFirst, allOf: [{ type: "null" }] },
					b: { $dynamicRef: "#/properties/50%25/allOf/0" },
				},
			},
			valid: [{ input: { b: null }, expected: { b: null } }],
			invalid: [{ b: 1 }],
		},
		{
			name: "percent-encoded property key 50% remaps $dynamicRef to null alongside oneOf",
			parameters: {
				type: "object",
				properties: {
					"50%": { oneOf: [integerFirst, stringFirst], allOf: [{ type: "null" }] },
					b: { $dynamicRef: "#/properties/50%25/allOf/0" },
				},
			},
			valid: [{ input: { b: null }, expected: { b: null } }],
			invalid: [{ b: 1 }],
		},
		{
			name: "Draft-07 items + additionalItems with untyped items member and uniqueItems preserves scalars",
			parameters: {
				type: "object",
				properties: {
					x: {
						type: "array",
						items: [{ items: { type: "string" } }],
						additionalItems: { items: { type: "string" } },
						uniqueItems: true,
					},
				},
			},
			valid: [
				{ input: { x: [["a"], "b"] }, expected: { x: [["a"], "b"] } },
				{ input: { x: [["a"], "a"] }, expected: { x: [["a"], "a"] } },
				{ input: { x: [["a"], ["b"]] }, expected: { x: [["a"], ["b"]] } },
			],
			invalid: [
				{ x: [["a"], ["a"]] },
				{ x: [["a"], [1]] },
			],
		},
		{
			name: "Draft-07 items + additionalItems with untyped items false member and $ref to items",
			parameters: {
				type: "object",
				properties: {
					x: {
						type: "array",
						items: [{ $ref: "#/$defs/member" }],
						additionalItems: { $ref: "#/$defs/member" },
					},
					y: { $ref: "#/$defs/member/items" },
				},
				$defs: {
					member: { items: false },
				},
			},
			valid: [
				{ input: { x: [[], "ok"] }, expected: { x: [[], "ok"] } },
			],
			invalid: [
				{ x: [["nope"]] },
				{ x: [[], "ok"], y: false },
			],
		},
		{
			name: "local tuple pointer with leading, trailing, and internal tab/newline whitespace",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "#/$defs/p/prefixItems/0 " },
					y: { $ref: "  #/$defs/p/\tprefixItems/0\n" },
				},
				$defs: {
					p: { type: "array", prefixItems: [{ type: "integer" }] },
				},
			},
			valid: [{ input: { x: 4, y: 5 }, expected: { x: 4, y: 5 } }],
			invalid: [{ x: "bad", y: 5 }],
		},
		{
			name: "child-resource tuple pointer with trailing whitespace",
			parameters: {
				type: "object",
				properties: { x: { $ref: "child.json#/prefixItems/0 " } },
				$defs: {
					c: { $id: "child.json", type: "array", prefixItems: [{ type: "integer" }], items: false },
				},
			},
			valid: [{ input: { x: 4 }, expected: { x: 4 } }],
			invalid: [{ x: "bad" }],
		},
	];

	for (const entry of cases) {
		await t.test(entry.name, async (t) => {
			const f = fixture();
			t.after(() => f.close());
			const seenOrig: unknown[] = [];
			const seenTyped: unknown[] = [];
			const seenRaw: unknown[] = [];
			const orig = withStepNote({
				name: "coerce_orig",
				label: "Orig",
				description: entry.name,
				parameters: entry.parameters as any,
				execute: async (_id, params) => {
					seenOrig.push(params);
					return { content: [], details: {} };
				},
			});
			f.app.operations.add({
				name: "coerce.check",
				tool: "coerce_typed",
				summary: entry.name,
				effect: "read",
				input: Type.Unsafe(entry.parameters as any),
				run: async (_ctx, params) => {
					seenTyped.push(params);
					return "ok";
				},
			});
			const typed = withStepNote(buildTools(sceneToolContext(f)).find((tool) => tool.name === "coerce_typed")!);
			const raw = await registerRawTool({
				name: "tuple_coerce_raw",
				label: "Coerce",
				description: entry.name,
				parameters: entry.parameters as any,
				execute: async (_id, params) => {
					seenRaw.push(params);
					return { content: [], details: {} };
				},
			});
			for (const [tool, seen] of [[typed, seenTyped], [raw, seenRaw]] as const) {
				assertProviderSchema(tool.parameters, tool.name);
				assertRefsResolve(tool.parameters, tool.parameters, tool.name);
				for (const bad of entry.invalid) {
					const origBefore = seenOrig.length;
					const origOutcome = await runCase(orig, bad);
					assert.equal(origOutcome.isError, true, `${entry.name} (orig) should reject ${JSON.stringify(bad)}`);
					assert.equal(seenOrig.length, origBefore, `${entry.name} (orig) should not invoke handler`);
					const before = seen.length;
					const outcome = await runCase(tool, bad);
					assert.equal(outcome.isError, origOutcome.isError, `${entry.name} (${tool.name}) should match orig for ${JSON.stringify(bad)}`);
					assert.equal(seen.length, before, `${entry.name} (${tool.name}) should not invoke handler`);
				}
				const expected: unknown[] = [];
				for (const ok of entry.valid) {
					const origOutcome = await runCase(orig, ok.input);
					assert.equal(origOutcome.isError, false, `${entry.name} (orig) failed for ${JSON.stringify(ok.input)}: ${JSON.stringify(origOutcome.result)}`);
					const outcome = await runCase(tool, ok.input);
					assert.equal(outcome.isError, origOutcome.isError, `${entry.name} (${tool.name}) failed for ${JSON.stringify(ok.input)}: ${JSON.stringify(outcome.result)}`);
					assert.deepEqual(seen.at(-1), seenOrig.at(-1), `${entry.name} (${tool.name}) diverged from orig for ${JSON.stringify(ok.input)}`);
					expected.push(ok.expected);
				}
				assert.deepEqual(seen, expected, `${entry.name} (${tool.name})`);
			}
		});
	}
});

test("Issue #32: nested hoisted resources, pre-hash whitespace, and same-document fragment $id", async (t) => {
	const context = {} as Parameters<RegisteredTool["execute"]>[4];
	const assistantMessage = fauxAssistantMessage([]);
	const runCase = async (tool: RegisteredTool, args: Record<string, unknown>) => {
		const call = fauxToolCall(tool.name, args as any);
		return runToolCall(call, {
			tools: [{
				name: tool.name,
				label: tool.label,
				description: tool.description,
				parameters: tool.parameters,
				prepareArguments: tool.prepareArguments,
				execute: (id, params, signal, onUpdate) => tool.execute(id, params, signal, onUpdate, context),
			}],
			assistantMessage,
			context: { messages: [], tools: [] },
		});
	};
	const tuple = (first: Record<string, unknown>, id?: string) => ({
		type: "array",
		prefixItems: [first],
		...(id ? { $id: id } : {}),
	});
	const cases: {
		name: string;
		parameters: Record<string, unknown>;
		valid: { input: Record<string, unknown>; expected: Record<string, unknown> }[];
		invalid: Record<string, unknown>[];
		assertNormalized?: (params: any, toolName: string) => void;
	}[] = [
		{
			name: "nested hoisted resources retain pointer and anchor definitions",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "g#/prefixItems/0" },
					y: { $ref: "g#n" },
				},
				$defs: {
					p: tuple(tuple(tuple({ type: "integer", $anchor: "n" }, "g"), "c")),
				},
			},
			valid: [{ input: { x: 2, y: 3 }, expected: { x: 2, y: 3 } }],
			invalid: [{ x: "bad", y: 3 }, { x: 2, y: "bad" }],
		},
		{
			name: "three-level nested hoisted resources retain pointer and anchor definitions",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "h#/prefixItems/0" },
					y: { $ref: "h#leaf" },
				},
				$defs: {
					p: tuple(tuple(tuple(tuple({ type: "integer", $anchor: "leaf" }, "h"), "g"), "c")),
				},
			},
			valid: [{ input: { x: 7, y: 8 }, expected: { x: 7, y: 8 } }],
			invalid: [{ x: "bad", y: 8 }, { x: 7, y: "bad" }],
		},
		{
			name: "whitespace immediately before # preserves percent-encoded resource URI",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "child.json #/prefixItems/0" },
					y: { $ref: "child.json?a=1 #/prefixItems/0" },
				},
				$defs: {
					p: { $id: "child.json%20", type: "array", prefixItems: [{ type: "integer" }] },
					q: { $id: "child.json?a=1%20", type: "array", prefixItems: [{ type: "string" }] },
				},
			},
			valid: [
				{ input: { x: 2, y: "ok" }, expected: { x: 2, y: "ok" } },
				{ input: { x: 2, y: 9 }, expected: { x: 2, y: "9" } },
			],
			invalid: [{ x: "bad", y: "ok" }, { x: 2, y: { nope: 1 } }],
		},
		{
			name: "same-document fragment $id survives in place without duplicate anchor",
			parameters: {
				$id: "root.json",
				type: "object",
				properties: {
					a: { $ref: "#item0" },
					t: { type: "array", prefixItems: [{ type: "integer" }] },
				},
				$defs: {
					kept: { $id: "root.json#item0", type: "integer" },
				},
			},
			valid: [{ input: { a: 5, t: [1] }, expected: { a: 5, t: [1] } }],
			invalid: [{ a: "bad", t: [1] }],
			assertNormalized: (params, toolName) => {
				assert.equal(
					Object.keys(params.$defs ?? {}).some((k) => k.startsWith("__reelix_anchor_")),
					false,
					`${toolName} should not emit duplicate __reelix_anchor_* for surviving same-document fragment $id`,
				);
			},
		},
		{
			name: "shadowed resources with distinct fragment anchors preserve both anchors",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "c#two" },
					y: { $ref: "c#one" },
				},
				$defs: {
					p: {
						prefixItems: [
							{ $id: "c#one", type: "integer" },
							{ $id: "c#two", type: "string" },
						],
					},
				},
			},
			valid: [{ input: { x: "ok", y: 2 }, expected: { x: "ok", y: 2 } }],
			invalid: [{ x: { nope: 1 }, y: 2 }, { x: "ok", y: "bad" }],
		},
		{
			name: "duplicate $id resources in discarded tuple use last definition",
			parameters: {
				type: "object",
				properties: { x: { $ref: "c#/prefixItems/0" } },
				$defs: {
					p: {
						prefixItems: [
							{ $id: "c", type: "array", prefixItems: [{ type: "integer" }] },
							{ $id: "c", type: "array", prefixItems: [{ type: "string" }] },
						],
					},
				},
			},
			valid: [
				{ input: { x: "hi" }, expected: { x: "hi" } },
				{ input: { x: 2 }, expected: { x: "2" } },
			],
			invalid: [{ x: { nope: 1 } }],
		},
		{
			name: "duplicate $id resources with surviving first and discarded second use last definition",
			parameters: {
				type: "object",
				properties: { x: { $ref: "c#/prefixItems/0" } },
				$defs: {
					a: { $id: "c", type: "array", prefixItems: [{ type: "integer" }] },
					p: {
						prefixItems: [
							{ $id: "c", type: "array", prefixItems: [{ type: "string" }] },
						],
					},
				},
			},
			valid: [
				{ input: { x: "hi" }, expected: { x: "hi" } },
				{ input: { x: 2 }, expected: { x: "2" } },
			],
			invalid: [{ x: { nope: 1 } }],
		},
		{
			name: "opaque URI trailing whitespace before # is preserved",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "urn:foo #/prefixItems/0" },
					y: { $ref: "urn:foo #n" },
				},
				$defs: {
					p: {
						type: "array",
						prefixItems: [{
							$id: "urn:foo #n",
							type: "array",
							prefixItems: [{ type: "integer" }],
						}],
					},
				},
			},
			valid: [{ input: { x: 2, y: [2] }, expected: { x: 2, y: [2] } }],
			invalid: [{ x: "bad", y: [2] }, { x: 2, y: "bad" }],
		},
		{
			name: "anonymous root alias references resolve to root",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "root.json#/properties/t/prefixItems/0" },
					y: { $ref: "https://json-schema.invalid/root.json#/properties/t/prefixItems/0" },
					t: { type: "array", prefixItems: [{ type: "integer" }] },
				},
			},
			valid: [{ input: { x: 2, y: 3 }, expected: { x: 2, y: 3 } }],
			invalid: [{ x: "bad", y: 3 }, { x: 2, y: "bad" }],
		},
		{
			name: "child $id root.json under anonymous root resolves to child",
			parameters: {
				type: "object",
				properties: { x: { $ref: "root.json#/prefixItems/0" } },
				$defs: {
					p: {
						prefixItems: [{ $id: "root.json", type: "array", prefixItems: [{ type: "integer" }] }],
					},
				},
			},
			valid: [{ input: { x: 2 }, expected: { x: 2 } }],
			invalid: [{ x: "bad" }],
		},
		{
			name: "nested duplicate resources a -> b -> a terminate and resolve winner",
			parameters: {
				type: "object",
				properties: { x: { $ref: "a" } },
				$defs: {
					p: {
						type: "array",
						prefixItems: [{
							$id: "a",
							$defs: {
								b: {
									$id: "b",
									$defs: { a: { $id: "a", type: "integer" } },
								},
							},
						}],
					},
				},
			},
			valid: [{ input: { x: 2 }, expected: { x: 2 } }],
			invalid: [{ x: "bad" }],
		},
		{
			name: "surviving earlier duplicate in definitions does not shadow hoisted winner",
			parameters: {
				type: "object",
				properties: { x: { $ref: "c#/prefixItems/0" } },
				definitions: {
					a: { $id: "c", type: "array", prefixItems: [{ type: "integer" }] },
					p: {
						type: "array",
						prefixItems: [
							{ $id: "c", type: "array", prefixItems: [{ type: "string" }] },
						],
					},
				},
			},
			valid: [
				{ input: { x: "ok" }, expected: { x: "ok" } },
				{ input: { x: 2 }, expected: { x: "2" } },
			],
			invalid: [{ x: { nope: 1 } }],
		},
		{
			name: "direct pointer into shadowed resource preserves original target and anchors",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "#/$defs/p/prefixItems/0" },
					y: { $ref: "c#two" },
					z: { $ref: "c#one" },
				},
				$defs: {
					p: {
						type: "array",
						prefixItems: [
							{ $id: "c#one", type: "object" },
							{ $id: "c#two", type: "string" },
						],
					},
				},
			},
			valid: [{ input: { x: {}, y: "ok", z: {} }, expected: { x: {}, y: "ok", z: {} } }],
			invalid: [
				{ x: "nope", y: "ok", z: {} },
				{ x: {}, y: { nope: 1 }, z: {} },
				{ x: {}, y: "ok", z: "nope" },
			],
		},
		{
			name: "fragment-only pointer under shadowed anonymous root resolves to child",
			parameters: {
				type: "object",
				properties: { x: { $ref: "#/prefixItems/0" } },
				$defs: {
					p: {
						type: "array",
						prefixItems: [{
							$id: "root.json",
							type: "array",
							prefixItems: [{ type: "integer" }],
						}],
					},
				},
			},
			valid: [{ input: { x: 4 }, expected: { x: 4 } }],
			invalid: [{ x: "bad" }],
		},
		{
			name: "child $id root.json#n under anonymous root resolves pointer, fragment, and anchor",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "root.json#/prefixItems/0" },
					y: { $ref: "#/prefixItems/0" },
					z: { $ref: "#n" },
				},
				$defs: {
					p: {
						type: "array",
						prefixItems: [{
							$id: "root.json#n",
							type: "array",
							prefixItems: [{ type: "integer" }],
						}],
					},
				},
			},
			valid: [{ input: { x: 4, y: 5, z: [6] }, expected: { x: 4, y: 5, z: [6] } }],
			invalid: [
				{ x: "bad", y: 5, z: [6] },
				{ x: 4, y: "bad", z: [6] },
				{ x: 4, y: 5, z: "bad" },
			],
		},
		{
			name: "displaced path inside shadowed resource is hoisted from enclosing path",
			parameters: {
				type: "object",
				properties: { x: { $ref: "#/$defs/old/items/anyOf/0" } },
				$defs: {
					old: {
						$id: "c",
						type: "array",
						prefixItems: [{ type: "object" }],
						items: { anyOf: [{ type: "integer" }] },
					},
					later: { $id: "c" },
				},
			},
			valid: [{ input: { x: 1 }, expected: { x: 1 } }],
			invalid: [{ x: {} }],
		},
		{
			name: "detached cloning does not double-resolve relative $id",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "#/$defs/p/prefixItems/0" },
					y: { $ref: "dir/c#one" },
					z: { $ref: "dir/dir/c" },
				},
				$defs: {
					p: {
						prefixItems: [
							{ $id: "dir/c#one", type: "integer" },
							{ $id: "dir/c#two", type: "string" },
						],
					},
					d: { $id: "dir/dir/c", type: "object" },
				},
			},
			valid: [{ input: { x: 1, y: 2, z: {} }, expected: { x: 1, y: 2, z: {} } }],
			invalid: [
				{ x: {}, y: 2, z: {} },
				{ x: 1, y: {}, z: {} },
				{ x: 1, y: 2, z: 3 },
			],
		},
		{
			name: "descendant anchor inside shadowed resource does not escape to root",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "#n" },
					y: { $ref: "c#n" },
				},
				$defs: {
					n: { $anchor: "n", type: "integer" },
					old: {
						$id: "c",
						$defs: { n: { $anchor: "n", type: "object" } },
					},
					p: { prefixItems: [{ $id: "c" }] },
				},
			},
			valid: [{ input: { x: 1, y: {} }, expected: { x: 1, y: {} } }],
			invalid: [
				{ x: {}, y: {} },
				{ x: 1, y: "bad" },
			],
		},
		{
			name: "empty $ref inside shadowed resource rebases to winner",
			parameters: {
				type: "object",
				properties: { x: { $id: "c", $ref: "" } },
				prefixItems: [{ $id: "c", type: "integer" }],
			},
			valid: [{ input: { x: 1 }, expected: { x: 1 } }],
			invalid: [{ x: "bad" }],
		},
		{
			name: "fragment-only child $id under anonymous root preserves pointer target and anchor",
			parameters: {
				type: "object",
				properties: {
					x: { $ref: "#/prefixItems/0" },
					y: { $ref: "#n" },
				},
				$defs: {
					p: {
						prefixItems: [{
							$id: "#n",
							type: "array",
							prefixItems: [{ type: "integer" }],
						}],
					},
				},
			},
			valid: [{ input: { x: 1, y: [2] }, expected: { x: 1, y: [2] } }],
			invalid: [
				{ x: "bad", y: [2] },
				{ x: 1, y: "bad" },
			],
		},
		{
			name: "explicit-root same-document child $id preserves pointer target and anchor",
			parameters: {
				$id: "root.json",
				type: "object",
				properties: {
					x: { $ref: "root.json#/prefixItems/0" },
					y: { $ref: "#n" },
				},
				$defs: {
					p: {
						prefixItems: [{
							$id: "root.json#n",
							type: "array",
							prefixItems: [{ type: "integer" }],
						}],
					},
				},
			},
			valid: [{ input: { x: 1, y: [2] }, expected: { x: 1, y: [2] } }],
			invalid: [
				{ x: "bad", y: [2] },
				{ x: 1, y: "bad" },
			],
		},
		{
			name: "empty child $id with tuple pointer resolves to enclosing document",
			parameters: {
				type: "object",
				properties: { x: { $ref: "#/prefixItems/0" } },
				$defs: { t: { $id: "", prefixItems: [{ type: "integer" }] } },
			},
			valid: [{ input: { x: 1 }, expected: { x: 1 } }],
			invalid: [{ x: "bad" }],
		},
		{
			name: "whitespace-only child $id inside discarded tuple resolves to enclosing document",
			parameters: {
				type: "object",
				properties: { x: { $ref: "#/prefixItems/0" } },
				$defs: { p: { prefixItems: [{ $id: "  ", prefixItems: [{ type: "integer" }] }] } },
			},
			valid: [{ input: { x: 1 }, expected: { x: 1 } }],
			invalid: [{ x: "bad" }],
		},
		{
			name: "explicit relative root $id retains default root.json alias",
			parameters: {
				$id: "api.json",
				type: "object",
				properties: { x: { $ref: "root.json#/prefixItems/0" } },
				prefixItems: [{ type: "integer" }],
			},
			valid: [{ input: { x: 1 }, expected: { x: 1 } }],
			invalid: [{ x: "bad" }],
		},
		{
			name: "explicit absolute root $id retains default base alias",
			parameters: {
				$id: "https://example.com/api.json",
				type: "object",
				properties: { x: { $ref: "https://json-schema.invalid/root.json#/prefixItems/0" } },
				prefixItems: [{ type: "integer" }],
			},
			valid: [{ input: { x: 1 }, expected: { x: 1 } }],
			invalid: [{ x: "bad" }],
		},
		{
			name: "surviving duplicate $anchor in $defs does not replace displaced winning $anchor",
			parameters: {
				type: "object",
				properties: { x: { $ref: "#n" } },
				$defs: { old: { $anchor: "n", type: "integer" } },
				prefixItems: [{ $anchor: "n", type: "object" }],
			},
			valid: [{ input: { x: {} }, expected: { x: {} } }],
			invalid: [{ x: 1 }],
		},
		{
			name: "surviving duplicate $anchor in definitions does not replace displaced winning $anchor",
			parameters: {
				type: "object",
				properties: { x: { $ref: "#n" } },
				definitions: { old: { $anchor: "n", type: "integer" } },
				prefixItems: [{ $anchor: "n", type: "object" }],
			},
			valid: [{ input: { x: {} }, expected: { x: {} } }],
			invalid: [{ x: 1 }],
		},
		{
			name: "surviving duplicate $dynamicAnchor does not replace displaced winning $dynamicAnchor",
			parameters: {
				type: "object",
				properties: { x: { $dynamicRef: "#n" } },
				definitions: { old: { $dynamicAnchor: "n", type: "integer" } },
				prefixItems: [{ $dynamicAnchor: "n", type: "object" }],
			},
			valid: [{ input: { x: {} }, expected: { x: {} } }],
			invalid: [{ x: 1 }],
		},
		{
			name: "surviving $anchor shadowed by displaced winning $dynamicAnchor",
			parameters: {
				type: "object",
				properties: { x: { $ref: "#n" } },
				definitions: { old: { $anchor: "n", type: "integer" } },
				prefixItems: [{ $dynamicAnchor: "n", type: "object" }],
			},
			valid: [{ input: { x: {} }, expected: { x: {} } }],
			invalid: [{ x: 1 }],
		},
		{
			name: "surviving $dynamicAnchor shadowed by displaced winning $anchor",
			parameters: {
				type: "object",
				properties: { x: { $ref: "#n" }, y: { $dynamicRef: "#n" } },
				definitions: { old: { $dynamicAnchor: "n", type: "integer" } },
				prefixItems: [{ $anchor: "n", type: "object" }],
			},
			valid: [{ input: { x: {}, y: {} }, expected: { x: {}, y: {} } }],
			invalid: [{ x: {}, y: 1 }, { x: 1, y: {} }],
		},
		{
			name: "root alias preserved when rebasing shadowed empty $id",
			parameters: {
				$id: "api.json",
				type: "object",
				properties: {
					x: { $id: "", $ref: "root.json#/prefixItems/0" },
				},
				$defs: {
					empty: { $id: "", prefixItems: [{ type: "object" }] },
				},
				prefixItems: [{ type: "integer" }],
			},
			valid: [{ input: { x: 3 }, expected: { x: 3 } }],
			invalid: [{ x: {} }],
		},
		{
			name: "root alias preserved when rebasing shadowed whitespace $id",
			parameters: {
				$id: "api.json",
				type: "object",
				properties: {
					x: { $id: "  ", $ref: "root.json#/prefixItems/0" },
				},
				$defs: {
					empty: { $id: "  ", prefixItems: [{ type: "object" }] },
				},
				prefixItems: [{ type: "integer" }],
			},
			valid: [{ input: { x: 3 }, expected: { x: 3 } }],
			invalid: [{ x: {} }],
		},
		{
			name: "static $anchor shadowing preserves live $dynamicAnchor binding",
			parameters: {
				type: "object",
				properties: {
					x: { $dynamicRef: "child#n" },
					y: { $ref: "#n" },
				},
				$defs: {
					old: { $dynamicAnchor: "n", type: "integer" },
					child: { $id: "child", $dynamicAnchor: "n", type: "object" },
				},
				prefixItems: [{ $anchor: "n", type: "boolean" }],
			},
			valid: [
				{ input: { x: 2, y: true }, expected: { x: 2, y: true } },
				{ input: { x: 2, y: 1 }, expected: { x: 2, y: true } },
			],
			invalid: [{ x: {}, y: true }, { x: 2, y: {} }],
		},
		{
			name: "shared schema object is indexed once matching Pi",
			parameters: (() => {
				const sharedAnchor = { $anchor: "n", type: "integer" };
				return {
					type: "object",
					properties: { x: { $ref: "#n" } },
					$defs: {
						first: sharedAnchor,
						second: { $anchor: "n", type: "object" },
					},
					prefixItems: [sharedAnchor],
				};
			})(),
			valid: [{ input: { x: {} }, expected: { x: {} } }],
			invalid: [{ x: 1 }],
		},
		{
			name: "shared schema object keeps its first indexed reference base across child $id",
			parameters: (() => {
				const shared = { $ref: "#/$defs/k" };
				return {
					type: "object",
					$defs: { k: { type: "integer" } },
					properties: { a: shared, b: { $id: "child", properties: { v: shared } } },
					prefixItems: [{}],
				};
			})(),
			valid: [{ input: { a: 1, b: { v: 2 } }, expected: { a: 1, b: { v: 2 } } }],
			invalid: [{ a: "bad", b: { v: 2 } }, { a: 1, b: { v: "bad" } }],
		},
		{
			name: "shared schema object with tuple pointer ref keeps its first indexed base across child $id",
			parameters: (() => {
				const shared = { $ref: "#/$defs/p/prefixItems/0" };
				return {
					type: "object",
					$defs: { p: { type: "array", prefixItems: [{ type: "integer" }] } },
					properties: { a: shared, b: { $id: "child", properties: { v: shared } } },
					prefixItems: [{}],
				};
			})(),
			valid: [{ input: { a: 1, b: { v: 2 } }, expected: { a: 1, b: { v: 2 } } }],
			invalid: [{ a: "bad", b: { v: 2 } }, { a: 1, b: { v: "bad" } }],
		},
		{
			name: "hoisted $dynamicAnchor does not override winning fragment-bearing $id",
			parameters: {
				type: "object",
				properties: { v: { $ref: "#n" } },
				$defs: { a: { $dynamicAnchor: "n", type: "integer" }, b: { $id: "#n", type: "object" } },
				prefixItems: [{}],
			},
			valid: [{ input: { v: {} }, expected: { v: {} } }],
			invalid: [{ v: 1 }],
		},
		{
			name: "winning fragment-bearing $id handles static $ref while shadowing anonymous root for $dynamicRef",
			parameters: {
				type: "object",
				properties: { v: { $ref: "#n" }, d: { $dynamicRef: "child#n" } },
				$defs: {
					a: { $dynamicAnchor: "n", type: "integer" },
					b: { $id: "#n", type: "object" },
					child: { $id: "child", $dynamicAnchor: "n", type: "boolean" },
				},
				prefixItems: [{}],
			},
			valid: [{ input: { v: {}, d: true }, expected: { v: {}, d: true } }],
			invalid: [{ v: 1, d: true }, { v: {}, d: 2 }, { v: {}, d: "x" }],
		},
		{
			name: "hoisted $dynamicAnchor stays live while winning $anchor handles static $ref",
			parameters: {
				type: "object",
				properties: { v: { $ref: "#n" }, d: { $dynamicRef: "child#n" } },
				$defs: {
					a: { $dynamicAnchor: "n", type: "integer" },
					b: { $anchor: "n", type: "object" },
					child: { $id: "child", $dynamicAnchor: "n", type: "boolean" },
				},
				prefixItems: [{}],
			},
			valid: [{ input: { v: {}, d: 2 }, expected: { v: {}, d: 2 } }],
			invalid: [{ v: 1, d: 2 }, { v: {}, d: true }, { v: {}, d: "x" }],
		},
		{
			name: "shared resource preserves dynamic scope across root and child $id",
			parameters: (() => {
				const shared = {
					$id: "shared",
					$dynamicAnchor: "n",
					type: "object",
					properties: { d: { $dynamicRef: "leaf#n" } },
				};
				return {
					type: "object",
					properties: {
						a: shared,
						b: { $id: "child", properties: { v: shared } },
					},
					$defs: {
						leaf: { $id: "leaf", $dynamicAnchor: "n", type: "integer" },
					},
					prefixItems: [{}],
				};
			})(),
			valid: [
				{ input: { a: { d: {} } }, expected: { a: { d: {} } } },
				{ input: { b: { v: { d: {} } } }, expected: { b: { v: { d: {} } } } },
			],
			invalid: [{ a: { d: 1 } }, { b: { v: { d: 1 } } }],
		},
		{
			name: "shared resource preserves dynamic scope across root and nested folder/child $id",
			parameters: (() => {
				const shared = {
					$id: "shared",
					$dynamicAnchor: "n",
					type: "object",
					properties: { d: { $dynamicRef: "leaf#n" } },
				};
				return {
					type: "object",
					properties: {
						a: shared,
						b: { $id: "folder/child", properties: { v: shared } },
					},
					$defs: {
						leaf: { $id: "leaf", $dynamicAnchor: "n", type: "integer" },
					},
					prefixItems: [{}],
				};
			})(),
			valid: [
				{ input: { a: { d: {} } }, expected: { a: { d: {} } } },
				{ input: { b: { v: { d: {} } } }, expected: { b: { v: { d: {} } } } },
			],
			invalid: [{ a: { d: 1 } }, { b: { v: { d: 1 } } }],
		},
		{
			name: "shared resource placed in folder/child before root preserves pointer and dynamic scope",
			parameters: (() => {
				const shared = {
					$id: "shared",
					$dynamicAnchor: "n",
					type: "object",
					properties: {
						d: { $dynamicRef: "leaf#n" },
						k: { type: "integer" },
					},
				};
				return {
					type: "object",
					allOf: [{ $id: "folder/child", properties: { v: shared } }],
					properties: {
						a: shared,
						p: { $ref: "folder/child#/properties/v/properties/k" },
					},
					$defs: {
						leaf: { $id: "leaf", $dynamicAnchor: "n", type: "integer" },
					},
					prefixItems: [{}],
				};
			})(),
			valid: [{ input: { a: { d: {} }, v: { d: {} }, p: 3 }, expected: { a: { d: {} }, v: { d: {} }, p: 3 } }],
			invalid: [{ a: { d: 1 } }, { v: { d: 1 } }, { p: "bad" }],
		},
		{
			name: "re-emitting winning fragment-bearing $id preserves resource scope for $dynamicRef",
			parameters: {
				type: "object",
				properties: { v: { $ref: "#n" } },
				$defs: {
					a: { $dynamicAnchor: "n", type: "integer" },
					b: { $id: "#n", $dynamicRef: "child#n" },
					child: { $id: "child", $dynamicAnchor: "n", type: "boolean" },
				},
				prefixItems: [{}],
			},
			valid: [{ input: { v: 2 }, expected: { v: 2 } }],
			invalid: [{ v: true }, { v: "x" }],
		},
		{
			name: "re-emitting winning $anchor on resource root shadowing anonymous root preserves $dynamicRef scope",
			parameters: {
				type: "object",
				properties: { v: { $ref: "#n" } },
				$defs: {
					a: { $dynamicAnchor: "n", type: "integer" },
					b: { $id: "root.json", $anchor: "n", $dynamicRef: "child#n" },
					child: { $id: "child", $dynamicAnchor: "n", type: "boolean" },
				},
				prefixItems: [{}],
			},
			valid: [{ input: { v: 2 }, expected: { v: 2 } }],
			invalid: [{ v: true }, { v: "x" }],
		},
		{
			name: "percent-encoded fragment-bearing $id does not shadow distinct anchor",
			parameters: {
				type: "object",
				properties: { v: { $ref: "#n" }, w: { $ref: "#%256E" } },
				$defs: {
					a: { $dynamicAnchor: "n", type: "integer" },
					b: { $id: "#%6E", type: "object" },
				},
				prefixItems: [{}],
			},
			valid: [{ input: { v: 2, w: {} }, expected: { v: 2, w: {} } }],
			invalid: [{ v: {}, w: {} }, { v: 2, w: 2 }],
		},
		{
			name: "shared network-path resource under http child emits absolute https $ref",
			parameters: (() => {
				const shared = { $id: "//example.test/shared", type: "integer" };
				return {
					type: "object",
					properties: {
						a: shared,
						b: {
							$id: "http://example.test/child",
							properties: { v: shared },
						},
					},
					prefixItems: [{}],
				};
			})(),
			valid: [
				{ input: { a: 1, b: { v: 2 } }, expected: { a: 1, b: { v: 2 } } },
				{ input: { b: { v: 1 } }, expected: { b: { v: 1 } } },
			],
			invalid: [{ a: "bad" }, { b: { v: "bad" } }],
		},
		{
			name: "shared network-path resource under opaque urn child emits absolute https $ref",
			parameters: (() => {
				const shared = { $id: "//example.test/shared", type: "integer" };
				return {
					type: "object",
					properties: {
						a: shared,
						b: {
							$id: "urn:test:child",
							properties: { v: shared },
						},
					},
					prefixItems: [{}],
				};
			})(),
			valid: [
				{ input: { a: 1, b: { v: 2 } }, expected: { a: 1, b: { v: 2 } } },
				{ input: { b: { v: 1 } }, expected: { b: { v: 1 } } },
			],
			invalid: [{ a: "bad" }, { b: { v: "bad" } }],
		},
	];

	for (const entry of cases) {
		await t.test(entry.name, async (t) => {
			const f = fixture();
			t.after(() => f.close());
			const seenOrig: unknown[] = [];
			const seenWrapped: unknown[] = [];
			const seenRaw: unknown[] = [];
			const orig = withStepNote({
				name: "hoist_orig",
				label: "Orig",
				description: entry.name,
				parameters: entry.parameters as any,
				execute: async (_id, params) => {
					seenOrig.push(params);
					return { content: [], details: {} };
				},
			});
			const wrapped = withStepNote(withProviderCompatibleSchema({
				name: "hoist_wrapped",
				label: "Wrapped",
				description: entry.name,
				parameters: entry.parameters as any,
				execute: async (_id, params) => {
					seenWrapped.push(params);
					return { content: [], details: {} };
				},
			})) as RegisteredTool;
			f.app.operations.add({
				name: "hoist.check",
				tool: "hoist_typed",
				summary: entry.name,
				effect: "read",
				input: entry.parameters as any,
				run: async () => "ok",
			});
			const typed = withStepNote(buildTools(sceneToolContext(f)).find((tool) => tool.name === "hoist_typed")!);
			const raw = await registerRawTool({
				name: "tuple_hoist_raw",
				label: "Hoist",
				description: entry.name,
				parameters: entry.parameters as any,
				execute: async (_id, params) => {
					seenRaw.push(params);
					return { content: [], details: {} };
				},
			});
			for (const tool of [typed, wrapped, raw]) {
				assertProviderSchema(tool.parameters, tool.name);
				assertRefsResolve(tool.parameters, tool.parameters, tool.name);
				entry.assertNormalized?.(tool.parameters, tool.name);
			}
			for (const bad of entry.invalid) {
				assert.throws(() => typed.prepareArguments!(bad), /Validation failed/, `${entry.name} (hoist_typed) should reject ${JSON.stringify(bad)}`);
				const origBefore = seenOrig.length;
				const origOutcome = await runCase(orig, bad);
				assert.equal(origOutcome.isError, true, `${entry.name} (orig) should reject ${JSON.stringify(bad)}`);
				assert.equal(seenOrig.length, origBefore, `${entry.name} (orig) should not invoke handler`);
				for (const [tool, seen] of [[wrapped, seenWrapped], [raw, seenRaw]] as const) {
					const before = seen.length;
					const outcome = await runCase(tool, bad);
					assert.equal(outcome.isError, origOutcome.isError, `${entry.name} (${tool.name}) should match orig for ${JSON.stringify(bad)}`);
					assert.equal(seen.length, before, `${entry.name} (${tool.name}) should not invoke handler`);
				}
			}
			const expected = entry.valid.map((ok) => ok.expected);
			for (const ok of entry.valid) {
				assert.deepEqual(typed.prepareArguments!(ok.input), ok.expected, `${entry.name} (hoist_typed)`);
				const origOutcome = await runCase(orig, ok.input);
				assert.equal(origOutcome.isError, false, `${entry.name} (orig) failed for ${JSON.stringify(ok.input)}: ${JSON.stringify(origOutcome.result)}`);
				for (const [tool, seen] of [[wrapped, seenWrapped], [raw, seenRaw]] as const) {
					const outcome = await runCase(tool, ok.input);
					assert.equal(outcome.isError, origOutcome.isError, `${entry.name} (${tool.name}) failed for ${JSON.stringify(ok.input)}: ${JSON.stringify(outcome.result)}`);
					assert.deepEqual(seen.at(-1), seenOrig.at(-1), `${entry.name} (${tool.name}) diverged from orig for ${JSON.stringify(ok.input)}`);
				}
			}
			assert.deepEqual(seenWrapped, expected, `${entry.name} (hoist_wrapped)`);
			assert.deepEqual(seenRaw, expected, `${entry.name} (tuple_hoist_raw)`);
		});
	}
});

test("Issue #32: untyped additionalItems member parity without step notes and step-note rejection parity", async (t) => {
	const context = {} as Parameters<RegisteredTool["execute"]>[4];
	const assistantMessage = fauxAssistantMessage([]);
	const runTool = async (tool: RegisteredTool, args: Record<string, unknown>) => {
		const call = fauxToolCall(tool.name, args as any);
		return runToolCall(call, {
			tools: [{
				name: tool.name,
				label: tool.label,
				description: tool.description,
				parameters: tool.parameters,
				prepareArguments: tool.prepareArguments,
				execute: (id, params, signal, onUpdate) => tool.execute(id, params, signal, onUpdate, context),
			}],
			assistantMessage,
			context: { messages: [], tools: [] },
		});
	};

	await t.test("untyped items member parity without withStepNote", async () => {
		const member = { items: { type: "string" } };
		const parameters = {
			type: "object",
			properties: {
				x: { type: "array", items: [member], additionalItems: member, uniqueItems: true },
			},
		};
		const seenOrig: unknown[] = [];
		const seenWrapped: unknown[] = [];
		const orig: RegisteredTool = {
			name: "plain_orig",
			label: "Orig",
			description: "Untyped additionalItems member",
			parameters: parameters as any,
			execute: async (_id, params) => { seenOrig.push(params); return { content: [], details: {} }; },
		};
		const wrapped = withProviderCompatibleSchema({
			name: "plain_wrapped",
			label: "Wrapped",
			description: "Untyped additionalItems member",
			parameters: parameters as any,
			execute: async (_id, params) => { seenWrapped.push(params); return { content: [], details: {} }; },
		}) as RegisteredTool;
		assertProviderSchema(wrapped.parameters, wrapped.name);
		assertRefsResolve(wrapped.parameters, wrapped.parameters, wrapped.name);
		for (const input of [{ x: [["a"], "b"] }, { x: [["a"], "a"] }, { x: [["a"], ["b"]] }]) {
			const o = await runTool(orig, input);
			const w = await runTool(wrapped, input);
			assert.equal(o.isError, false);
			assert.equal(w.isError, false);
			assert.deepEqual(seenWrapped.at(-1), seenOrig.at(-1));
			assert.deepEqual(seenWrapped.at(-1), input);
		}
		for (const bad of [{ x: [["a"], ["a"]] }, { x: [["a"], [1]] }]) {
			const o = await runTool(orig, bad);
			const w = await runTool(wrapped, bad);
			assert.equal(o.isError, true);
			assert.equal(w.isError, true);
		}
		assert.equal(seenOrig.length, 3);
		assert.equal(seenWrapped.length, 3);
	});

	await t.test("withStepNote rejects invalid doing values identically to unwrapped Pi", async (t) => {
		const f = fixture();
		t.after(() => f.close());
		const parameters = Type.Object({ x: Type.Tuple([Type.Integer(), Type.String()]) }, { additionalProperties: false });
		const seenOrig: unknown[] = [];
		const seenTyped: unknown[] = [];
		const seenRaw: unknown[] = [];
		const orig = withStepNote({
			name: "note_orig",
			label: "Orig",
			description: "Step note parity",
			parameters,
			execute: async (_id, params) => { seenOrig.push(params); return { content: [], details: {} }; },
		});
		f.app.operations.add({
			name: "note.check",
			tool: "note_typed",
			summary: "Step note parity",
			effect: "read",
			input: parameters,
			run: async (_ctx, params) => { seenTyped.push(params); return "ok"; },
		});
		const typed = withStepNote(buildTools(sceneToolContext(f)).find((tool) => tool.name === "note_typed")!);
		const raw = await registerRawTool({
			name: "tuple_note_raw",
			label: "Note",
			description: "Step note parity",
			parameters,
			execute: async (_id, params) => { seenRaw.push(params); return { content: [], details: {} }; },
		});
		for (const [tool, seen] of [[typed, seenTyped], [raw, seenRaw]] as const) {
			for (const bad of [{ x: [1, "a"], doing: {} }, { x: [1, "a"], doing: [] }]) {
				const origBefore = seenOrig.length;
				const before = seen.length;
				const o = await runTool(orig, bad);
				const w = await runTool(tool, bad);
				assert.equal(o.isError, true, `orig should reject ${JSON.stringify(bad)}`);
				assert.equal(w.isError, true, `${tool.name} should reject ${JSON.stringify(bad)}`);
				assert.equal(seenOrig.length, origBefore);
				assert.equal(seen.length, before);
			}
			for (const ok of [
				{ x: [1, "a"], doing: null },
				{ x: [1, "a"], doing: 123 },
				{ x: [1, "a"], doing: "Checking" },
				{ x: [1, "a"] },
			]) {
				const o = await runTool(orig, ok);
				const w = await runTool(tool, ok);
				assert.equal(o.isError, false, `orig should accept ${JSON.stringify(ok)}`);
				assert.equal(w.isError, false, `${tool.name} should accept ${JSON.stringify(ok)}`);
				assert.deepEqual(seen.at(-1), seenOrig.at(-1));
				assert.deepEqual(seen.at(-1), { x: [1, "a"] });
			}
		}
	});

	await t.test("withStepNote preserves minProperties parity across wrapped and raw tools", async (t) => {
		const f = fixture();
		t.after(() => f.close());
		const parameters = {
			type: "object",
			minProperties: 2,
			properties: {
				x: { type: "array", prefixItems: [{ type: "integer" }] },
			},
		};
		const seenOrig: unknown[] = [];
		const seenWrapped: unknown[] = [];
		const seenRaw: unknown[] = [];
		const orig = withStepNote({
			name: "minprops_orig",
			label: "Orig",
			description: "Step note minProperties parity",
			parameters: parameters as any,
			execute: async (_id, params) => { seenOrig.push(params); return { content: [], details: {} }; },
		});
		const wrapped = withStepNote(withProviderCompatibleSchema({
			name: "minprops_wrapped",
			label: "Wrapped",
			description: "Step note minProperties parity",
			parameters: parameters as any,
			execute: async (_id, params) => { seenWrapped.push(params); return { content: [], details: {} }; },
		})) as RegisteredTool;
		f.app.operations.add({
			name: "minprops.check",
			tool: "minprops_typed",
			summary: "Step note minProperties parity",
			effect: "read",
			input: Type.Unsafe(parameters as any),
			run: async () => "ok",
		});
		const typed = withStepNote(buildTools(sceneToolContext(f)).find((tool) => tool.name === "minprops_typed")!);
		const raw = await registerRawTool({
			name: "tuple_minprops_raw",
			label: "MinProps",
			description: "Step note minProperties parity",
			parameters: parameters as any,
			execute: async (_id, params) => { seenRaw.push(params); return { content: [], details: {} }; },
		});
		for (const tool of [typed, wrapped, raw]) {
			assertProviderSchema(tool.parameters, tool.name);
			assertRefsResolve(tool.parameters, tool.parameters, tool.name);
		}
		assert.deepEqual(typed.prepareArguments!({ x: [1], doing: "test" }), { x: [1], doing: "test" });
		assert.throws(() => typed.prepareArguments!({ x: [1] }), /Validation failed/);
		for (const [tool, seen] of [[wrapped, seenWrapped], [raw, seenRaw]] as const) {
			const ok = { x: [1], doing: "test" };
			const oOk = await runTool(orig, ok);
			const wOk = await runTool(tool, ok);
			assert.equal(oOk.isError, false, `orig should accept ${JSON.stringify(ok)}`);
			assert.equal(wOk.isError, false, `${tool.name} should accept ${JSON.stringify(ok)}`);
			assert.deepEqual(seen.at(-1), seenOrig.at(-1));
			assert.deepEqual(seen.at(-1), { x: [1] });
			for (const bad of [{ x: [1] }, { x: ["bad"], doing: "test" }, { x: [1], doing: {} }]) {
				const origBefore = seenOrig.length;
				const before = seen.length;
				const o = await runTool(orig, bad);
				const w = await runTool(tool, bad);
				assert.equal(o.isError, true, `orig should reject ${JSON.stringify(bad)}`);
				assert.equal(w.isError, true, `${tool.name} should reject ${JSON.stringify(bad)}`);
				assert.equal(seenOrig.length, origBefore);
				assert.equal(seen.length, before);
			}
		}
	});
});

test("Issue #32: hoisted fragment-bearing $id and non-root Draft-07 anchor preserve resolution", async (t) => {
	const doing = "Checking fragment $id";
	const context = {} as Parameters<RegisteredTool["execute"]>[4];
	const cases: {
		name: string;
		properties: Type.TProperties;
		definitions: Record<string, unknown>;
		assertNormalized: (params: any) => void;
		valid: Record<string, unknown>[];
		invalid: Record<string, unknown>[];
	}[] = [
		{
			name: "hoisted network-path resource with fragment-bearing $id //example.org/t?v=1#start",
			properties: {
				y: Type.Unsafe({ $ref: "//example.org/t?v=1#/prefixItems/0" }),
				whole: Type.Unsafe({ $ref: "//example.org/t?v=1#start" }),
			},
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "//example.org/t?v=1#start", type: "array", prefixItems: [{ type: "integer" }], items: false }],
					},
				},
			},
			assertNormalized: (params) => {
				assert.match(params.properties.y.$ref, /^\/\/example\.org\/t\?v=1#\/\$defs\//);
				const hoisted = Object.values(params.$defs).find((def: any) => def && typeof def === "object" && "$id" in def) as any;
				assert.equal(hoisted?.$id, "//example.org/t?v=1#start");
			},
			valid: [{ y: 2, whole: [2] }],
			invalid: [{ y: "bad", whole: [2] }],
		},
		{
			name: "hoisted relative resource with fragment-bearing $id child.json#start",
			properties: {
				y: Type.Unsafe({ $ref: "child.json#/prefixItems/0" }),
				whole: Type.Unsafe({ $ref: "child.json#start" }),
			},
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "child.json#start", type: "array", prefixItems: [{ type: "integer" }], items: false }],
					},
				},
			},
			assertNormalized: (params) => {
				assert.match(params.properties.y.$ref, /^child\.json#\/\$defs\//);
				const hoisted = Object.values(params.$defs).find((def: any) => def && typeof def === "object" && "$id" in def) as any;
				assert.equal(hoisted?.$id, "child.json#start");
			},
			valid: [{ y: 2, whole: [2] }],
			invalid: [{ y: "bad", whole: [2] }],
		},
	];
	for (const entry of cases) {
		await t.test(entry.name, async (t) => {
			const f = fixture();
			t.after(() => f.close());
			const parameters = Type.Object(entry.properties, { additionalProperties: false, ...entry.definitions });
			const wrappedExec = t.mock.fn(async (_id: string, _params: unknown) => ({ content: [], details: {} }));
			const execute = t.mock.fn(async (_id: string, _params: unknown) => ({ content: [], details: {} }));
			f.app.operations.add({ name: "frag.check", tool: "frag_typed", summary: entry.name, effect: "read", input: parameters, run: async () => "ok" });
			const typed = withStepNote(buildTools(sceneToolContext(f)).find((tool) => tool.name === "frag_typed")!);
			const wrapped = withStepNote(withProviderCompatibleSchema({
				name: "frag_wrapped",
				label: "Frag",
				description: entry.name,
				parameters,
				execute: wrappedExec,
			})) as RegisteredTool;
			const raw = await registerRawTool({ name: "tuple_frag_raw", label: "Frag", description: entry.name, parameters, execute });
			const targets: readonly (readonly [RegisteredTool, typeof wrappedExec | typeof execute | undefined])[] = [[typed, undefined], [wrapped, wrappedExec], [raw, execute]];
			for (const [tool, handler] of targets) {
				assertProviderSchema(tool.parameters, tool.name);
				assertRefsResolve(tool.parameters, tool.parameters, tool.name);
				entry.assertNormalized(tool.parameters);
				for (const bad of entry.invalid) {
					const call = fauxToolCall(tool.name, { ...bad, doing } as any);
					assert.throws(() => tool.prepareArguments!(call.arguments), /Validation failed/, `${entry.name} (${tool.name})`);
					if (handler) {
						assert.throws(() => tool.execute(call.id, call.arguments, undefined, undefined, context), /Validation failed/, `${entry.name} (${tool.name})`);
						assert.equal(handler.mock.callCount(), 0, `${entry.name} (${tool.name})`);
					}
				}
				for (const ok of entry.valid) {
					const call = fauxToolCall(tool.name, { ...ok, doing } as any);
					const prepared: unknown = tool.prepareArguments!(call.arguments);
					assert.deepEqual(prepared, { ...ok, doing }, `${entry.name} (${tool.name})`);
					const validated = validateToolArguments(tool, { ...call, arguments: prepared as typeof call.arguments });
					if (handler) await tool.execute(call.id, validated, undefined, undefined, context);
				}
				if (handler) assert.deepEqual(handler.mock.calls.map((c) => c.arguments[1]), entry.valid, `${entry.name} (${tool.name})`);
			}
		});
	}

	for (const [label, rootId, firstId, secondId] of [
		["external", undefined, "c#one", "c#two"],
		["relative", "root.json", "root.json#one", "root.json#two"],
		["absolute", "https://example.com/root", "https://example.com/root#one", "https://example.com/root#two"],
	] as const) {
		await t.test(`hoisted shadowed fragment $id (${label}) strips $id and emits $anchor`, () => {
			const schema = {
				...(rootId ? { $id: rootId } : {}),
				type: "object",
				additionalProperties: false,
				properties: {
					a: { $ref: rootId ? "#one" : "c#one" },
					b: { $ref: rootId ? "#two" : "c#two" },
				},
				$defs: {
					p: {
						type: "array",
						prefixItems: [
							{ $id: firstId, type: "integer" },
							{ $id: secondId, type: "string" },
						],
					},
				},
			};
			const normalized = providerCompatibleToolSchema(schema) as any;
			assertProviderSchema(normalized, `shadow_frag_${label}`);
			assertRefsResolve(normalized, normalized, `shadow_frag_${label}`);
			const hoistedRes = Object.values(normalized.$defs).find((def: any) => def && typeof def === "object" && typeof def.$id === "string" && def.$defs) as any;
			const anchored = Object.values(hoistedRes?.$defs ?? normalized.$defs).find((def: any) => def && typeof def === "object" && def.$anchor === "one") as any;
			assert.ok(anchored, "expected hoisted shadowed fragment anchor to emit $anchor");
			assert.equal(anchored.$id, undefined);
			const origTool = { name: `shadow_frag_${label}_orig`, description: "Shadowed fragment anchor", parameters: schema };
			const tool = { name: `shadow_frag_${label}`, description: "Shadowed fragment anchor", parameters: normalized };
			assert.deepEqual(validateToolArguments(tool, fauxToolCall(tool.name, { a: 2, b: "ok" })), validateToolArguments(origTool, fauxToolCall(origTool.name, { a: 2, b: "ok" })));
			assert.throws(() => validateToolArguments(tool, fauxToolCall(tool.name, { a: "bad", b: "ok" })), /Validation failed/);
			assert.throws(() => validateToolArguments(tool, fauxToolCall(tool.name, { a: 2, b: { nope: 1 } })), /Validation failed/);
		});
	}

	for (const [label, rootId, nestedId] of [
		["fragment-only", undefined, "#item0"],
		["relative", "root.json", "root.json#item0"],
		["absolute", "https://example.com/root", "https://example.com/root#item0"],
	] as const) {
		await t.test(`non-root fragment $id (${label}) shadows document root identically to Pi`, () => {
			const schema = {
				...(rootId ? { $id: rootId } : {}),
				type: "object",
				additionalProperties: false,
				properties: {
					a: { $ref: "#item0" },
					b: { $ref: "#/prefixItems/0" },
				},
				$defs: {
					p: {
						type: "array",
						prefixItems: [{
							$id: nestedId,
							type: "array",
							prefixItems: [{ type: "integer" }],
						}],
					},
				},
			};
			const normalized = providerCompatibleToolSchema(schema) as any;
			assertProviderSchema(normalized, `same_doc_${label}`);
			assertRefsResolve(normalized, normalized, `same_doc_${label}`);
			const origTool = { name: `same_doc_${label}_orig`, description: "Same-document fragment shadow", parameters: schema };
			const wrapped = withProviderCompatibleSchema({
				name: `same_doc_${label}`,
				label: "SameDoc",
				description: "Same-document fragment shadow",
				parameters: schema as any,
				execute: async (_id: string, params: unknown) => ({ content: [], details: params }),
			}) as RegisteredTool;
			assert.deepEqual(wrapped.prepareArguments!({ a: [2], b: 3 }), validateToolArguments(origTool, fauxToolCall(origTool.name, { a: [2], b: 3 })));
			assert.throws(() => wrapped.prepareArguments!({ a: "bad", b: 3 }), /Validation failed/);
			assert.throws(() => wrapped.prepareArguments!({ a: [2], b: "bad" }), /Validation failed/);
		});
	}
});

test("Issue #32: network-path resource IDs preserve authority without colliding with synthetic origin", async (t) => {
	const doing = "Checking network-path $id";
	const context = {} as Parameters<RegisteredTool["execute"]>[4];
	const cases: {
		name: string;
		properties: Type.TProperties;
		definitions: Record<string, unknown>;
		assertNormalized: (params: any) => void;
		valid: Record<string, unknown>[];
		invalid: Record<string, unknown>[];
	}[] = [
		{
			name: "surviving //reelix.local/t under anonymous root",
			properties: { a: Type.Unsafe({ $ref: "#/$defs/c/prefixItems/0" }) },
			definitions: {
				$defs: { c: { $id: "//reelix.local/t", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
			},
			assertNormalized: (params) => {
				assert.match(params.properties.a.$ref, /^\/\/reelix\.local\/t#\/\$defs\//);
			},
			valid: [{ a: 3 }],
			invalid: [{ a: 4 }, { a: 3.5 }],
		},
		{
			name: "hoisted //reelix.local/t inside open prefixItems via authority $ref",
			properties: { a: Type.Unsafe({ $ref: "//reelix.local/t#/prefixItems/0" }) },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "//reelix.local/t", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
					},
				},
			},
			assertNormalized: (params) => {
				assert.match(params.properties.a.$ref, /^\/\/reelix\.local\/t#\/\$defs\//);
				const hoisted = Object.values(params.$defs).find((def: any) => def && typeof def === "object" && "$id" in def) as any;
				assert.equal(hoisted?.$id, "//reelix.local/t");
			},
			valid: [{ a: 3 }],
			invalid: [{ a: 4 }],
		},
		{
			name: "hoisted //reelix.local/t inside open prefixItems via pointer $ref",
			properties: { a: Type.Unsafe({ $ref: "#/$defs/outer/prefixItems/0/prefixItems/0" }) },
			definitions: {
				$defs: {
					outer: {
						type: "array",
						prefixItems: [{ $id: "//reelix.local/t", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
					},
				},
			},
			assertNormalized: (params) => {
				assert.match(params.properties.a.$ref, /^\/\/reelix\.local\/t#\/\$defs\//);
				const hoisted = Object.values(params.$defs).find((def: any) => def && typeof def === "object" && "$id" in def) as any;
				assert.equal(hoisted?.$id, "//reelix.local/t");
			},
			valid: [{ a: 3 }],
			invalid: [{ a: 4 }],
		},
		{
			name: "coexistence of //reelix.local/t and relative t under anonymous root",
			properties: {
				a: Type.Unsafe({ $ref: "#/$defs/net/prefixItems/0" }),
				b: Type.Unsafe({ $ref: "#/$defs/rel/prefixItems/0" }),
			},
			definitions: {
				$defs: {
					net: { $id: "//reelix.local/t", type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false },
					rel: { $id: "t", type: "array", prefixItems: [{ type: "integer", const: 9 }], items: false },
				},
			},
			assertNormalized: (params) => {
				assert.match(params.properties.a.$ref, /^\/\/reelix\.local\/t#\/\$defs\//);
				assert.match(params.properties.b.$ref, /^t#\/\$defs\//);
			},
			valid: [{ a: 3, b: 9 }],
			invalid: [{ a: 9, b: 3 }],
		},
		...([
			["//reelix.local/t?v=1", /^\/\/reelix\.local\/t\?v=1#\/\$defs\//],
			["//reelix.local/t?", /^\/\/reelix\.local\/t\?#\/\$defs\//],
			["//example.com/t", /^\/\/example\.com\/t#\/\$defs\//],
		] as const).flatMap(([id, pattern]) => [
			{
				name: `surviving network-path ${id}`,
				properties: { a: Type.Unsafe({ $ref: "#/$defs/c/prefixItems/0" }) },
				definitions: {
					$defs: { c: { $id: id, type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false } },
				},
				assertNormalized: (params: any) => assert.match(params.properties.a.$ref, pattern),
				valid: [{ a: 3 }],
				invalid: [{ a: 4 }],
			},
			{
				name: `hoisted network-path ${id}`,
				properties: { a: Type.Unsafe({ $ref: `${id}#/prefixItems/0` }) },
				definitions: {
					$defs: {
						outer: {
							type: "array",
							prefixItems: [{ $id: id, type: "array", prefixItems: [{ type: "integer", const: 3 }], items: false }],
						},
					},
				},
				assertNormalized: (params: any) => {
					assert.match(params.properties.a.$ref, pattern);
					const hoisted = Object.values(params.$defs).find((def: any) => def && typeof def === "object" && "$id" in def) as any;
					assert.equal(hoisted?.$id, id);
				},
				valid: [{ a: 3 }],
				invalid: [{ a: 4 }],
			},
		]),
	];

	for (const entry of cases) {
		await t.test(entry.name, async (t) => {
			const f = fixture();
			t.after(() => f.close());
			const parameters = Type.Object(entry.properties, { additionalProperties: false, ...entry.definitions });
			const run = t.mock.fn(async (_ctx: unknown, _params: unknown) => "ok");
			const wrappedExec = t.mock.fn(async (_id: string, _params: unknown) => ({ content: [], details: {} }));
			const execute = t.mock.fn(async (_id: string, _params: unknown) => ({ content: [], details: {} }));
			f.app.operations.add({ name: "net.check", tool: "net_typed", summary: entry.name, effect: "read", input: parameters, run });
			const typed = withStepNote(buildTools(sceneToolContext(f)).find((tool) => tool.name === "net_typed")!);
			const wrapped = withStepNote(withProviderCompatibleSchema({
				name: "net_wrapped",
				label: "Net",
				description: entry.name,
				parameters,
				execute: wrappedExec,
			})) as RegisteredTool;
			const raw = await registerRawTool({
				name: "tuple_net_raw",
				label: "Net",
				description: entry.name,
				parameters,
				execute,
			});

			const targets: readonly (readonly [RegisteredTool, typeof wrappedExec | typeof execute | undefined])[] = [[typed, undefined], [wrapped, wrappedExec], [raw, execute]];
			for (const [tool, handler] of targets) {
				assertProviderSchema(tool.parameters, tool.name);
				assertRefsResolve(tool.parameters, tool.parameters, tool.name);
				const serialized = JSON.stringify(tool.parameters);
				assert.equal(serialized.includes("https://reelix.local"), false, `${entry.name} (${tool.name}) leaked https://reelix.local`);
				assert.equal(serialized.includes("__reelix_root_"), false, `${entry.name} (${tool.name}) leaked synthetic root filename`);
				assert.equal(serialized.includes("reelix-0.invalid"), false, `${entry.name} (${tool.name}) leaked synthetic fallback host`);
				entry.assertNormalized(tool.parameters);
				for (const bad of entry.invalid) {
					const call = fauxToolCall(tool.name, { ...bad, doing } as any);
					assert.throws(() => tool.prepareArguments!(call.arguments), /Validation failed/, `${entry.name} (${tool.name})`);
					if (handler) {
						assert.throws(() => tool.execute(call.id, call.arguments, undefined, undefined, context), /Validation failed/, `${entry.name} (${tool.name})`);
						assert.equal(handler.mock.callCount(), 0, `${entry.name} (${tool.name})`);
					}
				}
				for (const ok of entry.valid) {
					const call = fauxToolCall(tool.name, { ...ok, doing } as any);
					const prepared: unknown = tool.prepareArguments!(call.arguments);
					assert.deepEqual(prepared, { ...ok, doing }, `${entry.name} (${tool.name})`);
					const validated = validateToolArguments(tool, { ...call, arguments: prepared as typeof call.arguments });
					if (handler) await tool.execute(call.id, validated, undefined, undefined, context);
				}
				if (handler) assert.deepEqual(handler.mock.calls.map((c) => c.arguments[1]), entry.valid, `${entry.name} (${tool.name})`);
			}
		});
	}
});

test("Issue #32: empty and whitespace-only $id terminate immediately during normalization and registration", { timeout: 5_000 }, async () => {
	const f = fixture();
	try {
		const schemas = [
			{ $id: "", type: "object", properties: { n: { type: "number" } } },
			{ $id: "   ", type: "object", properties: { n: { type: "number" } } },
			{ type: "object", properties: { n: { $id: "", type: "number" } } },
		];
		for (const [index, schema] of schemas.entries()) {
			const normalized = providerCompatibleToolSchema(schema);
			assert.deepEqual(normalized, schema);
			const toolName = `empty_id_${index}`;
			f.app.operations.add({ name: `empty.id.${index}`, tool: toolName, summary: "Empty $id", effect: "read", input: Type.Unsafe(schema), run: async () => "ok" });
			const typed = buildTools(sceneToolContext(f)).find((tool) => tool.name === toolName);
			assert.ok(typed);
			const raw = await registerRawTool({ name: `tuple_${toolName}`, label: "EmptyId", description: "Empty $id", parameters: schema as any, execute: async () => ({ content: [], details: {} }) });
			assert.ok(raw);
		}
	} finally { f.close(); }
});

test("Issue #32: root $id fragment anchor resolves cleanly in test helper and normalizer", () => {
	const schema = {
		$id: "https://ex.test/doc#top",
		type: "object",
		properties: { self: { $ref: "#top" } },
	};
	assertRefsResolve(schema, schema, "root_fragment_anchor");
	const normalized = providerCompatibleToolSchema(schema);
	assertRefsResolve(normalized, normalized, "root_fragment_anchor_normalized");
});

test("Issue #32: untyped tuple schemas preserve scalar and nullable values without array coercion", async () => {
	const f = fixture();
	try {
		const context = {} as Parameters<RegisteredTool["execute"]>[4];
		const doing = "Checking scalars";
		const untypedPrefix = { prefixItems: [{ type: "integer" }], items: false };
		const untypedDraft7 = { items: [{ type: "integer" }], additionalItems: false };
		const nullableAllOf = { allOf: [untypedPrefix, { anyOf: [{ type: "array" }, { type: "null" }] }] };
		const typedUnion = { type: ["array", "null"], prefixItems: [{ type: "integer" }], items: false };
		const cases: { name: string; schema: unknown; valid: unknown[]; invalid: unknown }[] = [
			{ name: "untyped prefixItems", schema: untypedPrefix, valid: [4, "hello", null, true, { a: 1 }, [4]], invalid: [4, 5] },
			{ name: "untyped draft-07 items", schema: untypedDraft7, valid: [4, "hello", null, [4]], invalid: [4, 5] },
			{ name: "nullable allOf untyped tuple", schema: nullableAllOf, valid: [null, [4]], invalid: "hello" },
			{ name: "typed array|null tuple", schema: typedUnion, valid: [null, [4]], invalid: "hello" },
		];
		for (const entry of cases) {
			const parameters = Type.Object({ x: Type.Unsafe(entry.schema as any) }, { additionalProperties: false });
			const seenTyped: unknown[] = [];
			const seenRaw: unknown[] = [];
			const opName = `scalar.${entry.name.replace(/\W+/g, "_")}`;
			const toolName = `scalar_${entry.name.replace(/\W+/g, "_")}`;
			f.app.operations.add({ name: opName, tool: toolName, summary: entry.name, effect: "read", input: parameters, run: async (_ctx, p) => { seenTyped.push((p as any).x); return "ok"; } });
			const typed = withStepNote(buildTools(sceneToolContext(f)).find((t) => t.name === toolName)!);
			const raw = await registerRawTool({ name: `tuple_${toolName}`, label: toolName, description: entry.name, parameters, execute: async (_id, p) => { seenRaw.push((p as any).x); return { content: [], details: {} }; } });
			for (const [tool, seen] of [[typed, seenTyped], [raw, seenRaw]] as const) {
				assertProviderSchema(tool.parameters, tool.name);
				assertRefsResolve(tool.parameters, tool.parameters, tool.name);
				for (const value of entry.valid) {
					const call = fauxToolCall(tool.name, { x: value as any, doing });
					const prepared: unknown = tool.prepareArguments!(call.arguments);
					assert.deepEqual(prepared, { x: value, doing }, `${entry.name} (${tool.name}) prepare`);
					const validated = validateToolArguments(tool, { ...call, arguments: prepared as typeof call.arguments });
					await tool.execute(call.id, validated, undefined, undefined, context);
				}
				assert.deepEqual(seen, entry.valid, `${entry.name} (${tool.name}) received`);
				const badCall = fauxToolCall(tool.name, { x: entry.invalid as any, doing });
				assert.throws(() => tool.prepareArguments!(badCall.arguments), /Validation failed/, `${entry.name} (${tool.name}) invalid`);
			}
		}
	} finally { f.close(); }
});

test("Issue #32: shared tuple references hoist in linear size instead of expanding exponentially", async () => {
	const depth = 16;
	const defs: Record<string, unknown> = {
		[`t${depth}`]: { type: "array", prefixItems: [{ type: "integer", minimum: 1 }], items: false },
	};
	for (let i = depth - 1; i >= 0; i--) {
		const nextRef = { $ref: `#/$defs/t${i + 1}/prefixItems/0` };
		defs[`t${i}`] = {
			type: "array",
			prefixItems: [{ type: "object", properties: { a: nextRef, b: nextRef }, required: ["a", "b"] }],
			items: false,
		};
	}
	const schema = Type.Object({ root: Type.Unsafe({ $ref: "#/$defs/t0/prefixItems/0" }) }, { $defs: defs });
	const normalized = providerCompatibleToolSchema(schema);
	const origBytes = JSON.stringify(schema).length;
	const normBytes = JSON.stringify(normalized).length;
	assert.ok(normBytes < origBytes * 4, `expected linear hoisting, got ${normBytes} vs original ${origBytes}`);
	assertProviderSchema(normalized, "dag_hoist");
	assertRefsResolve(normalized, normalized, "dag_hoist");
	let sample: any = 1;
	for (let i = depth - 1; i >= 0; i--) sample = { a: sample, b: sample };
	assert.deepEqual(
		validateToolArguments({ name: "dag", description: "dag", parameters: normalized as any }, fauxToolCall("dag", { root: sample })),
		{ root: sample },
	);
	let invalidSample: any = 0;
	for (let i = depth - 1; i >= 0; i--) invalidSample = { a: invalidSample, b: invalidSample };
	assert.throws(() => validateToolArguments({ name: "dag", description: "dag", parameters: normalized as any }, fauxToolCall("dag", { root: invalidSample })), /Validation failed/);
});

test("Issue #32: repaired tuple references with conflicting siblings produce valid Gemini and Qwen declarations", { timeout: 10_000 }, async () => {
	const f = fixture();
	try {
		const pair = Type.Tuple([Type.Integer({ minimum: 3 }), Type.Integer({ minimum: 3 })]);
		const refWithSibling = { $ref: "#/$defs/pair/items/0", minimum: 1 };
		const schema = Type.Object({
			guarded: Type.Unsafe({ not: refWithSibling }),
			rows: Type.Array(Type.Integer(), { contains: refWithSibling, minContains: 1, maxContains: 1 }),
		}, { $defs: { pair } });
		const normalized = providerCompatibleToolSchema(schema) as any;
		assertProviderSchema(normalized, "conflicting_sibling_ref");
		assertRefsResolve(normalized, normalized, "conflicting_sibling_ref");
		assert.equal(normalized.properties.guarded.not.minimum, 1);
		assert.equal(normalized.properties.rows.contains.minimum, 1);
		assert.equal(normalized.properties.guarded.not.$ref, normalized.properties.rows.contains.$ref);
		assert.deepEqual(resolveTestRef(normalized, normalized.properties.guarded.not.$ref), { type: "integer", minimum: 3 });

		const recursiveSchema = Type.Object({
			plain: Type.Optional(Type.Unsafe({ not: { $ref: "#/$defs/min" } })),
			x: Type.Unsafe({ $ref: "#/properties/plain/not" }),
		}, {
			$defs: {
				min: Type.Integer({ minimum: 3 }),
				cycle: Type.Tuple([Type.Object({ self: Type.Optional(Type.Unsafe({ $ref: "#/$defs/cycle/items/0" })) })]),
			},
		});
		const normalizedRecursive = providerCompatibleToolSchema(recursiveSchema);
		assertProviderSchema(normalizedRecursive, "recursive_dangling_ref");
		assertRefsResolve(normalizedRecursive, normalizedRecursive, "recursive_dangling_ref");

		const bareCycleSchema = Type.Object({
			plain: Type.Optional(Type.Unsafe({ not: { $ref: "#/$defs/min" } })),
			x: Type.Unsafe({ $ref: "#/properties/plain/not" }),
		}, {
			$defs: {
				min: Type.Integer({ minimum: 3 }),
				cycle: Type.Tuple([Type.Unsafe({ $ref: "#/$defs/cycle/items/0" })]),
			},
		});
		const normalizedBare = providerCompatibleToolSchema(bareCycleSchema);
		assertProviderSchema(normalizedBare, "bare_cycle_dangling_ref");
		assertRefsResolve(normalizedBare, normalizedBare, "bare_cycle_dangling_ref");

		const name = "sibling_ref_check";
		const recName = "recursive_ref_check";
		const bareName = "bare_cycle_ref_check";
		f.app.operations.add({ name: "tuple.sibling", tool: name, summary: "Check conflicting tuple reference", effect: "read", input: schema, run: async () => "ok" });
		f.app.operations.add({ name: "tuple.recursive", tool: recName, summary: "Check recursive widening reference", effect: "read", input: recursiveSchema, run: async () => "ok" });
		f.app.operations.add({ name: "tuple.bare", tool: bareName, summary: "Check bare cycle widening reference", effect: "read", input: bareCycleSchema, run: async () => "ok" });
		const raw = await registerRawTool({
			name: "tuple_sibling_ref_raw", label: "SiblingRef", description: "Check conflicting tuple reference", parameters: schema,
			execute: async () => ({ content: [], details: {} }),
		});
		const rawRec = await registerRawTool({
			name: "tuple_recursive_ref_raw", label: "RecursiveRef", description: "Check recursive widening reference", parameters: recursiveSchema,
			execute: async () => ({ content: [], details: {} }),
		});
		const rawBare = await registerRawTool({
			name: "tuple_bare_cycle_ref_raw", label: "BareCycleRef", description: "Check bare cycle widening reference", parameters: bareCycleSchema,
			execute: async () => ({ content: [], details: {} }),
		});
		const runtime = await ModelRuntime.create({ authPath: join(f.app.paths.pi, "auth.json"), refreshOnCreate: false });
		const tools = [
			...buildTools(sceneToolContext(f)).filter((tool) => tool.name === name || tool.name === recName || tool.name === bareName).map(withStepNote),
			raw,
			rawRec,
			rawBare,
		].map(toToolDeclaration);
		for (const [provider, id] of [["google", "gemini-4-hydrogen"], ["qwen-token-plan", "qwen4-max"]] as const) {
			const model = runtime.getModel(provider, id);
			assert.ok(model, `${provider}/${id}`);
			const controller = new AbortController();
			let payload: any;
			await runtime.streamSimple(model, {
				messages: [{ role: "user", content: "Hello", timestamp: 0 }],
				tools,
			}, {
				apiKey: "test-key",
				signal: controller.signal,
				...(provider === "google" ? { reasoning: "low" as const } : {}),
				onPayload(body) {
					payload = body;
					controller.abort();
					throw new Error("Captured payload before network");
				},
			}).result();
			const declarations = provider === "google"
				? payload?.config?.tools?.flatMap((group: any) => group.functionDeclarations.map((tool: any) => ({ name: tool.name, parameters: tool.parametersJsonSchema })))
				: payload?.tools?.map((tool: any) => tool.function);
			assert.equal(declarations?.length, 6, `${provider}/${id}`);
			for (const decl of declarations) {
				assertProviderSchema(decl.parameters, `${provider}/${id}:${decl.name}`);
				assertRefsResolve(decl.parameters, decl.parameters, `${provider}/${id}:${decl.name}`);
			}
		}
	} finally {
		f.close();
	}
});

test("references to widened inlined schemas relax non-monotone keywords", () => {
	const tuple = Type.Tuple([Type.Integer(), Type.String()]);
	const item = Type.Unknown({ examples: [tuple] });
	const ref = { $ref: "#/properties/alias" };
	const schema = {
		$defs: { pair: Type.Tuple([item, item]) },
		properties: {
			alias: { $ref: "#/$defs/pair/items/0/examples/0" },
			guarded: { not: ref },
			rows: { type: "array", contains: ref, minContains: 1, maxContains: 1 },
		},
	};
	const normalized = providerCompatibleToolSchema(schema);
	assertProviderSchema(normalized.properties, "widened_inlined.properties");
	assertRefsResolve(normalized, normalized, "widened_inlined");
	const resolvedAlias = resolveTestRef(normalized, normalized.properties.alias.$ref);
	assertProviderSchema(resolvedAlias, "widened_inlined.alias");
	assert.deepEqual(resolvedAlias, {
		type: "array", minItems: 2, maxItems: 2, items: { anyOf: [{ type: "integer" }, { type: "string" }] },
	});
	assert.deepEqual(normalized.properties.guarded, {});
	assert.deepEqual(normalized.properties.rows, { type: "array", contains: ref, minContains: 1 });
});

test("normalized tuple schemas preserve variable lengths and boolean items", () => {
	const stringItem = { type: "string" };
	const integerItem = { type: "integer" };
	const prefix = { type: "array", prefixItems: [stringItem] };
	const typedTail = providerCompatibleToolSchema({ ...prefix, items: integerItem });
	const closed = providerCompatibleToolSchema({ ...prefix, items: false });
	const open = providerCompatibleToolSchema(prefix);
	assert.deepEqual(typedTail, { type: "array", items: { anyOf: [stringItem, integerItem] } });
	assert.deepEqual(closed, { type: "array", items: stringItem, maxItems: 1 });
	assert.deepEqual(open, { type: "array", items: {} });
	for (const items of [false, true]) {
		assert.deepEqual(providerCompatibleToolSchema({ type: "array", items, additionalItems: false }), { type: "array", items });
	}

	const name = "tuple_check";
	const validate = (schema: object, tuple: (string | number)[]) => validateToolArguments({
		name, description: "Check variable-length tuples", parameters: { type: "object", properties: { tuple: schema }, required: ["tuple"] },
	}, fauxToolCall(name, { tuple }));
	for (const schema of [typedTail, closed, open]) {
		assert.deepEqual(validate(schema, []), { tuple: [] });
		assert.deepEqual(validate(schema, ["a"]), { tuple: ["a"] });
	}
	for (const schema of [typedTail, open]) assert.deepEqual(validate(schema, ["a", 2]), { tuple: ["a", 2] });
	assert.throws(() => validate(closed, ["a", "b"]), /Validation failed/);
});

test("Issue #32: screenshot chat reaches inference with Scene Finder tools enabled", { timeout: 10_000 }, async () => {
	const f = fixture();
	const host = createHost(f);
	const plugins = await startPlugins([join(REPO_ROOT, "plugins/scene-finder")], { app: f.app });
	const answer = "I received the screenshot.";
	let providerError: unknown;
	let requests = 0;
	const server = createServer(async (req, res) => {
		requests++;
		try {
			let body = "";
			for await (const chunk of req) body += chunk;
			const payload = JSON.parse(body);
			assertSceneToolDeclarations(payload.tools.map((tool: any) => tool.function));
			const user = payload.messages.findLast((message: any) => message.role === "user");
			const image = user?.content.find((part: any) => part.type === "image_url");
			assert.equal(image?.image_url.url, `data:image/png;base64,${png.toString("base64")}`);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({ id: "screenshot", model: payload.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			res.end(chunk({ role: "assistant", content: answer }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
		} catch (error) {
			providerError = error;
			res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: String(error) } }));
		}
	});
	try {
		assert.equal(plugins.info("scene-finder").state, "active");
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		mkdirSync(f.app.paths.pi, { recursive: true });
		writeFileSync(join(f.app.paths.pi, "models.json"), JSON.stringify({ providers: {
			screenshot: { api: "openai-completions", apiKey: "test-key", baseUrl: `http://127.0.0.1:${address.port}/v1`, models: [{ id: "vision", input: ["text", "image"] }] },
		} }));
		f.app.setConfig("models.roles", { chat: ["screenshot/vision"] });
		f.app.setConfig("chat.describe_steps", true);
		await host.init();
		const thread = host.createThread("Scene");
		const rt = await host.load(thread.id);
		const ended = new Promise<unknown>((resolve) => {
			const { unsubscribe } = host.subscribe(thread.id, rt.seq, (event) => {
				if (event.type === "run_end") { unsubscribe(); resolve(event.state); }
			});
		});
		assert.ok((await host.send(thread.id, "What movie is this?", { images: [pasted] })).runId);
		const state = await ended;
		assert.ifError(providerError);
		assert.equal(requests, 1);
		assert.equal(state, "done");
		const reply = rt.session.messages.at(-1);
		assert.equal(reply?.role, "assistant");
		assert.ok(reply.content.some((part) => part.type === "text" && part.text === answer));
	} finally {
		host.dispose();
		server.closeAllConnections();
		server.close();
		await plugins.close();
		f.close();
	}
});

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
		f.app.setConfig("browser.cdp", "http://localhost:9222");
		assert.equal((await check()).output, false);
		f.app.setConfig("browser.provider", "fixture");
		await assert.rejects(check(), /Browser provider "fixture" is unavailable/);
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
