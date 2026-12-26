import { useTranslation } from "react-i18next";
import { LOW_SPACE_BYTES, useFreeSpace } from "../../lib/library";
import type { LibraryStorage } from "../../lib/types";
import { cn, formatBytes } from "../../lib/utils";

/** "1.8 TB free on downloads" from a storage snapshot; nothing when the place is unknown. Under 50 GiB it turns warning. */
export function FreeSpaceText({ storage, className }: { storage?: Pick<LibraryStorage, "free_bytes" | "free_scope">; className?: string }) {
	const { t } = useTranslation("media");
	if (!storage || storage.free_scope === "unknown" || storage.free_bytes === undefined) return null;
	const low = storage.free_bytes < LOW_SPACE_BYTES;
	const size = formatBytes(storage.free_bytes);
	return (
		<span className={cn("inline-flex items-center gap-1.5 tabular-nums", low && "font-medium text-warning", className)}>
			{low && <span aria-hidden className="size-1.5 rounded-full bg-warning" />}
			{storage.free_scope === "downloader" ? t("downloads.freeDownloader", { size }) : t("downloads.free", { size })}
		</span>
	);
}

/** Downloads' subtitle fragment (docs/ui-redesign-opus.md §4.12): free space only, cached, no trash walk; omitted while loading or unknown. */
export function FreeSpace({ separator = true }: { separator?: boolean }) {
	const { data } = useFreeSpace();
	if (!data || data.free_scope === "unknown" || data.free_bytes === undefined) return null;
	return (
		<>
			{separator && (
				<span aria-hidden className="mx-1.5 max-sm:hidden">
					·
				</span>
			)}
			<FreeSpaceText storage={data} className="max-sm:flex max-sm:w-full" />
		</>
	);
}
