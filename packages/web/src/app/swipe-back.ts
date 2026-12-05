import { useEffect } from "react";
import { useNavigate } from "react-router";

/** How near the screen's left edge a swipe starts, and how far right it must go (px). */
const EDGE = 24;
const DISTANCE = 72;

/** iOS's Home Screen app, where Safari's own swipe back is gone. */
const installedOnIos = () => (navigator as Navigator & { standalone?: boolean }).standalone === true;

/** An open dialog, sheet or menu: the swipe is theirs to ignore, not a way out from under them. */
const somethingOpen = () => !!document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]');

/** A page to go back to inside the app (React Router counts its own entries). */
const canGoBack = () => ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;

/**
 * A swipe right from the left edge goes back (docs/web-app.md, "Touch and the Home Screen app"). Only from the edge,
 * so carousels and scrolling are untouched; mostly sideways, so a scroll that starts there is not taken for one.
 */
export function useSwipeBack() {
	const navigate = useNavigate();
	useEffect(() => {
		if (!installedOnIos()) return;
		let start: { x: number; y: number } | null = null;
		const down = (e: TouchEvent) => {
			const t = e.touches[0];
			start = e.touches.length === 1 && t && t.clientX <= EDGE && !somethingOpen() && canGoBack() ? { x: t.clientX, y: t.clientY } : null;
		};
		const up = (e: TouchEvent) => {
			const t = e.changedTouches[0];
			if (!start || !t) return;
			const dx = t.clientX - start.x;
			const dy = Math.abs(t.clientY - start.y);
			start = null;
			if (dx >= DISTANCE && dy < dx / 2 && !somethingOpen()) navigate(-1);
		};
		const cancel = () => {
			start = null;
		};
		document.addEventListener("touchstart", down, { passive: true });
		document.addEventListener("touchend", up, { passive: true });
		document.addEventListener("touchcancel", cancel, { passive: true });
		return () => {
			document.removeEventListener("touchstart", down);
			document.removeEventListener("touchend", up);
			document.removeEventListener("touchcancel", cancel);
		};
	}, [navigate]);
}
