import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { type BrowserContext, type BrowserContextOptions, chromium } from "playwright-core";
import type { DataPaths } from "@reelix/core";

export type Profile = { kind: "system" } | { kind: "plugin"; plugin: string; profile: string };
export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

export function profilePaths(paths: DataPaths, profile: Profile) {
	const browser = join(paths.pluginData, "browser");
	if (profile.kind === "system") {
		return {
			key: "system:default",
			folder: join(paths.browser, "profiles", "system", "default"),
			legacy: [join(browser, "chromium-profile"), join(paths.root, "browser-profile")],
		};
	}
	if (!/^[a-z0-9][a-z0-9-]*$/.test(profile.plugin) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile.profile)) throw new Error("Invalid browser profile.");
	return {
		key: `plugin:${profile.plugin}:${profile.profile}`,
		folder: join(paths.browser, "profiles", "plugins", profile.plugin, profile.profile),
		legacy: [join(browser, "profiles", profile.plugin, profile.profile)],
	};
}

export async function privateDirectory(directory: string): Promise<void> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await chmod(directory, 0o700);
}

export async function syncDirectory(directory: string): Promise<void> {
	const fd = await open(directory, constants.O_RDONLY);
	try { await fd.sync(); } finally { await fd.close(); }
}

export async function atomicBrowserJson(path: string, value: unknown, current: () => boolean = () => true): Promise<void> {
	const tmp = `${path}.tmp.${randomUUID()}`;
	try {
		const fd = await open(tmp, "wx", 0o600);
		try {
			await fd.writeFile(JSON.stringify(value));
			await fd.sync();
		} finally {
			await fd.close();
		}
		if (current()) {
			await rename(tmp, path);
			await syncDirectory(dirname(path));
		}
	} finally {
		await rm(tmp, { force: true });
	}
}

async function present(path: string): Promise<boolean> {
	return !!await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
}

async function originsInProfile(folder: string, supplied: string[]) {
	const origins = new Set<string>();
	const storage = new Set<string>();
	let uncertain = false;
	const add = (text: string, storesData = false) => {
		try {
			const url = new URL(text);
			if (url.protocol !== "http:" && url.protocol !== "https:") {
				if (storesData) uncertain = true;
				return;
			}
			origins.add(url.origin);
			if (storesData) storage.add(url.origin);
		} catch {
			uncertain = true;
		}
	};
	for (const origin of supplied) add(origin);
	const partitions = [folder, ...await readdir(folder).then((entries) => entries.filter((name) => /^Default$|^Profile \d+$/.test(name)).map((name) => join(folder, name)))];
	const cookies = new Set<string>();
	for (const partition of partitions) {
		const idb = join(partition, "IndexedDB");
		for (const name of await readdir(idb).catch(() => [])) {
			if (!name.endsWith(".indexeddb.leveldb")) continue;
			const match = /^(https?)_(.+)_(\d+)\.indexeddb\.leveldb$/.exec(name);
			if (match) add(`${match[1]}://${match[2]}${match[3] === "0" ? "" : ":" + match[3]}`, true);
			else uncertain = true;
		}
		const local = join(partition, "Local Storage", "leveldb");
		for (const name of await readdir(local).catch(() => [])) {
			if (!/\.(ldb|sst|log)$/.test(name)) continue;
			try {
				const bytes = await readFile(join(local, name));
				// Local Storage uses META:/METAACCESS: and _<origin> keys. Scan decoded table blocks as well as WALs.
				for (const block of name.endsWith(".log") ? [bytes] : levelTableBlocks(bytes)) {
					for (const match of block.toString("latin1").matchAll(/(?:META(?:ACCESS)?:|_)((?:https?):\/\/[^\x00-\x20\x7f-\xff/]+)/g)) add(match[1]!, true);
				}
			} catch {
				uncertain = true;
			}
		}
		for (const path of [join(partition, "Network", "Cookies"), join(partition, "Cookies")]) {
			if (!await present(path)) continue;
			let db: DatabaseSync | undefined;
			try {
				db = new DatabaseSync(path, { readOnly: true });
				const rows = db.prepare("SELECT host_key, name, path, is_secure FROM cookies WHERE expires_utc = 0 OR expires_utc > ?").all(BigInt(Date.now() + 11644473600000) * 1000n);
				for (const row of rows) {
					cookies.add(cookieKey({ domain: String(row.host_key), name: String(row.name), path: String(row.path) }));
					add(`${row.is_secure ? "https" : "http"}://${String(row.host_key).replace(/^\./, "")}`);
				}
			} catch {
				uncertain = true;
			} finally {
				db?.close();
			}
		}
	}
	return { origins, storage, cookies, uncertain };
}

