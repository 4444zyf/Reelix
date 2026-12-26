import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Undo2 } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { endpoints } from "../../lib/api";
import { isScope, subjectOf, type ScopeFinding } from "../../lib/curator";
import type { Finding } from "../../lib/types";
import { cn } from "../../lib/utils";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";

/** How a dismissed finding or a wider dismissal reads in a list. */
export function useDismissedLabel() {
	const { t } = useTranslation("library");
	return (r: Finding | ScopeFinding) => {
		if (isScope(r)) {
			const s = (r as ScopeFinding).facts;
			return t(`collection.scopes.${s.scope}`, { name: s.name });
		}
		const f = r as Finding;
		return f.kind === "season_gap" ? t("collection.dismissedSeason", { name: f.facts.show.name, season: f.facts.season }) : subjectOf(f).name;
	};
}

/** Undo for a dismissal (`collection.restore`); a restore the next look has to bring back says so. */
export function useRestoreFinding() {
	const { t } = useTranslation("library");
	const qc = useQueryClient();
	return useMutation({
		mutationFn: endpoints.restoreFinding,
		onSuccess: (r) => {
			if (!r.shown) toast({ title: t("collection.restoredLater") });
			void qc.invalidateQueries({ queryKey: ["collection"] });
		},
		onError: (e) => toast({ title: t("collection.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
}

/** The dismissed items, each with its own Undo: a floating panel under the trigger (closes on Escape and outside click). */
function DismissedPopover({ id, items, anchor, onClose }: { id: string; items: (Finding | ScopeFinding)[]; anchor: HTMLElement; onClose: () => void }) {
	const { t } = useTranslation(["library", "common"]);
	const label = useDismissedLabel();
	const restore = useRestoreFinding();
	const ref = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<{ top: number; left: number }>();
	useLayoutEffect(() => {
		const r = anchor.getBoundingClientRect();
		const width = Math.min(320, window.innerWidth - 16);
		setPos({ top: r.bottom + 6, left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) });
	}, [anchor]);
	useEffect(() => {
		ref.current?.querySelector<HTMLElement>("button")?.focus();
		const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
		const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node) && onClose();
		window.addEventListener("keydown", key);
		window.addEventListener("pointerdown", down);
		return () => {
			window.removeEventListener("keydown", key);
			window.removeEventListener("pointerdown", down);
			anchor.focus({ preventScroll: true });
		};
	}, [anchor, onClose]);
	useEffect(() => {
		if (!items.length) onClose();
	}, [items.length, onClose]);
	return createPortal(
		<div ref={ref} id={id} role="dialog" aria-label={t("common:dismissed.label")} style={pos} className="raised fixed z-50 w-[min(20rem,calc(100vw-1rem))] rounded-lg p-2 text-sm text-popover-foreground">
			<p className="px-2 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t("common:dismissed.label")}</p>
			<ul className="max-h-72 overflow-y-auto">
				{items.map((r) => (
					<li key={r.key} className="flex min-h-10 items-center gap-2 rounded-md px-2 hover:bg-surface-hover">
						<span className="min-w-0 flex-1 truncate">{label(r)}</span>
						<Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={restore.isPending} onClick={() => restore.mutate(r.key)}>
							<Undo2 />
							{t("common:dismissed.undo")}
						</Button>
					</li>
				))}
			</ul>
		</div>,
		document.body,
	);
}

/**
 * "✓ {lead} · N dismissed · Undo" (docs/ui-redesign-opus.md §4.5): what stays of a quiet section when only dismissed
 * items are left, so Undo is never lost. As a section's dismissed-only state it carries the section's anchor `id`.
 */
export function QuietLine({ items, lead, id, className }: { items: (Finding | ScopeFinding)[]; lead?: string; id?: string; className?: string }) {
	const { t } = useTranslation("common");
	const [open, setOpen] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null);
	const popId = useId();
	const close = useCallback(() => setOpen(false), []);
	if (!items.length) return null;
	return (
		<span id={id} tabIndex={id ? -1 : undefined} className={cn("inline-flex min-h-8 flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground scroll-mt-[var(--screen-header)] focus-visible:outline-none", className)}>
			{lead && (
				<>
					<Check aria-hidden className="size-3.5" />
					<span>{lead}</span>
					<span aria-hidden>·</span>
				</>
			)}
			<span className="tabular-nums">{t("dismissed.line", { count: items.length })}</span>
			<span aria-hidden>·</span>
			<button ref={trigger} type="button" aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? popId : undefined} onClick={() => setOpen((o) => !o)} className="inline-flex min-h-8 items-center font-medium text-primary underline-offset-4 hover:underline">
				{t("dismissed.undo")}
			</button>
			{open && trigger.current && <DismissedPopover id={popId} items={items} anchor={trigger.current} onClose={close} />}
		</span>
	);
}
