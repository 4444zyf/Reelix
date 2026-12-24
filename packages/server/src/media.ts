import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Reelix, ReelixError, findBinary } from "@reelix/core";
import type { ImageMimeType, ImageTransform, MediaArtifact, NormPoint } from "@reelix/plugin";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_REVIEW_BYTES = 350_000;
const MAX_THUMB_BYTES = 20_000;
const IMAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ATTACHMENT_ID = /^(\d{4}-\d{2}-\d{2})_[a-f0-9-]{36}$/;
const CHAT_ATTACHMENT_DAYS = 14;
const EXT: Record<ImageMimeType, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };

type Attachment = {
	attachmentId: string;
	sha256: string;
	mimeType: ImageMimeType;
	bytes: number;
	path: string;
	threadId?: string;
	createdAt: string;
};
type Image = { bytes: Buffer; mimeType: ImageMimeType };

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function imageMimeType(bytes: Uint8Array): ImageMimeType | undefined {
	const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
	if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" && b.length >= 16) return "image/webp";
	if (["GIF87a", "GIF89a"].includes(b.toString("ascii", 0, 6))) return "image/gif";
	return undefined;
}

function checkedImage(bytes: Uint8Array, expected?: string): Image {
	if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new ReelixError("invalid_input", "An image is required.");
	if (bytes.byteLength > MAX_IMAGE_BYTES) throw new ReelixError("file_too_large", "An image may be at most 8 MB.");
	const mimeType = imageMimeType(bytes);
	if (!mimeType || (expected !== undefined && expected !== mimeType)) throw new ReelixError("invalid_input", "Expected a PNG, JPEG, WebP or GIF image.");
	return { bytes: Buffer.from(bytes), mimeType };
}

function checkedId(id: string): string {
	if (typeof id !== "string" || !IMAGE_ID.test(id) || id.includes("..")) throw new ReelixError("invalid_input", "Invalid media identifier.");
	return id;
}

/** Resolve each managed subdirectory individually, so a symlink cannot redirect a write or sweep. */
function directory(anchor: string, parts: string[], create = false): string {
	let dir = realpathSync(anchor);
	for (const part of parts) {
		dir = join(dir, part);
		if (create) {
			try {
				mkdirSync(dir);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			}
		}
		if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw new Error("Unsafe media directory.");
	}
	return dir;
}

function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function isAllowedArtifactPath(app: Reelix, path: string, pluginId?: string): boolean {
	try {
		const real = realpathSync(path);
		if (!/\.(png|jpe?g|webp|gif)$/i.test(real) || !statSync(real).isFile()) return false;
		if (pluginId !== undefined) {
			const root = directory(app.paths.cache, ["plugin-artifacts", checkedId(pluginId)]);
			return inside(root, resolve(path)) && inside(root, real);
		}
		return [app.paths.workspace, app.paths.cache].some((root) => {
			try { return inside(realpathSync(root), real); } catch { return false; }
		});
	} catch {
		return false;
	}
}

function atomicWrite(path: string, contents: Uint8Array | string): void {
	const tmp = join(dirname(path), `.${randomUUID()}.tmp`);
	try {
		writeFileSync(tmp, contents, { flag: "wx", mode: 0o600, flush: true });
		renameSync(tmp, path);
	} finally {
		try { unlinkSync(tmp); } catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
	}
}

function subdirectories(root: string): string[] {
	return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

function sweepFiles(dir: string, cutoff: number): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isFile() && (lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < cutoff) {
			try { unlinkSync(path); } catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
			}
		}
	}
}

function removeEmpty(dir: string): void {
	try { rmdirSync(dir); } catch (e) {
		if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
	}
}

function existingDirectory(anchor: string, parts: string[]): string | undefined {
	try { return directory(anchor, parts); } catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
	}
}

