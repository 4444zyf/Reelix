import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import type { DataPaths } from "./config.ts";

const TAKEOVER_STALE_MS = 10_000;
const MAX_ACQUIRE_ATTEMPTS = 8;
const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function pauseMs(ms: number): void {
	Atomics.wait(WAIT_BUF, 0, 0, ms);
}

function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readLockRaw(paths: DataPaths): { text: string; parsed: { pid: number; who: string } | undefined } | undefined {
	try {
		const text = readFileSync(paths.lock, "utf8").trim();
		if (!text) return { text: "", parsed: undefined };
		const [pidStr, who] = text.split(/\s+/);
		const pid = Number(pidStr);
		if (!Number.isInteger(pid) || pid <= 0) return { text, parsed: undefined };
		return { text, parsed: { pid, who: who ?? "?" } };
	} catch {
		return undefined;
	}
}

function readLock(paths: DataPaths): { pid: number; who: string } | undefined {
	return readLockRaw(paths)?.parsed;
}

/** Whether a live server holds the lock. */
export function serverAlive(paths: DataPaths): boolean {
	const l = readLock(paths);
	return !!l && l.who === "server" && pidAlive(l.pid);
}

/**
 * Take the lock on /data ("one writer", §3.3). Returns a release function, or undefined if a
 * live process holds it. A stale lock from a dead process is taken over safely via a takeover lockfile.
 */
export function acquireLock(paths: DataPaths, who: "server" | "cli"): (() => void) | undefined {
	mkdirSync(paths.root, { recursive: true });
	const takeoverPath = `${paths.lock}.takeover`;
	for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
		try {
			const fd = openSync(paths.lock, "wx", 0o600);
			try {
				writeSync(fd, `${process.pid} ${who}\n`);
			} catch (e) {
				closeSync(fd);
				try {
					unlinkSync(paths.lock);
				} catch {}
				throw e;
			}
			closeSync(fd);
			let released = false;
			const release = () => {
				if (released) return;
				released = true;
				process.removeListener("exit", release);
				const l = readLock(paths);
				if (l?.pid === process.pid) {
					try {
						unlinkSync(paths.lock);
					} catch (e) {
						if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
					}
				}
			};
			process.once("exit", release);
			return release;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			let before;
			try {
				before = statSync(paths.lock);
			} catch (se) {
				if ((se as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw se;
			}
			let raw = readLockRaw(paths);
			if (raw?.parsed && pidAlive(raw.parsed.pid) && raw.parsed.pid !== process.pid) return undefined;
			// A freshly created 0-byte file may still be between openSync("wx") and writeSync.
			if (raw && raw.text === "" && Date.now() - before.mtimeMs < 50) {
				pauseMs(5);
				raw = readLockRaw(paths);
				if (raw?.parsed && pidAlive(raw.parsed.pid) && raw.parsed.pid !== process.pid) return undefined;
			}
			let takeoverFd: number;
			try {
				takeoverFd = openSync(takeoverPath, "wx", 0o600);
			} catch (te) {
				if ((te as NodeJS.ErrnoException).code !== "EEXIST") throw te;
				try {
					const ts = statSync(takeoverPath);
					if (Date.now() - ts.mtimeMs > TAKEOVER_STALE_MS) unlinkSync(takeoverPath);
				} catch {}
				pauseMs(10);
				continue;
			}
			try {
				let after;
				try {
					after = statSync(paths.lock);
				} catch (se) {
					if ((se as NodeJS.ErrnoException).code === "ENOENT") continue;
					throw se;
				}
				if (after.ino !== before.ino || after.dev !== before.dev) continue;
				const current = readLock(paths);
				if (current && pidAlive(current.pid) && current.pid !== process.pid) return undefined;
				try {
					unlinkSync(paths.lock);
				} catch (ue) {
					if ((ue as NodeJS.ErrnoException).code !== "ENOENT") throw ue;
				}
			} finally {
				closeSync(takeoverFd);
				try {
					unlinkSync(takeoverPath);
				} catch {}
			}
		}
	}
	return undefined;
}
