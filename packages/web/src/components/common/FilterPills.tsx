import { useRef, type KeyboardEvent } from "react";
import { cn } from "../../lib/utils";

export type PillOption<V extends string> = { value: V; label: string; count?: number };

/**
 * Level-2 filter: outline pills in a radio group (docs/ui-redesign-opus.md §4.2), the Inbox filter's recipe. Roving
 * tabindex; ←/→ move and select. Counts are hidden while unknown.
 */
export function FilterPills<V extends string>({ value, onChange, options, label, className }: { value: V; onChange: (v: V) => void; options: PillOption<V>[]; label: string; className?: string }) {
	const ref = useRef<HTMLDivElement>(null);
	const move = (e: KeyboardEvent, i: number) => {
		const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
		const to = e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 : step ? (i + step + options.length) % options.length : -1;
		if (to < 0) return;
		e.preventDefault();
		onChange(options[to]!.value);
		ref.current?.querySelectorAll<HTMLButtonElement>("[role=radio]")[to]?.focus();
	};
	return (
		<div ref={ref} role="radiogroup" aria-label={label} className={cn("flex gap-1.5 overflow-x-auto [scrollbar-width:none]", className)}>
			{options.map((o, i) => {
				const on = o.value === value;
				return (
					<button
						key={o.value}
						type="button"
						role="radio"
						aria-checked={on}
						tabIndex={on ? 0 : -1}
						onClick={() => onChange(o.value)}
						onKeyDown={(e) => move(e, i)}
						className={cn(
							"inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border px-3 text-[13px] transition-colors max-md:h-10",
							on ? "border-primary/60 bg-primary/10 font-medium text-foreground" : "border-border text-muted-foreground hover:bg-surface-hover hover:text-foreground",
						)}
					>
						{o.label}
						{o.count !== undefined && <span className="text-xs tabular-nums text-muted-foreground">{o.count}</span>}
					</button>
				);
			})}
		</div>
	);
}
