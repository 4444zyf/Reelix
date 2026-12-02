import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronsUp, Plus, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { op } from "../../lib/api";
import { modelLabel, modelProvider } from "../../lib/models";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ModelAvatar } from "../common/ModelAvatar";
import { LIST_BUTTON, Technical, matchesQuery } from "./form";

type Provider = { id: string; name: string };

/** The providers' names, from the same list Providers shows (cached there). */
function useProviderNames() {
	const list = useQuery({ queryKey: ["model.providers"], queryFn: () => op<Provider[]>("model.providers"), retry: false, staleTime: 60_000 });
	return (id: string) => list.data?.find((p) => p.id === id)?.name ?? id;
}

/**
 * A role's models in the order they are tried (docs/settings.md, "Settings in groups"): each with its rank, its
 * maker's mark, its name as people read it and its provider, Make first, up, down and remove; then "Add model", a
 * search of the connected models grouped by provider. A model the value names that is not connected is kept and marked.
 */
export function ModelPicker({ models, value, onChange, unknownNote, role }: { models: string[]; value: string[]; onChange: (v: string[]) => void; unknownNote: string; role: string }) {
	const { t } = useTranslation("settings");
	const providerName = useProviderNames();
	const [adding, setAdding] = useState(false);
	const [find, setFind] = useState("");
	const move = (i: number, to: number) => {
		const c = [...value];
		const [m] = c.splice(i, 1);
		c.splice(to, 0, m!);
		onChange(c);
	};
	const addable = models.filter((m) => !value.includes(m));
	const found = addable.filter((m) => matchesQuery(find, m, modelLabel(m), providerName(modelProvider(m))));
	const groups = [...new Set(found.map(modelProvider))].map((p) => ({ provider: p, models: found.filter((m) => modelProvider(m) === p) }));
	const close = () => (setAdding(false), setFind(""));
	return (
		<div className="space-y-2">
			{value.length > 0 && (
				<ol className="divide-y divide-border rounded-md border border-border">
					{value.map((m, i) => {
						const name = modelLabel(m);
						const missing = !models.includes(m);
						return (
							<li key={m} className="flex min-h-11 items-center gap-1 pl-3 pr-1">
								<span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
								<ModelAvatar model={m} className="ml-2" />
								<span className="min-w-0 flex-1 py-1.5 pl-1.5" title={m}>
									<span className="block break-words text-sm font-medium">{name}</span>
									<span className={cn("block text-xs", missing ? "text-warning" : "text-muted-foreground")}>{missing ? unknownNote : providerName(modelProvider(m))}</span>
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
								<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("models.remove", { name })} onClick={() => onChange(value.filter((x) => x !== m))}>
									<X />
								</Button>
							</li>
						);
					})}
				</ol>
			)}
			{adding ? (
				<div className="space-y-2 rounded-md border border-border p-2" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), close())}>
					<div className="flex gap-2">
						<Input type="search" autoFocus value={find} onChange={(e) => setFind(e.target.value)} placeholder={t("models.findModel", { count: addable.length })} aria-label={t("models.findModel", { count: addable.length })} className="h-10" />
						<Button type="button" variant="ghost" className="shrink-0" onClick={close}>
							{t("form.cancel")}
						</Button>
					</div>
					<div className="max-h-72 space-y-3 overflow-y-auto overscroll-contain" aria-label={t("models.addTo", { role })}>
						{groups.map((g) => (
							<div key={g.provider} role="group" aria-label={providerName(g.provider)}>
								<p className="px-2 pb-1 text-xs font-semibold text-muted-foreground">{providerName(g.provider)}</p>
								<ul>
									{g.models.map((m) => (
										<li key={m}>
											<button type="button" title={m} className="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none" onClick={() => (onChange([...value, m]), close())}>
												<ModelAvatar model={m} />
												<span className="min-w-0 flex-1 break-words">{modelLabel(m)}</span>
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
