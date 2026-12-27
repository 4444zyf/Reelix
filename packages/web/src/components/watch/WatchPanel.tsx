import { useMutation, useQuery } from "@tanstack/react-query";
import { Clapperboard, History, Rewind, Send, Users, Volume2 } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import { speak } from "../../lib/speak";
import { MicButton, RecordingBar, useMic } from "../chat/Mic";
import type { CastEntry, WatchAnswer, WatchEarlier, WatchRecap, WatchSession } from "../../lib/types";
import { cn, posterUrl } from "../../lib/utils";
import { Spinner } from "../common/States";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Sheet } from "../ui/sheet";

/*
 * Watch-along (docs/watch-along.md §1): the line above the composer and the watch panel. A panel question goes to
 * `watch.ask`, never to the chat agent, and its answer is shown as it is and kept nowhere: it is gone when the panel
 * closes. Jellyfin is read when the chat opens or comes to the front and when the panel opens; nothing polls.
 */

/** h:mm:ss */
function clock(s: number): string {
	const t = Math.max(0, Math.floor(s));
	const two = (n: number) => String(n).padStart(2, "0");
	return `${Math.floor(t / 3600)}:${two(Math.floor(t / 60) % 60)}:${two(t % 60)}`;
}

/** "1:02:30", "62:30" or "3750" as seconds; undefined when it is none of these. */
function parseClock(s: string): number | undefined {
	const parts = s.trim().split(":");
	if (!parts.length || parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return undefined;
	return parts.reduce((a, p) => a * 60 + Number(p), 0);
}

const episodeOf = (x: { season?: number; episode?: number }) => (x.season !== undefined && x.episode !== undefined ? ` · S${x.season}E${x.episode}` : "");

function useWatchNow(enabled = true) {
	return useQuery({ queryKey: ["watch-now"], queryFn: endpoints.watchNow, enabled, staleTime: 0, retry: false });
}

/** The slim line above the composer while something plays; absent otherwise. */
export function WatchLine() {
	const { t } = useTranslation("chat");
	const { data } = useWatchNow();
	const [open, setOpen] = useState(false);
	const first = data?.sessions[0];
	if (!first) return null;
	return (
		<>
			<button type="button" onClick={() => setOpen(true)} className="flex w-full items-center gap-2 rounded-control border border-border px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground pointer-coarse:py-2.5" aria-label={t("watch.open")}>
				<Clapperboard className="h-3.5 w-3.5 shrink-0 text-primary" />
				<span className="min-w-0 flex-1 truncate">
					{t("watch.line", { what: `${first.name ?? t("watch.notFiled")}${episodeOf(first)}`, position: clock(first.position_s) })}
					{data.sessions.length > 1 ? ` · +${data.sessions.length - 1}` : ""}
				</span>
			</button>
			<WatchPanel open={open} onOpenChange={setOpen} />
		</>
	);
}

/** From a title page: ask while watching with a position the owner gives, and "previously on" for a show (§3.6, §6). */
export function WatchButton({ title, season, episode }: { title: { id: string; name: string; kind: string }; season?: number; episode?: number }) {
	const { t } = useTranslation("chat");
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button variant="ghost" size="sm" className="h-8 justify-start px-2 text-muted-foreground" onClick={() => setOpen(true)}>
				<Clapperboard /> {t("watch.titleManual")}
			</Button>
			<WatchPanel open={open} onOpenChange={setOpen} title={{ ...title, season, episode }} />
		</>
	);
}

type ManualTitle = { id: string; name: string; kind: string; season?: number; episode?: number };

function WatchPanel({ open, onOpenChange, title }: { open: boolean; onOpenChange: (open: boolean) => void; title?: ManualTitle }) {
	const { t } = useTranslation("chat");
	return (
		<Sheet open={open} onOpenChange={onOpenChange} title={title ? t("watch.titleManual") : t("watch.title")} description={title ? title.name : undefined}>
			{open && (title ? <ManualWatch title={title} /> : <PlayingWatch onClose={() => onOpenChange(false)} />)}
		</Sheet>
	);
}

