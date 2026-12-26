import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { endpoints, runOp } from "../../lib/api";
import type { FollowEpisode, FollowRow, Title } from "../../lib/types";
import { cn, formatAirDate, formatDateTime } from "../../lib/utils";
import { AskAbout } from "../common/AskAbout";
import { Badge } from "../common/Badge";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function useFollows() {
	return useQuery({ queryKey: ["follows"], queryFn: () => endpoints.follows(true), staleTime: 60_000 });
}

/** How an episode is shown: "wanted" splits into aired (being searched for) and not aired yet. */
const MARKS = ["filed", "grabbed", "wanted", "upcoming"] as const;
type Mark = (typeof MARKS)[number];

const MARK_STYLE: Record<Mark, string> = {
	filed: "bg-success/15 text-success",
	grabbed: "bg-primary/20 text-primary",
	wanted: "border border-warning text-warning",
	upcoming: "bg-muted text-muted-foreground",
};

function markOf(e: FollowEpisode): Mark {
	if (e.state === "filed" || e.state === "grabbed") return e.state;
	return e.air_date && Date.parse(e.air_date) <= Date.now() ? "wanted" : "upcoming";
}

/**
 * Where a follow stands: paused and finished are both "not active" in the record (design §5.7). Only a one-season
 * follow finishes (a whole-show one waits for the next season), so a whole-show follow that is not active is paused.
 */
export function followState(f: FollowRow): "active" | "paused" | "finished" {
	if (Number(f.active)) return "active";
	return f.season != null && f.episodes.length > 0 && f.episodes.every((e) => e.state === "filed") ? "finished" : "paused";
}

function NextLine({ f }: { f: FollowRow }) {
	const { t } = useTranslation("media");
	const next = f.episodes.find((e) => e.state !== "filed");
	if (!next) return f.episodes.length ? <>{t("follows.allFiled")}</> : null;
	if (!Number(f.active)) return <>{t("follows.pausedNote")}</>;
	const episode = `S${next.season}E${next.episode}`;
	const mark = markOf(next);
	if (mark === "grabbed") return <>{t("follows.nextGrabbed", { episode })}</>;
	if (mark === "upcoming") return <>{next.air_date ? t("follows.nextAirs", { episode, date: formatAirDate(next.air_date) }) : t("follows.nextNoDate", { episode })}</>;
	return <>{next.next_check_at && Date.parse(next.next_check_at) > Date.now() ? t("follows.nextWanted", { episode, when: formatDateTime(next.next_check_at) }) : t("follows.nextDue", { episode })}</>;
}

function Episodes({ f }: { f: FollowRow }) {
	const { t } = useTranslation("media");
	const seasons = [...new Set(f.episodes.map((e) => e.season))];
	const counts = MARKS.map((m) => ({ mark: m, n: f.episodes.filter((e) => markOf(e) === m).length })).filter((c) => c.n > 0);
	return (
		<details className="mt-2">
			<summary className="text-sm text-muted-foreground hover:text-foreground">{t("follows.episodes", { count: f.episodes.length })}</summary>
			<div className="mt-2 space-y-2 rounded-md bg-well p-2.5">
				{seasons.map((s) => (
					<div key={s} className="flex gap-2">
						<span className="w-8 shrink-0 pt-1 text-xs font-medium text-muted-foreground">S{s}</span>
						<ul className="flex flex-wrap gap-1">
							{f.episodes
								.filter((e) => e.season === s)
								.map((e) => {
									const mark = markOf(e);
									const label = [`S${e.season}E${e.episode}`, t(`follows.marks.${mark}`), e.air_date ? formatAirDate(e.air_date) : undefined].filter(Boolean).join(" · ");
									return (
										<li key={e.episode} title={label} aria-label={label} className={cn("flex h-6 min-w-7 items-center justify-center rounded px-1 text-xs font-medium tabular-nums", MARK_STYLE[mark])}>
											{e.episode}
										</li>
									);
								})}
						</ul>
					</div>
				))}
				<ul className="flex flex-wrap gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
					{counts.map((c) => (
						<li key={c.mark} className="flex items-center gap-1.5">
							<span aria-hidden className={cn("size-3 rounded-sm", MARK_STYLE[c.mark])} />
							{c.n} {t(`follows.marks.${c.mark}`)}
						</li>
					))}
				</ul>
			</div>
		</details>
	);
}

