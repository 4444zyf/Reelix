import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, Layers, MessageCircleQuestion, Plus, RefreshCw, Rss, X } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Badge } from "../components/common/Badge";
import { FoldSection } from "../components/common/FoldSection";
import { Poster } from "../components/common/Poster";
import { Screen, ScreenAnchor } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { useDismissFinding } from "../components/media/FindingCard";
import { FollowItem, followState, useFollows } from "../components/media/Follows";
import { QuietLine } from "../components/media/QuietLine";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { endpoints, runOp } from "../lib/api";
import { useChat } from "../lib/chat";
import { discoverHref, runs, titleHref, useCuratorFindings } from "../lib/curator";
import { intlLocale } from "../lib/i18n";
import type { Finding, FollowAiring } from "../lib/types";
import { titleLabel } from "../lib/utils";

type Outcome = { result: "grabbed" | "needs_agent" | "nothing" | "error" };
type CheckResult = { due: Outcome[]; refresh_errors: { follow: string; error: string }[] };
type Tab = "active" | "paused" | "finished" | "all";
type SeasonGap = Extract<Finding, { kind: "season_gap" }>;

/** How many upcoming rows show before "Show more", so the follows stay above the fold. */
const UPCOMING_CAP = 5;

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const dayLabel = (day: string) => new Intl.DateTimeFormat(intlLocale(), { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));

function Upcoming({ rows, today, tz }: { rows: FollowAiring[]; today: string; tz: string }) {
	const { t } = useTranslation("media");
	const [all, setAll] = useState(false);
	const listId = useId();
	const shown = all ? rows : rows.slice(0, UPCOMING_CAP);
	const days = [...new Set(shown.map((r) => r.air_date))];
	const end = addDays(today, 6);
	return (
		<FoldSection id="upcoming" defaultOpen icon={<CalendarDays />} title={t("following.upcoming.title")} meta={t("following.upcoming.meta", { count: rows.length })} end={<span className="tabular-nums max-sm:hidden">{t("following.upcoming.range", { from: dayLabel(today), to: dayLabel(end) })}</span>}>
			<div id={listId} className="grid gap-2.5">
				{days.map((day) => (
					<div key={day} className="grid grid-cols-[92px_1fr] items-start gap-3 max-md:grid-cols-1 max-md:gap-0.5">
						<p className="pt-[7px] text-xs leading-tight text-muted-foreground max-md:flex max-md:gap-1.5 max-md:pt-0">
							<b className={day === today ? "block text-[13px] font-semibold text-primary max-md:inline" : "block text-[13px] font-semibold text-foreground max-md:inline"}>{day === today ? t("following.upcoming.today") : dayLabel(day).split(" ")[0]}</b>
							{dayLabel(day)}
						</p>
						<ul>
							{shown
								.filter((r) => r.air_date === day)
								.map((r) => (
									<li key={`${r.title_id}-${r.season}-${r.episode}`}>
										<Link to={titleHref(r.title_id)} className="flex min-h-10 items-center gap-2.5 rounded-md px-2 py-1 hover:bg-surface-hover">
											<span className="w-[22px] shrink-0" aria-hidden>
												<Poster path={r.poster_path} alt="" size="w92" className="rounded-sm" />
											</span>
											<span className="min-w-0 truncate text-sm font-semibold">{r.title_name}</span>
											<span className="shrink-0 font-mono text-xs text-muted-foreground">{t("following.upcoming.code", { season: r.season, episode: r.episode })}</span>
											<span className="ml-auto shrink-0">{r.state === "grabbed" ? <Badge tone="info">{t("following.upcoming.grabbed")}</Badge> : <Badge className="border border-border bg-transparent text-muted-foreground">{t("following.upcoming.wanted")}</Badge>}</span>
										</Link>
									</li>
								))}
						</ul>
					</div>
				))}
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-3">
				{rows.length > UPCOMING_CAP && (
					<Button variant="ghost" size="sm" className="h-8" aria-expanded={all} aria-controls={listId} onClick={() => setAll((a) => !a)}>
						{all ? t("following.upcoming.less") : t("following.upcoming.more", { count: rows.length - UPCOMING_CAP })}
					</Button>
				)}
				<p className="text-xs text-muted-foreground">{t("following.upcoming.tz", { tz })}</p>
			</div>
		</FoldSection>
	);
}

