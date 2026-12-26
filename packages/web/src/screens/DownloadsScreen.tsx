import { useQuery } from "@tanstack/react-query";
import { Download, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { DownloadRow } from "../components/media/DownloadRow";
import { FreeSpace } from "../components/media/FreeSpace";
import { Button } from "../components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { endpoints } from "../lib/api";

const ACTIVE = new Set(["added", "downloading", "stalled", "needs_agent", "complete"]);

/** Live progress (download.status + the app event stream), pause, resume, remove. `?title=<id>` shows one title's downloads. */
export function DownloadsScreen() {
	const { t } = useTranslation(["media", "common"]);
	const [params, setParams] = useSearchParams();
	const titleId = params.get("title");
	const [filter, setFilter] = useState(titleId ? "history" : "active");
	const all = filter === "history";
	const { data, isLoading, error, refetch, isFetching } = useQuery({
		queryKey: ["downloads", { all, titleId }],
		// One title's downloads are asked of the server, so an old title is not cut off by the newest 200 rows of all titles.
		queryFn: () => endpoints.downloads(all, titleId ?? undefined),
		// Speeds and ETAs come only from the downloader: poll while something is moving.
		refetchInterval: (q) => (q.state.data?.some((d) => d.state === "downloading") ? 5000 : 30_000),
	});
	const list = (data ?? []).filter((d) => filter === "active" ? ACTIVE.has(d.state) : true);
	const titleName = titleId ? data?.find((d) => d.title_id === titleId)?.title_name : undefined;
	return (
		<Screen
			title={t("downloads.title")}
			subtitle={
				// Free space on the downloads filesystem, cached a minute; warning under 50 GiB, omitted when unknown (docs/ui-redesign-opus.md §5.7).
				<span className="flex flex-wrap items-center gap-x-0">
					{t("downloads.subtitle")}
					<FreeSpace />
				</span>
			}
			actions={(scrolled) => (
				<Button variant="outline" size={scrolled ? "sm" : "default"} onClick={() => refetch()} disabled={isFetching} aria-label={t("common:actions.refresh")}>
					{isFetching ? <Spinner /> : <RefreshCw />}
					<span className="hidden sm:inline">{t("common:actions.refresh")}</span>
				</Button>
			)}
			toolbar={
				<div className="flex flex-wrap items-center gap-2">
					<Tabs value={filter} onValueChange={setFilter}>
						<TabsList aria-label={t("downloads.tabsLabel")}>
							<TabsTrigger value="active">{t("downloads.tabActive")}</TabsTrigger>
							<TabsTrigger value="recent">{t("downloads.tabRecent")}</TabsTrigger>
							<TabsTrigger value="history">{t("downloads.tabHistory")}</TabsTrigger>
						</TabsList>
					</Tabs>
					{titleId && (
						<Button variant="outline" size="sm" className="rounded-full" onClick={() => setParams(new URLSearchParams())} title={t("downloads.showAll")}>
							{titleName ? t("downloads.titleOnly", { title: titleName }) : t("downloads.showAll")}
							<X />
							{titleName && <span className="sr-only">{t("downloads.showAll")}</span>}
						</Button>
					)}
				</div>
			}
		>
			{isLoading ? (
				<Loading />
			) : error ? (
				<ErrorState error={error} onRetry={() => refetch()} />
			) : list.length === 0 ? (
				<Empty icon={<Download />} title={filter === "active" ? t("downloads.nothingDownloading") : t("downloads.noDownloads")}>
					{t("downloads.emptyHint")}
				</Empty>
			) : (
				<div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,30rem),1fr))] items-start gap-3">
					{list.map((d) => (
						<DownloadRow key={d.hash} download={d} />
					))}
				</div>
			)}
		</Screen>
	);
}
