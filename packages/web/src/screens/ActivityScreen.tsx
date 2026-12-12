import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, MessageSquare, Play, Square, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router";
import { AskAbout } from "../components/common/AskAbout";
import { JobModels } from "../components/common/ModelFailure";
import { StateBadge } from "../components/common/Badge";
import { LedgerEntry, usePluginNames } from "../components/common/LedgerEntry";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { Button } from "../components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { endpoints, op } from "../lib/api";
import { useChat } from "../lib/chat";
import { jobKindLabel, jobRunLabel, scheduleLabel } from "../lib/ledger";
import { formatDateTime, timeAgo } from "../lib/utils";

function Ledger({ status, titleId, standing, actionId }: { status: string; titleId?: string; standing?: string; actionId?: number }) {
	const { t } = useTranslation("activity");
	const [limit, setLimit] = useState(50);
	const input = { limit, status: status || undefined, title_id: titleId, standing, action_id: actionId };
	const { data, isLoading, error, refetch, isFetching } = useQuery({ queryKey: ["activity", input], queryFn: () => endpoints.activity(input) });
	if (isLoading) return <Loading />;
	if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
	if (!data?.length) return <Empty icon={<Activity />} title={t("ledger.empty")} />;
	return (
		<div className="space-y-2">
			{data.map((a) => (
				<LedgerEntry key={a.id} a={a} showTitle={!titleId} />
			))}
			{data.length >= limit && (
				<Button variant="ghost" className="w-full" disabled={isFetching} onClick={() => setLimit((l) => l + 50)}>
					{isFetching && <Spinner />}
					{t("ledger.showMore")}
				</Button>
			)}
		</div>
	);
}

