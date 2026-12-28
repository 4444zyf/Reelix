import { ChevronDown, Play } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { runOp } from "../../lib/api";
import type { PlayLink, PlayTarget } from "../../lib/types";
import { cn, episodeLabel } from "../../lib/utils";
import { CardShell } from "../cards/CardShell";
import { Poster } from "../common/Poster";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

const KEY = "reelix.player";
/** An app's link or direct-play action, never a scheme that would run something in this page (Reelix checks this too). */
const safe = (l: PlayLink) => l.mode === "action" || (/^[a-z][a-z0-9+.-]*:/i.test(l.url) && !/^(javascript|data|vbscript|file|blob|about):/i.test(l.url));
const web = (l: PlayLink) => /^https?:\/\//i.test(l.url);
const saved = () => {
	try {
		return localStorage.getItem(KEY);
	} catch {
		return null;
	}
};

/**
 * Plain links or direct-play CLI actions, so the tap itself opens the app or starts playback. The first choice is
 * remembered on this device; after that one tap plays, and the menu still offers the others (docs/web-app.md, "Playing").
 */
export function PlayButton({ target, compact, size = "default", className }: { target: PlayTarget; compact?: boolean; size?: "default" | "sm"; className?: string }) {
	const { t } = useTranslation("media");
	const [app, setApp] = useState(saved);
	const [busy, setBusy] = useState(false);
	const links = target.links.filter(safe);
	if (!links.length) return null;
	const chosen = links.find((l) => l.app === app) ?? (links.length === 1 ? links[0] : undefined);
	const remember = (a: string) => {
		setApp(a);
		try {
			localStorage.setItem(KEY, a);
		} catch {}
	};
	const label = (l: PlayLink) => t(l.autoplay ? "player.playIn" : "player.openIn", { app: l.label });
	const external = (l: PlayLink) => (web(l) ? { target: "_blank", rel: "noreferrer" } : {});
	const playAction = async (l: PlayLink) => {
		remember(l.app);
		setBusy(true);
		try {
			await runOp("title.play_on", {
				id: target.title_id,
				app: l.app,
				...(target.season !== undefined ? { season: target.season } : {}),
				...(target.episode !== undefined ? { episode: target.episode } : {}),
			});
			toast({ title: t("player.startedIn", { app: l.label }) });
		} catch (e) {
			toast({ title: t("player.startFailed", { app: l.label }), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};
	const round = "h-11 w-11 rounded-full bg-primary text-primary-foreground shadow-lg";
	const menu = (trigger: React.ReactNode) => (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
			<DropdownMenuContent align={compact ? "center" : "end"}>
				{links.map((l) =>
					l.mode === "action" ? (
						<DropdownMenuItem key={l.app} disabled={busy} onSelect={() => void playAction(l)}>
							{label(l)}
						</DropdownMenuItem>
					) : (
						<DropdownMenuItem key={l.app} asChild>
							<a href={l.url} {...external(l)} onClick={() => remember(l.app)}>
								{label(l)}
							</a>
						</DropdownMenuItem>
					),
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
	if (compact) {
		const small = target.kind === "tv" && !className;
		const cls = cn(round, small && "h-7 w-7", "inline-flex items-center justify-center", className);
		const icon = busy ? <Spinner className={cn(small ? "h-3 w-3" : "h-5 w-5")} /> : <Play className={cn("fill-current", small ? "h-3 w-3" : "h-5 w-5")} />;
		return chosen ? (
			chosen.mode === "action" ? (
				<button
					type="button"
					disabled={busy}
					onClick={(e) => {
						e.stopPropagation();
						void playAction(chosen);
					}}
					className={cls}
					aria-label={label(chosen)}
					title={label(chosen)}
				>
					{icon}
				</button>
			) : (
				<a href={chosen.url} {...external(chosen)} className={cls} aria-label={label(chosen)} title={label(chosen)}>
					<Play className={cn("fill-current", small ? "h-3 w-3" : "h-5 w-5")} />
				</a>
			)
		) : (
			menu(
				<button type="button" disabled={busy} className={cls} aria-label={t("player.choose")} title={t("player.choose")}>
					{icon}
				</button>,
			)
		);
	}
	return (
		<div className={cn("inline-flex", className)}>
			{chosen ? (
				chosen.mode === "action" ? (
					<Button
						type="button"
						size={size}
						disabled={busy}
						onClick={(e) => {
							e.stopPropagation();
							void playAction(chosen);
						}}
						className={links.length > 1 ? "rounded-r-none" : undefined}
					>
						{busy ? <Spinner /> : <Play className="fill-current" />}
						{label(chosen)}
					</Button>
				) : (
					<Button asChild size={size} className={links.length > 1 ? "rounded-r-none" : undefined}>
						<a href={chosen.url} {...external(chosen)}>
							<Play className="fill-current" />
							{label(chosen)}
						</a>
					</Button>
				)
			) : (
				menu(
					<Button size={size} disabled={busy}>
						{busy ? <Spinner /> : <Play className="fill-current" />}
						{t("player.play")}
						<ChevronDown />
					</Button>,
				)
			)}
			{chosen &&
				links.length > 1 &&
				menu(
					<Button size={size} disabled={busy} className="rounded-l-none border-l border-primary-foreground/20 px-2" aria-label={t("player.choose")}>
						<ChevronDown />
					</Button>,
				)}
		</div>
	);
}

/** "I want to watch…" in chat. */
export function PlayCard({ target }: { target: PlayTarget }) {
	const { t } = useTranslation("media");
	const ep = target.episode !== undefined && target.season !== undefined ? episodeLabel([{ season: target.season, episode: target.episode }]) : undefined;
	const usable = target.links.some(safe);
	return (
		<CardShell icon={<Play />} title={target.name}>
			<div className="flex gap-3">
				<Poster path={target.poster_path} alt={target.name} size="w185" className="w-20 shrink-0" />
				<div className="min-w-0 space-y-2">
					<p className="text-sm text-muted-foreground">{[target.year, ep].filter(Boolean).join(" · ")}</p>
					{target.note && <p className="text-xs text-warning">{target.note}</p>}
					{usable ? <PlayButton target={target} /> : <p className="text-sm text-muted-foreground">{target.in_library ? t("player.none") : t("player.notInLibrary")}</p>}
				</div>
			</div>
		</CardShell>
	);
}