/** One show with missing seasons: a line per season with its own Find, Follow only where it makes sense, Ask, Not interested. */
function MissingShow({ gaps, followed }: { gaps: SeasonGap[]; followed: boolean }) {
	const { t } = useTranslation(["media", "library"]);
	const { askAbout } = useChat();
	const dismiss = useDismissFinding();
	const show = gaps[0]!.facts.show;
	const followable = gaps.some((g) => g.facts.followable);
	return (
		<li className="grid grid-cols-[40px_1fr_auto] items-start gap-3 border-t border-line py-3 first:border-t-0 max-sm:grid-cols-[40px_1fr]">
			<Link to={titleHref(show.title_id)} className="w-10" tabIndex={-1} aria-hidden>
				<Poster path={show.poster_path} alt="" size="w92" className="rounded-sm" />
			</Link>
			<div className="min-w-0">
				<p className="flex flex-wrap items-center gap-2">
					<Link to={titleHref(show.title_id)} className="text-sm font-semibold hover:underline">
						{show.name}
					</Link>
					{show.year ? <span className="text-xs text-muted-foreground tabular-nums">{show.year}</span> : null}
					{followed && <Badge tone="success">{t("following.missingSeasons.following")}</Badge>}
				</p>
				<ul className="mt-1 space-y-0.5 text-[13px] text-muted-foreground">
					{gaps.map((g) => (
						<li key={g.key}>
							{t("following.missingSeasons.season", { n: g.facts.season })} · {g.facts.whole ? t("following.missingSeasons.whole", { count: g.facts.episodes }) : t("following.missingSeasons.partial", { list: runs(g.facts.missing) })} ·{" "}
							<Link to={discoverHref(g.title_id, g.facts.season)} className="font-medium text-primary underline-offset-4 hover:underline">
								{t("following.missingSeasons.find", { n: g.facts.season })}
							</Link>
						</li>
					))}
				</ul>
			</div>
			<div className="flex items-center justify-end gap-1 max-sm:col-span-2">
				{!followed &&
					(followable ? (
						<Button size="sm" variant="outline" className="h-8" onClick={() => askAbout(t("following.missingSeasons.followPrompt", { id: show.title_id, n: gaps[0]!.facts.season }))}>
							<Rss />
							{t("library:collection.follow")}
						</Button>
					) : (
						<span className="text-xs text-muted-foreground">{t("following.missingSeasons.ended")}</span>
					))}
				<Button size="icon" variant="ghost" className="size-8 max-md:size-10" aria-label={t("library:collection.ask")} title={t("library:collection.ask")} onClick={() => askAbout(t("following.missingSeasons.askPrompt", { key: gaps[0]!.key }))}>
					<MessageCircleQuestion />
				</Button>
				<Button size="icon" variant="ghost" className="size-8 max-md:size-10" aria-label={t("library:collection.notInterested")} title={t("library:collection.notInterested")} disabled={dismiss.isPending} onClick={() => dismiss.mutate({ key: gaps[0]!.key, scope: true })}>
					<X />
				</Button>
			</div>
		</li>
	);
}

/** Missing seasons of owned shows, folded; renders even with no follows, and keeps Undo reachable when only dismissed ones remain. */
function MissingSeasons({ followedIds }: { followedIds: Set<string> }) {
	const { t } = useTranslation("media");
	const { byKind, dismissedByKind, isSuccess } = useCuratorFindings();
	const shows = useMemo(() => {
		const m = new Map<string, SeasonGap[]>();
		for (const g of byKind.seasonGaps) m.set(g.title_id, [...(m.get(g.title_id) ?? []), g]);
		return [...m.values()].map((gs) => gs.sort((a, b) => a.facts.season - b.facts.season));
	}, [byKind.seasonGaps]);
	const dismissed = dismissedByKind.season;
	if (!isSuccess) return null;
	if (!shows.length) return dismissed.length ? <QuietLine id="missing" items={dismissed} lead={t("following.missingSeasons.nothing")} className="mb-2" /> : null;
	const whole = byKind.seasonGaps.filter((g) => g.facts.whole).length;
	const episodes = byKind.seasonGaps.filter((g) => !g.facts.whole).reduce((n, g) => n + g.facts.missing.length, 0);
	return (
		<FoldSection id="missing" icon={<Layers />} title={t("following.missingSeasons.title")} meta={t("following.missingSeasons.meta", { count: shows.length, seasons: whole, episodes })} end={dismissed.length ? <QuietLine items={dismissed} /> : undefined}>
			<ul>
				{shows.map((gs) => (
					<MissingShow key={gs[0]!.title_id} gaps={gs} followed={followedIds.has(gs[0]!.title_id)} />
				))}
			</ul>
		</FoldSection>
	);
}

