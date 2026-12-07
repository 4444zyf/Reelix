import { getPath, type Config, type Secrets } from "./config.ts";

const ENTRY = /^plugins\.sites\.sites\.\d+\./;
const CREDENTIAL = /^plugins\.sites\.sites\.\d+\.(username|password|totp)$/;
const BINDING = "tracker_origins.";
const PROMPT = /^plugins\.sites\.sites@([^/]+)\.(username|password|totp)$/;

export function trackerOriginOf(address: unknown): string | undefined {
	if (typeof address !== "string") return undefined;
	try {
		const url = new URL(address.trim());
		if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
	} catch {}
}

function entries(settings: unknown): unknown[] {
	const rows = getPath(settings, "sites");
	return Array.isArray(rows) ? rows : [];
}

function counts(settings: unknown): Map<string, number> {
	const result = new Map<string, number>();
	for (const row of entries(settings)) {
		const origin = trackerOriginOf(getPath(row, "url"));
		if (origin) result.set(origin, (result.get(origin) ?? 0) + 1);
	}
	return result;
}

/** Existing duplicates can be repaired in Settings. Saving must never increase their count. */
export function newTrackerDuplicate(before: unknown, after: unknown): boolean {
	const previous = counts(before);
	return [...counts(after)].some(([origin, count]) => count > Math.max(1, previous.get(origin) ?? 0));
}

export function trackerAddress(config: Config, key: string): unknown {
	const entry = ENTRY.exec(key)?.[0];
	return entry && getPath(config, entry + "url");
}

function trackerOrigin(config: Config, key: string): string | undefined {
	return trackerOriginOf(trackerAddress(config, key));
}

export function displacedTrackerSecrets(before: Config, after: Config, secrets: Secrets): string[] {
	return Object.keys(secrets).filter((key) => CREDENTIAL.test(key) && trackerOrigin(before, key) !== trackerOrigin(after, key));
}

export function boundTrackerSecrets(config: Config, secrets: Secrets): Secrets {
	const stored = { ...secrets };
	for (const key of Object.keys(secrets).filter((key) => CREDENTIAL.test(key))) {
		const origin = trackerOrigin(config, key);
		if (origin) stored[BINDING + key] = origin;
	}
	return stored;
}

export function verifiedTrackerSecrets(config: Config, stored: Secrets): { secrets: Secrets; dropped: boolean; migrated: boolean } {
	let dropped = false;
	let migrated = false;
	const secrets: Secrets = {};
	for (const [key, value] of Object.entries(stored)) {
		if (key.startsWith(BINDING)) continue;
		if (CREDENTIAL.test(key)) {
			const origin = trackerOrigin(config, key);
			const bound = stored[BINDING + key];
			if (bound !== undefined && origin !== bound) {
				dropped = true;
				continue;
			}
			if (bound === undefined && origin) migrated = true;
		}
		secrets[key] = value;
	}
	return { secrets, dropped, migrated };
}

/** Chat accepts tracker credentials only against a unique origin, even if their storage index moves. */
export function resolvePromptSecret(config: Config, key: string): string | undefined {
	if (ENTRY.test(key) || key.startsWith(BINDING)) return undefined;
	const match = PROMPT.exec(key);
	if (!match) return key;
	const matches = entries(config.plugins.sites).flatMap((entry, index) => {
		const origin = trackerOriginOf(getPath(entry, "url"));
		return origin && encodeURIComponent(origin) === match[1] ? [index] : [];
	});
	return matches.length === 1 ? `plugins.sites.sites.${matches[0]}.${match[2]}` : undefined;
}
