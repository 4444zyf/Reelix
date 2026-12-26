import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Library, MessageSquarePlus, Rss, Search, ShieldCheck, Telescope, ThumbsDown, Trash2, Undo2 } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Poster } from "../common/Poster";
import { Empty, ErrorState, Loading, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import { intlLocale } from "../../lib/i18n";
import type { CollectionFindings, CuratorShown, Finding, ScopeFacts } from "../../lib/types";
import { cn, formatBytes } from "../../lib/utils";
import { RemoveDialog } from "./RemoveDialog";

/** When this browser last opened the tab: findings shown after it carry a "new" mark (docs/collection-curator.md §5). */
const SEEN_KEY = "reelix.collection.seen";
const WEEK_MS = 7 * 86_400_000;

type Row = CollectionFindings["findings"][number];
const isScope = (f: Row) => f.key.startsWith("dismiss:");
const dateText = (iso: string) => new Intl.DateTimeFormat(intlLocale(), { day: "numeric", month: "long" }).format(new Date(iso));

/** Season numbers as runs: [1, 2, 3, 5] → "1–3, 5". */
function runs(ns: number[]): string {
	const out: string[] = [];
	for (let i = 0; i < ns.length; i++) {
		let j = i;
		while (j + 1 < ns.length && ns[j + 1] === ns[j]! + 1) j++;
		out.push(i === j ? String(ns[i]) : `${ns[i]}–${ns[j]}`);
		i = j;
	}
	return out.join(", ");
}

/** A title's link: its page when it is in the library, else Trends, which finds it at TMDB. */
const linkOf = (s: CuratorShown, owned: boolean) => (owned ? `/library/${encodeURIComponent(s.title_id)}` : `/trends?title=${encodeURIComponent(s.title_id)}`);

function TitleLink({ s, owned }: { s: CuratorShown; owned: boolean }) {
	return (
		<Link to={linkOf(s, owned)} className="hover:underline">
			{s.name}
			{s.year ? <span className="text-muted-foreground"> ({s.year})</span> : null}
		</Link>
	);
}

/** The one line of facts, drawn from `facts`, so it follows a change of language at once. */
function FactLine({ f }: { f: Finding }) {
	const { t } = useTranslation("library");
	let text: string;
	if (f.kind === "collection_gap" || f.kind === "maker_gap") text = t(f.kind === "collection_gap" ? "collection.facts.series" : "collection.facts.director", { name: f.facts.group.name, have: f.facts.have.length, total: f.facts.total });
	else if (f.kind === "user_collection_gap") {
		const u = f.facts;
		const also = u.also_in?.length ? t("collection.facts.userCollectionAlso", { names: u.also_in.map((a) => a.name).join(", ") }) : "";
		text = `${t("collection.facts.userCollection", { name: u.primary.name })}${also}`;
	} else if (f.kind === "season_gap") {
		const s = f.facts;
		text = [
			s.whole ? t("collection.facts.seasonMissing", { season: s.season }) : t("collection.facts.episodesMissing", { season: s.season, have: s.episodes - s.missing.length, total: s.episodes }),
			s.have_seasons.length ? t("collection.facts.seasons", { seasons: runs(s.have_seasons), count: s.seasons }) : "",
		]
			.filter(Boolean)
			.join(" · ");
	} else {
		const c = f.facts;
		const played = c.last_played ? t("collection.facts.notPlayed", { count: c.months }) : t("collection.facts.neverPlayed", { count: c.months });
		const data = c.data.unknown ? t("collection.facts.dataUnknown") : t("collection.facts.data", { size: formatBytes(c.data.bytes) });
		const entry = c.entry.unknown ? t("collection.facts.entryUnknown") : c.entry.bytes ? t("collection.facts.entry", { size: formatBytes(c.entry.bytes), count: c.entry.after_days }) : t("collection.facts.entryNothing");
		text = `${played} · ${data}, ${entry}`;
	}
	return <p className="text-xs text-muted-foreground">{text}</p>;
}

/** The posters: for a gap in a series, the ones the owner has, then the missing one dimmed. */
function Posters({ f }: { f: Finding }) {
	if (f.kind === "collection_gap")
		return (
			<div className="flex shrink-0 gap-1">
				{f.facts.have.slice(0, 3).map((h) => (
					<Link key={h.title_id} to={linkOf(h, true)} className="hidden w-12 sm:block" aria-label={h.name}>
						<Poster path={h.poster_path} alt={h.name} size="w154" />
					</Link>
				))}
				<Link to={linkOf(f.facts.film, false)} className="w-16 opacity-50 transition-opacity hover:opacity-100" aria-label={f.facts.film.name}>
					<Poster path={f.facts.film.poster_path} alt={f.facts.film.name} size="w154" />
				</Link>
			</div>
		);
	const s = f.kind === "season_gap" ? f.facts.show : f.kind === "user_collection_gap" ? f.facts.title : f.facts.film;
	return (
		<Link to={linkOf(s, f.kind === "season_gap" || f.kind === "cull")} className={cn("w-16 shrink-0", (f.kind === "maker_gap" || f.kind === "user_collection_gap") && "opacity-50 transition-opacity hover:opacity-100")} aria-label={s.name}>
			<Poster path={s.poster_path} alt={s.name} size="w154" />
		</Link>
	);
}

function Card({ f, fresh }: { f: Finding; fresh: boolean }) {
	const { t } = useTranslation("library");
	const { askAbout } = useChat();
	const qc = useQueryClient();
	const [remove, setRemove] = useState(false);
	const subject = f.kind === "season_gap" ? f.facts.show : f.kind === "user_collection_gap" ? f.facts.title : f.facts.film;
	const done = () => void qc.invalidateQueries({ queryKey: ["collection"] });
	const failed = (e: unknown) => toast({ title: t("collection.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
	const dismiss = useMutation({ mutationFn: (scope: boolean) => endpoints.dismissFinding(f.key, scope), onSuccess: done, onError: failed });
	const check = useMutation({
		mutationFn: () => endpoints.cullCheck(f.key),
		onSuccess: (r) => {
			if (r.ok) setRemove(true);
			else {
				toast({ title: t("collection.closed"), description: t(`collection.refused.${r.reason}`) });
				done();
			}
		},
		onError: failed,
	});
	const wider = f.kind === "collection_gap" ? "noMoreSeries" : f.kind === "maker_gap" ? "noMoreDirector" : f.kind === "season_gap" ? "notThisShow" : f.kind === "user_collection_gap" ? "noMoreUserCollection" : undefined;
	const ask = (
		<Button size="sm" variant="ghost" onClick={() => askAbout(t("collection.askPrompt", { key: f.key, name: subject.name }))}>
			<MessageSquarePlus />
			{t("collection.ask")}
		</Button>
	);
	return (
		<li className="surface-card flex gap-3 rounded-xl p-3">
			<Posters f={f} />
			<div className="flex min-w-0 flex-1 flex-col gap-1.5">
				<p className="display text-lg leading-tight">
					<TitleLink s={subject} owned={f.kind === "season_gap" || f.kind === "cull"} />
					{fresh && <span className="ml-2 align-middle rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary">{t("collection.new")}</span>}
				</p>
				<FactLine f={f} />
				{f.why && <p className="md border-l-2 border-line pl-3 text-sm text-muted-foreground">{f.why}</p>}
				<div className="mt-auto flex flex-wrap gap-2 pt-1">
					{f.kind === "cull" ? (
						<>
							<Button size="sm" variant="destructive" disabled={check.isPending} onClick={() => check.mutate()}>
								{check.isPending ? <Spinner /> : <Trash2 />}
								{t("collection.remove")}
							</Button>
							<Button size="sm" variant="outline" disabled={dismiss.isPending} onClick={() => dismiss.mutate(false)}>
								<ShieldCheck />
								{t("collection.keep")}
							</Button>
							{ask}
							<RemoveDialog title={{ id: f.title_id, kind: "movie", media_class: "movie", name: f.facts.film.name, year: f.facts.film.year ?? null }} open={remove} onOpenChange={setRemove} cull={f.key} />
						</>
					) : (
						<>
							<Button asChild size="sm">
								<Link to={`/trends?title=${encodeURIComponent(f.title_id)}${f.kind === "season_gap" ? `&season=${f.facts.season}` : ""}`}>
									<Search />
									{t("collection.findReleases")}
								</Link>
							</Button>
							{f.kind === "season_gap" && f.facts.followable && (
								<Button size="sm" variant="outline" onClick={() => askAbout(t("collection.followPrompt", { name: f.facts.show.name, id: f.title_id }))}>
									<Rss />
									{t("collection.follow")}
								</Button>
							)}
							{ask}
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button size="sm" variant="ghost" disabled={dismiss.isPending}>
										<ThumbsDown />
										{t("collection.notInterested")}
										<ChevronDown />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="start">
									<DropdownMenuItem onClick={() => dismiss.mutate(false)}>{t("collection.notThisOne")}</DropdownMenuItem>
									{wider && <DropdownMenuItem onClick={() => dismiss.mutate(true)}>{t(`collection.${wider}`)}</DropdownMenuItem>}
								</DropdownMenuContent>
							</DropdownMenu>
						</>
					)}
				</div>
			</div>
		</li>
	);
}

function Part({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="space-y-3">
			<h2 className="display text-xl">{title}</h2>
			<ul className="space-y-3">{children}</ul>
		</section>
	);
}

/** Dismissed findings, folded, each with Undo. */
function Dismissed({ rows }: { rows: Row[] }) {
	const { t } = useTranslation("library");
	const qc = useQueryClient();
	const [open, setOpen] = useState(false);
	const restore = useMutation({
		mutationFn: endpoints.restoreFinding,
		onSuccess: (r) => {
			if (!r.shown) toast({ title: t("collection.restoredLater") });
			void qc.invalidateQueries({ queryKey: ["collection"] });
		},
		onError: (e) => toast({ title: t("collection.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	// A finding dismissed with its series, director or show is listed once, as the wider dismissal.
	const covered = new Set(rows.filter(isScope).map((r) => (r.facts as ScopeFacts).key));
	const shown = rows.filter((r) => isScope(r) || !covered.has(r.key));
	if (!shown.length) return null;
	const label = (r: Row) => {
		if (isScope(r)) {
			const s = r.facts as ScopeFacts;
			return t(`collection.scopes.${s.scope}`, { name: s.name });
		}
		const f = r as Finding;
		const s = f.kind === "season_gap" ? f.facts.show : f.kind === "user_collection_gap" ? f.facts.title : f.facts.film;
		return f.kind === "season_gap" ? t("collection.dismissedSeason", { name: s.name, season: f.facts.season }) : s.name;
	};
	return (
		<section className="border-t border-line pt-4">
			<Button variant="ghost" size="sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
				<ChevronDown className={cn("transition-transform", !open && "-rotate-90")} />
				{t("collection.dismissed", { count: shown.length })}
			</Button>
			{open && (
				<ul className="mt-2 space-y-1 text-sm">
					{shown.map((r) => (
						<li key={r.key} className="flex items-center gap-2">
							<span className="min-w-0 flex-1 truncate">{label(r)}</span>
							<Button variant="ghost" size="sm" disabled={restore.isPending} onClick={() => restore.mutate(r.key)}>
								<Undo2 />
								{t("collection.undo")}
							</Button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/** Library → Collection (docs/collection-curator.md §5): what the shelf lacks and what nobody watches, a few a week. */
export function CollectionTab() {
	const { t } = useTranslation("library");
	const qc = useQueryClient();
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["collection"], queryFn: endpoints.collection });
	// What was shown after this browser's previous visit is new; this visit counts from now.
	const [seen] = useState(() => {
		try {
			return localStorage.getItem(SEEN_KEY) ?? "";
		} catch {
			return "";
		}
	});
	useEffect(() => {
		try {
			localStorage.setItem(SEEN_KEY, new Date().toISOString());
		} catch {
			// No storage: every finding of the week is marked new.
		}
	}, []);
	const look = useMutation({
		mutationFn: endpoints.lookAtCollection,
		onSuccess: (r) => {
			// A look that was not counted (the cap, no model, an answer that could not be used) failed; it can be asked again.
			toast(r.counted ? { title: t("collection.looked"), description: r.text } : { title: t("collection.lookFailed"), description: r.text, variant: "destructive" });
			void qc.invalidateQueries({ queryKey: ["collection"] });
		},
		onError: (e) => toast({ title: t("collection.lookFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	if (isLoading) return <Loading />;
	if (error || !data) return <ErrorState error={error} onRetry={() => refetch()} />;
	const shown = data.findings.filter((f): f is Finding => f.state === "shown" && !isScope(f));
	const week = shown.filter((f) => f.shown_at && Date.now() - Date.parse(f.shown_at) < WEEK_MS).length;
	const missing = shown.filter((f) => f.kind !== "cull");
	const space = shown.filter((f) => f.kind === "cull");
	const fresh = (f: Finding) => !!f.shown_at && f.shown_at > seen;
	const top = [data.looked_at ? t("collection.newThisWeek", { count: week }) : "", data.looked_at ? t("collection.lookedOn", { date: dateText(data.looked_at) }) : t("collection.neverLooked"), !data.due && data.next_look ? t("collection.nextLook", { date: dateText(data.next_look) }) : ""].filter(Boolean);
	return (
		<div className="mx-auto max-w-3xl space-y-6">
			<div className="flex flex-wrap items-center gap-3">
				<p className="text-sm text-muted-foreground">{top.join(" · ")}</p>
				{data.due && (
					<Button size="sm" className="ml-auto" disabled={look.isPending} onClick={() => look.mutate()}>
						{look.isPending ? <Spinner /> : <Telescope />}
						{t("collection.lookNow")}
					</Button>
				)}
			</div>
			{!data.media_server && <p className="text-xs text-muted-foreground">{t("collection.noServer")}</p>}
			{!shown.length ? (
				<Empty icon={<Library />} title={t("collection.empty")} />
			) : (
				<>
					{missing.length > 0 && (
						<Part title={t("collection.missing")}>
							{missing.map((f) => (
								<Card key={f.key} f={f} fresh={fresh(f)} />
							))}
						</Part>
					)}
					{space.length > 0 && (
						<Part title={t("collection.space")}>
							{space.map((f) => (
								<Card key={f.key} f={f} fresh={fresh(f)} />
							))}
						</Part>
					)}
				</>
			)}
			<Dismissed rows={data.findings.filter((f) => f.state === "dismissed")} />
		</div>
	);
}