/** What plays now: choose a session, check its position, ask. */
function PlayingWatch({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation("chat");
	const now = useWatchNow();
	// Each reading makes new references (the old ones stay good for ten minutes): the choice is kept by place.
	const [index, setIndex] = useState(0);
	const sessions = now.data?.sessions ?? [];
	const at = sessions[index] ? index : 0;
	const s = sessions[at];
	if (now.isLoading) return <Spinner />;
	if (now.error) return <p className="text-sm text-destructive-foreground">{now.error instanceof Error ? now.error.message : String(now.error)}</p>;
	if (!s) return <p className="text-sm text-muted-foreground">{now.data?.note ?? t("watch.nothing")}</p>;
	return (
		<div className="space-y-4">
			{sessions.length > 1 && (
				<div className="flex flex-wrap gap-2" role="group" aria-label={t("watch.choose")}>
					{sessions.map((x, i) => (
						<Button key={x.ref} size="sm" variant={i === at ? "secondary" : "outline"} onClick={() => setIndex(i)}>
							{(x.name ?? t("watch.notFiled")) + episodeOf(x)}
						</Button>
					))}
				</div>
			)}
			<SessionAsk key={`${at}:${s.title_id}:${s.season}:${s.episode}`} session={s} onChanged={() => void now.refetch()} onClose={onClose} />
		</div>
	);
}

function SessionAsk({ session: s, onChanged, onClose }: { session: WatchSession; onChanged: () => void; onClose: () => void }) {
	const { t } = useTranslation("chat");
	const [pos, setPos] = useState(clock(s.position_s));
	const [accepted, setAccepted] = useState(!s.confirm);
	// A new reading is a new position on show: what was typed or accepted for the last one does not carry over (§3.5).
	useEffect(() => {
		setPos(clock(s.position_s));
		setAccepted(!s.confirm);
	}, [s.ref, s.position_s, s.confirm]);
	if (!s.title_id) return <p className="text-sm text-muted-foreground">{t("watch.notFiled")}</p>;
	const seconds = parseClock(pos);
	const changed = seconds !== undefined && seconds !== s.position_s;
	return (
		<div className="space-y-4">
			<div className="flex items-center gap-3">
				{s.poster_path && <img src={posterUrl(s.poster_path, "w185")} alt="" className="w-12 shrink-0 rounded-md" />}
				<div className="min-w-0">
					<p className="truncate font-medium">
						{s.name}
						{s.year ? ` (${s.year})` : ""}
						{episodeOf(s)}
					</p>
					<p className="text-xs text-muted-foreground">{s.paused ? t("watch.paused") : t("watch.playing")}</p>
				</div>
			</div>
			<PositionField value={pos} onChange={(v) => (setPos(v), setAccepted(true))} />
			{!accepted && (
				<div className="space-y-2 rounded-md bg-surface p-3 text-sm" role="alert">
					<p>{s.report_age_s === undefined ? t("watch.staleNever") : t("watch.stale", { position: clock(s.position_s), minutes: Math.max(1, Math.round(s.report_age_s / 60)) })}</p>
					<Button size="sm" onClick={() => setAccepted(true)}>
						{t("watch.stillThere")}
					</Button>
				</div>
			)}
			<Questions
				disabled={!accepted || seconds === undefined}
				kind={s.kind}
				ask={(question) => endpoints.watchAsk({ ref: s.ref, question, ...(s.confirm || changed ? { position_s: seconds } : {}) })}
				onChanged={onChanged}
				onClose={onClose}
				cast={{ title_id: s.title_id, season: s.season, episode: s.episode }}
			/>
		</div>
	);
}

/** From the title page: the episode and the position come from the owner. */
function ManualWatch({ title }: { title: ManualTitle }) {
	const { t } = useTranslation("chat");
	const show = title.kind === "tv";
	const [season, setSeason] = useState(String(title.season ?? 1));
	const [episode, setEpisode] = useState(String(title.episode ?? 1));
	const [pos, setPos] = useState("");
	const ep = show ? { season: Number(season), episode: Number(episode) } : {};
	const epOk = !show || (Number.isInteger(ep.season) && ep.season! >= 1 && Number.isInteger(ep.episode) && ep.episode! >= 1);
	const seconds = parseClock(pos);
	return (
		<div className="space-y-4">
			<p className="text-sm text-muted-foreground">{t("watch.manualHint")}</p>
			{show && (
				<div className="flex gap-3">
					<label className="flex-1 space-y-1 text-xs text-muted-foreground">
						<span>{t("watch.season")}</span>
						<Input inputMode="numeric" value={season} onChange={(e) => setSeason(e.target.value)} />
					</label>
					<label className="flex-1 space-y-1 text-xs text-muted-foreground">
						<span>{t("watch.episode")}</span>
						<Input inputMode="numeric" value={episode} onChange={(e) => setEpisode(e.target.value)} />
					</label>
				</div>
			)}
			{show && epOk && <Recap key={`${season}:${episode}`} titleId={title.id} season={ep.season!} episode={ep.episode!} />}
			<PositionField value={pos} onChange={setPos} />
			<Questions disabled={seconds === undefined || !epOk} kind={show ? "episode" : "movie"} ask={(question) => endpoints.watchAsk({ title_id: title.id, ...ep, position_s: seconds, question })} cast={{ title_id: title.id, ...ep }} />
		</div>
	);
}

function PositionField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
	const { t } = useTranslation("chat");
	const seconds = parseClock(value);
	return (
		<div className="space-y-1">
			<label htmlFor="watch-position" className="text-xs text-muted-foreground">
				{t("watch.position")}
			</label>
			<div className="flex gap-2">
				<Input id="watch-position" inputMode="numeric" placeholder={t("watch.positionHint")} value={value} onChange={(e) => onChange(e.target.value)} className="w-32 font-mono" aria-invalid={!!value && seconds === undefined} />
				<Button variant="outline" disabled={seconds === undefined} onClick={() => onChange(clock(Math.max(0, (seconds ?? 0) - 30)))}>
					<Rewind /> {t("watch.earlier")}
				</Button>
			</div>
		</div>
	);
}