function varint(bytes: Buffer, offset: number): [number, number] {
	let n = 0;
	for (let factor = 1; factor <= 2 ** 49 && offset < bytes.length; factor *= 128) {
		const byte = bytes[offset++]!;
		n += (byte & 127) * factor;
		if (byte < 128) return [n, offset];
	}
	throw new Error("Invalid LevelDB number.");
}

/** LevelDB table blocks use raw Snappy or plain bytes. The footer locates the index of data blocks. */
function* levelTableBlocks(table: Buffer): Iterable<Buffer> {
	const footer = table.subarray(table.length - 48);
	if (footer.length !== 48 || footer.readBigUInt64LE(40) !== 0xdb4775248b80fb57n) throw new Error("Invalid LevelDB table.");
	const block = (handle: Buffer, start: number) => {
		const [offset, pos] = varint(handle, start);
		const [size] = varint(handle, pos);
		if (offset + size + 5 > table.length) throw new Error("Invalid LevelDB block.");
		const data = table.subarray(offset, offset + size);
		switch (table[offset + size]) {
			case 0: return data;
			case 1: return unsnappy(data);
			default: throw new Error("Unsupported LevelDB compression.");
		}
	};
	const [, metaSize] = varint(footer, 0);
	const [, indexStart] = varint(footer, metaSize);
	const index = block(footer, indexStart);
	for (const { value } of levelEntries(index)) {
		for (const { key } of levelEntries(block(value, 0))) yield key;
	}
}

function* levelEntries(block: Buffer) {
	if (block.length < 4) throw new Error("Invalid LevelDB block.");
	const end = block.length - 4 * (1 + block.readUInt32LE(block.length - 4));
	let key: Buffer = Buffer.alloc(0);
	let offset = 0;
	while (offset < end) {
		const [shared, a] = varint(block, offset);
		const [suffix, b] = varint(block, a);
		const [size, c] = varint(block, b);
		if (shared > key.length || c + suffix + size > end) throw new Error("Invalid LevelDB entry.");
		key = Buffer.concat([key.subarray(0, shared), block.subarray(c, c + suffix)]);
		offset = c + suffix + size;
		yield { key, value: block.subarray(c + suffix, offset) };
	}
}

function unsnappy(bytes: Buffer): Buffer {
	const [size, start] = varint(bytes, 0);
	let offset = start;
	if (size > 64 * 1024 * 1024) throw new Error("Oversized LevelDB block.");
	const decoded = Buffer.alloc(size);
	let written = 0;
	while (offset < bytes.length) {
		const tag = bytes[offset++]!;
		const kind = tag & 3;
		let length = tag >> 2;
		if (kind === 0) {
			if (length >= 60) {
				const width = length - 59;
				length = bytes.readUIntLE(offset, width);
				offset += width;
			}
			length++;
			if (offset + length > bytes.length || written + length > size) throw new Error("Invalid Snappy literal.");
			bytes.copy(decoded, written, offset, offset + length);
			offset += length;
		} else {
			const width = [0, 1, 2, 4][kind]!;
			let distance = bytes.readUIntLE(offset, width);
			offset += width;
			if (kind === 1) {
				distance |= (tag & 0xe0) << 3;
				length = (length & 7) + 4;
			} else length++;
			if (!distance || distance > written || written + length > size) throw new Error("Invalid Snappy copy.");
			for (let i = 0; i < length; i++) decoded[written + i] = decoded[written + i - distance]!;
		}
		written += length;
	}
	if (written !== size) throw new Error("Incomplete Snappy block.");
	return decoded;
}

const cookieKey = (cookie: Pick<StorageState["cookies"][number], "domain" | "name" | "path">) => JSON.stringify([cookie.domain, cookie.name, cookie.path]);
const OFFLINE = { offline: true, serviceWorkers: "block" } as const satisfies BrowserContextOptions;
const BLANK = { status: 200, contentType: "text/html", body: "<!doctype html>" };

async function offlineSnapshot(context: BrowserContext, origins: Iterable<string>, signal: AbortSignal) {
	try {
		await context.route("**/*", (route) => route.fulfill(BLANK));
		const page = await context.newPage();
		const covered = new Set<string>();
		for (const origin of origins) {
			signal.throwIfAborted();
			const visited = await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 5000, signal }).then(() => true, () => false);
			if (visited && new URL(page.url()).origin === origin) covered.add(origin);
		}
		signal.throwIfAborted();
		return { state: await context.storageState({ indexedDB: true }), covered };
	} finally {
		await context.close();
	}
}

