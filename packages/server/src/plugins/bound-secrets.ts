import { type Reelix, kvDelete, kvGet, kvSet } from "@reelix/core";

/*
 * Secrets bound to an address (`origin` in `uses.secrets`, docs/plugins.md §12.2). The origin a secret was saved for
 * is remembered next to it and checked at every read, so the address changing by any way (the Settings form, an
 * edited config.yaml, a restart) never carries the secret to another origin.
 */
const binding = (key: string) => `secret-origin:${key}`;

/** The origin of an address (`https://example.org`), or nothing when it is not an http(s) address. */
export const originOf = (url: unknown): string | undefined => {
	try {
		const u = new URL(String(url));
		return u.protocol === "https:" || u.protocol === "http:" ? u.origin : undefined;
	} catch {
		return undefined;
	}
};

/**
 * After a save: the secret is bound to the address now saved when it was typed in that save, or when it has no
 * origin yet. A binding is never moved to another origin otherwise: a key whose removal failed stays bound to the
 * origin it was typed for, and is refused everywhere else until it is removed.
 */
export function bindSecret(app: Reelix, key: string, address: unknown, typed: boolean): void {
	const origin = originOf(address);
	if (!app.secrets[key] || (typed && !origin)) kvDelete(app.db, binding(key));
	else if (origin && (typed || kvGet(app.db, binding(key)) === undefined)) kvSet(app.db, binding(key), origin);
}

/**
 * Read a bound secret for `address`: given only when that is the origin it was saved for. Saved before any address
 * (or before origins were remembered), it is bound to this first one. Bound to another origin, it is removed and
 * must be typed again (the binding goes only after the removal is written); `plugin` is the reader, which does not start again for it.
 */
export function boundSecret(app: Reelix, key: string, address: unknown, plugin: string): string | undefined {
	const value = app.secrets[key];
	const origin = originOf(address);
	const bound = kvGet(app.db, binding(key));
	if (!value) {
		if (bound !== undefined) kvDelete(app.db, binding(key));
		return undefined;
	}
	if (bound === origin) return value;
	if (bound === undefined) {
		if (origin) kvSet(app.db, binding(key), origin);
		return value;
	}
	try {
		app.setSecret(key, undefined, plugin);
	} catch {
		// Settings that cannot be written now: the secret stays, and so does its binding, so every read at another
		// origin is refused again until the removal succeeds. Without the binding the next read would bind it here.
		return undefined;
	}
	kvDelete(app.db, binding(key));
	return undefined;
}
