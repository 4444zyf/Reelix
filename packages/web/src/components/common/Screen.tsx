import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router";
import { cn } from "../../lib/utils";

/**
 * A screen with a sticky header that shrinks on scroll (the MovieCopilot look), written once
 * instead of copied into every page.
 */
/** Scroll positions where the header compacts and expands again (px). */
const ENTER = 48;
const EXIT = 12;
/** Scroll positions by history entry, so going back returns to the same place (docs/web-app.md, "Touch and the Home Screen app"). */
const positions = new Map<string, number>();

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
	const { key } = useLocation();
	const entry = useRef(key);
	entry.current = key;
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
	// Back to where this history entry was left, once its content is tall enough; a touch or a wheel stops it.
	useEffect(() => {
		const el = ref.current;
		const want = positions.get(key);
		if (!el || !want) return;
		let frames = 0;
		let id = 0;
		const step = () => {
			el.scrollTop = want;
			if (Math.abs(el.scrollTop - want) > 1 && ++frames < 120) id = requestAnimationFrame(step);
		};
		const stop = () => cancelAnimationFrame(id);
		step();
		el.addEventListener("touchstart", stop, { passive: true });
		el.addEventListener("wheel", stop, { passive: true });
		return () => {
			stop();
			el.removeEventListener("touchstart", stop);
			el.removeEventListener("wheel", stop);
		};
	}, [key]);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		// Two thresholds, so a small scroll back and forth at one of them does not toggle the header.
		const on = () => {
			positions.set(entry.current, el.scrollTop);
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
				{/* Top-aligned: the back arrow and actions sit level with the title, not centred on title and subtitle. */}
				{/* The actions drop below the title rather than squeeze it under about 14rem (words split, title cut off). */}
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="flex min-w-0 flex-[1_1_14rem] items-start gap-2">
						{back}
						<div className="min-w-0">
							<h1 className={cn("display break-words transition-all duration-300", scrolled ? "truncate text-xl" : "line-clamp-2 text-3xl md:text-4xl")}>{title}</h1>
							{subtitle && <div className={cn("overflow-hidden text-muted-foreground transition-all duration-300", scrolled ? "h-0 opacity-0" : "h-auto opacity-100")}>{subtitle}</div>}
						</div>
					</div>
					{actions && <div className="flex shrink-0 items-center gap-2">{actions(scrolled)}</div>}
				</div>
				{/* On a phone the toolbar folds away once the page scrolls, so the sticky header stays one line tall. */}
				{toolbar && <div className={cn("transition-all duration-300", scrolled ? "mt-2 max-md:not-focus-within:hidden" : "mt-4")}>{toolbar}</div>}
			</div>
			<div className={cn("px-4 pb-6 md:px-6", className)}>{children}</div>
			<div aria-hidden className="h-[var(--screen-spacer,0px)] shrink-0" />
		</div>
	);
}