function Jobs() {
	const { t } = useTranslation("activity");
	const qc = useQueryClient();
	const navigate = useNavigate();
	const { setActive } = useChat();
	const plugins = usePluginNames();
	const [busy, setBusy] = useState<string>();
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["jobs"], queryFn: endpoints.jobs, refetchInterval: 30_000 });
	if (isLoading) return <Loading />;
	if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
	return (
		<div className="space-y-5">
			<div>
				<h3 className="mb-2 text-sm font-semibold">{t("jobs.scheduled")}</h3>
				{!data?.jobs.length ? (
					<p className="text-sm text-muted-foreground">{t("jobs.noScheduled")}</p>
				) : (
					<div className="space-y-2">
						{data.jobs.map((j) => (
							<div key={j.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-sm">
								<span className="font-medium">{jobKindLabel(j.kind, plugins)}</span>
								<span className="text-xs text-muted-foreground">{scheduleLabel(j.schedule)}</span>
								{!j.enabled && <StateBadge state="disabled" />}
								{j.next_run_at && <span className="text-xs text-muted-foreground">{t("jobs.next", { time: formatDateTime(j.next_run_at) })}</span>}
								<Button
									size="sm"
									variant="outline"
									className="ml-auto h-8"
									disabled={!!busy}
									onClick={async () => {
										setBusy(j.id);
										try {
											await endpoints.runJob(j.id);
											toast({ title: t("jobs.started"), description: jobKindLabel(j.kind, plugins) });
											qc.invalidateQueries({ queryKey: ["jobs"] });
										} catch (e) {
											toast({ title: t("jobs.notStarted"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
										} finally {
											setBusy(undefined);
										}
									}}
								>
									{busy === j.id ? <Spinner /> : <Play />}
									{t("jobs.runNow")}
								</Button>
							</div>
						))}
					</div>
				)}
			</div>
			<div>
				<h3 className="mb-2 text-sm font-semibold">{t("jobs.recentRuns")}</h3>
				{!data?.runs.length ? (
					<p className="text-sm text-muted-foreground">{t("jobs.noRuns")}</p>
				) : (
					<div className="space-y-2">
						{data.runs.map((r) => (
							<div key={r.id} className="rounded-lg border border-line bg-surface px-3 py-2">
								<div className="flex flex-wrap items-center gap-2 text-sm">
									<StateBadge state={r.state} />
									<span className="font-medium">{jobRunLabel(r, plugins)}</span>
									<span className="ml-auto text-xs text-muted-foreground" title={formatDateTime(r.created_at)}>
										{timeAgo(r.created_at)}
									</span>
								</div>
								{r.summary && <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{r.summary}</p>}
								{r.models_json && <JobModels json={r.models_json} />}
								<div className="mt-1 flex flex-wrap gap-1">
									{r.thread_id && (
										<Button
											size="sm"
											variant="ghost"
											className="h-7 px-2 text-xs"
											onClick={() => {
												setActive(r.thread_id!);
												navigate(`/chat/${encodeURIComponent(r.thread_id!)}`);
											}}
										>
											<MessageSquare /> {t("jobs.openConversation")}
										</Button>
									)}
									{r.kind === "translate" && (r.state === "running" || r.state === "queued") && (
										<Button
											size="sm"
											variant="ghost"
											className="h-7 px-2 text-xs"
											onClick={async () => {
												try {
													const id = (JSON.parse(r.payload_json ?? "{}") as { translation_id?: string }).translation_id;
													if (id) await op("subtitle.translation_cancel", { id });
													toast({ title: t("jobs.translationStopped") });
													qc.invalidateQueries({ queryKey: ["jobs"] });
												} catch (e) {
													toast({ title: t("jobs.notStopped"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
												}
											}}
										>
											<Square /> {t("jobs.stopTranslation")}
										</Button>
									)}
									<AskAbout className="ml-auto h-7" text={t("jobs.askAbout", { id: r.id, kind: r.kind, state: r.state })} />
								</div>
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

/** The ledger of everything done, and background job runs. `?title=<id>` narrows the ledger to one title, `?standing=<id>` to one standing approval's uses. */
export function ActivityScreen() {
	const { t } = useTranslation("activity");
	const [params, setParams] = useSearchParams();
	const titleId = params.get("title") ?? undefined;
	const standing = params.get("standing") ?? undefined;
	const action = Number(params.get("action"));
	const actionId = Number.isSafeInteger(action) && action > 0 ? action : undefined;
	const [tab, setTab] = useState("ledger");
	const [status, setStatus] = useState("");
	// The title's name for the filter chip: its newest ledger row carries it.
	const named = useQuery({ queryKey: ["activity", { title_id: titleId, limit: 1 }], queryFn: () => endpoints.activity({ title_id: titleId, limit: 1 }), enabled: !!titleId });
	const titleName = named.data?.[0]?.title_name;
	const rules = useQuery({ queryKey: ["standing"], queryFn: endpoints.standing, enabled: !!standing });
	const ruleName = rules.data?.find((r) => r.id === standing)?.words;
	return (
		<Screen
			title={t("screen.title")}
			subtitle={t("screen.subtitle")}
			toolbar={
				<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
					<Tabs value={tab} onValueChange={setTab}>
						<TabsList aria-label={t("screen.view")}>
							<TabsTrigger value="ledger">{t("screen.ledger")}</TabsTrigger>
							<TabsTrigger value="jobs">{t("screen.jobs")}</TabsTrigger>
						</TabsList>
					</Tabs>
					{tab === "ledger" && (
						<div className="flex flex-wrap items-center gap-2 border-line sm:border-l sm:pl-4">
							<span className="text-xs text-muted-foreground" aria-hidden>
								{t("screen.statusFilter")}
							</span>
							<Tabs value={status} onValueChange={setStatus}>
								<TabsList aria-label={t("screen.statusFilter")} className="h-9 bg-transparent p-0">
									<TabsTrigger value="" className="rounded-full border border-line data-[state=active]:border-primary">
										{t("ledger.all")}
									</TabsTrigger>
									<TabsTrigger value="failed" className="rounded-full border border-line data-[state=active]:border-primary">
										{t("ledger.failed")}
									</TabsTrigger>
									<TabsTrigger value="unknown" className="rounded-full border border-line data-[state=active]:border-primary">
										{t("ledger.unsettled")}
									</TabsTrigger>
								</TabsList>
							</Tabs>
							{actionId && <Button variant="outline" size="sm" onClick={() => setParams(new URLSearchParams())}>{t("ledger.showAll")} <X /></Button>}
							{standing && (
								<Button variant="outline" size="sm" className="rounded-full" onClick={() => setParams(new URLSearchParams())} title={t("ledger.showAll")}>
									{ruleName ? t("ledger.standingOnly", { words: ruleName }) : t("ledger.showAll")}
									<X />
									{ruleName && <span className="sr-only">{t("ledger.showAll")}</span>}
								</Button>
							)}
							{titleId && (
								<Button variant="outline" size="sm" className="rounded-full" onClick={() => setParams(new URLSearchParams())} title={t("ledger.showAll")}>
									{titleName ? t("ledger.titleOnly", { title: titleName }) : t("ledger.showAll")}
									<X />
									{titleName && <span className="sr-only">{t("ledger.showAll")}</span>}
								</Button>
							)}
						</div>
					)}
				</div>
			}
		>
			{tab === "ledger" ? <Ledger status={status} titleId={titleId} standing={standing} actionId={actionId} /> : <Jobs />}
		</Screen>
	);
}
