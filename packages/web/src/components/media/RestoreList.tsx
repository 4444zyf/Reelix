import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Info, RotateCcw, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { countOutcomes, RESTORE_STATUSES, restoreByIds } from "../../lib/library";
import type { RemovedEntry, RestoreOutcome } from "../../lib/types";
import { cn, formatBytes } from "../../lib/utils";
import { intlLocale } from "../../lib/i18n";
import { Badge } from "../common/Badge";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";

export type RestoreRow = { id: number; entry?: RemovedEntry };

const shortDate = (iso: string) => new Intl.DateTimeFormat(intlLocale(), { weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));

/** After any restore: the lists, the title, the shelf and the reconciled notices read again. */
export function useAfterRestore() {
	const qc = useQueryClient();
	return () => {
		for (const key of ["removed", "storage", "library", "title", "inbox", "status", "collections", "collection-detail"]) void qc.invalidateQueries({ queryKey: [key] });
	};
}

/** One outcome as words and a tone (docs/ui-redesign-opus.md §4.9): never only an icon, never "success" for a partial run. */
export function OutcomeText({ o }: { o: RestoreOutcome }) {
	const { t } = useTranslation("library");
	const tone = o.status === "restored" ? "text-success" : o.status === "already_restored" ? "text-warning" : "text-destructive-foreground";
	const Icon = o.status === "restored" ? CheckCircle2 : o.status === "already_restored" ? Info : TriangleAlert;
	return (
		<span className={cn("inline-flex items-center gap-1 text-xs font-medium", tone)}>
			<Icon aria-hidden className="size-3.5 shrink-0" />
			{o.status === "failed" ? t("restore.failed", { error: o.error ?? "?" }) : t(`restore.${o.status}`)}
		</span>
	);
}

/** "12 restored · 1 already restored · 2 unavailable", parts at zero left out. */
export function useOutcomeSummary() {
	const { t } = useTranslation("library");
	return (outcomes: RestoreOutcome[]) => {
		const c = countOutcomes(outcomes);
		return RESTORE_STATUSES.filter((s) => c[s] > 0)
			.map((s) => t(`restore.count.${s}`, { count: c[s] }))
			.join(" · ");
	};
}

/**
 * Removed files with a Restore per row and Restore all (docs/ui-redesign-opus.md §4.9). Each outcome lands in its own
 * row; a bulk run ends with a counted summary. Rows name the title, version and size — never a disk path. `kinds`:
 * a badge per row saying trash (with its days) or unlinked (no expiry).
 */
