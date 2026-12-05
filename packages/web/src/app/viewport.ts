import { useEffect } from "react";

/** More than this taken from the visible height is the on-screen keyboard, not a toolbar (px). */
const KEYBOARD = 120;

/**
 * The shell's height and the keyboard (docs/web-app.md, "Touch and the Home Screen app"; #28).
 *
 * In iOS's Home Screen app with the page drawn under the status bar (a dark theme, #27), the app fills the whole
 * screen, but after a cold launch iOS reports a viewport shorter by the status bar until something lays the page out
 * again, so the bottom bar floated above the bottom. There the screen's own height is used (`--app-height`); everywhere
 * else the shell keeps the dynamic viewport height.
 *
 * While the keyboard is open the root carries `data-keyboard` (the bottom bar hides); when it closes, the scroll iOS
 * gave the page to show the field is undone, since the shell itself never scrolls.
 */
export function useAppViewport() {
	useEffect(() => {
		const root = document.documentElement;
		const vv = window.visualViewport;
		const fullScreen = (navigator as Navigator & { standalone?: boolean }).standalone === true && root.dataset.statusBar === "translucent";
		const update = () => {
			if (fullScreen) {
				// iOS gives the screen's size in portrait whichever way the phone is held.
				const landscape = matchMedia("(orientation: landscape)").matches;
				root.style.setProperty("--app-height", `${Math.max(window.innerHeight, landscape ? screen.width : screen.height)}px`);
			}
			// A pinch zoom shrinks the visible height too: measured at the zoom's scale, only the keyboard counts.
			const zoomed = !!vv && vv.scale > 1.01;
			const keyboard = !!vv && window.innerHeight - vv.height * vv.scale > KEYBOARD;
			root.toggleAttribute("data-keyboard", keyboard);
			if (!keyboard && !zoomed && (window.scrollY || window.scrollX)) window.scrollTo(0, 0);
		};
		// The keyboard's last frame lands after focusout; look again once it has gone.
		let timer: ReturnType<typeof setTimeout> | undefined;
		const later = () => {
			clearTimeout(timer);
			timer = setTimeout(update, 300);
		};
		update();
		window.addEventListener("resize", update);
		window.addEventListener("orientationchange", later);
		document.addEventListener("focusout", later);
		vv?.addEventListener("resize", update);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("resize", update);
			window.removeEventListener("orientationchange", later);
			document.removeEventListener("focusout", later);
			vv?.removeEventListener("resize", update);
		};
	}, []);
}
