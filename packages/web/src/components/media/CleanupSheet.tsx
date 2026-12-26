import { useMutation } from "@tanstack/react-query";
import { BookmarkCheck, MessageCircleQuestion, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import { titleHref, useCuratorFindings } from "../../lib/curator";
import { intlLocale } from "../../lib/i18n";
import { useStorageSnapshot } from "../../lib/library";
import type { Finding, LibraryStorage } from "../../lib/types";
import { formatBytes } from "../../lib/utils";
import { Poster } from "../common/Poster";
import { ErrorState, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { ResponsiveDialog } from "../ui/responsive-dialog";
import { useDismissFinding, useFactText } from "./FindingCard";
import { RemoveDialog } from "./RemoveDialog";

type Cull = Extract<Finding, { kind: "cull" }>;
const dateText = (iso: string) => new Intl.DateTimeFormat(intlLocale(), { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));

/** Three honest numbers: data freed now (shared downloads counted once), entry-only freed after the trash, unknown sizes. */
export function CleanupEstimate({ storage, loading }: { storage?: LibraryStorage; loading?: boolean }) {
	const { t } = useTranslation("library");
	if (loading) return <div aria-hidden className="h-[74px] animate-pulse rounded-lg bg-muted" />;
	if (!storage) return null;
	const cells = [
		{ v: `≈ ${formatBytes(storage.cull_data_bytes)}`, k: t("cleanup.estData") },
		{ v: formatBytes(storage.cull_entry_bytes), k: t("cleanup.estEntry", { days: storage.trash_retention_days }) },
		{ v: String(storage.cull_unknown_count), k: t("cleanup.estUnknown") },
	];
	return (
		<div className="grid gap-px overflow-hidden rounded-lg bg-line sm:grid-cols-3">
			{cells.map((c) => (
				<div key={c.k} className="bg-well px-3.5 py-3">
					<p className="display text-xl leading-tight tabular-nums">{c.v}</p>
					<p className="mt-0.5 text-xs text-muted-foreground">{c.k}</p>
				</div>
			))}
		</div>
	);
}

/** One unplayed film: Keep for good, or Remove… after its tests are run again live (docs/ui-rearchitecture.md §4.4). */
function CullRow({ f }: { f: Cull }) {
	const { t } = useTranslation("library");
	const fact = useFactText();
	const dismiss = useDismissFinding();
	const [remove, setRemove] = useState(false);
	const check = useMutation({
		mutationFn: () => endpoints.cullCheck(f.key),
		onSuccess: (r) => (r.ok ? setRemove(true) : toast({ title: t("collection.closed"), description: t(`collection.refused.${r.reason}`) })),
		onError: (e) => toast({ title: t("collection.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	const film = f.facts.film;
	return (
		<li className="grid grid-cols-[44px_1fr_auto] items-center gap-3 border-b border-line py-2.5 max-sm:grid-cols-[44px_1fr]">
			<Link to={titleHref(f.title_id)} className="w-11" tabIndex={-1} aria-hidden>
				<Poster path={film.poster_path} alt="" size="w154" />
			</Link>
			<div className="min-w-0">
				<Link to={titleHref(f.title_id)} className="block truncate text-sm font-semibold hover:underline">
					{film.name}
					{film.year ? <span className="ml-1 font-normal text-muted-foreground">{film.year}</span> : null}
				</Link>
				<p className="truncate text-xs text-muted-foreground">{fact(f)}</p>
			</div>
			<div className="flex items-center justify-end gap-1 max-sm:col-span-2">
				<Button size="sm" variant="ghost" className="h-8" disabled={dismiss.isPending} onClick={() => dismiss.mutate({ key: f.key, scope: false, kept: true })}>
					<BookmarkCheck />
					{t("cleanup.keep")}
				</Button>
				<Button size="sm" variant="outline" className="h-8" disabled={check.isPending} onClick={() => check.mutate()}>
					{check.isPending ? <Spinner /> : <Trash2 />}
					{t("cleanup.remove")}
				</Button>
			</div>
			<RemoveDialog title={{ id: f.title_id, kind: "movie", media_class: "movie", name: film.name, year: film.year ?? null }} open={remove} onOpenChange={setRemove} cull={f.key} />
		</li>
	);
}

/** The cleanup suggestions as rows, for the sheet and Settings → Library → Maintenance. */
export function CleanupRows({ culls, loading, error, onRetry }: { culls: Cull[]; loading?: boolean; error?: unknown; onRetry?: () => void }) {
	const { t } = useTranslation("library");
	if (loading)
		return (
			<div className="space-y-2" aria-hidden>
				{[0, 1, 2].map((i) => (
					<div key={i} className="h-14 animate-pulse rounded-md bg-muted" />
				))}
			</div>
		);
	if (error) return <ErrorState error={error} onRetry={onRetry} />;
	if (!culls.length) return <p className="py-6 text-center text-sm text-muted-foreground">{t("cleanup.nothingLeft")}</p>;
	return (
		<ul className="border-t border-line">
			{culls.map((f) => (
				<CullRow key={f.key} f={f} />
			))}
		</ul>
	);
}

/** The Library's cleanup sheet (docs/ui-redesign-opus.md §4.10), loaded only when opened. Nothing is removed without a confirmation. */
export default function CleanupSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
	const { t } = useTranslation("library");
	const { askAbout } = useChat();
	const findings = useCuratorFindings();
	const storage = useStorageSnapshot(open);
	const looked = findings.meta.looked_at ? dateText(findings.meta.looked_at) : "—";
	return (
		<ResponsiveDialog
			open={open}
			onOpenChange={onOpenChange}
			title={t("cleanup.title")}
			description={t("cleanup.provenance", { date: looked })}
			className="md:max-w-[760px]"
			footer={
				<>
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							onOpenChange(false);
							askAbout(t("cleanup.prompt"));
						}}
					>
						<MessageCircleQuestion />
						{t("cleanup.askInChat")}
					</Button>
					<p className="min-w-0 flex-1 text-xs text-muted-foreground max-sm:basis-full max-sm:order-first">{t("cleanup.footerHint")}</p>
					<Button size="sm" onClick={() => onOpenChange(false)}>
						{t("cleanup.done")}
					</Button>
				</>
			}
		>
			<div className="space-y-4">
				<CleanupEstimate storage={storage.data} loading={storage.isLoading} />
				<CleanupRows culls={findings.byKind.culls} loading={findings.isLoading} error={findings.error} onRetry={() => void findings.refetch()} />
			</div>
		</ResponsiveDialog>
	);
}