export function resolveUploadedFile(app: Reelix, rawPath: string, name?: string): { path: string; name: string; size: number } {
	const unavailable = () => new ReelixError("not_found", "The uploaded file is unavailable. Please upload it again.");
	let uploadsRoot: string;
	let real: string;
	let size: number;
	try {
		const root = existingDirectory(app.paths.workspace, ["uploads"]);
		if (!root || typeof rawPath !== "string" || !rawPath.trim()) throw unavailable();
		uploadsRoot = root;
		const resolved = resolve(rawPath);
		real = realpathSync(resolved);
		if (!inside(uploadsRoot, resolved) || !inside(uploadsRoot, real) || real !== resolved || !lstatSync(resolved).isFile()) throw unavailable();
		const st = statSync(real);
		if (!st.isFile()) throw unavailable();
		size = st.size;
	} catch {
		throw unavailable();
	}
	const rel = relative(uploadsRoot, real);
	if (rel === "chat" || rel.startsWith("chat" + sep)) throw new ReelixError("invalid_input", "Use an image attachment for files in chat image storage.");
	const filename = basename(real).replace(/[\r\n\0\u2028\u2029]/g, " ");
	const cleanName = basename((typeof name === "string" && name.trim() ? name : filename).replace(/[\r\n\0\u2028\u2029]/g, " ")).trim().slice(0, 180) || filename;
	return { path: real, name: cleanName, size };
}

export function cleanupExpiredChatAttachments(app: Reelix, maxAgeDays = CHAT_ATTACHMENT_DAYS): void {
	const root = existingDirectory(app.paths.workspace, ["uploads", "chat"]);
	if (!root) return;
	const cutoff = Date.now() - maxAgeDays * 86_400_000;
	for (const day of subdirectories(root).filter((name) => DAY.test(name))) {
		const dir = directory(root, [day]);
		sweepFiles(dir, cutoff);
		removeEmpty(dir);
	}
}

export function cleanupExpiredArtifacts(app: Reelix, maxAgeHours = 24): void {
	const root = existingDirectory(app.paths.cache, ["plugin-artifacts"]);
	if (!root) return;
	const cutoff = Date.now() - maxAgeHours * 3_600_000;
	for (const plugin of subdirectories(root).filter((name) => IMAGE_ID.test(name) && !name.includes(".."))) {
		const pluginDir = directory(root, [plugin]);
		for (const run of subdirectories(pluginDir).filter((name) => IMAGE_ID.test(name) && !name.includes(".."))) {
			const dir = directory(pluginDir, [run]);
			sweepFiles(dir, cutoff);
			removeEmpty(dir);
		}
		removeEmpty(pluginDir);
	}
}

export function deleteArtifacts(app: Reelix, pluginId: string, { runId }: { runId?: string } = {}): { deleted: number } {
	const plugin = checkedId(pluginId);
	if (runId !== undefined) checkedId(runId);
	const root = existingDirectory(app.paths.cache, ["plugin-artifacts"]);
	if (!root || !lstatSync(join(root, plugin), { throwIfNoEntry: false })?.isDirectory()) return { deleted: 0 };
	const pluginDir = directory(root, [plugin]);
	const runs = runId === undefined ? subdirectories(pluginDir).filter((name) => IMAGE_ID.test(name) && !name.includes("..")) : [runId];
	let deleted = 0;
	for (const run of runs) {
		if (!lstatSync(join(pluginDir, run), { throwIfNoEntry: false })?.isDirectory()) continue;
		const dir = directory(pluginDir, [run]);
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			try {
				unlinkSync(join(dir, entry.name));
				deleted++;
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
			}
		}
		removeEmpty(dir);
	}
	removeEmpty(pluginDir);
	return { deleted };
}

export function saveChatAttachment(app: Reelix, bytes: Uint8Array, threadId?: string): Attachment {
	const image = checkedImage(bytes);
	const createdAt = new Date().toISOString();
	const day = createdAt.slice(0, 10);
	const attachmentId = `${day}_${randomUUID()}`;
	const dir = directory(app.paths.workspace, ["uploads", "chat", day], true);
	const path = join(dir, attachmentId + EXT[image.mimeType]);
	const metadata = { attachmentId, sha256: sha256(image.bytes), mimeType: image.mimeType, bytes: image.bytes.length, path, threadId, createdAt };
	atomicWrite(path, image.bytes);
	try {
		atomicWrite(join(dir, attachmentId + ".meta.json"), JSON.stringify(metadata));
	} catch (e) {
		unlinkSync(path);
		throw e;
	}
	return metadata;
}

