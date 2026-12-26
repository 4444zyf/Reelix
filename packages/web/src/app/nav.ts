import { Activity, Compass, Download, Inbox, Library, MessageSquare, MonitorPlay, Rss, Settings } from "lucide-react";
import type { ElementType } from "react";

export type NavGroupKey = "workspace" | "media" | "system";
export type NavKey = "chat" | "inbox" | "library" | "following" | "discover" | "downloads" | "activity" | "browser" | "settings";
/** `key` names the label in locales/<lang>/nav.json (items.<key>). */
export type NavItem = { key: NavKey; href: string; icon: ElementType; badge?: "inbox" };

const item = (key: NavKey, href: string, icon: ElementType, badge?: "inbox"): NavItem => ({ key, href, icon, ...(badge ? { badge } : {}) });

/**
 * Three labelled groups (docs/ui-redesign-opus.md §3.1). Collections lives inside the Library; the main screens of
 * built-in plugins are spliced in after Downloads by the sidebar.
 */
export const NAV_GROUPS: { key: NavGroupKey; items: NavItem[] }[] = [
	{ key: "workspace", items: [item("chat", "/chat", MessageSquare), item("inbox", "/inbox", Inbox, "inbox")] },
	{ key: "media", items: [item("library", "/library", Library), item("following", "/following", Rss), item("discover", "/discover", Compass)] },
	{ key: "system", items: [item("downloads", "/downloads", Download), item("activity", "/activity", Activity), item("browser", "/browser", MonitorPlay), item("settings", "/settings", Settings)] },
];

/** The flat list, for document titles and `currentHref()`. */
export const NAV: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

/** As the router matches: letter case does not matter ("/DOWNLOADS" is Downloads). */
const under = (pathname: string, href: string) => {
	const p = pathname.toLowerCase();
	const h = href.toLowerCase();
	return p === h || p.startsWith(`${h}/`);
};

/**
 * The navigation entry the page belongs to: its own item, or a plugin's screen in the nav. The old `/trends` and
 * `/search` belong to Discover; the retired `/programme` to the Library, where it redirects; a plugin page with no
 * screen in the nav belongs to Settings, where plugins are managed.
 */
export function currentHref(pathname: string, pluginHrefs: string[]): string | undefined {
	const own = [...NAV.map((n) => n.href), ...pluginHrefs].find((h) => under(pathname, h));
	if (own) return own;
	if (under(pathname, "/trends") || under(pathname, "/search")) return "/discover";
	if (under(pathname, "/programme")) return "/library";
	if (under(pathname, "/plugins")) return "/settings";
	return undefined;
}
