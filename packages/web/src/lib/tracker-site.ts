/**
 * A tracker site as Reelix's own form on the Tracker accounts page reads and saves it (docs/plugin-pages.md §2.7):
 * its entry in the `sites` plugin's settings, its row of `sites.status`, the address it may have, what a save sends,
 * and how far the first visit of a new site has come.
 */

/** One entry of the `sites` plugin's list `sites`. */
export type SiteEntry = { url?: string; engine: string; visit: boolean; checkin: boolean; search: boolean; inactive_days: number };

/** The list as the plugin's settings hold it. */
export const savedSites = (values: Record<string, unknown>): SiteEntry[] => (Array.isArray(values.sites) ? (values.sites as SiteEntry[]) : []);

/** One site of `sites.status`, as far as the form, the header and the banner read it. `n`: its place in the settings' list. */
export type SiteRow = {
	id: string;
	n: number;
	site: string;
	url: string;
	engine?: string;
	visit: boolean;
	checkin: boolean;
	search: boolean;
	visiting: boolean;
	queued: boolean;
	question: boolean;
	lastVisit?: string;
	problem?: { code: string; text: string };
};

/** The secrets of a site's entry, by the names the plugin declares. */
export const LOGIN = ["username", "password", "totp"] as const;
export type LoginName = (typeof LOGIN)[number];
/** What the form holds of a login: nothing, unchanged; a string, the new value; null, removed on Save. */
export type LoginDraft = Partial<Record<LoginName, string | null>>;

/**
 * The site an address names, or why it cannot be saved: `invalid`, not an address; `extra`, an address that carries
 * a path, a query or a login. An address typed without its scheme is read as https, and a lone `/` at the end is no
 * path. The plugin's own `sites.add` refuses the same extras.
 */
export function siteAddress(text: string): { origin: string } | { problem: "invalid" | "extra" } {
	const typed = text.trim();
	const whole = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed);
	let url: URL;
	try {
		url = new URL(whole ? typed : `https://${typed}`);
	} catch {
		return { problem: "invalid" };
	}
	// Without its scheme only a name with a dot is taken for an address: "hdsky" is a word, "hdsky.me" a site.
	if (!typed || (url.protocol !== "https:" && url.protocol !== "http:") || (!whole && !url.hostname.includes("."))) return { problem: "invalid" };
	if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return { problem: "extra" };
	return { origin: url.origin };
}

/** The origin a saved entry's address names; none when a hand edit left something else there. */
export function savedOrigin(entry: SiteEntry | undefined): string | undefined {
	const read = typeof entry?.url === "string" ? siteAddress(entry.url) : undefined;
	return read && "origin" in read ? read.origin : undefined;
}

/**
 * Whether a saved site's login goes on Save because its address now names another site than when the form opened
 * (the server drops it: `moveListSecrets` in packages/server/src/plugins/manager.ts). The form then shows the login
 * as unset, and forgets what was typed for the old address.
 */
export function leftSavedOrigin(saved: SiteEntry | undefined, address: string): boolean {
	if (!saved) return false;
	const now = siteAddress(address);
	const before = savedOrigin(saved);
	return !before || !("origin" in now) || now.origin !== before;
}

/**
 * What Save sends for the list after an add (`n` null) or an edit of the entry at `n`: every entry, where each was
 * before (a new one: null), and the login typed, under the index its entry has now.
 */
export function siteSave(saved: SiteEntry[], n: number | null, entry: SiteEntry, login: LoginDraft): { sites: SiteEntry[]; origins: (number | null)[]; secrets: Record<string, string | null> } {
	const index = n ?? saved.length;
	const secrets: Record<string, string | null> = {};
	for (const name of LOGIN) {
		const value = login[name];
		if (value === null || (typeof value === "string" && value !== "")) secrets[`sites.${index}.${name}`] = value;
	}
	return { sites: n === null ? [...saved, entry] : saved.map((old, i) => (i === n ? entry : old)), origins: [...saved.map((_, i) => i), ...(n === null ? [null] : [])], secrets };
}

/**
 * What Save sends to take the entry at `n` out of the list, for a row that repeats another one's address: the
 * plugin's own `sites.remove` cannot tell two such rows apart, and what belongs to the address (its figures, its
 * browser profile) stays with the row that is kept.
 */
export function siteDrop(saved: SiteEntry[], n: number): { sites: SiteEntry[]; origins: number[] } {
	const origins = saved.map((_, i) => i).filter((i) => i !== n);
	return { sites: origins.map((i) => saved[i]!), origins };
}

/**
 * How far a new site's first visit has come, for the banner above its page: it has no login to visit with; it waits
 * for the owner's Visit now; it is being visited; the site asked the owner something; the visit failed; it worked.
 * A check-in that failed is no failed visit: the account was signed in and read.
 */
export type FirstVisit = "no_login" | "ready" | "visiting" | "question" | "refused" | "done";
export function firstVisit(row: Pick<SiteRow, "visiting" | "queued" | "question" | "lastVisit" | "problem">): FirstVisit {
	if (row.question) return "question";
	if (row.visiting || row.queued) return "visiting";
	if (row.problem?.code === "no_login") return "no_login";
	if (!row.lastVisit) return "ready";
	return row.problem && row.problem.code !== "checkin" ? "refused" : "done";
}
