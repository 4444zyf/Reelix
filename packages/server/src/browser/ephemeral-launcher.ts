import { fork } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ReelixError } from "@reelix/core/util.ts";
import type { Browser, BrowserServer } from "playwright-core";

const TMPFS = 0x01021994;
const PREFIX = "reelix-ephemeral-";
const CANDIDATES = ["/dev/shm", tmpdir()];
const FLAGS = [
	"--disable-crash-reporter",
	"--no-crash-upload",
	"--disable-gpu",
	"--disable-extensions",
	"--disable-default-apps",
	"--disable-sync",
	"--disable-translate",
	"--mute-audio",
	"--renderer-process-limit=2",
	"--disk-cache-size=1",
	"--media-cache-size=1",
	"--disable-background-networking",
	"--password-store=basic",
	"--js-flags=--max-old-space-size=192",
];

export async function detectTmpfsRoot(candidates = CANDIDATES): Promise<string | undefined> {
	if (process.platform !== "linux") return undefined;
	for (const candidate of candidates) {
		try {
			const dir = await realpath(candidate);
			if ((await statfs(dir)).type === TMPFS) return dir;
		} catch {
			// This mount is unavailable.
		}
	}
	return undefined;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export async function sweepEphemeralRoots(candidates = CANDIDATES): Promise<void> {
	for (const candidate of new Set(candidates)) {
		const entries = await readdir(candidate).catch(() => []);
		for (const entry of entries) {
			if (!entry.startsWith(PREFIX)) continue;
			const pid = Number(/^reelix-ephemeral-(\d+)-/.exec(entry)?.[1]);
			if (pid && alive(pid)) continue;
			const path = join(candidate, entry);
			const stat = await lstat(path).catch(() => undefined);
			if (stat?.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700) await rm(path, { recursive: true, force: true });
		}
	}
}

type Options = { executablePath: string; allowDisk: boolean; signal: AbortSignal; candidates?: string[] };
export type EphemeralLauncher = { browser: Browser; root: string; close(): Promise<void> };

export async function launchEphemeral(options: Options): Promise<EphemeralLauncher> {
	const { signal } = options;
	signal.throwIfAborted();
	const memory = await detectTmpfsRoot(options.candidates);
	if (!memory && !options.allowDisk) throw new ReelixError("no_tmpfs", "A memory-backed temporary directory is required for built-in OAuth. Use an external browser or enable browser.allow_disk_ephemeral_oauth.");
	// Chromium also puts its Unix-domain socket under TMPDIR, where the path length is limited.
	const root = await mkdtemp(join(memory ?? await realpath(tmpdir()), `${PREFIX}${process.pid}-`));
	let child: ReturnType<typeof fork>;
	try {
		await chmod(root, 0o700);
		signal.throwIfAborted();
		const env = { ...process.env, TMPDIR: root, TMP: root, TEMP: root, HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root };
		for (const key of ["DEBUG", "PWDEBUG", "DEBUG_FILE", "SELENIUM_REMOTE_URL", "PW_TEST_CONNECT_WS_ENDPOINT", "PW_TEST_ARTIFACTS_DIR", "NODE_OPTIONS"]) delete env[key as keyof typeof env];
		child = fork(import.meta.filename, ["--launch", resolve(options.executablePath), memory ? "tmpfs" : "disk"], { cwd: root, env, execArgv: ["--max-old-space-size=128"], stdio: ["ignore", "ignore", "ignore", "ipc"] });
	} catch (error) {
		await rm(root, { recursive: true, force: true });
		throw error;
	}
	let chromiumPid: number | undefined;
	let browser: Browser | undefined;
	let stopped = false;
	const exited = new Promise<void>((resolve) => child.once("close", (code) => {
		stopped = true;
		if (code !== 0 && chromiumPid && process.platform !== "win32") {
			try { process.kill(-chromiumPid, "SIGKILL"); } catch {}
		}
		resolve();
	})).then(() => rm(root, { recursive: true, force: true }));
	void exited.catch(() => undefined);
	let closing: Promise<void> | undefined;
	const stop = () => { void close().catch(() => undefined); };
	const close = () => closing ??= (async () => {
		signal.removeEventListener("abort", stop);
		if (!stopped) child.kill("SIGTERM");
		const kill = setTimeout(() => { if (!stopped) child.kill("SIGKILL"); }, 4000);
		try { await exited; } finally { clearTimeout(kill); }
	})();
	signal.addEventListener("abort", stop, { once: true });
	if (signal.aborted) stop();
	try {
		const endpoint = await new Promise<string>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", () => reject(new Error("Chromium launcher exited")));
			child.on("message", (message: { endpoint?: string; pid?: number }) => {
				chromiumPid = message.pid;
				if (message.endpoint) resolve(message.endpoint);
			});
		});
		const { chromium } = await import("playwright-core");
		browser = await chromium.connect(endpoint, { timeout: 5000 });
		signal.throwIfAborted();
		browser.once("disconnected", stop);
		return { browser, root, close };
	} catch {
		await close();
		signal.throwIfAborted();
		throw new ReelixError("no_browser", "Could not start the isolated Chromium launcher.");
	}
}

async function childMain(): Promise<void> {
	const root = process.env.TMPDIR!;
	const stat = await lstat(root);
	if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || !process.connected || await realpath(root) !== root) throw new Error();
	if (process.argv[4] === "tmpfs" && await detectTmpfsRoot([root]) !== root) throw new Error();
	const artifactsDir = join(root, "artifacts");
	await mkdir(artifactsDir, { mode: 0o700 });
	let server: BrowserServer | undefined;
	let stopping = false;
	const stop = async () => {
		if (stopping) return;
		stopping = true;
		await server?.close().catch(() => undefined);
		await rm(root, { recursive: true, force: true }).catch(() => undefined);
		process.exit(0);
	};
	process.on("disconnect", () => void stop());
	process.on("SIGTERM", () => void stop());
	process.on("SIGINT", () => void stop());
	const { chromium } = await import("playwright-core");
	if (stopping) return;
	server = await chromium.launchServer({ timeout: 15_000, executablePath: process.argv[3]!, headless: true, host: "127.0.0.1", artifactsDir, downloadsPath: artifactsDir, args: FLAGS });
	server.once("close", () => void stop());
	process.send?.({ endpoint: server.wsEndpoint(), pid: server.process().pid });
}

if (process.argv[1] === import.meta.filename && process.argv[2] === "--launch") {
	try { await childMain(); } catch { process.exit(1); }
}
