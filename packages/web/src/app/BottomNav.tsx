import { Activity, Download, Inbox, LayoutPanelLeft, Library, LogOut, MessageSquare, MonitorPlay, MoreHorizontal, Rss, Settings, TrendingUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { cn } from "../lib/utils";
import { CountBadge, usePluginScreens, useSignOut, useStatus } from "./Sidebar";

const MAIN = [
	{ key: "chat" as const, href: "/chat", icon: MessageSquare },
	{ key: "inbox" as const, href: "/inbox", icon: Inbox, badge: true },
	{ key: "library" as const, href: "/library", icon: Library },
	{ key: "downloads" as const, href: "/downloads", icon: Download },
];

const MORE = [
	{ key: "following" as const, href: "/following", icon: Rss },
	{ key: "trends" as const, href: "/trends", icon: TrendingUp },
	{ key: "activity" as const, href: "/activity", icon: Activity },
	{ key: "browser" as const, href: "/browser", icon: MonitorPlay },
	{ key: "settings" as const, href: "/settings", icon: Settings },
];

/**
 * Phone navigation: leads with Chat and Inbox (design §7.1). `current`: the href of the nav entry the page belongs to.
 * The foot of the shell's column, not fixed over the page, and hidden while the keyboard is open (#28).
 */
export function BottomNav({ current }: { current?: string }) {
	const { t } = useTranslation("nav");
	const { data: status } = useStatus();
	const screens = usePluginScreens();
	const signOut = useSignOut();
	const moreActive = [...MORE, ...screens].some((m) => m.href === current);
	const cls = (active: boolean) => cn("relative flex flex-1 flex-col items-center justify-center gap-1 rounded-md px-2 py-2 text-xs font-medium transition-colors", active ? "text-primary" : "text-muted-foreground");
	const item = (active: boolean) => cn("cursor-pointer", active && "bg-accent font-semibold text-accent-foreground");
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
					<DropdownMenuTrigger className={cls(moreActive)}>
						<MoreHorizontal className="h-5 w-5" />
						<span>{t("more")}</span>
					</DropdownMenuTrigger>
					<DropdownMenuContent side="top" align="end" className="w-44">
						{MORE.map((m) => (
							<DropdownMenuItem key={m.href} asChild>
								<Link to={m.href} aria-current={current === m.href ? "page" : undefined} className={item(current === m.href)}>
									<m.icon className="mr-2 h-4 w-4" />
									{t(`items.${m.key}`)}
								</Link>
							</DropdownMenuItem>
						))}
						{screens.length > 0 && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuLabel className="text-xs text-muted-foreground">{t("plugins")}</DropdownMenuLabel>
								{screens.map((s) => (
									<DropdownMenuItem key={s.href} asChild>
										<Link to={s.href} aria-current={current === s.href ? "page" : undefined} className={item(current === s.href)}>
											<LayoutPanelLeft className="mr-2 h-4 w-4" />
											{s.title}
										</Link>
									</DropdownMenuItem>
								))}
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
