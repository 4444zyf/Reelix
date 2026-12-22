import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Puzzle, Settings } from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { Empty, ErrorState, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { PlayCard } from "../components/media/PlayButton";
import { SceneFinderSetup } from "../components/scene-finder/SceneFinderSetup";
import { TrackerSites } from "../components/trackers/TrackerSites";
import { Button } from "../components/ui/button";
import { Sheet } from "../components/ui/sheet";
import { ApiError, endpoints, op } from "../lib/api";
import { useChat } from "../lib/chat";
import { onPluginScreenChanged } from "../lib/events";
import { frameFonts } from "../lib/screen-fonts";
import { findTheme, useTheme } from "../lib/theme";
import type { PlayTarget } from "../lib/types";
import { cn } from "../lib/utils";

/** The theme tokens a plugin's screen receives, as CSS variables of the same names (docs/ui-themes.md); the page kit is drawn with them. */
const TOKENS = ["bg", "fg", "card", "popover", "popover-fg", "primary", "primary-fg", "secondary", "secondary-fg", "muted", "muted-fg", "accent", "accent-fg", "destructive", "destructive-fg", "border", "input", "ring", "success", "warning", "info", "surface", "surface-hover", "line", "well", "radius", "radius-control", "ui-font", "mono-font", "display-font", "display-weight", "display-tracking", "card-bg", "card-fg", "card-border", "card-shadow"];

/** The bridge to one document of the frame: the port it was given, and how often the frame has loaded. */
type Bridge = { port?: MessagePort; loads: number; closed: boolean };
/** A header button the screen asked for (docs/plugin-pages.md §1.3); `open` makes it open Reelix's own Inbox instead of telling the screen. */
type Action = { id: string; label: string; primary: boolean; busy: boolean; open?: "inbox" };

/** What a screen may pass to Reelix, checked for kind and length and shown only as text (docs/plugin-pages.md §1.7). */
const PATH = /^[A-Za-z0-9._~/-]{0,200}$/;
const validPath = (p: unknown): p is string => typeof p === "string" && PATH.test(p) && !p.startsWith("//") && !p.split("/").some((s) => s === "." || s === "..");
const text = (s: unknown, max: number) => (typeof s === "string" && s.trim() && s.length <= max ? s.trim() : undefined);
const ACTION_ID = /^[A-Za-z0-9._~-]{1,80}$/;
function validActions(list: unknown): Action[] | undefined {
	if (!Array.isArray(list) || list.length > 2) return undefined;
	const out: Action[] = [];
	for (const a of list as Record<string, unknown>[]) {
		const label = text(a?.label, 60);
		if (!a || typeof a.id !== "string" || !ACTION_ID.test(a.id) || !label || (a.open !== undefined && a.open !== "inbox")) return undefined;
		out.push({ id: a.id, label, primary: a.primary === true, busy: a.busy === true, ...(a.open === "inbox" && { open: "inbox" as const }) });
	}
	return out;
}
/** The entry and the part a screen names when it asks for the plugin's set-up (docs/plugin-pages.md §1.3): its own short words. */
const NAMED = /^[A-Za-z0-9._~-]{1,80}$/;
const named = (v: unknown): v is string | undefined => v === undefined || (typeof v === "string" && NAMED.test(v));

type PlayRequest = { titleId: string; season?: number; episode?: number };
type OpenTarget = { kind: "inbox" } | { kind: "title"; id: string } | { kind: "chat"; draft: string } | ({ kind: "play" } & PlayRequest);
const TITLE_ID = /^(?:movie|tv|local):[A-Za-z0-9_-]{1,40}$/;
const titleId = (value: unknown): value is string => typeof value === "string" && TITLE_ID.test(value);
const index = (value: unknown): value is number | undefined => value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

/** This also checks messages constructed directly on the port. */
export function parseOpenTarget(input: unknown): OpenTarget | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "kind")) return;
	const target = input as Record<string, unknown>;
	const keys = (...allowed: string[]) => Object.keys(target).every((key) => key === "kind" || allowed.includes(key));
	const { kind, id, draft, titleId: title, season, episode } = target;
	if (kind === "inbox" && keys()) return { kind };
	if (kind === "title" && keys("id") && Object.hasOwn(target, "id") && titleId(id)) return { kind, id };
	if (kind === "chat" && keys("draft") && Object.hasOwn(target, "draft") && typeof draft === "string" && draft.length <= 500) {
		const cleaned = draft.replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "").trim();
		if (cleaned) return { kind, draft: cleaned };
	}
	if (kind === "play" && keys("titleId", "season", "episode") && Object.hasOwn(target, "titleId") &&
		titleId(title) && index(season) && index(episode)) return { kind, titleId: title, season, episode };
}