function chatAttachment(app: Reelix, id: string): { metadata: Attachment; sidecar: string } {
	const day = ATTACHMENT_ID.exec(id)?.[1];
	if (!day) throw new Error("invalid attachment id");
	const dir = directory(app.paths.workspace, ["uploads", "chat", day]);
	const sidecar = join(dir, id + ".meta.json");
	if (!lstatSync(sidecar).isFile()) throw new Error("invalid metadata");
	const metadata = JSON.parse(readFileSync(sidecar, "utf8")) as Attachment;
	const created = typeof metadata?.createdAt === "string" ? Date.parse(metadata.createdAt) : NaN;
	if (metadata?.attachmentId !== id || !Number.isFinite(created) || Date.now() - created >= CHAT_ATTACHMENT_DAYS * 86_400_000) throw new Error("expired attachment");
	if (typeof metadata.mimeType !== "string" || !Object.hasOwn(EXT, metadata.mimeType) || typeof metadata.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(metadata.sha256) || (metadata.threadId !== undefined && typeof metadata.threadId !== "string")) throw new Error("invalid metadata");
	const path = join(dir, id + EXT[metadata.mimeType]);
	const st = lstatSync(path);
	if (!st.isFile() || !st.size || st.size > MAX_IMAGE_BYTES || st.size !== metadata.bytes) throw new Error("invalid image");
	return { metadata: { ...metadata, path }, sidecar };
}

export function hasChatAttachment(app: Reelix, attachmentId: string): boolean {
	try {
		chatAttachment(app, attachmentId);
		return true;
	} catch {
		return false;
	}
}

export function readChatAttachment(app: Reelix, id: string, threadId?: string, bind = false): Attachment & { data: Buffer } {
	try {
		const { metadata, sidecar } = chatAttachment(app, id);
		if (threadId !== undefined && metadata.threadId !== threadId && !(bind && metadata.threadId === undefined)) throw new Error("attachment belongs to another conversation");
		const { bytes } = checkedImage(readFileSync(metadata.path), metadata.mimeType);
		if (sha256(bytes) !== metadata.sha256) throw new Error("invalid checksum");
		if (bind && threadId !== undefined && metadata.threadId === undefined) {
			metadata.threadId = threadId;
			atomicWrite(sidecar, JSON.stringify(metadata));
			const created = new Date(metadata.createdAt);
			utimesSync(sidecar, created, created);
		}
		return { ...metadata, data: bytes };
	} catch {
		throw new ReelixError("not_found", "The image is unavailable or has expired. Please upload it again.");
	}
}

type FfmpegOutput = { bytes: Buffer; log: string };

const FFMPEG_CONCURRENCY = 2;
let ffmpegActive = 0;
const ffmpegQueue: (() => void)[] = [];

async function acquireFfmpeg(signal: AbortSignal): Promise<() => void> {
	signal.throwIfAborted();
	if (ffmpegActive < FFMPEG_CONCURRENCY) {
		ffmpegActive++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			ffmpegActive--;
			const next = ffmpegQueue.shift();
			if (next) next();
		};
	}
	await new Promise<void>((resolve, reject) => {
		const wake = () => {
			signal.removeEventListener("abort", onAbort);
			ffmpegActive++;
			resolve();
		};
		const onAbort = () => {
			const idx = ffmpegQueue.indexOf(wake);
			if (idx >= 0) ffmpegQueue.splice(idx, 1);
			reject(signal.reason);
		};
		ffmpegQueue.push(wake);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	let released = false;
	return () => {
		if (released) return;
		released = true;
		ffmpegActive--;
		const next = ffmpegQueue.shift();
		if (next) next();
	};
}

async function ffmpeg(input: string | Buffer, args: string[], maxBytes: number, signal?: AbortSignal, info = false): Promise<FfmpegOutput> {
	const binary = findBinary("ffmpeg");
	if (!binary) throw new ReelixError("missing_tool", "FFmpeg is required to process images.");
	const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
	const release = await acquireFfmpeg(stop);
	try {
		return await new Promise((done, fail) => {
			const child = spawn(binary, ["-hide_banner", "-nostdin", "-v", info ? "info" : "error", "-filter_threads", "1", "-threads", "1", "-max_pixels", "40000000", "-protocol_whitelist", typeof input === "string" ? "file,pipe" : "pipe", "-i", typeof input === "string" ? input : "pipe:0", "-map", "0:v:0", "-frames:v", "1", ...args, "pipe:1"], { stdio: [typeof input === "string" ? "ignore" : "pipe", "pipe", "pipe"] });
			const chunks: Buffer[] = [];
			let size = 0;
			let log = "";
			let error: unknown;
			const kill = (reason: unknown) => {
				error ??= reason;
				child.kill("SIGKILL");
			};
			const abort = () => kill(stop.reason);
			stop.addEventListener("abort", abort, { once: true });
			child.stdin?.on("error", () => {}); // FFmpeg can finish the first frame before consuming the source.
			if (typeof input !== "string") child.stdin?.end(input);
			child.stdout!.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > maxBytes) kill(new Error("FFmpeg image exceeded its output limit."));
				else chunks.push(chunk);
			});
			child.stderr!.on("data", (chunk: Buffer) => { if (log.length < 16_384) log += chunk.toString(); });
			child.once("error", (e) => { error ??= e; });
			child.once("close", (code) => {
				stop.removeEventListener("abort", abort);
				if (error || code !== 0 || !size) fail(error ?? new Error("FFmpeg could not decode or transform the image."));
				else done({ bytes: Buffer.concat(chunks, size), log });
			});
		});
	} finally {
		release();
	}
}

