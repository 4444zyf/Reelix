import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { endpoints } from "./api";
import type { CollectionFindings, CuratorShown, Finding, ScopeFacts } from "./types";

/**
 * One shared reading of the collection curator's findings (docs/ui-rearchitecture.md §4.1). Every surface — Discover,
 * Following, Title Detail, Collection Detail, the Library's cleanup hint and Settings → Library → Maintenance — reads
 * through `useCuratorFindings()`, never by filtering the raw list on `kind` alone: candidates and `dismiss:*` scope rows
 * never leak into cards or counts.
 */
export type Row = CollectionFindings["findings"][number];
export type ScopeFinding = Row & { facts: ScopeFacts };
export type DismissedGroup = "discover" | "season" | "user_collection" | "cull";

export type CuratorSelectors = {
	visible: Finding[];
	dismissed: Finding[];
	scopes: ScopeFinding[];
	byKind: { collectionGaps: Finding[]; seasonGaps: Extract<Finding, { kind: "season_gap" }>[]; userCollectionGaps: Extract<Finding, { kind: "user_collection_gap" }>[]; culls: Extract<Finding, { kind: "cull" }>[] };
	dismissedByKind: Record<DismissedGroup, (Finding | ScopeFinding)[]>;
	meta: { looked_at?: string; next_look?: string; due: boolean; media_server: boolean };
};

export const isScope = (f: { key: string }) => f.key.startsWith("dismiss:");

const groupOf = (kind: Finding["kind"]): DismissedGroup => (kind === "collection_gap" || kind === "maker_gap" ? "discover" : kind === "season_gap" ? "season" : kind === "user_collection_gap" ? "user_collection" : "cull");

function scopeKeyOf(f: Finding): string | undefined {
	if (f.kind === "collection_gap") return `dismiss:collection:${f.facts.group.id}`;
	if (f.kind === "maker_gap") return `dismiss:maker:${f.facts.group.id}`;
	if (f.kind === "season_gap") return `dismiss:show:${f.title_id}`;
	return undefined;
}

export function selectFindings(data: CollectionFindings | undefined): CuratorSelectors {
	const rows = data?.findings ?? [];
	const visible = rows.filter((f): f is Finding => f.state === "shown" && !isScope(f));
	const scopes = rows.filter((f): f is ScopeFinding => isScope(f) && f.state === "dismissed");
	// A finding covered by an active wider dismissal (either the initiating key or live scope membership) is listed once, as that scope.
	const scopeKeys = new Set(scopes.map((s) => s.key));
	const covered = new Set(scopes.map((s) => s.facts.key));
	const dismissed = rows.filter((f): f is Finding => {
		if (f.state !== "dismissed" || isScope(f) || covered.has(f.key)) return false;
		const sk = scopeKeyOf(f as Finding);
		return !(sk && scopeKeys.has(sk));
	});
	const dismissedByKind: CuratorSelectors["dismissedByKind"] = { discover: [], season: [], user_collection: [], cull: [] };
	for (const f of [...scopes, ...dismissed]) dismissedByKind[groupOf(f.kind)].push(f);
	return {
		visible,
		dismissed,
		scopes,
		byKind: {
			collectionGaps: visible.filter((f) => f.kind === "collection_gap" || f.kind === "maker_gap"),
			seasonGaps: visible.filter((f): f is Extract<Finding, { kind: "season_gap" }> => f.kind === "season_gap"),
			userCollectionGaps: visible.filter((f): f is Extract<Finding, { kind: "user_collection_gap" }> => f.kind === "user_collection_gap"),
			culls: visible.filter((f): f is Extract<Finding, { kind: "cull" }> => f.kind === "cull"),
		},
		dismissedByKind,
		meta: { looked_at: data?.looked_at, next_look: data?.next_look, due: !!data?.due, media_server: !!data?.media_server },
	};
}

/** The one `["collection"]` cache, shared by every screen (curator findings only; owner groupings are `["collections"]`). */
export function useCuratorFindings() {
	const q = useQuery({ queryKey: ["collection"], queryFn: endpoints.collection, staleTime: 60_000 });
	const selectors = useMemo(() => selectFindings(q.data), [q.data]);
	return { ...q, ...selectors };
}

/** The title a finding is about. */
export const subjectOf = (f: Finding): CuratorShown => (f.kind === "season_gap" ? f.facts.show : f.kind === "user_collection_gap" ? f.facts.title : f.facts.film);

/** The collection ids a released gap belongs to: its primary one and the others it is also in. */
export const collectionsOf = (f: Extract<Finding, { kind: "user_collection_gap" }>) => [f.facts.primary.id, ...(f.facts.also_in ?? []).map((a) => a.id)];

/** Numbers as runs: [1, 2, 3, 5] → "1–3, 5". */
export function runs(ns: number[]): string {
	const sorted = [...ns].sort((a, b) => a - b);
	const out: string[] = [];
	for (let i = 0; i < sorted.length; i++) {
		let j = i;
		while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
		out.push(i === j ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`);
		i = j;
	}
	return out.join(", ");
}

/** A title's page when it is in the library, else Discover, which finds it at TMDB. */
export const discoverHref = (titleId: string, season?: number) => `/discover?title=${encodeURIComponent(titleId)}${season !== undefined ? `&season=${season}` : ""}`;
export const titleHref = (titleId: string) => `/library/${encodeURIComponent(titleId)}`;
