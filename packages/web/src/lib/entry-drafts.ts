/**
 * Secrets typed into a list's entries before Save (docs/plugins.md §12.2). Each entry of a list with a secret per
 * entry has an id for the life of the form: ids below the saved length are the saved entries, and a new entry gets an
 * id never used before in this form, so a secret typed for a removed entry can never reappear on another.
 */
export type EntryDrafts = {
	/** By the name the plugin asks for; per-entry ones by `<list>#<uid>.<name>` until saved. */
	secrets: Record<string, string | null | undefined>;
	/** Per list: the id of each entry, in order. */
	uids: Record<string, number[]>;
	/** The id the next new entry gets. */
	next: number;
};

export const draftKey = (list: string, uid: number, name: string) => `${list}#${uid}.${name}`;

/** Fresh ids for the saved lists, given each list's saved length. */
export function freshDrafts(lengths: Record<string, number>): EntryDrafts {
	return {
		secrets: {},
		uids: Object.fromEntries(Object.entries(lengths).map(([k, n]) => [k, Array.from({ length: n }, (_, i) => i)])),
		next: Math.max(0, ...Object.values(lengths)),
	};
}

/** The origin an address names, so `https://a.org/x` and `https://a.org` are the same site. */
function originOf(address: unknown): string | undefined {
	if (typeof address !== "string") return undefined;
	try {
		const url = new URL(address.trim());
		if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
	} catch {}
}

function withoutEntry(secrets: EntryDrafts["secrets"], list: string, uid: number) {
	const prefix = `${list}#${uid}.`;
	return Object.fromEntries(Object.entries(secrets).filter(([k]) => !k.startsWith(prefix)));
}

export function addEntry<T extends EntryDrafts>(d: T, list: string): T {
	return { ...d, uids: { ...d.uids, [list]: [...(d.uids[list] ?? []), d.next] }, next: d.next + 1 };
}

/** The entry at `index` goes, and with it what was typed for it. */
export function removeEntry<T extends EntryDrafts>(d: T, list: string, index: number): T {
	const uids = d.uids[list] ?? [];
	const uid = uids[index];
	return { ...d, uids: { ...d.uids, [list]: uids.filter((_, i) => i !== index) }, secrets: uid === undefined ? d.secrets : withoutEntry(d.secrets, list, uid) };
}

/**
 * The one list whose saved login the server drops when an entry's address moves to another origin: the trackers of
 * the `sites` plugin (`moveListSecrets` in packages/server/src/plugins/manager.ts). Every other list keeps its saved
 * secrets, so a Jackett server keeps its key when its address changes.
 */
const ORIGIN_BOUND = { plugin: "sites", list: "sites" };

/**
 * Whether a saved entry's login is dropped on Save because its address now names another origin than when the form
 * was loaded (or no origin at all): the form then shows it as unset. Only for the list the server applies this to.
 */
export function leftSavedOrigin(plugin: string, list: string, saved: unknown, uid: number, address: unknown): boolean {
	if (plugin !== ORIGIN_BOUND.plugin || list !== ORIGIN_BOUND.list) return false;
	const entry = Array.isArray(saved) ? (saved[uid] as Record<string, unknown> | undefined) : undefined;
	if (!entry) return false;
	const origin = originOf(entry.url);
	return !origin || origin !== originOf(address);
}

/**
 * A tracker login typed for one site is not sent to another: when a tracker entry's address moves to another origin, its
 * typed secrets go. Other lists keep them, as the server keeps their saved ones (ORIGIN_BOUND).
 */
export function entryChanged<T extends EntryDrafts>(d: T, plugin: string, list: string, uid: number, field: string, before: unknown, after: unknown): T {
	if (plugin !== ORIGIN_BOUND.plugin || list !== ORIGIN_BOUND.list || field !== "url" || originOf(before) === originOf(after)) return d;
	return { ...d, secrets: withoutEntry(d.secrets, list, uid) };
}
