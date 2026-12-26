import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { toast } from "../hooks/use-toast";
import { Input } from "../ui/input";
import { ApiError, runOp } from "../../lib/api";
import { countOutcomes, restoreByIds } from "../../lib/library";
import type { CullRefusal, Title } from "../../lib/types";
import { cn, titleLabel } from "../../lib/utils";

export type RemoveLevel = "entry" | "torrent" | "data";

/** Why the server refuses to remove a cull whose tests no longer hold: its error code is `cull_<reason>`. */
const CULL_REFUSALS: (CullRefusal | "not_shown")[] = ["unproven", "not_listed", "played", "favourite", "young", "followed", "downloaded", "gone", "in_collection", "not_shown"];

const LEVELS: { level: RemoveLevel }[] = [{ level: "entry" }, { level: "torrent" }, { level: "data" }];

function parseEpisodes(s: string): number[] | undefined {
	const out: number[] = [];
	for (const part of s.split(/[,\s]+/).filter(Boolean)) {
		const m = /^(\d+)(?:-(\d+))?$/.exec(part);
		if (!m) return undefined;
		const a = Number(m[1]);
		const b = m[2] ? Number(m[2]) : a;
		for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(i);
	}
	return out;
}

/**
 * Remove a title from the library at one of three levels (design §5.8), run as the owner: the title page's dialog,
 * and the collection curator's after its cull is checked again (docs/collection-curator.md §3.3).
 * `onRemoved`: after a removal; `whole` when no season was named. `cull`: the curator's finding the removal acts on;
 * the server runs its tests again as it removes, and when one no longer holds nothing is removed and the reason is said.
 */
