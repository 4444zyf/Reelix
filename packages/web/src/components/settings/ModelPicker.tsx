import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronsUp, Plus, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { op } from "../../lib/api";
import { THINKING_LEVELS, type ThinkingLevel, formatModelSpec, modelLabel, modelProvider, parseModelSpec } from "../../lib/models";
import { cn } from "../../lib/utils";
import { Badge } from "../common/Badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import { ModelAvatar } from "../common/ModelAvatar";
import { LIST_BUTTON, Technical, matchesQuery } from "./form";
import { FILTERS, type Filter, ModelFacts, useModelFacts } from "./modelFacts";

type Provider = { id: string; name: string };

/** The providers' names, from the same list Providers shows (cached there). */
export function useProviderNames() {
	const list = useQuery({ queryKey: ["model.providers"], queryFn: () => op<Provider[]>("model.providers"), retry: false, staleTime: 60_000 });
	return (id: string) => list.data?.find((p) => p.id === id)?.name ?? id;
}

/** Where else a model is used: "Background jobs · 1st", one badge per role. */
function UsedFor({ labels }: { labels: string[] }) {
	const { t } = useTranslation("settings");
	if (!labels.length) return null;
	return (
		<span className="flex flex-wrap gap-1" aria-label={t("models.usedFor", { roles: labels.join(", ") })}>
			{labels.map((l) => (
				<Badge key={l} tone="primary">
					{l}
				</Badge>
			))}
		</span>
	);
}

/**
 * A role's models in the order they are tried (docs/models-page.md): each with its rank, its maker's mark, its name
 * as people read it, its provider and facts (context, images, reasons, price) and the other roles that use it; Make
 * first, up, down and remove. Then "Add model": a search of the connected models grouped by provider, with filters.
 * A model the value names that is not connected is kept and marked. `usedBy`: the other roles that list a model.
 */