const QUICK = ["who", "missed", "sofar"] as const;

/** The three quick questions, a field for any other, and the answer. */
function Questions({ disabled, kind, ask, cast, onChanged, onClose }: { disabled: boolean; kind: "movie" | "episode"; ask: (question: string) => Promise<WatchAnswer>; cast: { title_id: string; season?: number; episode?: number }; onChanged?: () => void; onClose?: () => void }) {
	const { t } = useTranslation("chat");
	const [text, setText] = useState("");
	// The same microphone as the composer: the words land in the field, to be checked and asked (docs/voice.md §6.2).
	const mic = useMic(undefined, (heard) => setText((prev) => (prev.trim() ? `${prev.trimEnd()} ${heard}` : heard)));
	const m = useMutation({
		mutationFn: ask,
		onError: (e) => {
			// The playback moved or its report grew old: read it again, and the owner looks or confirms again.
			if (e instanceof ApiError && (e.code === "watch_changed" || e.code === "confirm_position")) onChanged?.();
		},
	});
	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (text.trim()) m.mutate(text.trim());
	};
	return (
		<div className="space-y-3">
			<div className="flex flex-wrap gap-2">
				{QUICK.map((k) => (
					<Button key={k} size="sm" variant="outline" disabled={disabled || m.isPending} onClick={() => m.mutate(t(`watch.question.${k}`))}>
						{t(`watch.quick.${k}`)}
					</Button>
				))}
			</div>
			<form onSubmit={submit} className="flex gap-2">
				{mic.active ? <RecordingBar mic={mic} /> : <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={t("watch.placeholder")} aria-label={t("watch.placeholder")} disabled={disabled} />}
				{mic.available && !disabled && (mic.active || !text.trim()) ? (
					<MicButton mic={mic} />
				) : (
					<Button type="submit" size="icon" disabled={disabled || m.isPending || !text.trim()} aria-label={t("watch.ask")}>
						<Send />
					</Button>
				)}
			</form>
			<div aria-live="polite">
				{m.isPending && <Spinner />}
				{m.error && <p className="text-sm text-destructive-foreground">{m.error instanceof Error ? m.error.message : String(m.error)}</p>}
				{m.data && <WatchAnswerView answer={m.data} film={kind === "movie"} onFindSubtitle={onClose} />}
			</div>
			<FullCast {...cast} />
		</div>
	);
}

/** A watch answer: the text, the position it was cut at, the faces it names. Also the agent's `watch_ask` card. */
export function WatchAnswerView({ answer: a, film, onFindSubtitle, readOnly }: { answer: WatchAnswer; film?: boolean; onFindSubtitle?: () => void; readOnly?: boolean }) {
	const { t, i18n } = useTranslation("chat");
	const { setDraft } = useChat();
	const [voice, setVoice] = useState<string>();
	return (
		<div className="space-y-3">
			{a.text ? (
				<div className="flex items-start gap-2">
					<p className="min-w-0 flex-1 whitespace-pre-wrap text-sm leading-relaxed">{a.text}</p>
					<Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" aria-label={t("watch.speak")} title={t("watch.speak")} onClick={() => setVoice(speak(a.text!, i18n.language).missing)}>
						<Volume2 />
					</Button>
				</div>
			) : (
				<p className="text-sm">{t("watch.nothingToAnswer", { why: a.no_lines ?? "" })}</p>
			)}
			{voice && <p className="text-xs text-muted-foreground">{t("watch.noVoice", { language: voice })}</p>}
			<p className="text-xs text-muted-foreground">{t("watch.cut", { position: clock(a.cut_s) })}</p>
			{a.text && a.no_lines && <p className="text-xs text-muted-foreground">{t("watch.noDialogue", { why: a.no_lines })}</p>}
			{!readOnly && !a.text && film && onFindSubtitle && (
				<Button
					size="sm"
					variant="outline"
					onClick={() => {
						setDraft(t("watch.findSubtitlePrompt", { name: a.name }));
						onFindSubtitle();
					}}
				>
					{t("watch.findSubtitle")}
				</Button>
			)}
			{a.people.length > 0 && <Faces people={a.people} />}
			{a.earlier && a.season !== undefined && <Earlier earlier={a.earlier} titleId={a.title_id} season={a.season} episode={a.episode!} readOnly={readOnly} />}
		</div>
	);
}

