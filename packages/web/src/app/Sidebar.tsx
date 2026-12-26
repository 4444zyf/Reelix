import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Languages, LogOut, Menu, Palette, Settings, User } from "lucide-react";
import { useEffect, useRef, type ElementType } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { ThreadList } from "../components/chat/ThreadList";
import { Button } from "../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { endpoints } from "../lib/api";
import { LanguagePickerItems } from "../components/common/LanguageMenu";
import { localized, useTheme } from "../lib/theme";
import { cn } from "../lib/utils";
import { screenIcon } from "../lib/screen-icons";
import { NAV_GROUPS } from "./nav";

export function useStatus() {
	return useQuery({ queryKey: ["status"], queryFn: endpoints.status, refetchInterval: 60_000 });
}

/** Plugins' screens, while their plugin runs (docs/plugins.md §16, phase 8); `main`: listed with Reelix's own (docs/plugin-pages.md §1.5). */
export function usePluginScreens() {
	const { data } = useQuery({ queryKey: ["plugins"], queryFn: endpoints.plugins, staleTime: 30_000 });
	return (data ?? []).flatMap((p) => (p.state === "active" && p.screen ? [{ id: p.id, title: p.screen.title, icon: screenIcon(p.screen.icon), badge: p.screen.badge, main: p.screen.place === "main", href: `/plugins/${encodeURIComponent(p.id)}` }] : []));
}

export function CountBadge({ n, className }: { n?: number; className?: string }) {
	if (!n) return null;
	return <span className={cn("inline-flex min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-semibold leading-5 text-primary-foreground", className)}>{n > 99 ? "99+" : n}</span>;
}

/** Signs out from the sidebar's owner menu and the phone's More menu. */
export function useSignOut() {
	const qc = useQueryClient();
	return async () => {
		await endpoints.logout().catch(() => undefined);
		qc.clear();
		window.location.href = "/";
	};
}

/** One entry of the sidebar's lists: Reelix's own screens and plugins' screens look the same. */
function NavRow({ href, icon: Icon, label, count, active, collapsed }: { href: string; icon: ElementType; label: string; count?: number; active: boolean; collapsed: boolean }) {
	return (
		<Link
			to={href}
			aria-current={active ? "page" : undefined}
			className={cn(
				"nav-row relative flex h-9 shrink-0 items-center gap-3 rounded-lg px-3 text-sm font-medium transition-colors",
				active ? "bg-nav-active font-semibold text-nav-active-foreground" : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
				collapsed && "justify-center px-2",
			)}
			title={collapsed ? label : undefined}
		>
			<Icon className="h-4 w-4" />
			{!collapsed && <span className="flex-1 truncate">{label}</span>}
			{/* On the active row Marquee's badge inverts (the row is the badge's amber); Paper's keeps its fill (global.css, .nav-count-active). */}
			{!collapsed && <CountBadge n={count} className={cn(active && "nav-count-active")} />}
			{collapsed && count ? <span className={cn("absolute right-1.5 top-1.5 h-2 w-2 rounded-full", active ? "bg-nav-active-foreground" : "bg-primary")} /> : null}
		</Link>
	);
}

