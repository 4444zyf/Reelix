import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { op } from "../../lib/api";
import type { StrategyPlan, StrategyStatus } from "../../lib/types";
import { cn, formatBytes, formatDateTime } from "../../lib/utils";
import { Badge } from "../common/Badge";
import { ErrorState, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";

/**
 * A tracker strategy plan (docs/tracker-strategy.md §7.1), decided here only: one tick per torrent, the goal and where
 * the account stands, the space of the budget, the expected gain marked as an estimate, and what happens at the end.
 */
export function StrategyPlanCard({ id }: { id: string }) {
	const { t } = useTranslation("activity");
	const qc = useQueryClient();
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["strategy", id], queryFn: () => op<StrategyStatus>("strategy.status", { plan: id }) });
	const [unticked, setUnticked] = useState<Set<number>>(new Set());
	const [busy, setBusy] = useState<string>();
	if (isLoading) return <Spinner />;
	const plan = data?.plans.find((p) => p.id === id);
	if (error || !data || !plan) return <ErrorState error={error} onRetry={() => refetch()} />;
	const open = plan.state === "open";
	const offered = plan.steps.filter((s) => s.state === "offered");
	const ticked = offered.filter((s) => !unticked.has(s.n));
	const size = ticked.reduce((n, s) => n + s.size, 0);
	const room = data.limits.budget === null ? 0 : data.limits.budget - data.reserved;
	const decide = async (approve: boolean) => {
		setBusy(approve ? "approve" : "decline");
		try {
			await op<StrategyPlan>("strategy.decide", { id, approve, steps: approve ? ticked.map((s) => s.n) : undefined });
			toast({ title: approve ? t("strategyPlan.approved") : t("strategyPlan.declined") });
			await qc.invalidateQueries({ queryKey: ["strategy", id] });
			qc.invalidateQueries({ queryKey: ["inbox"] });
		} catch (e) {
			toast({ title: t("inbox.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(undefined);
		}
	};
	const goal = plan.facts.goal;
	const figures = plan.facts.figures;
	return (
		<div className="space-y-3" data-testid={`strategy-plan-${id}`}>
			{plan.kind === "seed" && (
				<dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
					{goal && (
						<div>
							<dt className="text-xs text-muted-foreground">{t("strategyPlan.goal")}</dt>
							<dd>{goal.kind === "ratio" ? t("strategyPlan.goalRatio", { target: goal.target, now: figures?.ratio ?? "?" }) : t("strategyPlan.goalUpload", { target: goal.target })}</dd>
						</div>
					)}
					{plan.facts.expected_gain && (
						<div>
							<dt className="text-xs text-muted-foreground">{t("strategyPlan.gain")}</dt>
							<dd>{t("strategyPlan.gainRange", { low: formatBytes(plan.facts.expected_gain.low), high: formatBytes(plan.facts.expected_gain.high) })}</dd>
						</div>
					)}
				</dl>
			)}
			<ul className="space-y-1">
				{plan.steps.map((s) => (
					<li key={s.id} className={cn("flex items-start gap-2 rounded-md bg-surface px-2.5 py-1.5 text-sm", open && unticked.has(s.n) && "opacity-60")}>
						{open && s.state === "offered" && (
							<input
								type="checkbox"
								className="mt-1 h-4 w-4 shrink-0 accent-[hsl(var(--primary))]"
								aria-label={s.name}
								checked={!unticked.has(s.n)}
								onChange={(e) => {
									const next = new Set(unticked);
									if (e.target.checked) next.delete(s.n);
									else next.add(s.n);
									setUnticked(next);
								}}
							/>
						)}
						<div className="min-w-0 flex-1">
							<p className="break-words font-medium">{s.name}</p>
							<p className="text-xs text-muted-foreground">
								{plan.kind === "seed"
									? t("strategyPlan.stepLine", { size: formatBytes(s.size), until: s.free_until ? formatDateTime(s.free_until) : "?", hours: Math.ceil(s.required_hours ?? 0), days: s.within_days ?? "?" })
									: t("strategyPlan.releaseLine", { size: formatBytes(s.size), hours: Math.ceil(s.required_hours ?? 0) })}
							</p>
							{s.why && <p className="text-xs text-muted-foreground">“{s.why}”</p>}
							{s.outcome && <p className="text-xs">{s.outcome}</p>}
						</div>
						{s.hnr && <Badge tone="warning">H&amp;R</Badge>}
						{!open && <Badge tone="muted">{t(`strategyPlan.step.${s.state as "approved"}`)}</Badge>}
					</li>
				))}
			</ul>
			<p className="text-xs text-muted-foreground">{plan.kind === "seed" ? t("strategyPlan.space", { size: formatBytes(size), room: formatBytes(Math.max(0, room)) }) : t("strategyPlan.releaseSpace", { size: formatBytes(size) })}</p>
			<p className="text-xs text-muted-foreground">{plan.kind === "seed" ? t("strategyPlan.end") : t("strategyPlan.releaseEnd")}</p>
			{open ? (
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" variant={plan.kind === "release" ? "destructive" : "default"} disabled={!!busy || !ticked.length} onClick={() => decide(true)}>
						{busy === "approve" && <Spinner />}
						{plan.kind === "seed" ? t("strategyPlan.approve", { n: ticked.length }) : t("strategyPlan.remove", { n: ticked.length })}
					</Button>
					<Button size="sm" variant="outline" disabled={!!busy} onClick={() => decide(false)}>
						{busy === "decline" && <Spinner />}
						{t("strategyPlan.decline")}
					</Button>
				</div>
			) : (
				<p className="text-xs text-muted-foreground">{t(`strategyPlan.state.${plan.state as "approved"}`)}</p>
			)}
		</div>
	);
}