type Size = { width: number; height: number };
const SHAPES = { "16:9": [1280, 720], "2.39:1": [1280, 536], "4:3": [1024, 768], "21:9": [1280, 548] } as const;
const CANVAS_FILTER = "scale=w='min(2048,iw)':h='min(2048,ih)':force_original_aspect_ratio=decrease,setsar=1";

async function upright(image: Image, signal?: AbortSignal): Promise<Size & { sourceWidth: number; sourceHeight: number; bytes: Buffer; warning?: string }> {
	// Autorotation runs before the user filter chain, so all later coordinates refer to this canvas.
	const { bytes, log } = await ffmpeg(image.bytes, ["-vf", `showinfo=checksum=0,${CANVAS_FILTER}`, "-pix_fmt", "rgb24", "-c:v", "png", "-f", "image2pipe"], 16 * 1024 * 1024, signal, true);
	const warning = /color_trc:(smpte2084|arib-std-b67)/.test(log) ? "HDR input was converted to 8-bit SDR without tone mapping." : undefined;
	const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
	const source = /showinfo[^\n]*\bs:(\d+)x(\d+)/.exec(log);
	return { bytes, width, height, sourceWidth: Number(source?.[1]) || width, sourceHeight: Number(source?.[2]) || height, warning };
}

function jpegArgs(filter: string, quality: number): string[] {
	return ["-vf", `${filter},setsar=1`, "-map_metadata", "-1", "-pix_fmt", "yuvj420p", "-c:v", "mjpeg", "-q:v", String(quality), "-threads", "1", "-f", "image2pipe"];
}

async function smallJpeg(input: Buffer, limit: number, maxSide: number, signal?: AbortSignal): Promise<Buffer> {
	const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
	for (const [side, quality] of [[maxSide, 5], [maxSide, 16], [Math.floor(maxSide / 2), 24]] as const) {
		const { bytes } = await ffmpeg(input, jpegArgs(`scale=w='max(2,min(${side},iw))':h='max(2,min(${side},ih))':force_original_aspect_ratio=decrease:force_divisible_by=2`, quality), MAX_IMAGE_BYTES, deadline);
		if (bytes.length <= limit) return bytes;
	}
	throw new Error("Could not make an image within its review size limit.");
}

export function makeReviewFrame(input: Buffer, signal?: AbortSignal): Promise<Buffer> {
	return smallJpeg(input, MAX_REVIEW_BYTES, 1024, signal);
}

export async function makeThumb(image: Image, signal?: AbortSignal): Promise<{ bytes: Buffer; mimeType: "image/jpeg"; width: number; height: number }> {
	const canvas = await upright(image, signal);
	return { width: canvas.sourceWidth, height: canvas.sourceHeight, bytes: await smallJpeg(canvas.bytes, MAX_THUMB_BYTES, 320, signal), mimeType: "image/jpeg" };
}

function quadAspect(points: NonNullable<ImageTransform["screenQuad"]>, size: Size): number {
	const distance = (a: NormPoint, b: NormPoint) => Math.hypot((a.x - b.x) * size.width, (a.y - b.y) * size.height);
	const [tl, tr, br, bl] = points;
	return (distance(tl, tr) + distance(bl, br)) / (distance(tl, bl) + distance(tr, br));
}