/** Every followed show (docs/ui-redesign-opus.md §5.3): Upcoming first, Missing seasons folded, then the follows by state. */
export function FollowingScreen() {
	const { t } = useTranslation(["media", "common"]);
	const qc = useQueryClient();
	const { askAbout } = useChat();
	const { data, isLoading, error, refetch } = useFollows();
	const curator = useCuratorFindings();
	// Server-computed calendar so web and Chat always share the same timezone and dedupe rules (M4).
	const calendar = useQuery({ queryKey: ["follows", "upcoming"], queryFn: () => endpoints.followsUpcoming(7), staleTime: 60_000 });
	const tz = calendar.data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const today = calendar.data?.from ?? new Date().toISOString().slice(0, 10);
	const soon = calendar.data?.upcoming ?? [];
	const [tab, setTab] = useState<Tab>("active");
	const [q, setQ] = useState("");
	const [checking, setChecking] = useState(false);
	const follows = data ?? [];
	const list = useMemo(() => {
		const needle = q.trim().toLowerCase();
		return follows.filter((f) => (tab === "all" || followState(f) === tab) && (!needle || f.title.name.toLowerCase().includes(needle)));
	}, [follows, tab, q]);
	const counts: Record<Tab, number> = { active: 0, paused: 0, finished: 0, all: follows.length };
	for (const f of follows) counts[followState(f)]++;
	const followedIds = useMemo(() => new Set(follows.filter((f) => Number(f.active)).map((f) => f.title_id)), [follows]);

	const check = async () => {
		setChecking(true);
		try {
			const { due, refresh_errors } = (await runOp<CheckResult>("follow.check", { refresh: true })).output;
			const n = (r: Outcome["result"]) => due.filter((o) => o.result === r).length;
			const errors = n("error");
			const said = due.length
				? t("following.checkedDetail", { grabbed: n("grabbed"), agent: n("needs_agent"), nothing: n("nothing") }) + (errors ? ` ${t("following.checkedErrors", { count: errors })}` : "")
				: t("following.nothingDue");
			toast({
				title: t("following.checked"),
				description: refresh_errors.length ? `${said} ${t("following.refreshFailed", { count: refresh_errors.length })}` : said,
				variant: errors || refresh_errors.length ? "destructive" : undefined,
			});
			await qc.invalidateQueries({ queryKey: ["follows"] });
		} catch (e) {
			toast({ title: t("following.notChecked"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setChecking(false);
		}
	};

	return (
		<Screen
			title={t("following.title")}
			subtitle={follows.length ? t("following.subtitle", { count: counts.all, active: counts.active }) : t("following.subtitleEmpty")}
			actions={(scrolled) => (
				<>
					<Button variant="outline" size={scrolled ? "sm" : "default"} onClick={check} disabled={checking} aria-label={t("following.check")}>
						{checking ? <Spinner /> : <RefreshCw />}
						<span className="hidden sm:inline">{t("following.check")}</span>
					</Button>
					<Button size={scrolled ? "sm" : "default"} onClick={() => askAbout(t("following.askFollow"))} aria-label={t("following.add")}>
						<Plus />
						<span className="hidden sm:inline">{t("following.add")}</span>
					</Button>
				</>
			)}
			toolbar={
				<div className="flex flex-wrap items-center gap-2">
					<Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
						<TabsList aria-label={t("following.tabsLabel")} className="max-w-full justify-start overflow-x-auto">
							{(["active", "paused", "finished", "all"] as const).map((k) => (
								<TabsTrigger key={k} value={k}>
									{t(`following.tabs.${k}`)}
									{data && <span className="ml-1.5 tabular-nums text-muted-foreground">{counts[k]}</span>}
								</TabsTrigger>
							))}
						</TabsList>
					</Tabs>
					<Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("following.search")} aria-label={t("following.search")} className="h-10 w-full sm:w-60" />
				</div>
			}
		>
			<div className="mb-5 grid gap-3 empty:hidden">
				<ScreenAnchor id="missing" ready={curator.isSuccess && !isLoading} />
				{soon.length > 0 && <Upcoming rows={soon} today={today} tz={tz} />}
				<MissingSeasons followedIds={followedIds} />
			</div>
			{isLoading ? (
				<Loading />
			) : error ? (
				<ErrorState error={error} onRetry={() => refetch()} />
			) : list.length === 0 ? (
				<Empty icon={<Rss />} title={!follows.length ? t("following.empty") : q.trim() ? t("following.noMatch") : t(`following.emptyTab.${tab as "active" | "paused" | "finished"}`)}>
					{!follows.length && (
						<>
							<p>{t("following.emptyHint")}</p>
							<Button className="mt-4" onClick={() => askAbout(t("following.askFollow"))}>
								<Plus />
								{t("following.add")}
							</Button>
						</>
					)}
				</Empty>
			) : (
				<ul className="divide-y divide-line">
					{list.map((f) => (
						<li key={f.id} className="flex gap-4 py-4 first:pt-1">
							<Link to={titleHref(f.title_id)} className="hidden w-20 shrink-0 self-start sm:block" tabIndex={-1} aria-hidden>
								<Poster path={f.title.poster_path} alt="" size="w185" className="rounded-md" />
							</Link>
							<div className="min-w-0 flex-1">
								<h2 className="display truncate text-xl">
									<Link to={titleHref(f.title_id)} className="hover:text-primary">
										{titleLabel(f.title)}
									</Link>
								</h2>
								<FollowItem f={f} className="mt-1.5" />
							</div>
						</li>
					))}
				</ul>
			)}
		</Screen>
	);
}