export function RemoveDialog({ title: t, open, onOpenChange, onRemoved, cull }: { title: Pick<Title, "id" | "kind" | "media_class" | "name" | "year">; open: boolean; onOpenChange: (o: boolean) => void; onRemoved?: (level: RemoveLevel, whole: boolean) => void; cull?: string }) {
	const { t: tr } = useTranslation("library");
	const qc = useQueryClient();
	const [level, setLevel] = useState<RemoveLevel>("entry");
	const [season, setSeason] = useState("");
	const [episodes, setEpisodes] = useState("");
	const field = useId();
	const isShow = t.kind === "tv" || t.media_class === "show" || t.media_class === "anime";
	const eps = episodes.trim() ? parseEpisodes(episodes) : [];
	const valid = eps !== undefined && (!episodes.trim() || season.trim() !== "");
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={(o) => {
				onOpenChange(o);
				if (!o) {
					setLevel("entry");
					setSeason("");
					setEpisodes("");
				}
			}}
			title={tr("remove.title", { title: titleLabel(t) })}
			description={season ? (episodes.trim() ? tr("remove.descEpisodes", { season, episodes: episodes.trim() }) : tr("remove.descSeason", { season })) : tr("remove.descWhole")}
			destructive
			disabled={!valid}
			confirmLabel={level === "data" ? tr("remove.confirmData") : level === "torrent" ? tr("remove.confirmTorrent") : tr("remove.confirmEntry")}
			onConfirm={async () => {
				let r: Awaited<ReturnType<typeof runOp>>;
				try {
					r = await runOp("library.remove", { title_id: t.id, level, season: season ? Number(season) : undefined, episodes: eps?.length ? eps : undefined, cull });
				} catch (e) {
					const reason = e instanceof ApiError && CULL_REFUSALS.find((r) => e.code === `cull_${r}`);
					if (!reason) throw e;
					toast({ title: tr("collection.closed"), description: tr(`collection.refused.${reason}`) });
					qc.invalidateQueries({ queryKey: ["collection"] });
					return;
				}
				// Bind Undo strictly to the exact restorable IDs returned after downloader reconciliation (H2/H3).
				const out = r.output as { unlinked?: string[]; trashed?: string[]; restorable_ids?: number[]; failed_files?: number; failed_downloads?: number; notes?: string[] } | undefined;
				const unlinkedCount = out?.unlinked?.length ?? 0;
				const trashedCount = out?.trashed?.length ?? 0;
				const failedFiles = out?.failed_files ?? 0;
				const failedDownloads = out?.failed_downloads ?? 0;
				const restorableIds = out?.restorable_ids ?? [];
				const hasFailures = failedFiles > 0 || failedDownloads > 0;
				const nothingRemoved = unlinkedCount === 0 && trashedCount === 0;
				const restore = async () => {
					try {
						const outcomes = await restoreByIds(restorableIds);
						const c = countOutcomes(outcomes);
						const all = outcomes.length > 0 && c.restored + c.already_restored === outcomes.length;
						toast({ title: all ? tr("restore.restored") : tr("restore.notRestored"), description: outcomes.length ? Object.entries(c).filter(([, n]) => n > 0).map(([k, n]) => tr(`restore.count.${k as keyof typeof c}`, { count: n })).join(" · ") : undefined, variant: all ? "default" : "destructive" });
					} catch (e) {
						toast({ title: tr("restore.notRestored"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
					}
					for (const key of ["title", "library", "removed", "storage", "collections", "collection-detail"]) void qc.invalidateQueries({ queryKey: [key] });
				};
				const summary = tr("remove.summary", { unlinked: unlinkedCount, trashed: trashedCount });
				const note = out?.notes?.slice(0, 2).join(" ");
				if (hasFailures || nothingRemoved) {
					toast({
						title: tr(nothingRemoved ? "remove.nothingRemoved" : "remove.partial", { title: titleLabel(t) }),
						description: [summary, note].filter(Boolean).join(" — "),
						variant: "destructive",
						...(restorableIds.length ? { action: { label: tr("restore.one"), icon: "restore" as const, onClick: () => void restore() } } : {}),
					});
				} else {
					toast({
						title: tr("remove.removedTitle", { title: titleLabel(t) }),
						description: summary,
						...(restorableIds.length ? { action: { label: tr("restore.one"), icon: "restore" as const, onClick: () => void restore() } } : {}),
					});
				}
				await qc.invalidateQueries({ queryKey: ["title", t.id] });
				qc.invalidateQueries({ queryKey: ["removed"] });
				qc.invalidateQueries({ queryKey: ["storage"] });
				qc.invalidateQueries({ queryKey: ["library"] });
				qc.invalidateQueries({ queryKey: ["downloads"] });
				qc.invalidateQueries({ queryKey: ["collection"] });
				qc.invalidateQueries({ queryKey: ["collections"] });
				qc.invalidateQueries({ queryKey: ["collection-detail"] });
				if (!hasFailures && !nothingRemoved) onRemoved?.(level, !season);
			}}
		>
			<div className="space-y-2">
				{LEVELS.map((l) => (
					<label key={l.level} className={cn("flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors", level === l.level ? (l.level === "data" ? "border-destructive-foreground/60 bg-destructive/15" : "border-primary/60 bg-primary/10") : "border-border hover:bg-surface-hover")}>
						<input type="radio" name="level" className="mt-1 accent-[var(--color-primary)]" checked={level === l.level} onChange={() => setLevel(l.level)} />
						<span>
							<span className="block text-sm font-medium">{tr(`remove.levels.${l.level}.label`)}</span>
							<span className="block text-xs text-muted-foreground">{tr(`remove.levels.${l.level}.detail`)}</span>
						</span>
					</label>
				))}
				{isShow && (
					<div className="space-y-2 pt-1">
						<div className="grid grid-cols-[100px_1fr] items-center gap-2 text-sm">
							<label htmlFor={`${field}-season`} className="text-muted-foreground">
								{tr("remove.season")}
							</label>
							<Input id={`${field}-season`} value={season} onChange={(e) => setSeason(e.target.value.replace(/\D/g, ""))} inputMode="numeric" className="h-9" aria-describedby={`${field}-hint`} />
							<label htmlFor={`${field}-episodes`} className="text-muted-foreground">
								{tr("remove.episodes")}
							</label>
							<Input id={`${field}-episodes`} value={episodes} onChange={(e) => setEpisodes(e.target.value)} className="h-9" disabled={!season} aria-describedby={`${field}-hint`} />
						</div>
						<p id={`${field}-hint`} className="text-xs text-muted-foreground">
							{tr("remove.scopeHint")}
						</p>
					</div>
				)}
				{eps === undefined && <p className="text-xs text-destructive-foreground">{tr("remove.episodesInvalid")}</p>}
			</div>
		</ConfirmDialog>
	);
}