/** One follow: its instruction, where it stands, its episodes; edit, pause, stop. Used on a title and on Following. */
export function FollowItem({ f, className }: { f: FollowRow; className?: string }) {
	const { t } = useTranslation(["media", "common"]);
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [confirm, setConfirm] = useState(false);
	const [draft, setDraft] = useState<{ instruction: string; quick: string }>();
	const state = followState(f);
	const filed = f.episodes.filter((e) => e.state === "filed").length;
	const set = async (input: object) => {
		setBusy(true);
		try {
			await runOp("follow.set", { id: f.id, ...input });
			await qc.invalidateQueries({ queryKey: ["follows"] });
			setDraft(undefined);
		} catch (e) {
			toast({ title: t("follows.notChanged"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className={cn("min-w-0 text-sm", className)}>
			<div className="flex flex-wrap items-center gap-2">
				<Badge tone={state === "active" ? "success" : state === "finished" ? "info" : "warning"}>{t(`follows.${state}`)}</Badge>
				{f.season != null && <Badge tone="default">{t("follows.season", { season: f.season })}</Badge>}
				{f.episodes.length > 0 && <span className="text-xs text-muted-foreground">{t("follows.filedOf", { filed, total: f.episodes.length })}</span>}
			</div>
			{draft ? (
				<form
					className="mt-2 space-y-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (draft.instruction.trim()) void set({ instruction: draft.instruction.trim(), quick_accept: draft.quick.trim() });
					}}
				>
					<label className="block space-y-1">
						<span className="text-xs font-medium text-muted-foreground">{t("follows.instruction")}</span>
						<textarea
							value={draft.instruction}
							onChange={(e) => setDraft({ ...draft, instruction: e.target.value })}
							rows={2}
							autoFocus
							className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						/>
					</label>
					<label className="block space-y-1">
						<span className="text-xs font-medium text-muted-foreground">{t("follows.quickLabel")}</span>
						<Input value={draft.quick} onChange={(e) => setDraft({ ...draft, quick: e.target.value })} placeholder={t("follows.quickExample")} />
						<span className="block text-xs text-muted-foreground">{t("follows.quickHelp")}</span>
					</label>
					<div className="flex flex-wrap gap-2">
						<Button type="submit" size="sm" disabled={busy || !draft.instruction.trim()}>
							{busy && <Spinner />}
							{t("common:actions.save")}
						</Button>
						<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(undefined)}>
							{t("common:actions.cancel")}
						</Button>
					</div>
				</form>
			) : (
				<>
					<p className="owner-words mt-1.5 max-w-prose text-[0.9375rem]">{f.instruction}</p>
					{f.quick_accept && <p className="mt-1 text-xs text-muted-foreground">{t("follows.quickAccept", { value: f.quick_accept })}</p>}
					<p className="mt-1 text-xs text-muted-foreground">
						<NextLine f={f} />
					</p>
				</>
			)}
			{f.episodes.length > 0 && <Episodes f={f} />}
			{!draft && (
				<div className="-ml-2 mt-2 flex flex-wrap items-center gap-1">
					<Button size="sm" variant="ghost" className="h-8 px-2" disabled={busy} onClick={() => setDraft({ instruction: f.instruction, quick: f.quick_accept ?? "" })}>
						<Pencil /> {t("common:actions.edit")}
					</Button>
					{state !== "finished" && (
						<Button size="sm" variant="ghost" className="h-8 px-2" disabled={busy} onClick={() => set({ active: state !== "active" })}>
							{busy ? <Spinner /> : state === "active" ? <Pause /> : <Play />}
							{state === "active" ? t("shared.pause") : t("shared.resume")}
						</Button>
					)}
					<Button size="sm" variant="ghost" className="h-8 px-2 text-destructive-foreground" disabled={busy} onClick={() => setConfirm(true)}>
						<Trash2 /> {t("follows.stop")}
					</Button>
					<AskAbout text={t("follows.askAbout", { id: f.id, name: f.title.name, instruction: f.instruction })} />
				</div>
			)}
			<ConfirmDialog
				open={confirm}
				onOpenChange={setConfirm}
				title={t("follows.stopTitle")}
				description={t("follows.stopDescription")}
				destructive
				confirmLabel={t("follows.stop")}
				onConfirm={async () => {
					await runOp("follow.remove", { id: f.id });
					await qc.invalidateQueries({ queryKey: ["follows"] });
				}}
			/>
		</div>
	);
}

/** Follows for one title, and a form to add one in the owner's own words. */
export function FollowsPanel({ title }: { title: Title }) {
	const { t } = useTranslation(["media", "common"]);
	const qc = useQueryClient();
	const { data } = useFollows();
	const mine = (data ?? []).filter((f) => f.title_id === title.id);
	const [instruction, setInstruction] = useState("");
	const [quick, setQuick] = useState("");
	const [season, setSeason] = useState("");
	const [busy, setBusy] = useState(false);
	const field = useId();
	if (title.kind !== "tv") return <p className="text-sm text-muted-foreground">{t("follows.onlyShows")}</p>;
	return (
		<div className="space-y-2">
			{mine.map((f) => (
				<FollowItem key={f.id} f={f} className="rounded-md bg-surface px-2.5 py-2" />
			))}
			<form
				className="space-y-2 rounded-md border border-line p-2.5"
				onSubmit={async (e) => {
					e.preventDefault();
					if (!instruction.trim()) return;
					setBusy(true);
					try {
						const r = await runOp("follow.add", { title_id: title.id, instruction: instruction.trim(), season: season ? Number(season) : undefined, quick_accept: quick.trim() || undefined });
						toast({ title: t("follows.following"), description: r.text.slice(0, 300) });
						setInstruction("");
						setQuick("");
						setSeason("");
						qc.invalidateQueries({ queryKey: ["follows"] });
					} catch (err) {
						toast({ title: t("follows.notFollowed"), description: err instanceof Error ? err.message : String(err), variant: "destructive" });
					} finally {
						setBusy(false);
					}
				}}
			>
				<div className="space-y-1">
					<label htmlFor={`${field}-instruction`} className="block text-xs font-medium text-muted-foreground">
						{t("follows.newInstruction")}
					</label>
					<Input id={`${field}-instruction`} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder={t("follows.instructionPlaceholder")} />
				</div>
				<div className="flex flex-wrap items-end gap-2">
					<div className="w-32 space-y-1">
						<label htmlFor={`${field}-season`} className="block text-xs font-medium text-muted-foreground">
							{t("follows.seasonLabel")}
						</label>
						<Input id={`${field}-season`} value={season} onChange={(e) => setSeason(e.target.value.replace(/\D/g, ""))} inputMode="numeric" className="h-9" />
					</div>
					<div className="min-w-48 flex-1 space-y-1">
						<label htmlFor={`${field}-quick`} className="block text-xs font-medium text-muted-foreground">
							{t("follows.quickLabel")}
						</label>
						<Input id={`${field}-quick`} value={quick} onChange={(e) => setQuick(e.target.value)} placeholder={t("follows.quickExample")} className="h-9" />
					</div>
					<Button type="submit" size="sm" className="h-9" disabled={busy || !instruction.trim()}>
						{busy ? <Spinner /> : <Plus />}
						{t("follows.follow")}
					</Button>
				</div>
			</form>
		</div>
	);
}
