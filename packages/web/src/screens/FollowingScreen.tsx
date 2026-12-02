import { useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw, Rss } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Poster } from "../components/common/Poster";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { FollowItem, followState, useFollows } from "../components/media/Follows";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { runOp } from "../lib/api";
import { useChat } from "../lib/chat";
import { titleLabel } from "../lib/utils";

type Outcome = { result: "grabbed" | "needs_agent" | "nothing" | "error" };
type CheckResult = { due: Outcome[]; refresh_errors: { follow: string; error: string }[] };

/** Every followed show in one list (design §5.7): what was asked, where each episode stands, what comes next. */
export function FollowingScreen() {
	const { t } = useTranslation(["media", "common"]);
	const qc = useQueryClient();
	const { askAbout } = useChat();
	const { data, isLoading, error, refetch } = useFollows();
	const [tab, setTab] = useState("active");
	const [q, setQ] = useState("");
	const [checking, setChecking] = useState(false);
	const list = useMemo(() => {
		const needle = q.trim().toLowerCase();
		return (data ?? []).filter((f) => (tab === "all" || (tab === "active") === (followState(f) === "active")) && (!needle || f.title.name.toLowerCase().includes(needle)));
	}, [data, tab, q]);
	const total = data?.length ?? 0;
	const active = (data ?? []).filter((f) => followState(f) === "active").length;
	const counts: Record<string, number> = { active, done: total - active, all: total };

	const check = async () => {
		setChecking(true);
		try {
			const { due, refresh_errors } = (await runOp<CheckResult>("follow.check", { refresh: true })).output;
			const n = (r: Outcome["result"]) => due.filter((o) => o.result === r).length;
			const said = due.length ? t("following.checkedDetail", { grabbed: n("grabbed"), agent: n("needs_agent"), nothing: n("nothing") + n("error") }) : t("following.nothingDue");
			toast({ title: t("following.checked"), description: refresh_errors.length ? `${said} ${t("following.refreshFailed", { count: refresh_errors.length })}` : said, variant: refresh_errors.length ? "destructive" : undefined });
			await qc.invalidateQueries({ queryKey: ["follows"] });
		} catch (e) {
			toast({ title: t("following.notChecked"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setChecking(false);
		}
	};

	return (
		<Screen
			title={t("following.title")}
			subtitle={data?.length ? t("following.subtitle", { count: total, active }) : t("following.subtitleEmpty")}
			actions={(scrolled) => (
				<>
					<Button variant="outline" size={scrolled ? "sm" : "default"} onClick={check} disabled={checking} aria-label={t("following.check")}>
						{checking ? <Spinner /> : <RefreshCw />}
						<span className="hidden sm:inline">{t("following.check")}</span>
					</Button>
					<Button size={scrolled ? "sm" : "default"} onClick={() => askAbout(t("following.askFollow"))} aria-label={t("following.add")}>
						<Plus />
						<span className="hidden sm:inline">{t("following.add")}</span>
					</Button>
				</>
			)}
			toolbar={
				<div className="flex flex-wrap items-center gap-2">
					<Tabs value={tab} onValueChange={setTab}>
						<TabsList aria-label={t("following.tabsLabel")}>
							{(["active", "done", "all"] as const).map((k) => (
								<TabsTrigger key={k} value={k}>
									{t(`following.tabs.${k}`)}
									{data && <span className="ml-1.5 tabular-nums text-muted-foreground">{counts[k]}</span>}
								</TabsTrigger>
							))}
						</TabsList>
					</Tabs>
					<Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("following.search")} aria-label={t("following.search")} className="h-10 w-full sm:w-60" />
				</div>
			}
		>
			{isLoading ? (
				<Loading />
			) : error ? (
				<ErrorState error={error} onRetry={() => refetch()} />
			) : list.length === 0 ? (
				<Empty icon={<Rss />} title={!data?.length ? t("following.empty") : q.trim() ? t("following.noMatch") : t(`following.emptyTab.${tab as "active" | "done"}`)}>
					{!data?.length && t("following.emptyHint")}
				</Empty>
			) : (
				<ul className="divide-y divide-line">
					{list.map((f) => (
						<li key={f.id} className="flex gap-4 py-4 first:pt-1">
							<Link to={`/library/${encodeURIComponent(f.title_id)}`} className="hidden w-20 shrink-0 self-start sm:block" tabIndex={-1} aria-hidden>
								<Poster path={f.title.poster_path} alt="" size="w185" className="rounded-md" />
							</Link>
							<div className="min-w-0 flex-1">
								<h2 className="display truncate text-xl">
									<Link to={`/library/${encodeURIComponent(f.title_id)}`} className="hover:text-primary">
										{titleLabel(f.title)}
									</Link>
								</h2>
								<FollowItem f={f} className="mt-1.5" />
							</div>
						</li>
					))}
				</ul>
			)}
		</Screen>
	);
}