function Faces({ people }: { people: CastEntry[] }) {
	const { t } = useTranslation("chat");
	return (
		<ul className="flex flex-wrap gap-3">
			{people.map((p) => (
				<li key={`${p.actor}:${p.character}`} className="flex w-20 flex-col items-center gap-1 text-center text-[11px] leading-tight">
					<div className="size-14 overflow-hidden rounded-full bg-surface">{p.profile_path && <img src={posterUrl(p.profile_path, "w185")} alt="" className="size-full object-cover" />}</div>
					<span className="font-medium">{p.character}</span>
					<span className="text-muted-foreground">{p.actor}</span>
					<span className="sr-only">{t("watch.as", { actor: p.actor, character: p.character })}</span>
				</li>
			))}
		</ul>
	);
}

/** Earlier episodes the answer could not draw on, and the owner's button that makes the missing summaries. */
function Earlier({ earlier: e, titleId, season, episode, readOnly }: { earlier: WatchEarlier; titleId: string; season: number; episode: number; readOnly?: boolean }) {
	const { t } = useTranslation("chat");
	const run = useMutation({ mutationFn: () => endpoints.watchSummarise({ title_id: titleId, season, episode }) });
	const gaps = e.uncovered.filter((u) => u.why !== "not_summarised");
	if (!gaps.length && !e.missing) return null;
	return (
		<div className="space-y-2 rounded-md bg-surface p-3 text-xs text-muted-foreground">
			{gaps.length > 0 && <p>{t("watch.uncovered", { list: gaps.map((u) => `S${u.season}E${u.episode} (${t(`watch.why.${u.why}`)})`).join(", ") })}</p>}
			{e.missing > 0 && (
				<div className="flex flex-wrap items-center gap-2">
					<p className="min-w-0 flex-1">{t("watch.missing", { count: e.missing, tokens: e.tokens.toLocaleString() })}</p>
					{run.isSuccess ? (
						<p className="text-foreground">{t("watch.summarising")}</p>
					) : !readOnly && (
						<Button size="sm" variant="outline" disabled={run.isPending} onClick={() => run.mutate()}>
							<History /> {t("watch.summarise")}
						</Button>
					)}
				</div>
			)}
			{run.error && <p className="text-destructive-foreground">{run.error instanceof Error ? run.error.message : String(run.error)}</p>}
		</div>
	);
}

/** "Previously on": the story before this episode, from summaries only. */
function Recap({ titleId, season, episode }: { titleId: string; season: number; episode: number }) {
	const { t } = useTranslation("chat");
	const m = useMutation({ mutationFn: () => endpoints.watchRecap({ title_id: titleId, season, episode }) });
	const r: WatchRecap | undefined = m.data;
	return (
		<div className="space-y-2">
			<Button size="sm" variant="outline" disabled={m.isPending} onClick={() => m.mutate()}>
				<History /> {t("watch.recap")}
			</Button>
			<p className="text-xs text-muted-foreground">{t("watch.recapHint")}</p>
			{m.isPending && <Spinner />}
			{m.error && <p className="text-sm text-destructive-foreground">{m.error instanceof Error ? m.error.message : String(m.error)}</p>}
			{r && (
				<div className="space-y-2">
					<p className="whitespace-pre-wrap text-sm leading-relaxed">{r.text ?? t("watch.noSummaries")}</p>
					{r.earlier && r.before && <Earlier earlier={r.earlier} titleId={titleId} season={r.before.season} episode={r.before.episode} />}
				</div>
			)}
		</div>
	);
}

/** TMDB's whole list, without any model, on the owner's deliberate tap (§4.2). */
function FullCast({ title_id, season, episode }: { title_id: string; season?: number; episode?: number }) {
	const { t } = useTranslation("chat");
	const [shown, setShown] = useState(false);
	const q = useQuery({ queryKey: ["watch-cast", title_id, season, episode], queryFn: () => endpoints.watchCast({ title_id, season, episode }), enabled: shown });
	useEffect(() => setShown(false), [title_id, season, episode]);
	return (
		<div className="space-y-2 border-t border-line pt-3">
			<Button variant="link" size="sm" className={cn("h-auto px-0 text-xs")} onClick={() => setShown((v) => !v)}>
				<Users /> {shown ? t("watch.hideCast") : t("watch.fullCast")}
			</Button>
			{shown && (q.isLoading ? <Spinner /> : q.error ? <p className="text-sm text-destructive-foreground">{q.error instanceof Error ? q.error.message : String(q.error)}</p> : q.data?.length ? <Faces people={q.data} /> : <p className="text-xs text-muted-foreground">{t("watch.noCast")}</p>)}
		</div>
	);
}