/** The screen asked for the plugin's set-up; `at` tells one asking from the next. */
export type SetupAsked = { entry?: string; part?: string; at: number };
export type UploadedAttachment = { attachmentId: string; sha256: string; mimeType: string; thumbDataUrl: string; width: number; height: number };
/** What Reelix draws itself around a frame: header buttons before and after the screen's own, and a band above the frame. */
export type AroundFrame = { before?: ReactNode; after?: ReactNode; above?: ReactNode };
/**
 * A plugin's set-up drawn by Reelix on the plugin's page, around the frame and as the owner, because a screen can
 * never hold a secret. It is given the page shown and what the screen asked for, tells the frame to read again with
 * `changed`, and renders the page through `children`.
 */
export type OwnSetup = (props: { path: string; asked?: SetupAsked; changed: () => void; notifyUploaded: (attachment: UploadedAttachment) => void; children: (around: AroundFrame) => ReactNode }) => ReactNode;
/** The built-in plugins whose set-up is on their page; every other plugin's is its card in Settings. */
const OWN_SETUP: Record<string, OwnSetup> = { sites: TrackerSites, "scene-finder": SceneFinderSetup };

/** "/hdsky.me/" and "hdsky.me" are the same page; "" is the screen's first page. */
const tidy = (p: string) => p.replace(/^\/+|\/+$/g, "");
const pageHref = (plugin: string, p: string) => `/plugins/${encodeURIComponent(plugin)}${p ? `/${p}` : ""}`;
const settingsHref = (plugin: string) => `/settings/plugins#plugin-${encodeURIComponent(plugin)}`;

/** Titles the screen gave its pages, by plugin and path, so a crumb keeps its name after the owner went elsewhere. */
const titles = new Map<string, string>();
/** At most one `changed` a second reaches a screen; and after a minute away it is told on coming back (docs/plugin-pages.md §1.6). */
const CHANGED_EVERY_MS = 1000;
const AWAY_MS = 60_000;
const OPEN_EVERY_MS = 800;

/**
 * A plugin's own screen (docs/plugins.md §16, docs/plugin-pages.md). Its document runs in a frame sandboxed to
 * scripts only: no origin of its own, so no cookies and no calls to /api with the owner's session, no forms, no
 * pop-ups, no navigating this page. It talks to Reelix only through a message port this page hands to the frame's
 * first document when it says `ready`; this page runs the plugin's own
 * operations for it, as the plugin, and sends it the language, the theme and the page it shows. If the frame loads
 * again (it navigated somewhere), the port is closed: the new document never gets one.
 *
 * The page's address is `/plugins/<id>/<path>`: the screen moves with `go`, which changes the address and the
 * breadcrumb without loading the frame again, and Back changes the path the frame is told.
 */
export function PluginScreen() {
	const { id = "", "*": rest = "" } = useParams();
	return <PluginPage key={id} id={id} rest={rest} />;
}

