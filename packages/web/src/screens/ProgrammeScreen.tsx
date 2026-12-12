import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, MessageSquarePlus, Newspaper, RotateCcw, Search } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router";
import { Poster } from "../components/common/Poster";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { Button } from "../components/ui/button";
import { ApiError, endpoints } from "../lib/api";
import { useChat } from "../lib/chat";
import { intlLocale } from "../lib/i18n";
import type { Programme } from "../lib/types";
import { episodeLabel, formatBytes, formatDateTime } from "../lib/utils";

/** The issue this browser last opened: the Library's line about it shrinks once it is read (docs/weekly-programme.md §6.2). */
export const OPENED_KEY = "reelix.programme.opened";

const REF = /\{([a-z]+:[^{}\s]+)\}/g;

/** An issue's key is a local date; shown as that day. */
const keyDate = (key: string) => new Date(`${key}T12:00:00`);
const dateText = (d: Date | string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(intlLocale(), o).format(typeof d === "string" ? new Date(d) : d);

/** The model's words: plain text, title ids in braces made into names that open the title. */
function Prose({ text, names }: { text: string; names: Record<string, string> }) {
	const parts: ReactNode[] = [];
	let last = 0;
	for (const m of text.matchAll(REF)) {
		parts.push(text.slice(last, m.index));
		const id = m[1]!;
		parts.push(
			<Link key={`${id}-${m.index}`} to={`/library/${encodeURIComponent(id)}`} className="underline decoration-primary/50 underline-offset-2 hover:decoration-primary">
				{names[id] ?? id}
			</Link>,
		);
		last = m.index + m[0].length;
	}
	parts.push(text.slice(last));
	return <>{parts}</>;
}

function useProgrammeHeadline() {
	const { t } = useTranslation("library");
	return (p: Programme): ReactNode =>
		p.prose?.headline ? <Prose text={p.prose.headline} names={p.prose.names} /> : p.facts.quiet ? t("programme.quiet") : t("programme.plainHeadline", { date: dateText(p.facts.week.from, { day: "numeric", month: "long" }) });
}

function Part({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="border-t border-line pt-5">
			<h2 className="display mb-3 text-xl">{title}</h2>
			{children}
		</section>
	);
}

function Arrived({ p }: { p: Programme }) {
	const { t } = useTranslation("library");
	const f = p.facts;
	if (!f.arrived.length) return null;
	return (
		<Part title={t("programme.arrived")}>
			{/* A row that scrolls sideways on a phone; it wraps where there is room. */}
			<ul className="-mx-1 flex gap-3 overflow-x-auto px-1 pb-2 sm:flex-wrap sm:overflow-visible">
				{f.arrived.map((a, i) => {
					const body = (
						<>
							<Poster path={a.poster_path} alt={a.name} size="w185" />
							<p className="mt-1.5 line-clamp-2 text-sm font-medium leading-tight">{a.name}</p>
							<p className="text-xs text-muted-foreground">{[a.year, episodeLabel(a.episodes)].filter(Boolean).join(" · ")}</p>
						</>
					);
					return (
						<li key={a.id ?? `${a.name}-${i}`} className="w-28 shrink-0">
							{a.id ? (
								<Link to={`/library/${encodeURIComponent(a.id)}`} className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
									{body}
								</Link>
							) : (
								body
							)}
						</li>
					);
				})}
			</ul>
			{f.arrived_more > 0 && <p className="mt-2 text-sm text-muted-foreground">{t("programme.arrivedMore", { count: f.arrived_more })}</p>}
		</Part>
	);
}

function NextWeek({ p }: { p: Programme }) {
	const { t } = useTranslation("library");
	if (!p.facts.airing.length) return null;
	return (
		<Part title={t("programme.next")}>
			<ul className="space-y-1.5 text-sm">
				{p.facts.airing.map((e) => (
					<li key={`${e.title_id}-${e.season}-${e.episode}`} className="flex gap-3">
						<span className="w-24 shrink-0 text-muted-foreground">{dateText(keyDate(e.air_date), { weekday: "short", day: "numeric" })}</span>
						<Link to={`/library/${encodeURIComponent(e.title_id)}`} className="min-w-0 hover:underline">
							{e.name} <span className="text-muted-foreground">{episodeLabel([e])}</span>
						</Link>
					</li>
				))}
			</ul>
		</Part>
	);
}

function Pick({ p }: { p: Programme }) {
	const { t } = useTranslation("library");
	const { askAbout } = useChat();
	const pick = p.facts.pick;
	if (!pick) return null;
	const why = p.prose?.why ? <Prose text={p.prose.why} names={p.prose.names} /> : pick.reason;
	return (
		<Part title={t("programme.pick")}>
			<div className="feature flex gap-4 p-3 md:p-5">
				<Link to={`/trends?title=${encodeURIComponent(pick.id)}`} className="w-24 shrink-0 md:w-32" aria-label={pick.name}>
					<Poster path={pick.poster_path} alt={pick.name} size="w342" />
				</Link>
				<div className="flex min-w-0 flex-1 flex-col gap-2">
					<p className="display text-xl leading-tight md:text-2xl">
						{pick.name} {pick.year && <span className="text-muted-foreground">({pick.year})</span>}
					</p>
					{why && <p className="md text-muted-foreground">{why}</p>}
					<div className="mt-auto flex flex-wrap gap-2 pt-1">
						<Button asChild size="sm">
							<Link to={`/trends?title=${encodeURIComponent(pick.id)}`}>
								<Search />
								{t("programme.findReleases")}
							</Link>
						</Button>
						<Button size="sm" variant="outline" onClick={() => askAbout(t("programme.notForMePrompt", { name: pick.name, year: pick.year ?? "?", id: pick.id }))}>
							<MessageSquarePlus />
							{t("programme.notForMe")}
						</Button>
					</div>
				</div>
			</div>
		</Part>
	);
}

function Leaving({ p }: { p: Programme }) {
	const { t } = useTranslation("library");
	const [restored, setRestored] = useState<Set<number>>(new Set());
	const restore = useMutation({
		mutationFn: (id: number) => endpoints.restoreRemoved([id]),
		onSuccess: (r, id) => {
			if (r.failed.length) toast({ title: t("programme.restoreFailed"), description: r.failed.map((f) => f.error).join("; "), variant: "destructive" });
			else setRestored((s) => new Set(s).add(id));
		},
		onError: (e) => toast({ title: t("programme.restoreFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	if (!p.facts.leaving.length) return null;
	return (
		<Part title={t("programme.leaving")}>
			<ul className="divide-y divide-line">
				{p.facts.leaving.map((e) => (
					<li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
						<div className="min-w-0 flex-1">
							<p className="truncate text-sm font-medium">{e.name}</p>
							<p className="truncate text-xs text-muted-foreground">
								{e.file} · {formatBytes(e.bytes)} · {t("programme.leavesOn", { date: dateText(e.expires_at, { weekday: "short", day: "numeric", month: "short" }) })}
							</p>
						</div>
						{restored.has(e.id) ? (
							<span className="text-xs text-success">{t("programme.restored")}</span>
						) : (
							<Button size="sm" variant="outline" disabled={restore.isPending} onClick={() => restore.mutate(e.id)}>
								{restore.isPending && restore.variables === e.id ? <Spinner /> : <RotateCcw />}
								{t("programme.restore")}
							</Button>
						)}
					</li>
				))}
			</ul>
		</Part>
	);
}

function House({ p }: { p: Programme }) {
	const { t } = useTranslation("library");
	const h = p.facts.house;
	const change = h.free_change ? t(h.free_change > 0 ? "programme.freeUp" : "programme.freeDown", { size: formatBytes(Math.abs(h.free_change)) }) : "";
	return (
		<Part title={t("programme.house")}>
			<ul className="space-y-1 text-xs text-muted-foreground">
				{h.free !== undefined && <li>{[t("programme.free", { size: formatBytes(h.free) }), change].filter(Boolean).join(" · ")}</li>}
				<li>{t("programme.downloaded", { size: formatBytes(h.downloaded) })}</li>
				<li>{t("programme.trash", { size: formatBytes(h.trash_bytes) })}</li>
				{h.trackers !== undefined && (
					<li>
						<Link to="/plugins/sites" className="hover:text-foreground hover:underline">
							{h.trackers ? t("programme.trackers", { count: h.trackers }) : t("programme.trackersNone")}
						</Link>
					</li>
				)}
				{!!h.collection && (
					<li>
						<Link to="/library?tab=collection" className="hover:text-foreground hover:underline">
							{t("programme.collection", { count: h.collection })}
						</Link>
					</li>
				)}
				{h.waiting > 0 && (
					<li>
						<Link to="/inbox" className="hover:text-foreground hover:underline">
							{t("programme.waiting", { count: h.waiting })}
						</Link>
					</li>
				)}
			</ul>
		</Part>
	);
}

function NoIssue() {
	const { t } = useTranslation("library");
	const qc = useQueryClient();
	const jobs = useQuery({ queryKey: ["jobs"], queryFn: endpoints.jobs });
	const next = jobs.data?.jobs.find((j) => j.id === "programme")?.next_run_at;
	const make = useMutation({
		mutationFn: endpoints.makeProgramme,
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: ["programme"] });
			void qc.invalidateQueries({ queryKey: ["programmes"] });
		},
		onError: (e) => toast({ title: t("programme.makeFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	return (
		<Empty icon={<Newspaper />} title={t("programme.empty")}>
			<p>{t("programme.emptyHint")}</p>
			{jobs.data && <p className="mt-2">{next ? t("programme.firstComes", { when: formatDateTime(next) }) : t("programme.off")}</p>}
			{(!jobs.data || next) && (
				<Button className="mt-4" disabled={make.isPending} onClick={() => make.mutate()}>
					{make.isPending && <Spinner />}
					{t("programme.makeNow")}
				</Button>
			)}
		</Empty>
	);
}

/** The weekly programme (docs/weekly-programme.md §6.1): the latest issue at /programme, one issue at /programme/<id>. */
export function ProgrammeScreen() {
	const { id } = useParams();
	const { t } = useTranslation("library");
	const headline = useProgrammeHeadline();
	const issue = useQuery({ queryKey: ["programme", id ?? "latest"], queryFn: () => endpoints.programme(id), retry: false });
	const list = useQuery({ queryKey: ["programmes"], queryFn: endpoints.programmes });
	const p = issue.data;
	useEffect(() => {
		if (!p) return;
		try {
			localStorage.setItem(OPENED_KEY, p.id);
		} catch {
			// No storage (a private window): the Library's line stays full.
		}
	}, [p]);
	const missing = issue.error instanceof ApiError && issue.error.code === "not_found";
	const all = list.data ?? [];
	const at = p ? all.findIndex((x) => x.id === p.id) : -1;
	const newer = at > 0 ? all[at - 1] : undefined;
	const older = at >= 0 ? all[at + 1] : undefined;
	const lead = p?.prose?.lead;

	return (
		<Screen title={t("programme.title")} subtitle={p ? t("programme.issue", { number: p.number, date: dateText(keyDate(p.id), { weekday: "long", day: "numeric", month: "long", year: "numeric" }) }) : undefined}>
			<div className="mx-auto max-w-2xl">
				{issue.isLoading ? (
					<Loading />
				) : missing ? (
					id ? <Empty icon={<Newspaper />} title={t("programme.notFound")} /> : <NoIssue />
				) : issue.error ? (
					<ErrorState error={issue.error} onRetry={() => issue.refetch()} />
				) : p ? (
					<article className="space-y-6">
						{(older || newer) && (
							<nav className="flex items-center justify-between gap-2 text-sm" aria-label={t("programme.earlier")}>
								{older ? (
									<Link to={`/programme/${older.id}`} className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground">
										<ChevronLeft className="size-4" /> {t("programme.previous")}
									</Link>
								) : (
									<span />
								)}
								{newer && (
									<Link to={`/programme/${newer.id}`} className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground">
										{t("programme.nextIssue")} <ChevronRight className="size-4" />
									</Link>
								)}
							</nav>
						)}
						<header className="space-y-3">
							<h2 className="md text-balance text-2xl font-semibold leading-snug md:text-3xl">{headline(p)}</h2>
							{lead && p.prose && (
								<p className="md text-muted-foreground">
									<Prose text={lead} names={p.prose.names} />
								</p>
							)}
						</header>
						<Arrived p={p} />
						<NextWeek p={p} />
						<Pick p={p} />
						<Leaving p={p} />
						<House p={p} />
						{all.length > 1 && (
							<Part title={t("programme.earlier")}>
								<ul className="space-y-1.5 text-sm">
									{all.map((x) => (
										<li key={x.id}>
											<Link to={`/programme/${x.id}`} aria-current={x.id === p.id ? "page" : undefined} className="flex gap-3 hover:underline aria-[current=page]:font-semibold">
												<span className="w-28 shrink-0 text-muted-foreground">
													{t("programme.number", { number: x.number })} · {dateText(keyDate(x.id), { day: "numeric", month: "short" })}
												</span>
												<span className="min-w-0 truncate">{x.quiet ? t("programme.quiet") : x.headline}</span>
											</Link>
										</li>
									))}
								</ul>
							</Part>
						)}
					</article>
				) : null}
			</div>
		</Screen>
	);
}
