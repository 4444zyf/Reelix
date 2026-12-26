import { Activity, Compass, Download, Inbox, Library, LogOut, MessageSquare, MonitorPlay, MoreHorizontal, Rss, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { cn } from "../lib/utils";
import { CountBadge, usePluginScreens, useSignOut, useStatus } from "./Sidebar";

const MAIN = [
	{ key: "chat" as const, href: "/chat", icon: MessageSquare },
	{ key: "inbox" as const, href: "/inbox", icon: Inbox, badge: true },
	{ key: "library" as const, href: "/library", icon: Library },
	{ key: "discover" as const, href: "/discover", icon: Compass },
];

const FOLLOWING = { key: "following" as const, href: "/following", icon: Rss };
const DOWNLOADS = { key: "downloads" as const, href: "/downloads", icon: Download };
const SYSTEM = [
	{ key: "activity" as const, href: "/activity", icon: Activity },
	{ key: "browser" as const, href: "/browser", icon: MonitorPlay },
	{ key: "settings" as const, href: "/settings", icon: Settings },
];

/**
 * Phone navigation: Chat · Inbox · Library · Discover · More (docs/ui-redesign-opus.md §3.2). `current`: the href of the
 * nav entry the page belongs to. The foot of the shell's column, not fixed over the page, and hidden while the
 * keyboard is open (#28). More carries one dot from what /api/status already says (no extra polling): solid for
 * something that needs the owner, a hollow ring for transfers in flight; its accessible name says which.
 */
export function BottomNav({ current }: { current?: string }) {
	const { t } = useTranslation("nav");
	const { data: status } = useStatus();
	const screens = usePluginScreens();
	const signOut = useSignOut();
	const main = screens.filter((s) => s.main);
	const others = screens.filter((s) => !s.main);
	const moreActive = [FOLLOWING, DOWNLOADS, ...SYSTEM, ...screens].some((m) => m.href === current);
	const downloads = status?.downloads ?? { active: 0, attention: 0 };
	const pluginAlerts = screens.filter((s) => (s.badge ?? 0) > 0);
	const attention = pluginAlerts.length > 0 || downloads.attention > 0;
	const activeOnly = !attention && downloads.active > 0;
	const label = [
		t("moreLabel.base"),
		...pluginAlerts.map((s) => t("moreLabel.plugin", { name: s.title, count: s.badge ?? 0 })),
		...(downloads.attention > 0 ? [t("moreLabel.attention", { count: downloads.attention })] : []),
		...(downloads.active > 0 ? [t("moreLabel.active", { count: downloads.active })] : []),
	].join(". ");
	const cls = (active: boolean) => cn("relative flex flex-1 flex-col items-center justify-center gap-1 rounded-md px-2 py-2 text-xs font-medium transition-colors", active ? "text-primary" : "text-muted-foreground");
	const item = (active: boolean) => cn("cursor-pointer", active && "bg-accent font-semibold text-accent-foreground");
	const screenItem = (s: (typeof screens)[number]) => (
		<DropdownMenuItem key={s.href} asChild>
			<Link to={s.href} aria-current={current === s.href ? "page" : undefined} className={item(current === s.href)}>
				<s.icon className="mr-2 h-4 w-4" />
				<span className="flex-1 truncate">{s.title}</span>
				<CountBadge n={s.badge} className="ml-2" />
			</Link>
		</DropdownMenuItem>
	);
	const navItem = (m: { key: "following" | "downloads" | "activity" | "browser" | "settings"; href: string; icon: typeof Rss }, readout?: ReactNode) => (
		<DropdownMenuItem key={m.href} asChild>
			<Link to={m.href} aria-current={current === m.href ? "page" : undefined} className={item(current === m.href)}>
				<m.icon className="mr-2 h-4 w-4" />
				<span className="flex-1 truncate">{t(`items.${m.key}`)}</span>
				{readout}
			</Link>
		</DropdownMenuItem>
	);
	const downloadsReadout =
		downloads.attention > 0 || downloads.active > 0 ? (
			<span className="ml-2 whitespace-nowrap text-xs tabular-nums">
				{downloads.attention > 0 && <span className="font-semibold text-primary">{t("moreDownloads.attention", { count: downloads.attention })}</span>}
				{downloads.attention > 0 && downloads.active > 0 && <span className="text-muted-foreground"> · </span>}
				{downloads.active > 0 && <span className="text-muted-foreground">{t("moreDownloads.active", { count: downloads.active })}</span>}
			</span>
		) : undefined;
	return (
		<div data-bottom-nav className="pb-safe z-40 shrink-0 border-t bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 md:hidden">
			<nav className="flex h-16 items-center justify-around px-1" aria-label={t("mainNav")}>
				{MAIN.map((m) => (
					<Link key={m.href} to={m.href} aria-current={current === m.href ? "page" : undefined} className={cls(current === m.href)}>
						<m.icon className="h-5 w-5" />
						<span>{t(`items.${m.key}`)}</span>
						{m.badge && <CountBadge n={status?.inbox} className="absolute right-[18%] top-0.5 min-w-[1.125rem] px-1 text-[11px] leading-[1.125rem]" />}
					</Link>
				))}
				<DropdownMenu>
					<DropdownMenuTrigger className={cls(moreActive)} aria-label={label} aria-current={moreActive ? "page" : undefined}>
						<MoreHorizontal className="h-5 w-5" />
						<span>{t("more")}</span>
						{attention && <span aria-hidden className="absolute right-[30%] top-1.5 size-2 rounded-full bg-primary ring-2 ring-background" />}
						{activeOnly && <span aria-hidden className="absolute right-[30%] top-1.5 size-2 rounded-full border-[1.5px] border-info ring-2 ring-background motion-safe:animate-[reelix-breathe_2.4s_ease-in-out_infinite]" />}
					</DropdownMenuTrigger>
					<DropdownMenuContent side="top" align="end" className="w-60">
						{navItem(FOLLOWING)}
						{navItem(DOWNLOADS, downloadsReadout)}
						{/* Native screens of built-in plugins follow Downloads, as in the sidebar (docs/plugin-pages.md §1.5). */}
						{main.map(screenItem)}
						{SYSTEM.map((m) => navItem(m))}
						{others.length > 0 && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuLabel className="text-xs text-muted-foreground">{t("plugins")}</DropdownMenuLabel>
								{others.map(screenItem)}
							</>
						)}
						<DropdownMenuSeparator />
						<DropdownMenuItem onClick={() => void signOut()} className="cursor-pointer">
							<LogOut className="mr-2 h-4 w-4" />
							{t("signOut")}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</nav>
		</div>
	);
}
