import { Check, ChevronDown, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ToolCall } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Spinner } from "../common/States";

/** One step as a short line in the owner's words; tap to see what really ran and what came back. */
export function ToolLine({ tool, live }: { tool: ToolCall; live?: boolean }) {
	const [open, setOpen] = useState(false);
	const running = live && !tool.done;
	const more = !!(tool.ran || tool.summary);
	return (
		<div className="text-xs">
			<button
				type="button"
				onClick={() => more && setOpen((o) => !o)}
				aria-expanded={more ? open : undefined}
				className={cn("flex w-full items-start gap-2 rounded-md px-1.5 py-1 text-left text-muted-foreground transition-colors", more && "hover:bg-surface-hover", tool.isError && "text-destructive-foreground")}
			>
				<span className="mt-0.5 shrink-0">
					{running ? <Spinner className="h-3 w-3" /> : tool.isError ? <X className="h-3 w-3" /> : <Check className="h-3 w-3 text-success" />}
				</span>
				<span className="min-w-0 flex-1 break-words">{tool.label || tool.name}</span>
				{more && <ChevronDown className={cn("mt-0.5 h-3 w-3 shrink-0 transition-transform", open && "rotate-180")} />}
			</button>
			{open && more && (
				<div className={cn("ml-6 space-y-1 rounded-md bg-well px-2 py-1 font-mono text-[11px] text-muted-foreground", tool.isError && "text-destructive-foreground")}>
					{tool.ran && <p className="whitespace-pre-wrap break-words text-foreground">{tool.ran}</p>}
					{tool.summary && <p className="whitespace-pre-wrap break-words">{tool.summary}</p>}
				</div>
			)}
		</div>
	);
}

const VISIBLE = 4;

/** How long an answer took, in the reader's language: "12 sec", "1 min, 5 sec". */
function worked(ms: number, language: string): string {
	const total = Math.max(1, Math.round(ms / 1000));
	const part = (n: number, unit: "minute" | "second") => new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "short" }).format(n);
	const parts = [...(total >= 60 ? [part(Math.floor(total / 60), "minute")] : []), ...(total % 60 || total < 60 ? [part(total % 60, "second")] : [])];
	return new Intl.ListFormat(language, { style: "narrow", type: "unit" }).format(parts);
}

/**
 * The steps of one answer (docs/2026-11-17-reelix-design.md §7, "Steps in an answer"): the last few while it is
 * being made, folded into one line with the time it took once it is done.
 */
export function ToolLines({ tools, live, workedMs }: { tools: ToolCall[]; live?: boolean; workedMs?: number }) {
	const { t, i18n } = useTranslation("chat");
	const [all, setAll] = useState(false);
	const [open, setOpen] = useState(false);
	if (!tools.length) return null;
	if (!live) {
		const steps = t("tools.steps", { count: tools.length });
		return (
			<div className="text-xs">
				<button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground">
					<ChevronDown className={cn("h-3 w-3 shrink-0 transition-transform", !open && "-rotate-90")} />
					<span>{workedMs ? t("tools.worked", { time: worked(workedMs, i18n.language), steps }) : steps}</span>
				</button>
				{open && (
					<div className="mt-0.5 space-y-0.5 border-l border-border pl-1">
						{tools.map((tool) => (
							<ToolLine key={tool.id} tool={tool} />
						))}
					</div>
				)}
			</div>
		);
	}
	const hidden = all ? 0 : Math.max(0, tools.length - VISIBLE);
	return (
		<div className="space-y-0.5 border-l border-border pl-1">
			{hidden > 0 && (
				<button type="button" onClick={() => setAll(true)} className="px-1.5 py-1 text-xs text-primary hover:underline">
					{t("tools.earlier", { count: hidden })}
				</button>
			)}
			{tools.slice(hidden).map((t) => (
				<ToolLine key={t.id} tool={t} live />
			))}
		</div>
	);
}
