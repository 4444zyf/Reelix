import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellOff, Lock, Plus, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { endpoints } from "../../lib/api";
import { collectionsOf, useCuratorFindings } from "../../lib/curator";
import { Badge } from "../common/Badge";
import { Empty, ErrorState, Loading, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { CollectionCover } from "./CollectionCover";

/** Library → Collections tab (docs/collections.md §7.2). */
export function CollectionsTab({ query }: { query: string }) {
	const { t } = useTranslation(["library", "common"]);
	const qc = useQueryClient();
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["collections"], queryFn: () => endpoints.collections() });
	// Open released gaps per collection, so a gap never disappears unseen inside a closed collection (docs/ui-redesign-opus.md §5.5).
	const findings = useCuratorFindings();
	const gaps = useMemo(() => {
		const m = new Map<string, number>();
		for (const f of findings.byKind.userCollectionGaps) for (const id of collectionsOf(f)) m.set(id, (m.get(id) ?? 0) + 1);
		return m;
	}, [findings.byKind.userCollectionGaps]);
	const muted = useMemo(() => new Set(findings.scopes.filter((s) => s.facts.scope === "user_collection").map((s) => s.key.slice("dismiss:user_collection:".length))), [findings.scopes]);
	const [createOpen, setCreateOpen] = useState(false);
	const [name, setName] = useState("");
	const [notes, setNotes] = useState("");
	const [locked, setLocked] = useState(false);

	const create = useMutation({
		mutationFn: () => endpoints.createCollection({ name: name.trim(), notes: notes.trim() || undefined, locked }),
		onSuccess: (created) => {
			setCreateOpen(false);
			setName("");
			setNotes("");
			setLocked(false);
			void qc.invalidateQueries({ queryKey: ["collections"] });
			toast({ title: t("collections.created"), description: created.name });
		},
		onError: (e) => toast({ title: t("collections.createFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	const organize = useMutation({
		mutationFn: () => endpoints.organizeCollections(),
		onSuccess: (res) => {
			toast({
				title: res.deferred ? t("collections.organizeDeferred") : t("collections.organized"),
				description: res.text,
				variant: res.reason === "error" ? "destructive" : "default",
			});
			void qc.invalidateQueries({ queryKey: ["collections"] });
			void qc.invalidateQueries({ queryKey: ["collection-detail"] });
		},
		onError: (e) => toast({ title: t("collections.organizeFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	const list = useMemo(() => {
		const all = data?.collections ?? [];
		const needle = query.trim().toLowerCase();
		if (!needle) return all;
		return all.filter((c) => c.name.toLowerCase().includes(needle) || c.notes.toLowerCase().includes(needle));
	}, [data, query]);

	if (isLoading) return <Loading />;
	if (error) return <ErrorState error={error} onRetry={() => refetch()} />;

	return (
		<div className="space-y-5">
			<div className="flex flex-wrap items-center gap-2">
				<p className="text-sm text-muted-foreground">{t("collections.count", { count: data?.collections.length ?? 0 })}</p>
				<div className="ml-auto flex flex-wrap gap-2">
					<Button variant="outline" size="sm" disabled={organize.isPending} onClick={() => organize.mutate()}>
						{organize.isPending ? <Spinner /> : <Sparkles />}
						{t("collections.organize")}
					</Button>
					<Button size="sm" onClick={() => setCreateOpen(true)}>
						<Plus />
						{t("collections.new")}
					</Button>
				</div>
			</div>

			{list.length === 0 ? (
				<Empty title={data?.collections.length ? t("collections.noMatch") : t("collections.empty")}>
					{data?.collections.length ? null : t("collections.emptyHint")}
				</Empty>
			) : (
				<div className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4">
					{list.map((c) => (
						<Link
							key={c.id}
							to={`/library/collections/${encodeURIComponent(c.id)}`}
							className="surface-card group flex flex-col overflow-hidden rounded-xl p-2.5 transition-all hover:-translate-y-0.5 hover:bg-surface-hover hover:ring-2 hover:ring-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
						>
							<div className="relative">
								<CollectionCover name={c.name} coverPosterPath={c.cover_poster_path} posters={c.cover_posters} className="w-full" />
								{c.locked && (
									<span
										className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-md bg-black/70 text-white"
										aria-label={t("collections.locked")}
										title={t("collections.locked")}
									>
										<Lock className="h-3.5 w-3.5" />
									</span>
								)}
							</div>
							<div className="mt-2.5 flex min-w-0 flex-1 flex-col gap-1">
								<div className="flex items-start justify-between gap-2">
									<p className="display line-clamp-1 text-lg leading-tight">{c.name}</p>
									<Badge tone={c.missing_count === 0 && c.item_count > 0 ? "success" : "muted"} className="shrink-0">
										{t("collections.progress", { owned: c.owned_count, total: c.item_count })}
									</Badge>
								</div>
								<p className="flex items-center gap-1.5 text-xs text-muted-foreground">
									{muted.has(c.id) ? (
										<>
											<BellOff aria-hidden className="size-3" />
											{t("collections.muted")}
										</>
									) : gaps.get(c.id) ? (
										<span className="inline-flex items-center gap-1.5 text-foreground">
											<span aria-hidden className="size-1.5 rounded-full bg-primary" />
											{t("collections.releasedMissing", { count: gaps.get(c.id)! })}
										</span>
									) : c.item_count > 0 && c.missing_count === 0 ? (
										t("collections.complete")
									) : (
										t("collections.progressLine", { owned: c.owned_count, total: c.item_count })
									)}
								</p>
								{c.notes ? (
									<p className="line-clamp-2 text-xs text-muted-foreground">{c.notes}</p>
								) : (
									<p className="text-xs text-muted-foreground/60">{t("collections.noNotes")}</p>
								)}
							</div>
						</Link>
					))}
				</div>
			)}

			<Dialog open={createOpen} onOpenChange={setCreateOpen}>
				<DialogContent className="surface-card max-w-md rounded-xl">
					<DialogHeader>
						<DialogTitle>{t("collections.newTitle")}</DialogTitle>
					</DialogHeader>
					<form
						className="space-y-4"
						onSubmit={(e) => {
							e.preventDefault();
							if (name.trim()) create.mutate();
						}}
					>
						<div className="space-y-1.5">
							<Label htmlFor="new-collection-name">{t("collections.nameLabel")}</Label>
							<Input
								id="new-collection-name"
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder={t("collections.namePlaceholder")}
								maxLength={120}
								autoFocus
							/>
						</div>
						<div className="space-y-1.5">
							<Label htmlFor="new-collection-notes">{t("collections.notesLabel")}</Label>
							<textarea
								id="new-collection-notes"
								value={notes}
								onChange={(e) => setNotes(e.target.value)}
								rows={3}
								maxLength={4000}
								placeholder={t("collections.notesPlaceholder")}
								className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							/>
						</div>
						<label className="flex items-center justify-between gap-3 rounded-lg border border-border p-3 text-sm">
							<span>
								<span className="block font-medium">{t("collections.locked")}</span>
								<span className="block text-xs text-muted-foreground">{t("collections.lockedHelp")}</span>
							</span>
							<Switch checked={locked} onCheckedChange={setLocked} />
						</label>
						<DialogFooter className="gap-2">
							<Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
								{t("common:actions.cancel")}
							</Button>
							<Button type="submit" disabled={!name.trim() || create.isPending}>
								{create.isPending && <Spinner />}
								{t("collections.create")}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</div>
	);
}
