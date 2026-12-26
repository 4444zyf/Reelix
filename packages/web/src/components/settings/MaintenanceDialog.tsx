import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellOff, BookmarkCheck, Info, Layers, Search, Telescope, TriangleAlert, Undo2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStatus } from "../../app/Sidebar";
import { endpoints } from "../../lib/api";
import { useCuratorFindings, type DismissedGroup, type ScopeFinding } from "../../lib/curator";
import { intlLocale } from "../../lib/i18n";
import { fetchAllRestorableRemoved, useStorageSnapshot } from "../../lib/library";
import type { Finding } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { CleanupEstimate, CleanupRows } from "../media/CleanupSheet";
import { useDismissedLabel, useRestoreFinding } from "../media/QuietLine";
import { RestoreList } from "../media/RestoreList";
import { Button } from "../ui/button";
import { ResponsiveDialog } from "../ui/responsive-dialog";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";

type Tab = "cleanup" | "kept" | "removed";
const dateText = (iso: string) => new Intl.DateTimeFormat(intlLocale(), { weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));

function Notice({ tone, icon, children }: { tone: "info" | "warning"; icon: ReactNode; children: ReactNode }) {
	return (
		<p data-tone={tone} className="context-banner flex items-start gap-2.5 rounded-lg px-3 py-2 text-[13px]">
			<span aria-hidden className="mt-0.5 text-[var(--tone)] [&_svg]:size-4">
				{icon}
			</span>
			<span className="min-w-0">{children}</span>
		</p>
	);
}

const GROUPS: { key: DismissedGroup; icon: ReactNode }[] = [
	{ key: "cull", icon: <BookmarkCheck /> },
	{ key: "discover", icon: <Search /> },
	{ key: "season", icon: <Layers /> },
	{ key: "user_collection", icon: <BellOff /> },
];

/** Kept films and every dismissal, grouped, each with Undo (or Unmute for a collection). */
function KeptList({ groups }: { groups: Record<DismissedGroup, (Finding | ScopeFinding)[]> }) {
	const { t } = useTranslation(["settings", "common"]);
	const label = useDismissedLabel();
	const restore = useRestoreFinding();
	const total = GROUPS.reduce((n, g) => n + groups[g.key].length, 0);
	if (!total) return <p className="py-6 text-center text-sm text-muted-foreground">{t("maintenance.nothingKept")}</p>;
	return (
		<div className="space-y-4">
			{GROUPS.filter((g) => groups[g.key].length).map((g) => (
				<section key={g.key} aria-labelledby={`kept-${g.key}`}>
					<h3 id={`kept-${g.key}`} className="mb-1 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground [&_svg]:size-3.5">
						{g.icon}
						{t(`maintenance.groups.${g.key}`)}
						<span className="tabular-nums">{groups[g.key].length}</span>
					</h3>
					<ul className="border-t border-line">
						{groups[g.key].map((r) => (
							<li key={r.key} className="flex min-h-11 items-center gap-2 border-b border-line text-sm">
								<span className="min-w-0 flex-1 truncate">{label(r)}</span>
								<Button size="sm" variant="ghost" className="h-8" disabled={restore.isPending} onClick={() => restore.mutate(r.key)}>
									<Undo2 />
									{g.key === "user_collection" ? t("maintenance.unmute") : t("common:dismissed.undo")}
								</Button>
							</li>
						))}
					</ul>
				</section>
			))}
		</div>
	);
}

/**
 * Settings → Library → Maintenance (docs/ui-redesign-opus.md §4.11): the one quiet recovery home for cleanup
 * suggestions, kept and dismissed items, and removed files, plus the manual 7-day look. Nothing runs by itself.
 */