function PluginPage({ id, rest }: { id: string; rest: string }) {
	const location = useLocation();
	const navigate = useNavigate();
	const { t, i18n } = useTranslation("nav");
	const chat = useChat();
	const theme = useTheme();
	const frame = useRef<HTMLIFrameElement | null>(null);
	const bridge = useRef<Bridge>({ loads: 0, closed: false });
	const uploaded = useRef<UploadedAttachment[]>([]);
	const [actions, setActions] = useState<Action[]>([]);
	const [asked, setAsked] = useState<SetupAsked>();
	const [play, setPlay] = useState<PlayRequest>();
	const lastOpen = useRef(-Infinity);
	const handleOpen = useRef<(input: unknown, active: () => boolean) => Promise<void>>(async () => {});
	handleOpen.current = async (input, active) => {
		const now = performance.now();
		if (navigator.userActivation?.isActive === false || now - lastOpen.current < OPEN_EVERY_MS) return;
		const target = parseOpenTarget(input);
		if (!target) return;
		lastOpen.current = now;
		switch (target.kind) {
			case "inbox":
				navigate("/inbox");
				break;
			case "title":
				try {
					const found = await endpoints.titleShow(target.id);
					if (found.title?.id !== target.id) throw new Error();
				} catch {
					if (active() && lastOpen.current === now) toast({ title: t("sceneFinder.titleUnavailable") });
					return;
				}
				if (active() && lastOpen.current === now) navigate("/library/" + encodeURIComponent(target.id));
				break;
			case "chat":
				if (chat.draft) toast({ title: t("sceneFinder.draftAppended") });
				chat.setDraft((draft) => draft ? `${draft}\n\n${target.draft}` : target.draft);
				navigate("/chat");
				break;
			case "play":
				setPlay(target);
				break;
		}
	};
	const Own = Object.hasOwn(OWN_SETUP, id) ? OWN_SETUP[id] : undefined;
	// Loaded once per language: a refetch would load the frame again and lose what the screen shows.
	const { data, dataUpdatedAt, error, isLoading, refetch } = useQuery({ queryKey: ["plugin-screen", id, i18n.language], queryFn: () => endpoints.pluginScreen(id, i18n.language), staleTime: Infinity, refetchOnWindowFocus: false });
	const plugins = useQuery({ queryKey: ["plugins"], queryFn: endpoints.plugins, staleTime: 30_000 });

	const path = validPath(tidy(rest)) ? tidy(rest) : "";
	const pathRef = useRef(path);
	pathRef.current = path;
	// An address the screen could not have written goes to its first page.
	useEffect(() => {
		if (tidy(rest) !== path) navigate(pageHref(id, ""), { replace: true });
	}, [rest, path, id, navigate]);

	const stateTitle = text((location.state as { title?: unknown } | null)?.title, 120);
	if (stateTitle) titles.set(`${id}/${path}`, stateTitle);

	const context = useCallback(() => {
		const style = getComputedStyle(document.documentElement);
		const tokens = Object.fromEntries(
			TOKENS.flatMap((n) => {
				const value = style.getPropertyValue(`--${n}`).trim();
				return value ? [[`--${n}`, n.endsWith("-font") ? frameFonts(value) : value]] : [];
			}),
		);
		return { reelix: 1, type: "context", lang: i18n.language, theme: tokens, scheme: findTheme(theme.active)?.scheme ?? "dark" };
	}, [i18n.language, theme.active]);

	// A new frame element (a new document from the server) starts with a new bridge and no buttons.
	const mount = useCallback((el: HTMLIFrameElement | null) => {
		bridge.current.port?.close();
		bridge.current = { loads: 0, closed: false };
		frame.current = el;
	}, []);
	useEffect(() => setActions([]), [dataUpdatedAt]);

	const loaded = useCallback(() => {
		const b = bridge.current;
		if (++b.loads > 1) {
			b.port?.close();
			b.port = undefined;
			b.closed = true;
		}
	}, []);

	useEffect(() => {
		const onMessage = (e: MessageEvent) => {
			const win = frame.current?.contentWindow;
			const b = bridge.current;
			// Only the first document of this screen's frame, sandboxed (origin "null"), and only once. Its bridge says
			// `ready` before any of the plugin's code runs, so that message is the frame's first; Safari delivers it
			// after the frame's first load event, so one load may have been counted, and a second closes the bridge.
			if (!win || e.source !== win || e.origin !== "null" || b.port || b.closed) return;
			const m = e.data as { reelix?: unknown; type?: unknown } | null;
			if (!m || m.reelix !== 1 || m.type !== "ready") return;
			const { port1, port2 } = new MessageChannel();
			b.port = port1;
			port1.onmessage = async (ev: MessageEvent) => {
				const r = ev.data as Record<string, unknown> | null;
				const active = () => bridge.current === b && b.port === port1;
				if (!r || r.reelix !== 1 || !active()) return;
				if (r.type === "go") {
					const title = r.title === undefined ? undefined : text(r.title, 120);
					if (!validPath(r.path) || (r.title !== undefined && !title)) return;
					const to = tidy(r.path);
					if (title) titles.set(`${id}/${to}`, title);
					// Going to the page it shows only names it: a page opened from its address learns its title this way.
					if (to !== pathRef.current) navigate(pageHref(id, to), { replace: r.replace === true, state: title ? { title } : null });
					else if (title) navigate(pageHref(id, to), { replace: true, state: { title } });
				} else if (r.type === "actions") {
					const list = validActions(r.actions);
					if (list) setActions(list);
				} else if (r.type === "open") {
					await handleOpen.current(r.target, active);
				} else if (r.type === "setup") {
					if (!named(r.entry) || !named(r.part)) return;
					if (Own) setAsked((old) => ({ entry: r.entry as string | undefined, part: r.part as string | undefined, at: (old?.at ?? 0) + 1 }));
					else navigate(settingsHref(id));
				} else if (r.type === "run" && typeof r.id === "number") {
					try {
						const out = await endpoints.runScreenOperation(id, String(r.operation), r.input ?? {});
						if (b.port === port1) port1.postMessage({ reelix: 1, type: "result", id: r.id, output: out.output, text: out.text });
					} catch (err) {
						if (b.port === port1) port1.postMessage({ reelix: 1, type: "error", id: r.id, message: err instanceof Error ? err.message : String(err), code: err instanceof ApiError ? err.code : undefined });
					}
				}
			};
			win.postMessage({ reelix: 1, type: "connect" }, "*", [port2]);
			port1.postMessage(context());
			port1.postMessage({ reelix: 1, type: "path", path: pathRef.current });
			for (const attachment of uploaded.current.splice(0)) port1.postMessage({ reelix: 1, type: "uploaded", attachment });
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [id, context, navigate, Own]);

	// The theme or the language changed: the screen follows.
	useEffect(() => {
		bridge.current.port?.postMessage(context());
	}, [context]);
	// Back, Forward or a crumb changed the page: the screen shows it.
	useEffect(() => {
		bridge.current.port?.postMessage({ reelix: 1, type: "path", path });
	}, [path]);

	// The plugin said its data changed, or the owner is back after a minute away: the screen reads again.
	useEffect(() => {
		let last = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let hiddenAt = document.hidden ? Date.now() : 0;
		const tell = () => {
			if (timer) return;
			const wait = Math.max(0, last + CHANGED_EVERY_MS - Date.now());
			timer = setTimeout(() => {
				timer = undefined;
				last = Date.now();
				bridge.current.port?.postMessage({ reelix: 1, type: "changed" });
			}, wait);
		};
		const visibility = () => {
			if (document.hidden) hiddenAt = Date.now();
			else if (hiddenAt && Date.now() - hiddenAt > AWAY_MS) tell();
		};
		const off = onPluginScreenChanged(id, tell);
		document.addEventListener("visibilitychange", visibility);
		return () => {
			off();
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", visibility);
		};
	}, [id]);

	const plugin = plugins.data?.find((p) => p.id === id);
	const name = plugin?.name ?? id;
	const screenTitle = data?.title ?? name;
	// The pages above this one that the screen named, then this one: at most three under the screen's title.
	const parts = path ? path.split("/") : [];
	const pages = parts
		.map((_, i) => parts.slice(0, i + 1).join("/"))
		.flatMap((p) => {
			const named = titles.get(`${id}/${p}`);
			return named || p === path ? [{ path: p, title: named ?? p.split("/").at(-1)! }] : [];
		})
		.slice(-3);
	// A screen in the main list starts at its own title, like Reelix's own screens (docs/plugin-pages.md §1.3).
	const underPlugins = !!plugins.data && plugin?.screen?.place !== "main";
	const crumbs = [...(underPlugins ? [{ to: "/settings/plugins", title: t("plugins") }] : []), { to: pageHref(id, ""), title: screenTitle }, ...pages.map((p) => ({ to: pageHref(id, p.path), title: p.title }))];
	const current = crumbs.at(-1)!;
	const parent = crumbs.at(-2);

	const page = (around: AroundFrame) => (
		<div className="flex h-full flex-col">
			<header className="flex shrink-0 flex-wrap items-start justify-between gap-3 px-4 py-3 md:px-6 md:py-5">
				<div className="flex min-w-0 flex-[1_1_14rem] items-start gap-2">
					{parent && (
						<Button asChild variant="ghost" size="icon" className="shrink-0 md:hidden">
							<Link to={parent.to} aria-label={t("backTo", { page: parent.title })}>
								<ArrowLeft />
							</Link>
						</Button>
					)}
					<div className="min-w-0">
						{parent && (
							<nav aria-label={t("breadcrumb")} className="hidden min-w-0 items-center gap-1 text-sm text-muted-foreground md:flex">
								{crumbs.slice(0, -1).map((c) => (
									<Fragment key={c.to}>
										<Link to={c.to} className="truncate hover:text-foreground">
											{c.title}
										</Link>
										<ChevronRight aria-hidden className="size-3.5 shrink-0" />
									</Fragment>
								))}
							</nav>
						)}
						<h1 className="display line-clamp-2 break-words text-2xl md:text-3xl">{current.title}</h1>
					</div>
				</div>
				<div className="flex max-w-full flex-wrap items-center gap-2">
					{around.before}
					{actions.map((a) => (
						<Button key={a.id} variant={a.primary ? "default" : "outline"} disabled={a.busy} onClick={() => (a.open ? navigate("/inbox") : bridge.current.port?.postMessage({ reelix: 1, type: "action", id: a.id }))}>
							{a.busy && <Spinner />}
							{a.label}
						</Button>
					))}
					{around.after}
					<Button asChild variant="ghost" size="icon">
						<Link to={settingsHref(id)} aria-label={t("pluginSettings", { name })} title={t("pluginSettings", { name })}>
							<Settings />
						</Link>
					</Button>
				</div>
			</header>
			<div className={cn("flex min-h-0 flex-1 flex-col px-4 pb-4 md:px-6 md:pb-6", isLoading && "items-start")}>
				{around.above}
				{isLoading ? (
					<Spinner />
				) : error instanceof ApiError && error.status === 404 ? (
					// No screen, or the plugin is off: not a failure, and trying again would not help.
					<Empty icon={<Puzzle />} title={error.message}>
						<Button asChild variant="outline" className="mt-2">
							<Link to="/settings/plugins">{t("openPluginSettings")}</Link>
						</Button>
					</Empty>
				) : error || !data ? (
					<ErrorState error={error ?? new Error(t("screenFailed", { name }))} onRetry={() => refetch()} />
				) : (
					<iframe key={dataUpdatedAt} ref={mount} onLoad={loaded} title={t("screenTitle", { title: data.title, name })} sandbox="allow-scripts" srcDoc={data.html} referrerPolicy="no-referrer" className="min-h-0 w-full flex-1 rounded-lg" data-testid="plugin-screen" />
				)}
			</div>
		</div>
	);
	// The frame reads again when Reelix's own form changed what it shows.
	const changed = () => bridge.current.port?.postMessage({ reelix: 1, type: "changed" });
	const notifyUploaded = (attachment: UploadedAttachment) => {
		const current = bridge.current;
		if (current.port) current.port.postMessage({ reelix: 1, type: "uploaded", attachment });
		else if (!current.closed) uploaded.current.push(attachment);
	};
	return (
		<>
			{Own ? <Own path={path} asked={asked} changed={changed} notifyUploaded={notifyUploaded}>{page}</Own> : page({})}
			{play && <PlaySheet request={play} close={() => setPlay(undefined)} />}
		</>
	);
}

function PlaySheet({ request: { titleId, season, episode }, close }: { request: PlayRequest; close: () => void }) {
	const { t } = useTranslation("nav");
	const target = useQuery({
		queryKey: ["plugin-screen-play", titleId, season, episode],
		queryFn: () => op<PlayTarget>("title.play", { id: titleId, season, episode }),
		retry: false,
	});
	return (
		<Sheet open onOpenChange={(open) => !open && close()} title={t("sceneFinder.play")} className="max-w-lg">
			{target.isPending ? <Spinner /> : target.isError ? (
				<ErrorState error={target.error} onRetry={() => target.refetch()} />
			) : (
				<PlayCard target={target.data} />
			)}
		</Sheet>
	);
}
