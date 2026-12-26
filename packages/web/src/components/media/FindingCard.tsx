import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, MessageCircleQuestion, Plus, Search, ThumbsDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import { discoverHref } from "../../lib/curator";
import type { CuratorShown, Finding } from "../../lib/types";
import { cn, formatBytes } from "../../lib/utils";
import { Poster } from "../common/Poster";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

/**
 * Dismiss a finding (`collection.dismiss`), toasting with Undo. `scope`: the wider dismissal (series, director, show or —
 * with `collection_id` — this collection). On a cull, dismissing is Keep: never suggested again, recoverable in
 * Settings → Library → Maintenance.
 */
export function useDismissFinding() {
	const { t } = useTranslation(["library", "common"]);
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ key, scope, collection_id }: { key: string; scope?: boolean; collection_id?: string; kept?: boolean }) => endpoints.dismissFinding(key, scope, collection_id),
		onSuccess: (r, v) => {
			void qc.invalidateQueries({ queryKey: ["collection"] });
			toast({
				title: v.kept ? t("cleanup.kept") : t("collection.dismissedToast"),
				action: {
					label: t("common:dismissed.undo"),
					icon: "undo",
					onClick: () =>
						void endpoints
							.restoreFinding(r.dismissed)
							.then((x) => {
								if (!x.shown) toast({ title: t("collection.restoredLater") });
							})
							.catch((e) => toast({ title: t("collection.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }))
							.finally(() => void qc.invalidateQueries({ queryKey: ["collection"] })),
				},
			});
		},
		onError: (e) => toast({ title: t("collection.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
}

/** The one line of facts, drawn from `facts` (never model text), so it follows a change of language at once. */
export function useFactText() {
	const { t } = useTranslation("library");
	return (f: Finding): string => {
		if (f.kind === "collection_gap" || f.kind === "maker_gap") return t(f.kind === "collection_gap" ? "collection.facts.series" : "collection.facts.director", { name: f.facts.group.name, have: f.facts.have.length, total: f.facts.total });
		if (f.kind === "user_collection_gap") return t("collection.facts.userCollection", { name: f.facts.primary.name });
		if (f.kind === "season_gap") {
			const s = f.facts;
			return s.whole ? t("collection.facts.seasonMissing", { season: s.season }) : t("collection.facts.episodesMissing", { season: s.season, have: s.episodes - s.missing.length, total: s.episodes });
		}
		const c = f.facts;
		const played = c.last_played ? t("collection.facts.notPlayed", { count: c.months }) : t("collection.facts.neverPlayed", { count: c.months });
		const data = c.data.unknown ? t("collection.facts.dataUnknown") : t("collection.facts.data", { size: formatBytes(c.data.bytes) });
		return `${played} · ${data}`;
	};
}

/** Owned posters fanned, the missing one dashed and desaturated with a "+" (docs/ui-redesign-opus.md §4.8). */
function MiniStack({ have, missing }: { have: CuratorShown[]; missing: CuratorShown }) {
	const owned = have.slice(0, 2);
	return (
		<div className="relative h-[100px] w-[118px] shrink-0" aria-hidden>
			{owned.map((h, i) => (
				<span key={h.title_id} className={cn("absolute bottom-0 w-11 overflow-hidden rounded-sm shadow-md", i === 0 ? "left-0 -rotate-4" : "bottom-1 left-[22px] rotate-2")}>
					<Poster path={h.poster_path} alt="" size="w154" className="rounded-none" />
				</span>
			))}
			<span className="absolute bottom-0 right-0 w-[62px] overflow-hidden rounded-sm outline-[1.5px] outline-offset-2 outline-input outline-dashed">
				<Poster path={missing.poster_path} alt="" size="w154" className="rounded-none opacity-40 grayscale-[.7]" />
				<span className="absolute inset-0 grid place-items-center text-white">
					<Plus className="size-5" />
				</span>
			</span>
		</div>
	);
}

/**
 * Complete your shelf's card: a film missing from a series or a director the owner keeps. Find releases, Ask (an
 * ID-only prompt), Not interested ▾ (this film, or the whole series/director), each dismissal with Undo.
 */
export function FindingCard({ f }: { f: Extract<Finding, { kind: "collection_gap" | "maker_gap" }> }) {
	const { t } = useTranslation(["library", "media"]);
	const { askAbout } = useChat();
	const dismiss = useDismissFinding();
	const fact = useFactText();
	const film = f.facts.film;
	return (
		<li className="finding-card surface-card grid grid-cols-[auto_1fr] gap-3.5 rounded-xl p-3.5 max-sm:grid-cols-1">
			<MiniStack have={f.facts.have} missing={film} />
			<div className="min-w-0">
				<p className="display text-lg leading-tight">
					<Link to={discoverHref(f.title_id)} className="hover:underline">
						{film.name}
					</Link>
					{film.year ? <span className="ml-1.5 text-sm text-muted-foreground tabular-nums">{film.year}</span> : null}
				</p>
				<p className="mt-0.5 text-xs text-muted-foreground">{fact(f)}</p>
				{f.why && (
					<p className="finding-why mt-1.5 line-clamp-3 text-[13.5px] leading-[1.55] opacity-90" title={f.why}>
						{f.why}
					</p>
				)}
				<div className="-ml-1.5 mt-2.5 flex flex-wrap items-center gap-1">
					<Button asChild size="sm" variant="outline" className="h-8">
						<Link to={discoverHref(f.title_id)}>
							<Search />
							{t("collection.findReleases")}
						</Link>
					</Button>
					<Button size="sm" variant="ghost" className="h-8" onClick={() => askAbout(t("media:discover.findingPrompt", { key: f.key }))}>
						<MessageCircleQuestion />
						{t("collection.ask")}
					</Button>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button size="sm" variant="ghost" className="h-8 text-muted-foreground" disabled={dismiss.isPending}>
								<ThumbsDown />
								{t("collection.notInterested")}
								<ChevronDown />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="start">
							<DropdownMenuItem onClick={() => dismiss.mutate({ key: f.key, scope: false })}>{t("media:discover.completeShelf.notThisFilm")}</DropdownMenuItem>
							<DropdownMenuItem onClick={() => dismiss.mutate({ key: f.key, scope: true })}>{f.kind === "collection_gap" ? t("media:discover.completeShelf.notThisCollection") : t("media:discover.completeShelf.notThisDirector")}</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</div>
		</li>
	);
}