/** `current`: the href of the nav entry the page belongs to (nav.ts, currentHref). */
export function Sidebar({ collapsed, onToggle, current }: { collapsed: boolean; onToggle: () => void; current?: string }) {
	const navigate = useNavigate();
	const { data: status } = useStatus();
	const screens = usePluginScreens();
	const main = screens.filter((s) => s.main);
	const others = screens.filter((s) => !s.main);
	const theme = useTheme();
	const { t } = useTranslation(["nav", "appearance"]);
	const logout = useSignOut();
	const navRef = useRef<HTMLElement>(null);
	// The active row stays in view when the nav scrolls on a short window.
	useEffect(() => {
		navRef.current?.querySelector<HTMLElement>("[aria-current=page]")?.scrollIntoView({ block: "nearest" });
	}, [current]);
	return (
		<div className={cn("panel relative flex h-full flex-col border-0 border-r transition-all duration-300", collapsed ? "w-16" : "w-64")}>
			<div className="flex h-16 shrink-0 items-center justify-between px-4">
				{!collapsed && <span className="display text-2xl leading-none">
						Reelix<span className="text-primary">.</span>
					</span>}
				<Button variant="ghost" size="icon" onClick={onToggle} className={cn("ml-auto", collapsed && "mx-auto")} aria-label={collapsed ? t("expandSidebar") : t("collapseSidebar")}>
					{collapsed ? <Menu className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
				</Button>
			</div>

			{/* Scrolls on a short window, so plugins' screens never push the conversations off (docs/ui-redesign-opus.md §3.1). */}
			<nav ref={navRef} className="min-h-24 shrink overflow-y-auto overscroll-contain px-2 py-2 [scrollbar-width:thin]" aria-label={t("mainNav")}>
				{NAV_GROUPS.map((g, gi) => (
					<div key={g.key} role="group" aria-labelledby={`nav-g-${g.key}`} className={cn("grid gap-0.5", gi > 0 && (collapsed ? "" : "mt-3"))}>
						{collapsed && gi > 0 && <div aria-hidden className="mx-3 my-2 h-px bg-line" />}
						<p id={`nav-g-${g.key}`} className={cn(collapsed ? "sr-only" : "px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80")}>
							{t(`groups.${g.key}`)}
						</p>
						{g.items.flatMap((item) => {
							const own = <NavRow key={item.href} href={item.href} icon={item.icon} label={t(`items.${item.key}`)} count={item.badge === "inbox" ? status?.inbox : undefined} active={current === item.href} collapsed={collapsed} />;
							// Native screens of built-in plugins come after Downloads (docs/plugin-pages.md §1.5).
							return item.key === "downloads" ? [own, ...main.map((s) => <NavRow key={s.href} href={s.href} icon={s.icon} label={s.title} count={s.badge} active={current === s.href} collapsed={collapsed} />)] : [own];
						})}
					</div>
				))}
				{others.length > 0 && (
					<div role="group" aria-labelledby="nav-g-plugins" className={cn("grid gap-0.5", !collapsed && "mt-3")}>
						{collapsed && <div aria-hidden className="mx-3 my-2 h-px bg-line" />}
						<p id="nav-g-plugins" className={cn(collapsed ? "sr-only" : "px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80")}>
							{t("plugins")}
						</p>
						{others.map((s) => (
							<NavRow key={s.href} href={s.href} icon={s.icon} label={s.title} count={s.badge} active={current === s.href} collapsed={collapsed} />
						))}
					</div>
				)}
			</nav>

			{!collapsed ? (
				<div className="mt-1 flex min-h-0 flex-[1_1_7.5rem] flex-col overflow-hidden border-t border-border pt-3">
					<p className="px-4 pb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t("conversations")}</p>
					<ThreadList className="min-h-0 flex-1" onOpen={(id) => navigate(id ? `/chat/${encodeURIComponent(id)}` : "/chat")} />
				</div>
			) : (
				<div className="flex-1" />
			)}

			<div className="shrink-0 border-t border-border p-2">
				{status?.spend.reached && !collapsed && <p className="mb-2 rounded-md bg-warning/15 px-2 py-1 text-[11px] text-warning">{t("spendCap")}</p>}
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button variant="ghost" className={cn("w-full justify-start gap-3 text-muted-foreground hover:bg-accent hover:text-foreground", collapsed && "justify-center px-2")}>
							<span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/20 text-primary">
								<User className="h-4 w-4" />
							</span>
							{!collapsed && <span>{t("owner")}</span>}
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent side="top" align={collapsed ? "center" : "start"} className="w-48">
						<DropdownMenuLabel>Reelix {status?.version ?? ""}</DropdownMenuLabel>
						<DropdownMenuSeparator />
						<DropdownMenuItem asChild>
							<Link to="/settings" className="cursor-pointer">
								<Settings className="mr-2 h-4 w-4" />
								{t("items.settings")}
							</Link>
						</DropdownMenuItem>
						<DropdownMenuSub>
							<DropdownMenuSubTrigger>
								<Palette className="mr-2 h-4 w-4" />
								{t("theme")}
							</DropdownMenuSubTrigger>
							<DropdownMenuSubContent>
								<DropdownMenuRadioGroup value={theme.choice} onValueChange={theme.setTheme}>
									{theme.themes.map((m) => (
										<DropdownMenuRadioItem key={m.id} value={m.id}>
											{localized(m.name) || m.id}
										</DropdownMenuRadioItem>
									))}
									<DropdownMenuRadioItem value="auto">{t("appearance:matchDevice")}</DropdownMenuRadioItem>
								</DropdownMenuRadioGroup>
							</DropdownMenuSubContent>
						</DropdownMenuSub>
						<DropdownMenuSub>
							<DropdownMenuSubTrigger>
								<Languages className="mr-2 h-4 w-4" />
								{t("language")}
							</DropdownMenuSubTrigger>
							<DropdownMenuSubContent>
								<LanguagePickerItems />
							</DropdownMenuSubContent>
						</DropdownMenuSub>
						<DropdownMenuSeparator />
						<DropdownMenuItem onClick={logout} className="text-destructive-foreground focus:text-destructive-foreground">
							<LogOut className="mr-2 h-4 w-4" />
							{t("signOut")}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
		</div>
	);
}
