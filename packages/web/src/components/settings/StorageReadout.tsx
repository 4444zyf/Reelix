import { HardDrive, Wrench } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useStorageSnapshot } from "../../lib/library";
import { formatBytes, formatDateTime } from "../../lib/utils";
import { FreeSpaceText } from "../media/FreeSpace";
import { Button } from "../ui/button";

/**
 * Settings → Overview → Storage (docs/ui-redesign-opus.md §5.8). Measured only while Overview is the open group
 * (`enabled`): Settings keeps its other groups mounted, and the trash sizes are walked on demand. Tiles appear only
 * when they have something to say.
 */
export function StorageReadout({ enabled, onMaintenance }: { enabled: boolean; onMaintenance: () => void }) {
	const { t } = useTranslation("settings");
	const q = useStorageSnapshot(enabled);
	const s = q.data;
	const tiles = s
		? [
				s.trash_count > 0 && { k: t("storage.trash"), v: `${s.trash_count} · ${formatBytes(s.trash_bytes)}`, d: t("storage.trashSoon", { count: s.expiring_soon_count }) },
				s.restorable_unlinked_count > 0 && { k: t("storage.unlinked"), v: String(s.restorable_unlinked_count), d: t("storage.noExpiry") },
				s.cull_count > 0 && { k: t("storage.cleanup"), v: String(s.cull_count), d: t("storage.cleanupData", { size: formatBytes(s.cull_data_bytes) }) },
			].filter((x): x is { k: string; v: string; d: string } => !!x)
		: [];
	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<HardDrive aria-hidden className="size-4 text-muted-foreground" />
				{q.isLoading ? (
					<span aria-hidden className="h-4 w-40 animate-pulse rounded bg-muted" />
				) : q.error ? (
					<span className="text-sm text-destructive-foreground">
						{t("storage.failed")}{" "}
						<button type="button" className="underline underline-offset-4" onClick={() => void q.refetch()}>
							{t("storage.retry")}
						</button>
					</span>
				) : s ? (
					<span className="text-sm">{s.free_scope === "unknown" || s.free_bytes === undefined ? t("storage.freeUnknown") : <FreeSpaceText storage={s} />}</span>
				) : null}
				{s && <span className="text-xs text-muted-foreground">{t("storage.asOf", { time: formatDateTime(s.as_of) })}</span>}
			</div>
			{q.isLoading ? (
				<div aria-hidden className="grid gap-3 sm:grid-cols-3">
					{[0, 1, 2].map((i) => (
						<div key={i} className="h-[74px] animate-pulse rounded-lg bg-muted" />
					))}
				</div>
			) : tiles.length > 0 ? (
				<>
					<div className="grid gap-3 sm:grid-cols-3">
						{tiles.map((x) => (
							<div key={x.k} className="rounded-lg bg-well px-3.5 py-3">
								<p className="text-xs text-muted-foreground">{x.k}</p>
								<p className="display text-xl leading-tight tabular-nums">{x.v}</p>
								<p className="text-xs text-muted-foreground">{x.d}</p>
							</div>
						))}
					</div>
					<Button size="sm" variant="outline" onClick={onMaintenance}>
						<Wrench />
						{t("storage.openMaintenance")}
					</Button>
				</>
			) : null}
		</div>
	);
}
