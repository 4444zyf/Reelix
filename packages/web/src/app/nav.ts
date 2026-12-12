import { Activity, Download, Inbox, Library, MessageSquare, MonitorPlay, Rss, Settings, TrendingUp } from "lucide-react";
import type { ElementType } from "react";

export type NavKey = "chat" | "inbox" | "library" | "following" | "trends" | "downloads" | "activity" | "browser" | "settings";
/** `key` names the label in locales/<lang>/nav.json (items.<key>). */
export type NavItem = { key: NavKey; href: string; icon: ElementType; badge?: "inbox" };

export const NAV: NavItem[] = [
	{ key: "chat", href: "/chat", icon: MessageSquare },
	{ key: "inbox", href: "/inbox", icon: Inbox, badge: "inbox" },
	{ key: "library", href: "/library", icon: Library },
	{ key: "following", href: "/following", icon: Rss },
	{ key: "trends", href: "/trends", icon: TrendingUp },
	{ key: "downloads", href: "/downloads", icon: Download },
	{ key: "activity", href: "/activity", icon: Activity },
	{ key: "browser", href: "/browser", icon: MonitorPlay },
	{ key: "settings", href: "/settings", icon: Settings },
];

/** As the router matches: letter case does not matter ("/DOWNLOADS" is Downloads). */
const under = (pathname: string, href: string) => {
	const p = pathname.toLowerCase();
	const h = href.toLowerCase();
	return p === h || p.startsWith(`${h}/`);
};

/**
 * The navigation entry the page belongs to: its own item, or a plugin's screen in the nav. `/search` belongs to
 * Trends; the weekly programme to the Library, which leads to it; a plugin page with no screen in the nav belongs to
 * Settings, where plugins are managed.
 */
export function currentHref(pathname: string, pluginHrefs: string[]): string | undefined {
	const own = [...NAV.map((n) => n.href), ...pluginHrefs].find((h) => under(pathname, h));
	if (own) return own;
	if (under(pathname, "/search")) return "/trends";
	if (under(pathname, "/programme")) return "/library";
	if (under(pathname, "/plugins")) return "/settings";
	return undefined;
}
