import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";

/**
 * A screen with a sticky header that shrinks on scroll (the MovieCopilot look), written once
 * instead of copied into every page.
 */
/** Scroll positions where the header compacts and expands again (px). */
const ENTER = 48;
const EXIT = 12;

export function Screen({
	title,
	subtitle,
	actions,
	toolbar,
	children,
	className,
	back,
}: {
	title: ReactNode;
	subtitle?: ReactNode;
	actions?: (scrolled: boolean) => ReactNode;
	toolbar?: ReactNode;
	children: ReactNode;
	className?: string;
	back?: ReactNode;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const header = useRef<HTMLDivElement>(null);
	const [scrolled, setScrolled] = useState(false);
	const [covered, setCovered] = useState(false);
	const compact = useRef(false);
	compact.current = scrolled;
	const full = useRef(0);
	/*
	 * The header's height changes as its toolbar wraps and as it compacts: sticky panes below it read it as
	 * --screen-header (#20). What compacting takes off the header is given back below the content (--screen-spacer),
	 * so the page keeps its height, the scroll position stays where it is, and the header never flips between its two
	 * sizes at the threshold (#16, and the owner's report of 2026-12-01).
	 */
	useEffect(() => {
		const el = ref.current;
		const h = header.current;
		if (!el || !h) return;
		const ro = new ResizeObserver(() => {
			const now = h.offsetHeight;
			if (!compact.current) full.current = now;
			el.style.setProperty("--screen-header", `${now}px`);
			el.style.setProperty("--screen-spacer", `${compact.current ? Math.max(0, full.current - now) : 0}px`);
		});
		ro.observe(h);
		return () => ro.disconnect();
	}, []);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		// Two thresholds, so a small scroll back and forth at one of them does not toggle the header.
		const on = () => {
			// Anything scrolled under the header must not show through it, compact or not (#20).
			setCovered(el.scrollTop > 0);
			setScrolled((was) => (was ? el.scrollTop > EXIT : el.scrollTop > ENTER));
		};
		el.addEventListener("scroll", on, { passive: true });
		return () => el.removeEventListener("scroll", on);
	}, []);
	return (
		// No scroll anchoring: the browser would move the scroll by what the header loses, back under the threshold.
		<div ref={ref} className="relative h-full overflow-y-auto [overflow-anchor:none]">
			<div ref={header} className={cn("sticky top-0 z-20 border-b px-4 transition-[padding,background-color] duration-300 md:px-6", covered ? "border-line bg-background/85 backdrop-blur-md" : "border-transparent", scrolled ? "py-3" : "py-4 md:py-6")}>
				<div className="flex items-center justify-between gap-3">
					<div className="flex min-w-0 items-center gap-2">
						{back}
						<div className="min-w-0">
							<h1 className={cn("display truncate transition-all duration-300", scrolled ? "text-xl" : "text-3xl md:text-4xl")}>{title}</h1>
							{subtitle && <div className={cn("overflow-hidden text-muted-foreground transition-all duration-300", scrolled ? "h-0 opacity-0" : "h-auto opacity-100")}>{subtitle}</div>}
						</div>
					</div>
					{actions && <div className="flex shrink-0 items-center gap-2">{actions(scrolled)}</div>}
				</div>
				{toolbar && <div className={cn("transition-all duration-300", scrolled ? "mt-2" : "mt-4")}>{toolbar}</div>}
			</div>
			<div className={cn("px-4 pb-6 md:px-6", className)}>{children}</div>
			<div aria-hidden className="h-[var(--screen-spacer,0px)] shrink-0" />
		</div>
	);
}
