import { useQuery } from "@tanstack/react-query";
import { Globe, MonitorPlay, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { BrowserViewport } from "../components/browser/BrowserViewport";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { endpoints } from "../lib/api";
import { useChat } from "../lib/chat";
import { cn } from "../lib/utils";

/** Live view of the server's browser for browsing and taking over an agent's page. */
export function BrowserScreen() {
	const { t } = useTranslation(["activity", "common"]);
	const [params, setParams] = useSearchParams();
	const { activeId } = useChat();
	const thread = params.get("thread") ?? activeId;
	const tabs = useQuery({ queryKey: ["browser-tabs"], queryFn: endpoints.browserTabs, refetchInterval: 5000, retry: false });
	const status = useQuery({ queryKey: ["browser-status"], queryFn: endpoints.browserStatus, retry: false });
	const [openUrl, setOpenUrl] = useState("");
	const [opening, setOpening] = useState(false);
	const [focus, setFocus] = useState<{ root: string; tab: string }>();
	const list = tabs.data ?? [];
	const selected = params.get("tab") ?? list.find((tab) => tab.owner === thread)?.id ?? list[0]?.id;
	const activeTab = focus?.root === selected ? focus?.tab : selected;

	const select = (tabId?: string) => {
		setFocus(undefined);
		setParams((previous) => {
			const next = new URLSearchParams(previous);
			if (tabId) next.set("tab", tabId);
			else next.delete("tab");
			return next;
		});
	};

	const open = async () => {
		const url = openUrl.trim();
		if (!url) return;
		setOpening(true);
		try {
			const { id } = await endpoints.browserOpen(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`);
			select(id);
			setOpenUrl("");
			void tabs.refetch();
		} catch (error) {
			toast({ title: t("browser.couldNotOpen"), description: error instanceof Error ? error.message : String(error), variant: "destructive" });
		} finally {
			setOpening(false);
		}
	};

	const close = async (id: string) => {
		try {
			await endpoints.browserClose(id);
			await tabs.refetch();
			if (id === selected && (!activeTab || activeTab === selected)) select(list.find((tab) => tab.id === id)?.openerTabId);
		} catch (error) {
			toast({ title: t("browser.closeTab"), description: error instanceof Error ? error.message : String(error), variant: "destructive" });
		}
	};

	return (
		<Screen
			title={t("browser.title")}
			subtitle={t("browser.subtitle")}
			actions={(scrolled) => (
				<Button variant="outline" size={scrolled ? "sm" : "default"} onClick={() => { void tabs.refetch(); void status.refetch(); }} disabled={tabs.isFetching} aria-label={t("common:actions.refresh")}>
					{tabs.isFetching ? <Spinner /> : <RefreshCw />}
					<span className="hidden sm:inline">{t("common:actions.refresh")}</span>
				</Button>
			)}
		>
			<div className="min-w-0 space-y-4">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{list.length > 0 && (
						<div role="group" aria-label={t("browser.pagesLabel")} className="contents">
							{list.map((tab) => (
								<div
									key={tab.id}
									className={cn("flex min-w-0 max-w-full items-center gap-1 rounded-lg border text-xs sm:max-w-xs", tab.id === activeTab ? "border-primary bg-primary/10 ring-1 ring-primary" : "border-border hover:bg-surface-hover")}
								>
									<button
										type="button"
										aria-pressed={tab.id === activeTab}
										onClick={() => select(tab.id)}
										className="flex min-w-0 items-center gap-2 py-1.5 pl-3 text-left"
									>
										<Globe className="size-3.5 shrink-0" aria-hidden />
										<span className="min-w-0">
											<span className="block truncate">{tab.title || tab.url || "about:blank"}</span>
											<span className="block truncate text-muted-foreground">
												{tab.owner === "owner" ? t("browser.yours") : tab.owner === thread ? t("browser.thisConversation") : t("browser.otherConversation")}
											</span>
										</span>
									</button>
									<Button type="button" variant="ghost" size="icon" className="mr-1 size-7 shrink-0" aria-label={t("browser.closeTab")} onClick={() => void close(tab.id)}>
										<X />
									</Button>
								</div>
							))}
						</div>
					)}
					<form
						className="flex w-full min-w-0 gap-2 sm:w-auto"
						onSubmit={(event) => {
							event.preventDefault();
							void open();
						}}
					>
						<Input value={openUrl} onChange={(event) => setOpenUrl(event.target.value)} placeholder={t("browser.openPlaceholder")} aria-label={t("browser.openPlaceholder")} className="h-9 min-w-0 flex-1 sm:w-56 sm:flex-none" />
						<Button type="submit" size="sm" className="h-9 shrink-0" disabled={opening || !openUrl.trim()}>
							{opening && <Spinner />}
							{t("common:actions.open")}
						</Button>
					</form>
					{status.data?.ownerUsesCdp && <span className="text-xs text-muted-foreground">{t("browser.externalCdp")}</span>}
				</div>
				{selected ? (
					<BrowserViewport
						key={selected}
						tabId={selected}
						showTabs={!list.some((tab) => tab.id === selected)}
						onActiveTabChange={(tab) => setFocus({ root: selected, tab })}
						onClosed={() => { void tabs.refetch(); select(); }}
					/>
				) : tabs.isLoading ? (
					<Loading />
				) : tabs.error ? (
					<ErrorState error={tabs.error} onRetry={() => tabs.refetch()} />
				) : (
					<Empty icon={<MonitorPlay />} title={t("browser.noPages")}>{t("browser.noPagesHint")}</Empty>
				)}
			</div>
		</Screen>
	);
}
