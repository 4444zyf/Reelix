import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";

/**
 * A screen with a sticky header that shrinks on scroll (the MovieCopilot look), written once
 * instead of copied into every page.
 */
/** Scroll positions where the header compacts and expands again, and the most it loses when it compacts (px). */
const ENTER = 48;
const EXIT = 12;
const SHRINK = 96;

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
	/* The header's height changes as its toolbar wraps and as it compacts: sticky panes below it read it as --screen-header (#20). */
	useEffect(() => {
		const el = ref.current;
		const h = header.current;
		if (!el || !h) return;
		const ro = new ResizeObserver(() => el.style.setProperty("--screen-header", `${h.offsetHeight}px`));
		ro.observe(h);
		return () => ro.disconnect();
	}, []);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		/*
		 * The compact header is shorter, which shortens the page under the scroll (#16). Two thresholds, and the header
		 * only compacts when the page stays scrolled past the exit threshold after losing that height; otherwise a page
		 * a little taller than the window would flip between the two for ever.
		 */
		const on = () => {
			// Anything scrolled under the header must not show through it, compact or not (#20).
			setCovered(el.scrollTop > 0);
			setScrolled((was) => {
				const room = el.scrollHeight - el.clientHeight;
				if (was) return el.scrollTop > EXIT;
				return el.scrollTop > ENTER && room > SHRINK + ENTER;
			});
		};
		el.addEventListener("scroll", on, { passive: true });
		return () => el.removeEventListener("scroll", on);
	}, []);
	return (
		<div ref={ref} className="relative h-full overflow-y-auto">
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
		</div>
	);
}
