import { useQuery } from "@tanstack/react-query";
import { Download as DownloadIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { endpoints } from "../../lib/api";
import type { Download } from "../../lib/types";
import { DownloadRow } from "../media/DownloadRow";
import { CardShell } from "./CardShell";

/** A list this short stays live, each download read again like a progress card; a longer one is the moment the agent looked. */
const LIVE_UP_TO = 5;

/** One download as it is now: what the agent saw first, then read again every 15 seconds (docs/2026-11-17-reelix-design.md §7.2). */
function LiveRow({ download, readOnly }: { download: Download; readOnly?: boolean }) {
	const { data, dataUpdatedAt } = useQuery({ queryKey: ["download", download.hash], queryFn: () => endpoints.download(download.hash), initialData: [download], initialDataUpdatedAt: 0, refetchInterval: 15_000 });
	return <DownloadRow download={data?.[0] ?? download} fetchedAt={dataUpdatedAt || undefined} compact readOnly={readOnly} />;
}

/** Downloads the agent looked up: one title's in a conversation about that title, else all of them (#21). */
/** `one`: the agent looked up one download by its hash. */
export function DownloadsCard({ downloads, title, one, readOnly }: { readOnly?: boolean; downloads: Download[]; title?: { id: string; name: string }; one?: boolean }) {
	const { t } = useTranslation("chat");
	return (
		<CardShell icon={<DownloadIcon />} title={one ? t("cards.downloads.one") : title ? t("cards.downloads.ofTitle", { name: title.name }) : t("cards.downloads.all")}>
			{downloads?.length ? (
				<div className="space-y-2">
					{downloads.map((d) => (downloads.length <= LIVE_UP_TO ? <LiveRow key={d.hash} download={d} readOnly={readOnly} /> : <DownloadRow key={d.hash} download={d} compact readOnly={readOnly} />))}
				</div>
			) : (
				<p className="text-xs text-muted-foreground">{title ? t("cards.downloads.noneForTitle", { name: title.name }) : t("cards.downloads.none")}</p>
			)}
		</CardShell>
	);
}