function validQuad(points: NormPoint[], ratio: number, target: number): boolean {
	if (!points.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= 1000 && y <= 1000)) return false;
	let area = 0;
	const turns = points.map((a, i) => {
		const b = points[(i + 1) % 4]!, c = points[(i + 2) % 4]!;
		area += a.x * b.y - a.y * b.x;
		return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
	});
	return (turns.every((n) => n > 0) || turns.every((n) => n < 0)) && Math.abs(area) >= 200_000 && Math.abs(area) <= 1_960_000 && ratio >= target / 3 && ratio <= target * 3;
}

function cropWithin(points: NormPoint[], size: Size): { x: number; y: number; w: number; h: number } | undefined {
	if (!points.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))) return undefined;
	const bound = (value: number, pixels: number) => Math.round(Math.max(0, Math.min(1000, value)) * pixels / 1000);
	const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
	const x = bound(Math.min(...xs), size.width), y = bound(Math.min(...ys), size.height);
	const w = bound(Math.max(...xs), size.width) - x, h = bound(Math.max(...ys), size.height) - y;
	return w >= 2 && h >= 2 ? { x, y, w, h } : undefined;
}

function outputSize(hint: ImageTransform["aspectHint"], ratio: number, source: Size): Size {
	const preset = hint && hint !== "unknown" && SHAPES[hint];
	if (preset) return { width: preset[0], height: preset[1] };
	const aspect = Number.isFinite(ratio) && ratio > 0 ? ratio : source.width / source.height;
	const longSide = Math.min(1280, Math.max(source.width, source.height));
	const even = (n: number) => Math.max(2, 2 * Math.round(n / 2));
	return { width: even(longSide * Math.min(1, aspect)), height: even(longSide / Math.max(1, aspect)) };
}

function geometry(input: ImageTransform, size: Size): { perspective?: string; crop?: ReturnType<typeof cropWithin>; ratio: number } {
	const { screenQuad: quad, cropBox: box } = input;
	if (quad !== undefined) {
		if (!Array.isArray(quad) || quad.length !== 4 || quad.some((p) => !p || typeof p.x !== "number" || typeof p.y !== "number")) return { ratio: NaN };
		const ratio = quadAspect(quad, size);
		const preset = input.aspectHint && input.aspectHint !== "unknown" && SHAPES[input.aspectHint];
		const target = preset ? preset[0] / preset[1] : size.width / size.height;
		const [tl, tr, br, bl] = quad;
		const crop = cropWithin(quad, size);
		const perspective = validQuad(quad, ratio, target)
			? "perspective=" + [tl, tr, bl, br].map(({ x, y }, i) => `x${i}=${x * size.width / 1000}:y${i}=${y * size.height / 1000}`).join(":") + ":sense=source:interpolation=cubic"
			: undefined;
		return { perspective, crop, ratio: perspective ? ratio : crop ? crop.w / crop.h : NaN };
	}
	if (box) {
		const crop = box.w > 0 && box.h > 0 ? cropWithin([box, { x: box.x + box.w, y: box.y + box.h }], size) : undefined;
		return { crop, ratio: crop ? crop.w / crop.h : NaN };
	}
	return { ratio: size.width / size.height };
}

function writeArtifact(app: Reelix, pluginId: string, runId: string, image: Image, review: Buffer): MediaArtifact {
	const dir = directory(app.paths.cache, ["plugin-artifacts", checkedId(pluginId), checkedId(runId)], true);
	const artifactId = randomUUID();
	const path = join(dir, artifactId + EXT[image.mimeType]);
	const reviewPath = join(dir, artifactId + ".review.jpg");
	atomicWrite(path, image.bytes);
	try { atomicWrite(reviewPath, review); } catch (e) {
		unlinkSync(path);
		throw e;
	}
	return { artifactId, path, reviewPath };
}

