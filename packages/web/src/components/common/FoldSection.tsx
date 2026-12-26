import { useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";

const read = (id: string, fallback: boolean) => {
	try {
		const v = localStorage.getItem(`reelix.fold.${id}`);
		return v === null ? fallback : v === "1";
	} catch {
		return fallback;
	}
};

/**
 * A folded section (docs/ui-redesign-opus.md §4.4): a native `<details>` with the app's chevron, whose summary still
 * informs when shut (icon, title, meta, a right-hand slot). Open or shut is remembered per id on this device.
 */
export function FoldSection({ id, icon, title, meta, end, defaultOpen = false, children, className }: { id: string; icon?: ReactNode; title: ReactNode; meta?: ReactNode; end?: ReactNode; defaultOpen?: boolean; children: ReactNode; className?: string }) {
	const [open, setOpen] = useState(() => read(id, defaultOpen));
	return (
		<details
			id={id}
			open={open}
			onToggle={(e) => {
				const now = (e.currentTarget as HTMLDetailsElement).open;
				setOpen(now);
				try {
					localStorage.setItem(`reelix.fold.${id}`, now ? "1" : "0");
				} catch {
					// No storage (a private window): the fold just isn't remembered.
				}
			}}
			className={cn("fold-section surface-card scroll-mt-[var(--screen-header)] rounded-lg", className)}
		>
			<summary className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg px-3 py-2 hover:bg-surface-hover">
				{icon && <span className="text-primary [&_svg]:size-4">{icon}</span>}
				<span className="display text-lg leading-tight">{title}</span>
				{meta && <span className="text-[13px] text-muted-foreground">{meta}</span>}
				{end && (
					<span className="ml-auto flex items-center gap-1.5 text-[13px] text-muted-foreground max-sm:basis-full max-sm:pl-6">
						{end}
					</span>
				)}
			</summary>
			<div className="pb-3.5 pl-9 pr-3 max-sm:pl-3">{children}</div>
		</details>
	);
}
