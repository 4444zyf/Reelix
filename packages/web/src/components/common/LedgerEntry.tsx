import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { endpoints } from "../../lib/api";
import { actorLabel, opLabel, type PluginNames } from "../../lib/ledger";
import type { LedgerRow } from "../../lib/types";
import { cn, formatDateTime, timeAgo } from "../../lib/utils";
import { AskAbout } from "./AskAbout";
import { StateBadge } from "./Badge";

/** Plugin ids → their readable names, from the plugin list most screens already have. */
export function usePluginNames(): PluginNames {
	const { data } = useQuery({ queryKey: ["plugins"], queryFn: endpoints.plugins, staleTime: 60_000 });
	return (id) => data?.find((p) => p.id === id)?.name ?? id;
}

/** The recorded input, when there is any worth showing: `{}` is left out. */
function inputText(json: string): string | undefined {
	try {
		const v: unknown = JSON.parse(json);
		if (v == null || (typeof v === "object" && Object.keys(v).length === 0)) return undefined;
		return JSON.stringify(v, null, 2);
	} catch {
		return json.trim() || undefined;
	}
}

/**
 * One ledger row in the owner's words: state, what was done, by whom, on which title, when. The raw error and
 * the recorded input stay behind "Details". `showTitle` is off where the page is already about that title.
 */
export function LedgerEntry({ a, showTitle = true }: { a: LedgerRow; showTitle?: boolean }) {
	const { t } = useTranslation("activity");
	const plugins = usePluginNames();
	const [open, setOpen] = useState(false);
	const detailsId = useId();
	const input = inputText(a.input_json);
	const hasDetails = !!a.error || !!input;
	return (
		<div className="rounded-lg border border-line bg-surface px-3 py-2">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
				<StateBadge state={a.status} />
				<span className="font-medium">{opLabel(a.op, plugins)}</span>
				<span className="text-xs text-muted-foreground">{actorLabel(a.actor, plugins, a.client_name)}</span>
				{showTitle && a.title_id && (
					<Link to={`/library/${encodeURIComponent(a.title_id)}`} className="inline-flex min-h-8 items-center text-xs text-primary underline-offset-4 hover:underline pointer-coarse:min-h-11">
						{a.title_name ?? t("ledger.aTitle")}
					</Link>
				)}
				<span className="ml-auto text-xs text-muted-foreground" title={formatDateTime(a.started_at)}>
					{timeAgo(a.started_at)}
				</span>
			</div>
			{a.standing_id && (
				<p className="mt-0.5 text-xs text-muted-foreground">
					<Link to={`/activity?standing=${encodeURIComponent(a.standing_id)}`} className="inline-flex min-h-8 items-center underline-offset-4 hover:underline pointer-coarse:min-h-11">
						{t("ledger.standing", { words: a.standing_words })}
					</Link>
				</p>
			)}
			<div className="mt-1 flex flex-wrap items-center gap-1">
				{hasDetails && (
					<button
						type="button"
						aria-expanded={open}
						aria-controls={detailsId}
						onClick={() => setOpen((o) => !o)}
						className="-ml-1 inline-flex min-h-8 items-center gap-1 rounded-md px-1 text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
					>
						<ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
						{a.error ? t("ledger.whyFailed") : t("ledger.details")}
					</button>
				)}
				<AskAbout className="ml-auto h-8" text={a.error ? t("ledger.askAboutWithError", { id: a.id, op: a.op, actor: a.actor, status: a.status, error: a.error, at: a.started_at }) : t("ledger.askAbout", { id: a.id, op: a.op, actor: a.actor, status: a.status, at: a.started_at })} />
			</div>
			{open && (
				<div id={detailsId} className="mt-1 space-y-1">
					{a.error && <p className="whitespace-pre-wrap break-words rounded-md bg-well p-2 text-xs text-destructive-foreground">{a.error}</p>}
					{input && (
						<>
							<p className="text-xs font-medium text-muted-foreground">{t("ledger.input")}</p>
							<pre className="max-h-60 overflow-auto rounded-md bg-well p-2 text-[11px] text-muted-foreground">{input}</pre>
						</>
					)}
				</div>
			)}
		</div>
	);
}