export function ModelPicker({ models, value, onChange, unknownNote, role, usedBy = () => [] }: { models: string[]; value: string[]; onChange: (v: string[]) => void; unknownNote: string; role: string; usedBy?: (model: string) => string[] }) {
	const { t } = useTranslation("settings");
	const providerName = useProviderNames();
	const facts = useModelFacts();
	const [adding, setAdding] = useState(false);
	const [find, setFind] = useState("");
	const [filters, setFilters] = useState<Filter[]>([]);
	const move = (i: number, to: number) => {
		const c = [...value];
		const [m] = c.splice(i, 1);
		c.splice(to, 0, m!);
		onChange(c);
	};
	const setThinking = (i: number, level?: ThinkingLevel) => {
		const c = [...value];
		c[i] = formatModelSpec(parseModelSpec(c[i]!).id, level);
		onChange(c);
	};
	const chosenIds = new Set(value.map((x) => parseModelSpec(x).id));
	const addable = models.filter((m) => !chosenIds.has(m));
	const found = addable.filter((m) => matchesQuery(find, m, modelLabel(m), providerName(modelProvider(m))) && filters.every((f) => FILTERS[f](facts(m))));
	const groups = [...new Set(found.map(modelProvider))].map((p) => ({ provider: p, models: found.filter((m) => modelProvider(m) === p) }));
	const close = () => (setAdding(false), setFind(""), setFilters([]));
	return (
		<div className="space-y-2">
			{value.length > 0 && (
				<ol className="divide-y divide-border rounded-md border border-border">
					{value.map((m, i) => {
						const { id, thinking } = parseModelSpec(m);
						const name = modelLabel(id);
						const info = facts(id);
						const missing = !models.includes(id);
						const supported = info?.thinkingLevels;
						const showThinking = (supported && supported.length > 1) || !!thinking;
						const baseLevels = supported && supported.length > 1 ? supported : thinking ? (info && !info.reasoning ? [thinking] : [...THINKING_LEVELS]) : [];
						const levels = thinking && !baseLevels.includes(thinking) ? [...baseLevels, thinking] : baseLevels;
						return (
							<li key={`${m}-${i}`} className="flex min-h-11 items-center gap-1 pl-3 pr-1">
								<span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
								<ModelAvatar model={id} className="ml-2" />
								<span className="min-w-0 flex-1 space-y-0.5 py-2 pl-1.5" title={m}>
									<span className="block break-words text-sm font-medium">{name}</span>
									<span className={cn("block text-xs", missing ? "text-warning" : "text-muted-foreground")}>{missing ? unknownNote : providerName(modelProvider(id))}</span>
									{!missing && <ModelFacts info={info} className="block" />}
									{showThinking && (
										<div className="flex flex-wrap items-center gap-2 pt-1">
											<label htmlFor={`thinking-${i}`} className="text-xs text-muted-foreground">
												{t("models.reasoning")}
											</label>
											<Select
												id={`thinking-${i}`}
												aria-label={t("models.reasoningFor", { name })}
												value={thinking ?? ""}
												onValueChange={(v) => setThinking(i, (v || undefined) as ThinkingLevel | undefined)}
												className="h-8 w-auto min-w-28 text-xs"
												options={[{ value: "", label: t("models.thinkingLevel.default") }, ...levels.map((l) => ({ value: l, label: t(`models.thinkingLevel.${l}`) }))]}
											/>
										</div>
									)}
									<UsedFor labels={usedBy(id)} />
									<Technical>{m}</Technical>
								</span>
								{value.length > 2 && (
									<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} title={t("models.makeFirst", { name })} aria-label={t("models.makeFirst", { name })} disabled={i === 0} onClick={() => move(i, 0)}>
										<ChevronsUp />
									</Button>
								)}
								<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("form.moveUp", { name })} disabled={i === 0} onClick={() => move(i, i - 1)}>
									<ArrowUp />
								</Button>
								<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("form.moveDown", { name })} disabled={i === value.length - 1} onClick={() => move(i, i + 1)}>
									<ArrowDown />
								</Button>
								<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("models.remove", { name })} onClick={() => onChange(value.filter((_, idx) => idx !== i))}>
									<X />
								</Button>
							</li>
						);
					})}
				</ol>
			)}
			{adding ? (
				<div className="space-y-2 rounded-md bg-well p-2" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), close())}>
					<div className="flex gap-2">
						<Input type="search" autoFocus value={find} onChange={(e) => setFind(e.target.value)} placeholder={t("models.findModel", { count: addable.length })} aria-label={t("models.findModel", { count: addable.length })} className="h-10" />
						<Button type="button" variant="ghost" className="shrink-0" onClick={close}>
							{t("form.cancel")}
						</Button>
					</div>
					<div role="group" aria-label={t("models.filters")} className="flex flex-wrap gap-1.5">
						{(Object.keys(FILTERS) as Filter[]).map((f) => {
							const on = filters.includes(f);
							return (
								<Button key={f} type="button" size="sm" variant={on ? "default" : "outline"} aria-pressed={on} onClick={() => setFilters(on ? filters.filter((x) => x !== f) : [...filters, f])}>
									{t(`models.filter.${f}`)}
								</Button>
							);
						})}
					</div>
					<div className="max-h-80 space-y-3 overflow-y-auto overscroll-contain" aria-label={t("models.addTo", { role })}>
						{groups.map((g) => (
							<div key={g.provider} role="group" aria-label={providerName(g.provider)}>
								<p className="px-2 pb-1 text-xs font-semibold text-muted-foreground">{providerName(g.provider)}</p>
								<ul>
									{g.models.map((m) => (
										<li key={m}>
											<button type="button" title={m} className="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none" onClick={() => (onChange([...value, m]), close())}>
												<ModelAvatar model={m} />
												<span className="min-w-0 flex-1 space-y-0.5">
													<span className="block break-words">{modelLabel(m)}</span>
													<ModelFacts info={facts(m)} className="block" />
													<UsedFor labels={usedBy(m)} />
												</span>
												<Plus className="size-4 shrink-0 text-muted-foreground" />
											</button>
										</li>
									))}
								</ul>
							</div>
						))}
						{!groups.length && <p className="px-2 py-2 text-sm text-muted-foreground">{t("models.noModelFound")}</p>}
					</div>
				</div>
			) : (
				<div className="space-y-1">
					<Button type="button" variant="outline" size="sm" disabled={!addable.length} onClick={() => setAdding(true)}>
						<Plus /> {value.length ? t("models.addModel") : t("models.addFirstModel")}
					</Button>
					{/* A disabled button says why. */}
					{!addable.length && <p className="text-xs text-muted-foreground">{t(models.length ? "models.allAdded" : "models.noneConnected")}</p>}
				</div>
			)}
		</div>
	);
}