export function RestoreList({ rows, kinds, bulk = true, bulkIds, bulkLabel, loading, className }: { rows: RestoreRow[]; kinds?: boolean; bulk?: boolean; bulkIds?: number[]; bulkLabel?: string; loading?: boolean; className?: string }) {
	const { t } = useTranslation("library");
	const after = useAfterRestore();
	const summary = useOutcomeSummary();
	const [outcomes, setOutcomes] = useState<Map<number, RestoreOutcome>>(new Map());
	const [busy, setBusy] = useState<Set<number>>(new Set());
	const [bulkRun, setBulkRun] = useState<RestoreOutcome[]>();
	const run = async (ids: number[], isBulk: boolean) => {
		const todo = ids.filter((id) => !outcomes.has(id));
		if (!todo.length) return;
		setBusy((b) => new Set([...b, ...todo]));
		const got = await restoreByIds(todo);
		setOutcomes((m) => {
			const next = new Map(m);
			for (const o of got) next.set(o.id, o);
			return next;
		});
		setBusy((b) => new Set([...b].filter((id) => !todo.includes(id))));
		if (isBulk) {
			setBulkRun(got);
			const anyBad = got.some((o) => o.status !== "restored" && o.status !== "already_restored");
			// Also toast: server-side reconciliation may close the Inbox notice or unmount a Title banner at once.
			toast({ title: summary(got), variant: anyBad ? "destructive" : "default" });
		} else {
			const o = got[0];
			if (o) toast({ title: o.status === "restored" ? t("restore.restored") : t("restore.notRestored"), description: o.status === "restored" ? undefined : summary(got), variant: o.status === "restored" || o.status === "already_restored" ? "default" : "destructive" });
		}
		after();
	};
	const target = bulkIds ?? rows.map((r) => r.id);
	const targetKey = target.join(",");
	// Reset batch summary when server reconciliation swaps in a new set of expiring rows.
	useEffect(() => {
		setBulkRun(undefined);
	}, [targetKey]);
	const remaining = target.filter((id) => !outcomes.has(id));
	const failed = bulkRun?.filter((o) => o.status !== "restored" && o.status !== "already_restored") ?? [];
	const nameOf = (id: number) => rows.find((r) => r.id === id)?.entry?.title_name ?? `#${id}`;
	return (
		<div className={cn("space-y-3", className)}>
			{loading ? (
				<div className="space-y-2" aria-hidden>
					{[0, 1, 2].map((i) => (
						<div key={i} className="h-12 animate-pulse rounded-md bg-muted" />
					))}
				</div>
			) : (
				<ul className="border-t border-line">
					{rows.map(({ id, entry: e }) => {
						const o = outcomes.get(id);
						const soon = e?.kind === "trash" && e.days_until_expiry !== null && e.days_until_expiry <= 1;
						return (
							<li key={id} className="grid min-h-12 grid-cols-[1fr_auto_auto] items-center gap-3 border-b border-line py-1.5 text-sm">
								<span className="min-w-0">
									{e ? (
										<>
											<span className="block truncate font-medium">{e.title_name ?? t("restore.unnamed")}</span>
											<span className="block truncate text-xs text-muted-foreground">{[e.version_label, e.bytes !== null ? formatBytes(e.bytes) : t("restore.sizeUnknown"), t("restore.removedOn", { date: shortDate(e.removed_at) })].filter(Boolean).join(" · ")}</span>
										</>
									) : (
										<span className="block text-xs text-muted-foreground">{t("restore.loadFailed")}</span>
									)}
								</span>
								<span className="text-right text-xs tabular-nums">
									{kinds && e ? (
										e.kind === "unlinked" ? (
											<Badge tone="info">{t("restore.kindUnlinked")}</Badge>
										) : (
											<Badge tone={e.days_until_expiry !== null && e.days_until_expiry <= 7 ? "warning" : "muted"}>{t("restore.kindTrash", { count: e.days_until_expiry ?? 0 })}</Badge>
										)
									) : e?.kind === "trash" && e.expires_at ? (
										<span className={cn("text-muted-foreground", soon && "font-semibold text-warning")}>{e.days_until_expiry === 0 ? t("restore.today") : t("restore.inDays", { count: e.days_until_expiry ?? 0 })}</span>
									) : e?.kind === "unlinked" ? (
										<span className="text-muted-foreground">{t("restore.noExpiry")}</span>
									) : null}
								</span>
								<span className="flex justify-end">
									{o ? (
										<OutcomeText o={o} />
									) : (
										<Button size="sm" variant="ghost" className="h-8 px-2" disabled={busy.has(id)} onClick={() => void run([id], false)}>
											{busy.has(id) ? <Spinner /> : <RotateCcw />}
											{t("restore.one")}
										</Button>
									)}
								</span>
							</li>
						);
					})}
				</ul>
			)}
			{bulkRun && (
				<div role="status" className="rounded-lg bg-well p-3 text-sm">
					<p className="font-medium tabular-nums">{summary(bulkRun)}</p>
					{failed.length > 0 && <p className="mt-1 text-xs text-muted-foreground">{t("restore.failedNames", { names: failed.slice(0, 3).map((o) => nameOf(o.id)).join(", "), count: failed.length })}</p>}
				</div>
			)}
			{bulk && !loading && target.length > 1 && (
				<Button size="sm" disabled={!remaining.length || busy.size > 0 || !!bulkRun} onClick={() => void run(target, true)}>
					{busy.size > 0 ? <Spinner /> : <RotateCcw />}
					{bulkLabel ?? t("restore.all", { count: target.length })}
				</Button>
			)}
		</div>
	);
}
