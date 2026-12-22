import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { op } from "../../lib/api";
import { parseModelSpec, type ThinkingLevel } from "../../lib/models";
import { cn } from "../../lib/utils";

/** What decides a choice of model (`model.list`, docs/models-page.md). Prices are per million tokens. */
export type ModelInfo = { id: string; provider: string; name: string; context?: number; images: boolean; reasoning: boolean; thinkingLevels?: ThinkingLevel[]; price?: { input: number; output: number } };

type Provider = { id: string; name: string };

/** The providers' names, from the same list Providers shows (cached there). */
export function useProviderNames() {
	const list = useQuery({ queryKey: ["model.providers"], queryFn: () => op<Provider[]>("model.providers"), retry: false, staleTime: 60_000 });
	return (id: string) => list.data?.find((p) => p.id === id)?.name ?? id;
}

/** The facts of every model the owner can use, by id. */
export function useModelFacts(): (id: string) => ModelInfo | undefined {
	const list = useQuery({ queryKey: ["model.list"], queryFn: () => op<ModelInfo[]>("model.list"), retry: false, staleTime: 60_000 });
	const byId = new Map((list.data ?? []).map((m) => [m.id, m]));
	return (id) => byId.get(parseModelSpec(id).id);
}

/** 200000 → "200k", 1048576 → "1M". */
export function contextSize(n: number): string {
	return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
}

const dollars = (n: number) => `$${n >= 1 ? +n.toFixed(2) : +n.toFixed(3)}`;

/** The filters of the model list. "Long context" is 200k or more; "cheap" is at most $0.50 per million tokens in. */
export const FILTERS = {
	images: (m?: ModelInfo) => !!m?.images,
	long: (m?: ModelInfo) => (m?.context ?? 0) >= 200_000,
	reasoning: (m?: ModelInfo) => !!m?.reasoning,
	cheap: (m?: ModelInfo) => !!m?.price && m.price.input <= 0.5,
} as const;
export type Filter = keyof typeof FILTERS;

/** A model's facts in one short line: context, images, reasons, price in and out. */
export function ModelFacts({ info, className }: { info?: ModelInfo; className?: string }) {
	const { t } = useTranslation("settings");
	if (!info) return null;
	const parts = [
		info.context ? t("models.facts.context", { size: contextSize(info.context) }) : undefined,
		info.images ? t("models.facts.images") : undefined,
		info.reasoning ? t("models.facts.reasons") : undefined,
		info.price ? t("models.facts.price", { input: dollars(info.price.input), output: dollars(info.price.output) }) : undefined,
	].filter(Boolean);
	if (!parts.length) return null;
	return <span className={cn("text-xs text-muted-foreground", className)}>{parts.join(" · ")}</span>;
}
