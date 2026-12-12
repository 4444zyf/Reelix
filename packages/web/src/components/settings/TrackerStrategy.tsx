import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { op } from "../../lib/api";
import type { StrategyRemoval, StrategySite, StrategyStatus, StrategyTorrent } from "../../lib/types";
import { formatBytes, formatDateTime } from "../../lib/utils";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import { FolderPicker } from "./FolderPicker";
import { Row, SaveBar, getPath, useConfigDraft } from "./form";
import { ServiceCard, type ServiceState } from "./Services";

const PATHS = ["strategy.folder", "strategy.budget_gb", "strategy.keep_free_gb", "strategy.max_torrents", "strategy.upload_kib"] as const;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** A number field's text as a number, or the text itself for the form to refuse. */
const number = (v: string) => (v.trim() === "" ? undefined : /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v);

/**
 * Improving accounts (docs/tracker-strategy.md §4, §8), under Tracker accounts: the strategy's folder and limits in one form
 * with one Save, the risks in plain words, and what only the owner does, here because it must run as the owner (a plugin's
 * page runs as its plugin, which may not): each site's goal, rule card and switch, the stop with its option to pause
 * finished torrents, resuming, and removing held torrents.
 */
export function TrackerStrategyCard({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const draft = useConfigDraft(config, [...PATHS]);
	const [picking, setPicking] = useState(false);
	/** The torrent to remove, and the site's rule it would break: known from the page, or told by Reelix on fresh state. */
	const [removing, setRemoving] = useState<{ torrent: StrategyTorrent; early?: StrategyRemoval["needs_early"] }>();
	const [stopping, setStopping] = useState(false);
	const [pauseSeeding, setPauseSeeding] = useState(false);
	const status = useQuery({ queryKey: ["strategy", "status"], queryFn: () => op<StrategyStatus>("strategy.status") });
	// The sites as the Tracker accounts plugin shows them; nothing while the plugin is off.
	const sites = useQuery({ queryKey: ["strategy", "sites"], queryFn: () => op<{ sites: StrategySite[] }>("sites.status"), retry: false });
	const s = status.data;
	const unmet = s?.torrents.filter((x) => x.state === "seeding" && !x.releasable).length ?? 0;
	const state: ServiceState = !s ? "not_tested" : s.stopped ? "paused" : s.on ? "connected" : getPath(config, "strategy.folder") ? "needs_setup" : "unused";
	const effect = !s ? t("strategy.what") : s.stopped ? t("strategy.stopped", { why: t(`strategy.why.${s.stopped.why as "owner"}`) }) : s.on ? t("strategy.on", { used: formatBytes(s.reserved), budget: formatBytes(s.limits.budget), n: s.torrents.length }) : t("strategy.off");
	const field = (p: (typeof PATHS)[number], label: string, help: string, step = "1") => (
		<Row label={label} htmlFor={p} help={help} technical={p} error={draft.errors[p]}>
			<Input id={p} inputMode="decimal" type="text" value={String(draft.get(p) ?? "")} step={step} onChange={(e) => draft.set(p, number(e.target.value))} aria-invalid={typeof draft.get(p) === "string" || undefined} />
		</Row>
	);
	const act = async (name: string, input: object, done: string) => {
		try {
			await op(name, input);
			toast({ title: done });
		} catch (e) {
			toast({ title: t("strategy.failed"), description: message(e), variant: "destructive" });
		}
		await qc.invalidateQueries({ queryKey: ["strategy"] });
	};
	/**
	 * Remove one torrent. `early` is sent only from the dialog that names the site's rule. Reelix judges on what the
	 * downloader shows now: when a torrent turns out to be bound by the rule, nothing is removed and that dialog opens.
	 */
	const remove = async (torrent: StrategyTorrent, early: boolean) => {
		let out: StrategyRemoval | undefined;
		try {
			[out] = await op<StrategyRemoval[]>("strategy.remove", { hashes: [torrent.hash], early });
		} catch (e) {
			toast({ title: t("strategy.failed"), description: message(e), variant: "destructive" });
		}
		await qc.invalidateQueries({ queryKey: ["strategy"] });
		if (out?.removed) toast({ title: t("strategy.removed") });
		else if (out?.needs_early && !early) return setRemoving({ torrent, early: out.needs_early });
		else if (out) toast({ title: t("strategy.failed"), description: out.why, variant: "destructive" });
		setRemoving(undefined);
	};
	const folder = (draft.get("strategy.folder") as string | undefined) ?? "";
	return (
		<ServiceCard id="strategy" title={t("strategy.title")} state={state} effect={effect} search={["strategy", "ratio", "seeding"]}>
			<form className="space-y-4" onSubmit={(e) => (e.preventDefault(), void draft.save())}>
				<Row label={t("strategy.folder")} htmlFor="strategy.folder" help={t("strategy.folderHelp")} technical="strategy.folder" error={draft.errors["strategy.folder"]}>
					<div className="flex gap-2">
						<Input id="strategy.folder" value={folder} className="font-mono text-xs" onChange={(e) => draft.set("strategy.folder", e.target.value || undefined)} />
						<Button type="button" variant="outline" className="shrink-0" onClick={() => setPicking(true)}>
							<FolderOpen />
							{t("folderPicker.browse")}
						</Button>
					</div>
					<FolderPicker open={picking} onOpenChange={setPicking} start={folder} onChoose={(p) => draft.set("strategy.folder", p)} level="downloads" />
				</Row>
				{field("strategy.budget_gb", t("strategy.budget"), t("strategy.budgetHelp"), "0.1")}
				{field("strategy.keep_free_gb", t("strategy.keepFree"), t("strategy.keepFreeHelp"), "0.1")}
				{field("strategy.max_torrents", t("strategy.maxTorrents"), t("strategy.maxTorrentsHelp"))}
				{field("strategy.upload_kib", t("strategy.upload"), t("strategy.uploadHelp"))}
				<SaveBar dirty={draft.dirty} busy={draft.busy} onSave={() => void draft.save()} onDiscard={draft.discard} />
			</form>
			<div className="space-y-1 text-sm text-muted-foreground">
				<p className="font-medium text-foreground">{t("strategy.risksTitle")}</p>
				<ul className="list-disc space-y-1 pl-5">
					{(["automation", "charged", "guess", "rule", "outage", "disk"] as const).map((k) => (
						<li key={k}>{t(`strategy.risk.${k}`)}</li>
					))}
				</ul>
			</div>
			{sites.data?.sites.filter((x) => x.strategy?.verified).map((x) => <SiteControls key={`${x.id}:${x.strategy?.draft?.drafted_at ?? ""}:${x.strategy?.card?.version ?? 0}`} site={x} act={act} />)}
			{s?.on && !s.stopped && (
				<div className="flex flex-wrap items-center gap-2 rounded-md bg-surface px-3 py-2 text-sm">
					<span className="min-w-0 flex-1">{t("strategy.stopHelp")}</span>
					<Button size="sm" variant="destructive" onClick={() => (setPauseSeeding(false), setStopping(true))}>
						{t("strategy.stop")}
					</Button>
				</div>
			)}
			{s?.stopped && (
				<div className="flex flex-wrap items-center gap-2 rounded-md bg-surface px-3 py-2 text-sm">
					<span className="min-w-0 flex-1">{t("strategy.stoppedSince", { why: t(`strategy.why.${s.stopped.why as "owner"}`) })}</span>
					<Button size="sm" variant="outline" onClick={() => void act("strategy.resume", {}, t("strategy.resumed"))}>
						{t("strategy.resume")}
					</Button>
				</div>
			)}
			{!!s?.torrents.length && (
				<ul className="space-y-1">
					{s.torrents.map((x) => (
						<li key={x.hash} className="flex flex-wrap items-center gap-2 rounded-md bg-surface px-2.5 py-1.5 text-sm">
							<span className="min-w-0 flex-1 break-words">{x.name}</span>
							<span className="text-xs text-muted-foreground">{t("strategy.torrentLine", { size: formatBytes(x.size), hours: Math.floor(x.seeded_hours), required: Math.ceil(x.required_hours), uploaded: formatBytes(x.uploaded) })}</span>
							<Button size="sm" variant="ghost" onClick={() => setRemoving({ torrent: x, early: x.done_at && !x.releasable ? { hours: Math.floor(x.seeded_hours), required: Math.ceil(x.required_hours), min: x.min_seed_hours, days: x.within_days } : undefined })}>
								{t("strategy.remove")}
							</Button>
						</li>
					))}
				</ul>
			)}
			<ConfirmDialog
				open={!!removing}
				onOpenChange={(o) => !o && setRemoving(undefined)}
				title={t("strategy.removeTitle", { name: removing?.torrent.name ?? "" })}
				description={removing && (removing.early ? t("strategy.removeEarly", removing.early) : t("strategy.removeBody"))}
				confirmLabel={removing?.early ? t("strategy.removeEarlyConfirm") : t("strategy.remove")}
				destructive
				onConfirm={() => removing && remove(removing.torrent, !!removing.early)}
			/>
			<ConfirmDialog
				open={stopping}
				onOpenChange={setStopping}
				title={t("strategy.stopTitle")}
				description={t("strategy.stopBody")}
				confirmLabel={t("strategy.stop")}
				destructive
				onConfirm={() => act("strategy.stop", pauseSeeding ? { pause_seeding: true } : {}, t("strategy.stoppedNow"))}
			>
				<label className="flex items-start gap-2 text-sm">
					<input type="checkbox" className="mt-1" checked={pauseSeeding} onChange={(e) => setPauseSeeding(e.target.checked)} />
					<span>{t("strategy.pauseSeeding", { n: unmet })}</span>
				</label>
			</ConfirmDialog>
		</ServiceCard>
	);
}

type Act = (name: string, input: object, done: string) => Promise<void>;

/**
 * One tracker account's goal, rule card and switch. Each button runs the Tracker accounts plugin's operation as the owner:
 * confirming a card and switching on are the owner's alone.
 */
function SiteControls({ site, act }: { site: StrategySite; act: Act }) {
	const { t } = useTranslation("settings");
	const x = site.strategy!;
	const fields = x.draft ?? x.card;
	const [kind, setKind] = useState<"ratio" | "upload">(x.goal?.kind ?? "ratio");
	const [target, setTarget] = useState(x.goal ? String(x.goal.target) : "");
	const [card, setCard] = useState({ hours: String(fields?.min_seed_hours || ""), days: String(fields?.within_days || ""), applies: fields?.applies ?? "all", automation: fields?.automation ?? "not_stated", fits: fields?.fits ?? false });
	const [busy, setBusy] = useState(false);
	const run = async (name: string, input: object, done: string) => {
		setBusy(true);
		await act(name, { site: site.id, ...input }, done);
		setBusy(false);
	};
	const quotes = fields?.quotes ?? {};
	const id = (name: string) => `strategy-${site.id}-${name}`;
	return (
		<section className="space-y-3 rounded-md bg-surface px-3 py-3 text-sm" aria-label={site.site}>
			<div className="flex flex-wrap items-center gap-2">
				<strong className="min-w-0 flex-1 break-words">{site.site}</strong>
				<span className="text-xs text-muted-foreground">{x.on ? t("strategy.site.on") : t("strategy.site.off")}</span>
				<Button size="sm" variant={x.on ? "outline" : "default"} disabled={busy || (!x.on && !!x.cardProblem)} onClick={() => void run("sites.strategy", { on: !x.on }, x.on ? t("strategy.site.switchedOff") : t("strategy.site.switchedOn"))}>
					{x.on ? t("strategy.site.switchOff") : t("strategy.site.switchOn")}
				</Button>
			</div>
			{x.tripped && <p className="text-destructive-foreground">{t("strategy.site.tripped")}</p>}
			{!x.on && x.cardProblem && <p className="text-xs text-muted-foreground">{t(`strategy.site.cardProblem.${x.cardProblem}`)}</p>}
			<form className="flex flex-wrap items-end gap-2" onSubmit={(e) => (e.preventDefault(), void run("sites.goal", { kind, target: Number(target) }, t("strategy.site.goalSet")))}>
				<p className="w-full text-xs text-muted-foreground">{x.goal ? t(`strategy.site.goal_${x.goal.kind}`, { target: x.goal.target }) : t("strategy.site.noGoal")}</p>
				<Select id={id("kind")} aria-label={t("strategy.site.goalKind")} value={kind} onValueChange={(v) => setKind(v as "ratio" | "upload")} className="w-auto" options={[{ value: "ratio", label: t("strategy.site.kind_ratio") }, { value: "upload", label: t("strategy.site.kind_upload") }]} />
				<Input id={id("target")} aria-label={t("strategy.site.goalTarget")} inputMode="decimal" className="w-24" value={target} onChange={(e) => setTarget(e.target.value)} />
				<Button type="submit" size="sm" variant="outline" disabled={busy || !(Number(target) > 0)}>
					{t("strategy.site.setGoal")}
				</Button>
				{x.goal && (
					<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run("sites.goal", { clear: true }, t("strategy.site.goalCleared"))}>
						{t("strategy.site.clearGoal")}
					</Button>
				)}
			</form>
			<div className="space-y-2">
				<div className="flex flex-wrap items-center gap-2">
					<span className="min-w-0 flex-1">{x.card ? t("strategy.site.cardConfirmed", { version: x.card.version, date: formatDateTime(x.card.confirmed_at) }) : t("strategy.site.cardNone")}</span>
					<Button size="sm" variant="outline" disabled={busy} onClick={() => void run("sites.rules_draft", {}, t("strategy.site.drafted"))}>
						{t("strategy.site.draft")}
					</Button>
				</div>
				{fields && (
					<form className="space-y-2" onSubmit={(e) => (e.preventDefault(), void run("sites.rules_confirm", { min_seed_hours: Number(card.hours), within_days: Number(card.days), applies: card.applies, fits: card.fits, automation: card.automation }, t("strategy.site.confirmed")))}>
						{x.draft && <p className="text-xs text-muted-foreground">{t("strategy.site.draftHelp")}</p>}
						{(["min_seed_hours", "within_days", "applies", "fits", "automation"] as const).map(
							(k) =>
								quotes[k] && (
									<blockquote key={k} className="border-l-2 border-border pl-2 text-xs text-muted-foreground">
										{quotes[k]}
									</blockquote>
								),
						)}
						<div className="flex flex-wrap items-end gap-2">
							<label className="grid gap-1 text-xs text-muted-foreground" htmlFor={id("hours")}>
								{t("strategy.site.hours")}
								<Input id={id("hours")} inputMode="decimal" className="w-24" value={card.hours} onChange={(e) => setCard({ ...card, hours: e.target.value })} />
							</label>
							<label className="grid gap-1 text-xs text-muted-foreground" htmlFor={id("days")}>
								{t("strategy.site.days")}
								<Input id={id("days")} inputMode="decimal" className="w-24" value={card.days} onChange={(e) => setCard({ ...card, days: e.target.value })} />
							</label>
							<Select id={id("applies")} aria-label={t("strategy.site.applies")} value={card.applies} onValueChange={(v) => setCard({ ...card, applies: v as "all" | "marked" })} className="w-auto" options={[{ value: "all", label: t("strategy.site.applies_all") }, { value: "marked", label: t("strategy.site.applies_marked") }]} />
							<Select id={id("automation")} aria-label={t("strategy.site.automation")} value={card.automation} onValueChange={(v) => setCard({ ...card, automation: v as "allowed" | "not_stated" | "forbidden" })} className="w-auto" options={(["allowed", "not_stated", "forbidden"] as const).map((v) => ({ value: v, label: t(`strategy.site.automation_${v}`) }))} />
						</div>
						<label className="flex items-start gap-2">
							<input type="checkbox" className="mt-1" checked={card.fits} onChange={(e) => setCard({ ...card, fits: e.target.checked })} />
							<span>{t("strategy.site.fits")}</span>
						</label>
						<Button type="submit" size="sm" disabled={busy || !(Number(card.hours) > 0) || !(Number(card.days) > 0)}>
							{t("strategy.site.confirm")}
						</Button>
					</form>
				)}
			</div>
		</section>
	);
}
