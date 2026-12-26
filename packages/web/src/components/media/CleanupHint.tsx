import { Hourglass, MessageCircleQuestion, X } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useChat } from "../../lib/chat";
import { useCuratorFindings } from "../../lib/curator";
import { formatBytes } from "../../lib/utils";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";

const CleanupSheet = lazy(() => import("./CleanupSheet"));

/** Cull keys this browser has acknowledged ("Hide for now"); the hint returns only for a key not seen before. */
const SEEN_KEY = "reelix.cleanup.seenIds";
function readSeen(): Set<string> {
	try {
		const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "[]");
		return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}
function writeSeen(keys: Set<string>) {
	try {
		localStorage.setItem(SEEN_KEY, JSON.stringify([...keys].slice(-500)));
	} catch {
		// A private window: the hint is hidden for this visit only.
	}
}

/** Opens the lazy cleanup sheet; also used by the Inbox's low-space card. */
export function CleanupSheetHost({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
	return <Suspense fallback={null}>{open && <CleanupSheet open={open} onOpenChange={onOpenChange} />}</Suspense>;
}

/**
 * The Library's only intelligence surface (docs/ui-redesign-opus.md §4.6): one quiet line when an unseen cleanup
 * suggestion exists, nothing at all otherwise (no wrapper, no spinner, no error).
 */
export function CleanupHint() {
	const { t } = useTranslation("library");
	const { askAbout } = useChat();
	const { data, byKind, isSuccess } = useCuratorFindings();
	const [seen, setSeen] = useState(readSeen);
	const [leaving, setLeaving] = useState(false);
	const [open, setOpen] = useState(false);
	const culls = byKind.culls;
	const unseen = isSuccess && culls.some((f) => !seen.has(f.key));
	if (!unseen && !open) return null;
	// Use the server's deduplicated SQLite estimate (shared downloads counted once), never summing per-title estimates.
	const est = data?.cleanup;
	const known = !!est && est.unknown_count === 0 && est.data_bytes > 0;
	const bytes = est?.data_bytes ?? 0;
	const hide = () => {
		const next = new Set([...seen, ...culls.map((f) => f.key)]);
		writeSeen(next);
		setLeaving(true);
		setTimeout(() => {
			setSeen(next);
			setLeaving(false);
		}, 220);
		toast({ title: t("cleanup.hidden") });
	};
	return (
		<>
			{unseen && (
				<div className={`hint-strip mb-4 flex min-h-11 items-center gap-3 rounded-lg border border-line bg-surface py-1.5 pl-3.5 pr-1.5 text-[13px] text-muted-foreground transition-all duration-200 ${leaving ? "-translate-y-1 opacity-0" : ""}`}>
					<Hourglass aria-hidden className="size-4 shrink-0 text-warning" />
					<p className="min-w-0 flex-1 [&_b]:font-semibold [&_b]:text-foreground">
						{known && bytes > 0 ? t("cleanup.hint", { count: culls.length, size: formatBytes(bytes) }) : t("cleanup.hintUnknown", { count: culls.length })}
					</p>
					<div className="flex shrink-0 items-center gap-1">
						<Button size="sm" variant="outline" className="h-8" onClick={() => setOpen(true)}>
							{t("cleanup.review")}
						</Button>
						<Button size="sm" variant="ghost" className="h-8 max-sm:hidden" onClick={() => askAbout(t("cleanup.prompt"))}>
							<MessageCircleQuestion />
							{t("cleanup.reviewInChat")}
						</Button>
						<Button size="icon" variant="ghost" className="size-8 max-md:size-10" aria-label={t("cleanup.hideForNow")} title={t("cleanup.hideForNow")} onClick={hide}>
							<X />
						</Button>
					</div>
				</div>
			)}
			<CleanupSheetHost open={open} onOpenChange={setOpen} />
		</>
	);
}
