import { Download as DownloadIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Download } from "../../lib/types";
import { DownloadRow } from "../media/DownloadRow";
import { CardShell } from "./CardShell";

/** Downloads the agent looked up: one title's in a conversation about that title, else all of them (#21). */
/** `one`: the agent looked up one download by its hash. */
export function DownloadsCard({ downloads, title, one }: { downloads: Download[]; title?: { id: string; name: string }; one?: boolean }) {
	const { t } = useTranslation("chat");
	return (
		<CardShell icon={<DownloadIcon />} title={one ? t("cards.downloads.one") : title ? t("cards.downloads.ofTitle", { name: title.name }) : t("cards.downloads.all")}>
			{downloads?.length ? (
				<div className="space-y-2">
					{downloads.map((d) => (
						<DownloadRow key={d.hash} download={d} compact />
					))}
				</div>
			) : (
				<p className="text-xs text-muted-foreground">{title ? t("cards.downloads.noneForTitle", { name: title.name }) : t("cards.downloads.none")}</p>
			)}
		</CardShell>
	);
}