export async function transformImage(app: Reelix, pluginId: string, image: Image, input: ImageTransform, signal?: AbortSignal): Promise<MediaArtifact & Size & { applied: string[]; warning?: string }> {
	checkedId(pluginId);
	checkedId(input.runId);
	const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
	const canvas = await upright(image, stop);
	const { perspective, crop, ratio } = geometry(input, canvas);
	const size = outputSize(input.aspectHint, ratio, crop && !perspective ? { width: crop.w, height: crop.h } : canvas);
	const warnings: string[] = canvas.warning ? [canvas.warning] : [];
	const raw = async () => {
		const review = await makeReviewFrame(canvas.bytes, stop);
		return { ...writeArtifact(app, pluginId, input.runId, image, review), width: canvas.width, height: canvas.height, applied: ["fallback_raw"], warning: [...warnings, "Image geometry could not be applied. The original was kept."].join(" ") };
	};
	const render = async (filter: string | undefined, applied: string[]) => {
		const filters = ["format=yuv444p"];
		if (filter) filters.push(filter);
		if (input.mirrored === true) { filters.push("hflip"); applied.push("hflip"); }
		if (input.denoise === true) { filters.push("hqdn3d=1.5:1.5:3:3"); applied.push("denoise"); }
		filters.push(`scale=${size.width}:${size.height}:flags=lanczos`);
		return { bytes: (await ffmpeg(canvas.bytes, jpegArgs(filters.join(","), 3), MAX_IMAGE_BYTES, stop)).bytes, applied };
	};
	let rendered: Awaited<ReturnType<typeof render>> | undefined;
	if (perspective) {
		try { rendered = await render(perspective, ["perspective"]); } catch { stop.throwIfAborted(); }
	}
	if (!rendered && (input.screenQuad !== undefined || input.cropBox !== undefined)) {
		if (input.screenQuad !== undefined) warnings.push("Screen perspective failed validation or rendering. A bounding crop was attempted.");
		if (!crop) return raw();
		try { rendered = await render(`crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}:exact=1`, ["crop"]); } catch { stop.throwIfAborted(); return raw(); }
	}
	rendered ??= await render(undefined, []);
	const artifact = { bytes: rendered.bytes, mimeType: "image/jpeg" } as const;
	const review = await makeReviewFrame(artifact.bytes, stop);
	return { ...writeArtifact(app, pluginId, input.runId, artifact, review), ...size, applied: rendered.applied, warning: warnings.join(" ") || undefined };
}

export async function saveArtifact(app: Reelix, pluginId: string, runId: string, bytes: Uint8Array, mimeType: string, signal?: AbortSignal): Promise<MediaArtifact> {
	checkedId(pluginId);
	checkedId(runId);
	const image = checkedImage(bytes, mimeType);
	return writeArtifact(app, pluginId, runId, image, await makeReviewFrame((await upright(image, signal)).bytes, signal));
}

export function readArtifact(app: Reelix, pluginId: string, artifactId: string, runId?: string): Image {
	const id = checkedId(artifactId);
	const runs = runId === undefined ? subdirectories(directory(app.paths.cache, ["plugin-artifacts", checkedId(pluginId)])) : [checkedId(runId)];
	for (const run of runs) {
		const dir = directory(app.paths.cache, ["plugin-artifacts", checkedId(pluginId), checkedId(run)]);
		const name = readdirSync(dir).find((filename) => basename(filename, extname(filename)) === id && /\.(png|jpg|webp|gif)$/.test(filename));
		if (!name) continue;
		const path = join(dir, name);
		const st = lstatSync(path, { throwIfNoEntry: false });
		if (st?.isFile() && st.size <= MAX_IMAGE_BYTES && Date.now() - st.mtimeMs < 86_400_000 && isAllowedArtifactPath(app, path, pluginId)) return checkedImage(readFileSync(path));
	}
	throw new ReelixError("not_found", "The image artifact is unavailable or has expired.");
}

export async function dhash(image: Image, signal?: AbortSignal): Promise<{ dhash: string; lowEntropy: boolean; sha256: string }> {
	const { bytes } = await ffmpeg(image.bytes, ["-vf", "scale=9:8:flags=area,format=gray", "-c:v", "rawvideo", "-threads", "1", "-f", "rawvideo"], 72, signal);
	if (bytes.length !== 72) throw new Error("Expected 72 grayscale samples for dHash.");
	let hash = 0n;
	let sum = 0, squares = 0;
	for (let i = 0; i < bytes.length; i++) {
		const value = bytes[i]!;
		sum += value;
		squares += value * value;
		if (i % 9 < 8) hash = (hash << 1n) | (value > bytes[i + 1]! ? 1n : 0n);
	}
	return { dhash: hash.toString(16).padStart(16, "0"), lowEntropy: squares / 72 - (sum / 72) ** 2 < 16, sha256: sha256(image.bytes) };
}
