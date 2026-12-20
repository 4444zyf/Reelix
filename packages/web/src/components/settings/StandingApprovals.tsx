import { useQuery, useQueryClient } from "@tanstack/react-query";
import { History, MessageSquare, ShieldCheck, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import type { StandingRule } from "../../lib/types";
import { formatBytes, formatDateTime, formatNumber, timeAgo } from "../../lib/utils";
import { Badge, type Tone } from "../common/Badge";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { Markdown } from "../common/Markdown";
import { ErrorState, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Progress } from "../ui/progress";
import { Switch } from "../ui/switch";
import { Disclosure, Searchable } from "./form";

const STATE_TONE: Record<StandingRule["state"], Tone> = { active: "success", paused: "warning", draft: "info", expired: "muted", revoked: "muted" };

/** Run one change of a rule; the list, the rule and Activity follow. */
function useChange() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const [busy, setBusy] = useState<string>();
	const change = async (action: "approve" | "pause" | "resume" | "revoke", rule: StandingRule, done?: string) => {
		setBusy(action);
		try {
			const r = await endpoints.changeStanding(action, rule.id);
			await qc.invalidateQueries({ queryKey: ["standing"] });
			if (done) toast({ title: done });
			return r;
		} catch (e) {
			toast({ title: t("standing.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
			return undefined;
		} finally {
			setBusy(undefined);
		}
	};
	return { busy, change };
}

/**
 * A draft as the owner decides on it: Reelix's restatement, what it would allow among the torrents now in the downloader,
 * Approve and Decline (docs/standing-approvals.md §5). In chat and in Settings. `onDecided`: tell the conversation.
 */
export function StandingDraft({ id, onDecided, readOnly }: { id: string; readOnly?: boolean; onDecided?: (approved: boolean, rule: StandingRule) => void }) {
	const { t } = useTranslation("settings");
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["standing", id], queryFn: () => endpoints.standingRule(id) });
	const { busy, change } = useChange();
	if (isLoading) return <Spinner />;
	if (error || !data) return <ErrorState error={error} onRetry={() => refetch()} />;
	const { rule, matches } = data;
	const allowed = matches.torrents.filter((m) => m.allowed);
	const others = matches.torrents.filter((m) => !m.allowed);
	const decide = async (approve: boolean) => {
		const r = await change(approve ? "approve" : "revoke", rule, t(approve ? "standing.approved" : "standing.declined"));
		if (r) onDecided?.(approve, r);
	};
	return (
		<div className="space-y-3" data-testid={`standing-${rule.id}`}>
			<p className="text-xs text-muted-foreground">{t("standing.words", { words: rule.words })}</p>
			<Markdown text={rule.restatement} className="text-sm" />
			<div className="space-y-1.5">
				<p className="text-sm font-medium">{t("standing.matchesTitle")}</p>
				<p className="text-sm text-muted-foreground">{matches.unavailable ? t("standing.unavailable", { why: matches.unavailable }) : matches.allowed ? t("standing.matches", { count: matches.allowed, size: formatBytes(matches.bytes) }) : t("standing.noMatches")}</p>
				{!!allowed.length && (
					<ul className="space-y-1">
						{allowed.map((m) => (
							<li key={m.hash} className="rounded-md bg-surface px-2.5 py-1.5 text-sm">
								<p className="break-words">{m.name}</p>
								{m.facts && <p className="text-xs text-muted-foreground">{t("standing.facts", { size: formatBytes(m.facts.bytes), days: m.facts.seeding_days, ratio: formatNumber(m.facts.ratio, { maximumFractionDigits: 2 }) })}</p>}
							</li>
						))}
					</ul>
				)}
				{!!others.length && (
					<Disclosure title={t("standing.others", { n: others.length })}>
						<ul className="space-y-1">
							{others.map((m) => (
								<li key={m.hash} className="text-xs">
									<span className="break-words">{m.name}</span> <span className="text-muted-foreground">· {m.refused ? t("standing.notJudged", { why: m.refused }) : t("standing.notMatching")}</span>
								</li>
							))}
						</ul>
					</Disclosure>
				)}
			</div>
			{rule.state === "draft" && !readOnly ? (
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" disabled={!!busy} onClick={() => decide(true)}>
						{busy === "approve" && <Spinner />}
						{t("standing.approve")}
					</Button>
					<Button size="sm" variant="outline" disabled={!!busy} onClick={() => decide(false)}>
						{busy === "revoke" && <Spinner />}
						{t("standing.decline")}
					</Button>
				</div>
			) : (
				<p className="text-xs text-muted-foreground">{rule.why ? t(`standing.why.${rule.why}`) : t(`standing.state.${rule.state}`)}</p>
			)}
		</div>
	);
}

/** One rule in force or ended: no fields, so no Save. Pause is a switch, Revoke asks once, Uses opens Activity (§8.2). */
function RuleCard({ rule }: { rule: StandingRule }) {
	const { t } = useTranslation("settings");
	const { busy, change } = useChange();
	const [revoking, setRevoking] = useState(false);
	const live = rule.state === "active" || rule.state === "paused";
	const switchId = `standing-${rule.id}`;
	return (
		<div className="space-y-2 rounded-lg border border-line bg-surface px-3 py-2.5" data-testid={`standing-${rule.id}`}>
			<div className="flex flex-wrap items-center gap-2">
				<ShieldCheck className="h-4 w-4 shrink-0 text-primary" aria-hidden />
				<p className="min-w-0 flex-1 break-words text-sm font-semibold">{rule.words}</p>
				<Badge tone={STATE_TONE[rule.state]}>{t(`standing.state.${rule.state}`)}</Badge>
			</div>
			{rule.why && rule.state !== "active" && <p className="text-xs text-warning-foreground">{t(`standing.why.${rule.why}`)}</p>}
			<Markdown text={rule.restatement} className="text-sm text-muted-foreground" />
			<p className="text-xs text-muted-foreground">{t("standing.plugin", { plugin: rule.plugin })}</p>
			{live && (
				<div className="space-y-1">
					<Progress value={Math.min(100, (rule.today.count / rule.per_day) * 100)} className="h-1.5" aria-label={t("standing.todayLabel")} />
					<p className="text-xs">{t("standing.today", { used: rule.today.count, max: rule.per_day, bytes: formatBytes(rule.today.bytes), maxBytes: formatBytes(rule.bytes_per_day) })}</p>
				</div>
			)}
			<p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
				<span>{t("standing.total", { count: rule.total.count })}</span>
				<span>{rule.last_used_at ? t("standing.lastUsed", { when: timeAgo(rule.last_used_at) }) : t("standing.never")}</span>
				{rule.expires_at && <span>{t(rule.state === "active" || rule.state === "paused" ? "standing.ends" : "standing.ended", { date: formatDateTime(rule.expires_at) })}</span>}
			</p>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
				{live && (
					<label htmlFor={switchId} className="inline-flex min-h-9 items-center gap-2 text-sm pointer-coarse:min-h-11">
						<Switch id={switchId} checked={rule.state === "active"} disabled={!!busy} onCheckedChange={(on) => void change(on ? "resume" : "pause", rule)} />
						{t("standing.inForce")}
					</label>
				)}
				<Button asChild variant="ghost" size="sm" className="h-8 px-2 text-xs pointer-coarse:h-11">
					<Link to={`/activity?standing=${encodeURIComponent(rule.id)}`}>
						<History /> {t("standing.uses")}
					</Link>
				</Button>
				{live && (
					<Button variant="ghost" size="sm" className="h-8 px-2 text-xs text-destructive-foreground pointer-coarse:h-11" onClick={() => setRevoking(true)}>
						<Trash2 /> {t("standing.revoke")}
					</Button>
				)}
			</div>
			<ConfirmDialog
				open={revoking}
				onOpenChange={setRevoking}
				title={t("standing.revokeTitle", { words: rule.words })}
				description={t("standing.revokeDescription")}
				destructive
				confirmLabel={t("standing.revoke")}
				onConfirm={() => change("revoke", rule, t("standing.revoked"))}
			/>
		</div>
	);
}

/** Settings → Standing approvals: drafts to decide, the rules in force, then those paused or expired, then a folded Past. */
export function StandingApprovals() {
	const { t } = useTranslation("settings");
	const { askAbout } = useChat();
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["standing"], queryFn: endpoints.standing });
	if (isLoading) return <Spinner />;
	if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
	const rules = data ?? [];
	const drafts = rules.filter((r) => r.state === "draft");
	const current = rules.filter((r) => r.state === "active" || r.state === "paused" || r.state === "expired");
	const past = rules.filter((r) => r.state === "revoked" && r.approved_at);
	const text = (r: StandingRule) => [r.words, r.plugin, r.restatement];
	return (
		<div className="space-y-4">
			{!drafts.length && !current.length && (
				<Searchable text={[t("standing.empty"), t("standing.emptyAsk")]}>
					<div className="space-y-2">
						<p className="text-sm text-muted-foreground">{t("standing.empty")}</p>
						<Button variant="outline" size="sm" onClick={() => askAbout(t("standing.askPrompt"))}>
							<MessageSquare /> {t("standing.emptyAsk")}
						</Button>
					</div>
				</Searchable>
			)}
			{!!drafts.length && (
				<div className="space-y-2">
					<h3 className="text-sm font-semibold">{t("standing.drafts")}</h3>
					{drafts.map((r) => (
						<Searchable key={r.id} text={text(r)} className="rounded-lg border border-line bg-surface px-3 py-2.5">
							<StandingDraft id={r.id} />
						</Searchable>
					))}
				</div>
			)}
			{current.map((r) => (
				<Searchable key={r.id} text={text(r)}>
					<RuleCard rule={r} />
				</Searchable>
			))}
			{!!past.length && (
				<Searchable text={[t("standing.past"), ...past.flatMap(text)]}>
					<Disclosure title={t("standing.pastCount", { n: past.length })}>
						{past.map((r) => (
							<RuleCard key={r.id} rule={r} />
						))}
					</Disclosure>
				</Searchable>
			)}
		</div>
	);
}