function matchingStorage(want: StorageState, actual: StorageState): boolean {
	const sorted = (state: StorageState) => ({
		cookies: state.cookies.map((c) => JSON.stringify(c)).sort(),
		origins: state.origins.map((o) => ({ ...o, localStorage: [...o.localStorage].sort((a, b) => a.name.localeCompare(b.name)) })).sort((a, b) => a.origin.localeCompare(b.origin)),
	});
	return isDeepStrictEqual(sorted(want), sorted(actual));
}

type Journal = { version: 1; status: "completed" | "partial" | "failed"; sources?: string[] };

export async function migrateBrowserProfile(options: {
	folder: string;
	legacy: string[];
	origins?: string[];
	executablePath: string;
	newContext(options: BrowserContextOptions): Promise<BrowserContext>;
	signal: AbortSignal;
	warn(message: string): void;
}): Promise<Journal["status"] | undefined> {
	const { folder, legacy, executablePath, signal } = options;
	const journalPath = join(folder, "migration.json");
	const target = join(folder, "storageState.json");
	const staged = join(folder, "migration-state.json");
	const journal: Journal | undefined = await readFile(journalPath, "utf8").then(JSON.parse, (error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	const finish = async (entry: Journal) => {
		if (await present(staged)) {
			await rename(staged, target);
			await syncDirectory(folder);
		}
		if (entry.status === "completed" && await present(target)) {
			for (const source of legacy.filter((path) => entry.sources?.includes(basename(path)))) {
				if (await present(source) && !await present(source + ".migrated")) {
					await rename(source, source + ".migrated");
					await syncDirectory(dirname(source));
				}
			}
		}
		return entry.status;
	};
	if (journal?.version === 1) return finish(journal);
	const sources = [];
	for (const source of legacy) if ((await lstat(source).catch(() => undefined))?.isDirectory()) sources.push(source);
	if (!sources.length || await present(target)) return undefined;

	await privateDirectory(folder);
	const work = await mkdtemp(join(folder, ".migration-"));
	let entry: Journal;
	try {
		const merged: StorageState = { cookies: [], origins: [] };
		const cookies = new Map<string, StorageState["cookies"][number]>();
		const origins = new Map<string, StorageState["origins"][number]>();
		let partial = false;
		for (const [index, source] of sources.entries()) {
			signal.throwIfAborted();
			partial ||= await present(source + ".migrated");
			const copy = join(work, String(index));
			await cp(source, copy, { recursive: true, filter: async (path) => {
				const stat = await lstat(path);
				return (stat.isFile() || stat.isDirectory()) && !basename(path).startsWith("Singleton") && basename(path) !== "DevToolsActivePort";
			} });
			const inventory = await originsInProfile(copy, options.origins ?? []);
			const context = await chromium.launchPersistentContext(copy, {
				...OFFLINE,
				executablePath,
				headless: true,
				args: ["--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND", "--disable-session-crashed-bubble"],
				timeout: 15_000,
			});
			const { state, covered } = await offlineSnapshot(context, inventory.origins, signal);
			const exported = new Set(state.cookies.map(cookieKey));
			const stored = new Set(state.origins.map((origin) => origin.origin));
			partial ||= inventory.uncertain || covered.size !== inventory.origins.size || [...inventory.storage].some((origin) => !stored.has(origin))
				|| [...inventory.cookies].some((key) => !exported.has(key));
			for (const cookie of state.cookies) {
				const key = JSON.stringify([cookieKey(cookie), "partitionKey" in cookie ? cookie.partitionKey : undefined]);
				const other = cookies.get(key);
				if (other) partial ||= !isDeepStrictEqual(other, cookie);
				else cookies.set(key, cookie);
			}
			for (const origin of state.origins) {
				const other = origins.get(origin.origin);
				if (other) partial ||= !isDeepStrictEqual(other, origin);
				else origins.set(origin.origin, origin);
			}
		}
		merged.cookies = [...cookies.values()];
		merged.origins = [...origins.values()];
		const restored = await offlineSnapshot(await options.newContext({ ...OFFLINE, storageState: merged }), origins.keys(), signal);
		if (restored.covered.size !== origins.size || !matchingStorage(merged, restored.state)) throw new Error("Could not verify restored browser storage.");
		signal.throwIfAborted();
		await atomicBrowserJson(staged, merged);
		entry = { version: 1, status: partial ? "partial" : "completed", sources: sources.map((source) => basename(source)) };
	} catch {
		await rm(staged, { force: true });
		signal.throwIfAborted();
		entry = { version: 1, status: "failed" };
	} finally {
		await rm(work, { recursive: true, force: true });
	}
	await atomicBrowserJson(journalPath, entry);
	if (entry.status !== "completed") options.warn(`Legacy browser profile migration was ${entry.status}. The original profile is still available.`);
	return finish(entry);
}