export default function MaintenanceDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
	const { t } = useTranslation(["settings", "library"]);
	const qc = useQueryClient();
	const { data: status } = useStatus();
	const findings = useCuratorFindings();
	const storage = useStorageSnapshot(open);
	const removed = useQuery({ queryKey: ["removed", "all"], queryFn: () => fetchAllRestorableRemoved(), enabled: open, staleTime: 30_000 });
	const [tab, setTab] = useState<Tab>("cleanup");
	const whyId = useId();
	const look = useMutation({
		mutationFn: endpoints.lookAtCollection,
		onSuccess: (r) => {
			// A look that was not counted (the cap, no model, an answer that could not be used) failed; it can be asked again.
			toast(r.counted ? { title: t("library:collection.looked"), description: r.text } : { title: t("library:collection.lookFailed"), description: r.text, variant: "destructive" });
			void qc.invalidateQueries({ queryKey: ["collection"] });
			void qc.invalidateQueries({ queryKey: ["storage"] });
		},
		onError: (e) => toast({ title: t("library:collection.lookFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	const meta = findings.meta;
	const keptCount = GROUPS.reduce((n, g) => n + findings.dismissedByKind[g.key].length, 0);
	const entries = (removed.data ?? []).filter((e) => e.restorable !== false);
	const expiring = entries.filter((e) => e.kind === "trash" && e.days_until_expiry !== null && e.days_until_expiry <= 7).map((e) => e.id);
	const header = [meta.looked_at ? t("maintenance.lastLook", { date: dateText(meta.looked_at) }) : t("maintenance.neverLooked"), !meta.due && meta.next_look ? t("maintenance.nextLook", { date: dateText(meta.next_look) }) : ""].filter(Boolean).join(" · ");
	return (
		<ResponsiveDialog
			open={open}
			onOpenChange={onOpenChange}
			title={t("maintenance.title")}
			description={header}
			className="md:max-w-[780px]"
			footer={
				<>
					<p className="min-w-0 flex-1 text-xs text-muted-foreground">{t("maintenance.footer")}</p>
					<Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
						{t("maintenance.close")}
					</Button>
				</>
			}
		>
			<div className="space-y-4">
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" variant="outline" aria-disabled={!meta.due || look.isPending || undefined} aria-describedby={!meta.due ? whyId : undefined} className={cn(!meta.due && "opacity-60")} onClick={() => meta.due && !look.isPending && look.mutate()}>
						{look.isPending ? <Spinner /> : <Telescope />}
						{look.isPending ? t("maintenance.looking") : t("maintenance.checkNow")}
					</Button>
					{!meta.due && meta.next_look && (
						<p id={whyId} className="text-xs text-muted-foreground">
							{t("maintenance.notDue", { date: dateText(meta.next_look) })}
						</p>
					)}
				</div>
				{(!meta.media_server && findings.isSuccess) || status?.spend.reached ? (
					<div className="grid gap-2">
						{!meta.media_server && findings.isSuccess && (
							<Notice tone="info" icon={<Info />}>
								{t("maintenance.noServer")}
							</Notice>
						)}
						{status?.spend.reached && (
							<Notice tone="warning" icon={<TriangleAlert />}>
								{t("maintenance.capReached")}
							</Notice>
						)}
					</div>
				) : null}
				<Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
					<TabsList aria-label={t("maintenance.tabsLabel")} className="max-w-full justify-start overflow-x-auto">
						<TabsTrigger value="cleanup">
							{t("maintenance.tabs.cleanup")}
							<span className="ml-1.5 tabular-nums text-muted-foreground">{findings.byKind.culls.length}</span>
						</TabsTrigger>
						<TabsTrigger value="kept">
							{t("maintenance.tabs.kept")}
							<span className="ml-1.5 tabular-nums text-muted-foreground">{keptCount}</span>
						</TabsTrigger>
						<TabsTrigger value="removed">
							{t("maintenance.tabs.removed")}
							{removed.data && <span className="ml-1.5 tabular-nums text-muted-foreground">{entries.length}</span>}
						</TabsTrigger>
					</TabsList>
				</Tabs>
				{tab === "cleanup" ? (
					<div className="space-y-4">
						{findings.byKind.culls.length > 0 && <CleanupEstimate storage={storage.data} loading={storage.isLoading} />}
						<CleanupRows culls={findings.byKind.culls} loading={findings.isLoading} error={findings.error} onRetry={() => void findings.refetch()} />
					</div>
				) : tab === "kept" ? (
					<KeptList groups={findings.dismissedByKind} />
				) : removed.error ? (
					<p className="text-sm text-destructive-foreground">{removed.error instanceof Error ? removed.error.message : String(removed.error)}</p>
				) : !removed.isLoading && !entries.length ? (
					<p className="py-6 text-center text-sm text-muted-foreground">{t("maintenance.noRemoved")}</p>
				) : (
					<RestoreList
						rows={entries.map((e) => ({ id: e.id, entry: e }))}
						kinds
						loading={removed.isLoading}
						bulk={expiring.length > 0}
						bulkIds={expiring}
						bulkLabel={t("library:restore.restoreExpiring", { count: expiring.length })}
					/>
				)}
			</div>
		</ResponsiveDialog>
	);
}
