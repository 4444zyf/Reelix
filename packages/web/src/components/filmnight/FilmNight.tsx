import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, ExternalLink, Popcorn, RefreshCw, Star, Vote, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ApiError, endpoints } from "../../lib/api";
import { intlLocale } from "../../lib/i18n";
import type { FilmNight, FilmNightCandidate, FilmNightState } from "../../lib/types";
import { cn } from "../../lib/utils";
import { CardShell } from "../cards/CardShell";
import { ProgressCard } from "../cards/ProgressCard";
import { Badge, type Tone } from "../common/Badge";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { LedgerEntry } from "../common/LedgerEntry";
import { Poster } from "../common/Poster";
import { ErrorState, Loading, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { PlayCard } from "../media/PlayButton";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

/*
 * A film night (docs/film-night.md §1, §7): the chat card and the page /film-night/<id> show the same facts, the page
 * larger, with the ballots and the record. Opening voting and copying invitations happen here only.
 */

const VOTED = 3;
const TONES: Record<FilmNightState, Tone> = { draft: "muted", voting: "primary", decided: "info", ready: "success", done: "muted", cancelled: "muted" };

const fmt = (iso: string, zone: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(intlLocale(), { ...o, timeZone: zone }).format(new Date(iso));

export function useFilmNight(id: string) {
	return useQuery({ queryKey: ["film-night", id], queryFn: () => endpoints.filmNight(id), enabled: !!id, refetchInterval: 60_000 });
}

/** "Film night, Friday 11 December", built from the date in the server's zone. */
export function useFilmNightHeading() {
	const { t } = useTranslation("filmnight");
	return (f: FilmNight) => t("heading", { date: fmt(f.plan.starts_at, f.time_zone, { weekday: "long", day: "numeric", month: "long" }) });
}

function useLeft(iso: string) {
	const { t } = useTranslation("filmnight");
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	const ms = Date.parse(iso) - now;
	if (ms <= 0) return t("voting.closing");
	const h = Math.floor(ms / 3_600_000);
	return h >= 48 ? t("voting.leftDays", { count: Math.floor(h / 24) }) : h >= 1 ? t("voting.leftHours", { count: h }) : t("voting.leftMinutes", { count: Math.max(1, Math.round(ms / 60_000)) });
}

function FilmRow({ f, night, onSwap, compact }: { f: FilmNightCandidate; night: FilmNight; onSwap?: (f: FilmNightCandidate) => void; compact?: boolean }) {
	const { t } = useTranslation("filmnight");
	const p = night.plan;
	const counted = p.state !== "draft";
	const won = p.order?.[0] === f.position;
	const fallback = p.current === f.position && !won;
	const facts = [f.year, f.runtime ? t("film.minutes", { count: f.runtime }) : undefined, compact ? undefined : f.genres.join(", ")].filter(Boolean).join(" · ");
	return (
		<li className={cn("flex gap-3 rounded-lg p-2", won && "bg-primary/10 ring-1 ring-primary/40")}>
			<Link to={`/library/${encodeURIComponent(f.title_id)}`} className={cn("shrink-0", compact ? "w-14" : "w-20 md:w-24")} aria-label={f.name}>
				<Poster path={f.poster_path} alt={f.name} size="w185" />
			</Link>
			<div className="min-w-0 flex-1 space-y-1">
				<p className="font-medium leading-tight">
					{f.name} {facts && <span className="text-sm font-normal text-muted-foreground">· {facts}</span>}
				</p>
				<p className="text-sm text-muted-foreground">{f.reason}</p>
				<div className="flex flex-wrap gap-1.5">
					{won && <Badge tone="primary">{t("film.winner")}</Badge>}
					{fallback && <Badge tone="info">{t("film.fallback")}</Badge>}
					{f.owned && <Badge tone="success">{t("film.owned")}</Badge>}
					{f.available === "unknown" && <Badge tone="warning">{t("film.unknown", { note: f.available_note ?? "" })}</Badge>}
					{f.breaks.map((b) => (
						<Badge key={b} tone="warning">
							{t("film.breaks", { limit: b })}
						</Badge>
					))}
					{f.by_owner && <Badge tone="muted">{t("film.byOwner")}</Badge>}
					{counted && f.position <= VOTED && (
						<Badge tone={won ? "primary" : "default"}>
							{t("film.ticks", { count: night.count.ticks[f.position] ?? 0 })}
							{(night.count.favourites[f.position] ?? 0) > 0 && (
								<>
									{" · "}
									<Star className="size-3" aria-hidden /> {night.count.favourites[f.position]}
								</>
							)}
						</Badge>
					)}
				</div>
				{onSwap && (
					<Button size="sm" variant="ghost" className="-ml-2 h-8" onClick={() => onSwap(f)}>
						<RefreshCw />
						{t("actions.swap")}
					</Button>
				)}
			</div>
		</li>
	);
}

/** The owner's own ballot: their slot is always theirs (§5.4). */
function OwnerBallot({ night }: { night: FilmNight }) {
	const { t } = useTranslation("filmnight");
	const qc = useQueryClient();
	const mine = night.ballots.find((b) => b.owner);
	const [ticks, setTicks] = useState<number[]>(mine?.ticks ?? []);
	const [favourite, setFavourite] = useState<number | undefined>(mine?.favourite ?? undefined);
	const save = useMutation({
		mutationFn: () => endpoints.voteFilmNight(night.plan.id, ticks, favourite && ticks.includes(favourite) ? favourite : undefined),
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: ["film-night", night.plan.id] });
			toast({ title: t("ballot.saved") });
		},
		onError: (e) => toast({ title: t("failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	const films = night.candidates.filter((c) => c.position <= VOTED);
	return (
		<fieldset className="space-y-2 rounded-lg border border-line p-3">
			<legend className="px-1 text-sm font-medium">{mine?.cast_at ? t("ballot.yoursCast") : t("ballot.yours")}</legend>
			<ul className="space-y-1">
				{films.map((f) => {
					const ticked = ticks.includes(f.position);
					return (
						<li key={f.position} className="flex flex-wrap items-center gap-x-4">
							<label className="inline-flex min-h-9 items-center gap-2 text-sm">
								<input type="checkbox" className="size-4 accent-[var(--primary)]" checked={ticked} onChange={(e) => setTicks((x) => (e.target.checked ? [...x, f.position] : x.filter((p) => p !== f.position)))} />
								{f.name}
							</label>
							<label className={cn("inline-flex min-h-9 items-center gap-1.5 text-xs", !ticked && "text-muted-foreground")}>
								<input type="radio" name={`fav-${night.plan.id}`} className="size-4 accent-[var(--primary)]" disabled={!ticked} checked={favourite === f.position && ticked} onChange={() => setFavourite(f.position)} />
								{t("ballot.favourite")}
							</label>
						</li>
					);
				})}
			</ul>
			<Button size="sm" disabled={save.isPending} onClick={() => save.mutate()}>
				{save.isPending ? <Spinner /> : <Vote />}
				{t("ballot.save")}
			</Button>
		</fieldset>
	);
}

/** New invitations, shown to copy as one message: the old ones stop working (§5.1). */
function InvitationsDialog({ night, open, onOpenChange }: { night: FilmNight; open: boolean; onOpenChange: (o: boolean) => void }) {
	const { t } = useTranslation("filmnight");
	const heading = useFilmNightHeading();
	const make = useMutation({ mutationFn: () => endpoints.filmNightInvitations(night.plan.id) });
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (open) {
			setCopied(false);
			make.mutate();
		}
	}, [open]);
	const closes = fmt(night.plan.closes_at, night.time_zone, { weekday: "long", hour: "2-digit", minute: "2-digit" });
	const text = make.data ? [t("invitations.message", { heading: heading(night), closes }), ...make.data.invitations.map((i) => t("invitations.line", { number: i.number, url: i.url }))].join("\n") : "";
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="surface-card max-w-lg rounded-xl">
				<DialogHeader>
					<DialogTitle>{t("invitations.title")}</DialogTitle>
					<DialogDescription>{t("invitations.description")}</DialogDescription>
				</DialogHeader>
				{make.isPending ? (
					<Loading />
				) : make.error ? (
					<p className="text-sm text-destructive-foreground">{make.error instanceof Error ? make.error.message : String(make.error)}</p>
				) : (
					<textarea readOnly value={text} rows={Math.min(10, text.split("\n").length + 1)} className="w-full resize-none rounded-md border border-line bg-well p-2 font-mono text-xs" aria-label={t("invitations.title")} onFocus={(e) => e.currentTarget.select()} />
				)}
				<DialogFooter className="gap-2">
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						{t("actions.done")}
					</Button>
					<Button
						disabled={!text}
						onClick={async () => {
							try {
								await navigator.clipboard.writeText(text);
								setCopied(true);
							} catch {
								toast({ title: t("invitations.copyFailed"), variant: "destructive" });
							}
						}}
					>
						{copied ? <Check /> : <Copy />}
						{copied ? t("invitations.copied") : t("invitations.copy")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function Ready({ titleId }: { titleId: string }) {
	const play = useQuery({ queryKey: ["play", titleId], queryFn: () => endpoints.titlePlay(titleId) });
	return play.data ? <PlayCard target={play.data} /> : null;
}

/** What happens to the winner: the attempt under way, given-up films with why, or that nothing will be ready. */
function Progress({ night, full, readOnly }: { night: FilmNight; full?: boolean; readOnly?: boolean }) {
	const { t } = useTranslation("filmnight");
	const p = night.plan;
	const name = (pos: number) => night.candidates.find((c) => c.position === pos)?.name ?? String(pos);
	const shown = full ? night.attempts : night.attempts.filter((a) => a.position === p.current);
	return (
		<div className="space-y-2">
			{p.nobody_voted && <p className="text-sm text-muted-foreground">{t("decided.nobody")}</p>}
			{p.why && <p className="text-sm text-warning">{p.why}</p>}
			{shown.map((a) => (
				<div key={a.id} className="space-y-1">
					<p className="text-sm">
						<span className="font-medium">{name(a.position)}</span> · {t(`attempt.${a.state}`)}
						{a.why && <span className="text-muted-foreground"> · {a.why}</span>}
					</p>
					{a.hash && (a.state === "downloading" || full) && <ProgressCard hash={a.hash} readOnly={readOnly} />}
				</div>
			))}
			{p.current !== null && !night.attempts.some((a) => a.position === p.current) && p.state === "decided" && <p className="text-sm text-muted-foreground">{t("attempt.starting", { name: name(p.current) })}</p>}
		</div>
	);
}

/** The plan: its films, and what the owner can do now. `full` is the page; `onSwap` asks the agent for another film. */
export function FilmNightBody({ night, full, onSwap, readOnly }: { night: FilmNight; readOnly?: boolean; full?: boolean; onSwap?: (f: FilmNightCandidate) => void }) {
	const { t } = useTranslation("filmnight");
	const qc = useQueryClient();
	const p = night.plan;
	const [confirm, setConfirm] = useState<"open" | "close" | "cancel">();
	const [openingRevision, setOpeningRevision] = useState(p.revision);
	const [inviting, setInviting] = useState(false);
	const left = useLeft(p.closes_at);
	const refresh = () => qc.invalidateQueries({ queryKey: ["film-night", p.id] });
	const closes = fmt(p.closes_at, night.time_zone, { weekday: "long", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
	const starts = fmt(p.starts_at, night.time_zone, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
	const films = night.candidates.filter((c) => c.position <= VOTED);
	const reserves = night.candidates.filter((c) => c.position > VOTED);
	const guests = night.ballots.filter((b) => !b.owner);
	const fail = (e: unknown) => {
		if (e instanceof ApiError && e.code === "changed") void refresh();
		throw e;
	};
	const clear = useMutation({ mutationFn: (n: number) => endpoints.clearFilmNightBallot(p.id, n), onSuccess: refresh });
	const live = p.state === "draft" || p.state === "voting" || p.state === "decided" || p.state === "ready";

	return (
		<div className="space-y-3">
			<p className="text-sm text-muted-foreground">{t("starts", { time: starts })}</p>
			{films.length ? (
				<ol className="space-y-1">
					{films.map((f) => (
						<FilmRow key={f.position} f={f} night={night} compact={!full} onSwap={p.state === "draft" ? onSwap : undefined} />
					))}
				</ol>
			) : (
				<p className="text-sm text-muted-foreground">{t("draft.choosing")}</p>
			)}
			{p.state === "draft" && reserves.length > 0 && <p className="text-xs text-muted-foreground">{t("draft.reserves", { names: reserves.map((r) => r.name).join(", ") })}</p>}

			{p.state === "voting" && (
				<div className="space-y-2 text-sm">
					<p>
						{t("voting.cast", { cast: night.count.ballots, all: night.ballots.length })} · {t("voting.closes", { closes, left })}
					</p>
					{guests.some((b) => b.cast_at) && (
						<p className="text-muted-foreground">
							{t("voting.who")}{" "}
							{guests
								.filter((b) => b.cast_at)
								.map((b) => b.name ?? t("voting.guest", { number: b.number }))
								.join(", ")}
						</p>
					)}
					{!readOnly && <OwnerBallot night={night} />}
				</div>
			)}

			{full && guests.length > 0 && (
				<ul className="divide-y divide-line rounded-lg border border-line text-sm">
					{guests.map((b) => (
						<li key={b.number} className="flex items-center justify-between gap-2 px-3 py-1.5">
							<span className="min-w-0 truncate">
								{t("voting.invitation", { number: b.number })} {b.name && <span className="text-muted-foreground">· {b.name}</span>}
							</span>
							<span className="flex items-center gap-2">
								{b.cast_at ? <Badge tone="success">{t("voting.voted")}</Badge> : <Badge tone="muted">{t("voting.notVoted")}</Badge>}
								{!readOnly && b.cast_at && p.state === "voting" && (
									<Button size="sm" variant="ghost" disabled={clear.isPending} onClick={() => clear.mutate(b.number)} aria-label={t("voting.clearNamed", { number: b.number })}>
										<X />
										{t("voting.clear")}
									</Button>
								)}
							</span>
						</li>
					))}
				</ul>
			)}

			{(p.state === "decided" || p.state === "ready") && <Progress night={night} full={full} readOnly={readOnly} />}
			{p.state === "ready" && p.current !== null && <Ready titleId={night.candidates.find((c) => c.position === p.current)!.title_id} />}
			{p.state === "cancelled" && <p className="text-sm text-muted-foreground">{t("cancelled", { why: p.why ?? "" })}</p>}
			{p.state === "done" && <p className="text-sm text-muted-foreground">{t("done")}</p>}

			<div className="flex flex-wrap gap-2">
				{!readOnly && p.state === "draft" && films.length >= VOTED && (
					<Button onClick={() => {
						setOpeningRevision(p.revision);
						setConfirm("open");
					}}>
						<Vote />
						{t("actions.open")}
					</Button>
				)}
				{!readOnly && p.state === "voting" && (
					<>
						<Button onClick={() => setInviting(true)}>
							<Copy />
							{t("actions.invitations")}
						</Button>
						<Button variant="outline" onClick={() => setConfirm("close")}>
							<Check />
							{t("actions.close")}
						</Button>
					</>
				)}
				{!full && (
					<Button asChild variant="ghost">
						<Link to={`/film-night/${encodeURIComponent(p.id)}`}>
							<ExternalLink />
							{t("actions.page")}
						</Link>
					</Button>
				)}
				{!readOnly && live && (
					<Button variant="ghost" className="text-muted-foreground" onClick={() => setConfirm("cancel")}>
						<X />
						{t("actions.cancel")}
					</Button>
				)}
			</div>

			{full && night.record.length > 0 && (
				<section className="space-y-2 border-t border-line pt-3">
					<h2 className="text-sm font-medium">{t("record")}</h2>
					<ul className="space-y-2">
						{night.record.map((a) => (
							<li key={a.id}>
								<LedgerEntry a={a} />
								<Link to={`/activity?action=${a.id}`} className="mt-1 inline-flex min-h-8 items-center gap-1 text-xs text-primary hover:underline">
									<ExternalLink aria-hidden className="size-3" /> {t("recordActivity")}
								</Link>
							</li>
						))}
					</ul>
				</section>
			)}

			<ConfirmDialog
				open={confirm === "open"}
				onOpenChange={(o) => !o && setConfirm(undefined)}
				title={t("confirm.openTitle")}
				description={t("confirm.openBody", { count: p.guests - 1, closes })}
				confirmLabel={t("actions.open")}
				onConfirm={async () => {
					await endpoints.openFilmNight(p.id, openingRevision).catch(fail);
					await refresh();
				}}
			/>
			<ConfirmDialog open={confirm === "close"} onOpenChange={(o) => !o && setConfirm(undefined)} title={t("confirm.closeTitle")} description={t("confirm.closeBody")} confirmLabel={t("actions.close")} onConfirm={async () => void (await endpoints.closeFilmNight(p.id), await refresh())} />
			<ConfirmDialog open={confirm === "cancel"} onOpenChange={(o) => !o && setConfirm(undefined)} title={t("confirm.cancelTitle")} description={t("confirm.cancelBody")} confirmLabel={t("actions.cancel")} destructive onConfirm={async () => void (await endpoints.cancelFilmNight(p.id), await refresh())} />
			{p.state === "voting" && <InvitationsDialog night={night} open={inviting} onOpenChange={setInviting} />}
		</div>
	);
}

export function FilmNightStateBadge({ state }: { state: FilmNightState }) {
	const { t } = useTranslation("filmnight");
	return <Badge tone={TONES[state]}>{t(`state.${state}`)}</Badge>;
}

/** The chat card, live from the `film_night` app event. */
export function FilmNightCard({ id, onSwap, readOnly }: { id: string; readOnly?: boolean; onSwap?: (f: FilmNightCandidate) => void }) {
	const night = useFilmNight(id);
	const heading = useFilmNightHeading();
	if (night.isLoading) return <Loading />;
	if (night.error || !night.data) return <ErrorState error={night.error} onRetry={() => night.refetch()} />;
	return (
		<CardShell icon={<Popcorn />} title={heading(night.data)} actions={<FilmNightStateBadge state={night.data.plan.state} />}>
			<FilmNightBody night={night.data} onSwap={onSwap} readOnly={readOnly} />
		</CardShell>
	);
}
