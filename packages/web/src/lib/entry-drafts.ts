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
