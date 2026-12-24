import { MessageSquare } from "lucide-react";
import { Suspense, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Outlet, useLocation, useNavigate } from "react-router";
import { ChatPane } from "../components/chat/ChatPane";
import { Loading } from "../components/common/States";
import { Button } from "../components/ui/button";
import { useChat } from "../lib/chat";
import { cn } from "../lib/utils";
import { BottomNav } from "./BottomNav";
import { NAV, currentHref } from "./nav";
import { Sidebar, usePluginScreens, useStatus } from "./Sidebar";
import { useSwipeBack } from "./swipe-back";
import { useAppViewport } from "./viewport";

const DESKTOP = "(min-width: 768px)";
const COLLAPSED = "reelix.sidebar.collapsed";

/** The sidebar stays as the owner left it; until then it starts collapsed on a narrow window. */
function initialCollapsed(): boolean {
	try {
		const saved = localStorage.getItem(COLLAPSED);
		if (saved !== null) return saved === "1";
	} catch {
		// No storage (a private window): fall back to the window's width.
	}
	return window.matchMedia("(max-width: 1100px)").matches;
}

function useIsDesktop() {
	const [desktop, setDesktop] = useState(() => window.matchMedia(DESKTOP).matches);
	useEffect(() => {
		const mq = window.matchMedia(DESKTOP);
		const on = () => setDesktop(mq.matches);
		mq.addEventListener("change", on);
		return () => mq.removeEventListener("change", on);
	}, []);
	return desktop;
}

/**
 * Desktop: the chat as a dock beside any screen; `button`: the floating button that opens it. Opening it puts the
 * focus in its composer; Escape closes it and gives the focus back to what had it before.
 */
function ChatDock({ button }: { button: boolean }) {
	const { dockOpen, setDockOpen, thread } = useChat();
	const { t } = useTranslation("nav");
	const aside = useRef<HTMLElement>(null);
	const fab = useRef<HTMLButtonElement>(null);
	const before = useRef<HTMLElement | null>(null);
	const wasOpen = useRef(dockOpen);

	// The last thing focused outside the dock, to go back to when it closes.
	useEffect(() => {
		const on = (e: FocusEvent) => {
			if (e.target instanceof HTMLElement && !aside.current?.contains(e.target)) before.current = e.target;
		};
		document.addEventListener("focusin", on);
		return () => document.removeEventListener("focusin", on);
	}, []);

	useEffect(() => {
		if (dockOpen) aside.current?.querySelector("textarea")?.focus();
		else if (wasOpen.current) (before.current?.isConnected ? before.current : fab.current)?.focus();
		wasOpen.current = dockOpen;
	}, [dockOpen]);

	// Menus and dialogs opened from the dock live outside it and close themselves on Escape.
	const onKeyDown = (e: KeyboardEvent) => {
		if (e.key !== "Escape" || e.defaultPrevented || !(e.target instanceof Node) || !aside.current?.contains(e.target)) return;
		e.preventDefault();
		setDockOpen(false);
	};

	if (!dockOpen) {
		if (!button) return null;
		return (
			<Button ref={fab} onClick={() => setDockOpen(true)} className="glow fixed bottom-6 right-6 z-40 h-12 gap-2 rounded-full px-5 shadow-xl" aria-label={t("openChat")}>
				<MessageSquare />
				{t("items.chat")}
				{thread?.running && <span className="h-2 w-2 animate-pulse rounded-full bg-primary-foreground" />}
				{thread?.pending && <span className="h-2 w-2 rounded-full bg-warning" />}
			</Button>
		);
	}
	return (
		<aside ref={aside} aria-label={t("items.chat")} onKeyDown={onKeyDown} className="panel fixed bottom-4 right-4 top-4 z-40 flex w-[min(460px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl shadow-[var(--panel-shadow)]">
			<ChatPane variant="dock" onClose={() => setDockOpen(false)} />
		</aside>
	);
}

/** `reelix plugin dev`: this Reelix is not the owner's, and its plugin skipped approval (docs/plugins.md §13.3). */
function DevBanner() {
	const { data: status } = useStatus();
	const { t } = useTranslation("nav");
	if (!status?.devPlugin) return null;
	return (
		<div role="status" data-testid="dev-banner" className="shrink-0 border-b border-warning/40 bg-warning/15 px-4 py-1.5 text-center text-xs font-medium text-warning">
			{t("devPlugin", { folder: status.devPlugin })}
		</div>
	);
}

export function Layout() {
	const [collapsed, setCollapsed] = useState(initialCollapsed);
	const desktop = useIsDesktop();
	const { pathname } = useLocation();
	const navigate = useNavigate();
	const { registerOpener, dockOpen, setDockOpen } = useChat();
	const { t } = useTranslation("nav");
	const screens = usePluginScreens();
	const onChat = pathname === "/chat" || pathname.startsWith("/chat/");
	const current = currentHref(pathname, screens.map((s) => s.href));
	const navItem = NAV.find((n) => n.href === current);
	const page = navItem ? t(`items.${navItem.key}`) : screens.find((s) => s.href === current)?.title;

	useEffect(() => {
		document.title = page ? t("documentTitle", { page }) : "Reelix";
	}, [page, t]);

	const toggleSidebar = () =>
		setCollapsed((c) => {
			try {
				localStorage.setItem(COLLAPSED, c ? "0" : "1");
			} catch {
				// Not remembered without storage; the toggle still works.
			}
			return !c;
		});

	useSwipeBack();
	useAppViewport();

	// "Ask about this": a dock on desktop, the Chat screen on a phone.
	useEffect(() => {
		registerOpener(() => {
			if (desktop && !onChat) setDockOpen(true);
			else if (!onChat) navigate("/chat");
		});
	}, [desktop, onChat, navigate, registerOpener, setDockOpen]);

	useEffect(() => {
		if (onChat) setDockOpen(false);
	}, [onChat, setDockOpen]);

	// The top padding keeps titles below the iPhone's status bar, which a dark theme draws the page under (#27); the
	// ambient background paints the padding too, so it runs to the top edge.
	// Relative, like each scroller inside: an absolute element (a screen reader's label) must not lengthen the document,
	// or jumping to a part of a page scrolls the whole shell off the window (#17).
	return (
		<div className="ambient relative flex h-[var(--app-height,100dvh)] w-full overflow-hidden pt-[env(safe-area-inset-top,0px)]">
			<div className="hidden shrink-0 md:block">
				<Sidebar collapsed={collapsed} onToggle={toggleSidebar} current={current} />
			</div>
			{/* One column, the bottom nav at its foot (#28); on a wide window, room for the open dock. */}
			<div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", desktop && !onChat && dockOpen && "xl:pr-[476px]")}>
				<DevBanner />
				<main className="min-h-0 flex-1 overflow-hidden">
					<Suspense fallback={<Loading />}>
						<Outlet />
					</Suspense>
				</main>
				<BottomNav current={current} />
			</div>
			{/* Settings shows no floating button: it covered Save bars, and Chat is first in the sidebar (docs/settings.md). */}
			{desktop && !onChat && <ChatDock button={!pathname.startsWith("/settings")} />}
		</div>
	);
}
