import { useInfiniteQuery } from "@tanstack/react-query";
import { Download, RefreshCw, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { DownloadRow } from "../components/media/DownloadRow";
import { FreeSpace } from "../components/media/FreeSpace";
import { Button } from "../components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { endpoints } from "../lib/api";
import { pruneLive } from "../lib/events";
import type { Download as DownloadItem } from "../lib/types";

const ACTIVE = new Set(["added", "downloading", "stalled", "needs_agent", "complete"]);
const DOWNLOADS_PAGE = 200;

/** Live progress (download.status + the app event stream), pause, resume, remove. `?title=<id>` shows one title's downloads. */
export function DownloadsScreen() {
	const { t } = useTranslation(["media", "common"]);
	const [params, setParams] = useSearchParams();
	const titleId = params.get("title");
	const [filter, setFilter] = useState(titleId ? "history" : "active");
	const activeOnly = filter === "active";
	const all = filter === "history";
	const { data, dataUpdatedAt, isLoading, error, refetch, isFetching, fetchNextPage, hasNextPage, isFetchingNextPage } = useInfiniteQuery({
		queryKey: ["downloads", { all, activeOnly, titleId }],
		initialPageParam: 0,
		// Active transfers are requested directly so they are never hidden behind 200 history rows;
		// recent/history paginate in batches of 200.
		queryFn: ({ pageParam }) =>
			activeOnly
				? endpoints.downloads(false, titleId ?? undefined, { active_only: true })
				: endpoints.downloads(all, titleId ?? undefined, { limit: DOWNLOADS_PAGE, offset: pageParam }),
		getNextPageParam: (lastPage, allPages) => {
			if (activeOnly || lastPage.length < DOWNLOADS_PAGE) return undefined;
			return allPages.reduce((sum, page) => sum + page.length, 0);
		},
		// Speeds and ETAs come only from the downloader: poll while something is moving.
		refetchInterval: (q) => (q.state.data?.pages.some((p) => p.some((d) => d.state === "downloading")) ? 5000 : 30_000),
	});
	const rows = useMemo(() => {
		const seen = new Set<string>();
		const out: DownloadItem[] = [];
		for (const page of data?.pages ?? []) {
			for (const d of page) {
				if (seen.has(d.hash)) continue;
				seen.add(d.hash);
				out.push(d);
			}
		}
		return out;
	}, [data]);
	useEffect(() => {
		if (rows.length && dataUpdatedAt) pruneLive(rows.map((d) => d.hash), dataUpdatedAt);
	}, [rows, dataUpdatedAt]);
	const list = activeOnly ? rows.filter((d) => ACTIVE.has(d.state)) : rows;
	const titleName = titleId ? rows.find((d) => d.title_id === titleId)?.title_name : undefined;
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
				<>
					<div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,30rem),1fr))] items-start gap-3">
						{list.map((d) => (
							<DownloadRow key={d.hash} download={d} fetchedAt={dataUpdatedAt || undefined} />
						))}
					</div>
					{hasNextPage && (
						<div className="mt-4 flex justify-center">
							<Button type="button" variant="outline" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
								{isFetchingNextPage && <Spinner />}
								{t("downloads.loadMore")}
							</Button>
						</div>
					)}
				</>
			)}
		</Screen>
	);
}
