// Reelix page kit, version 1 (docs/plugin-pages.md §1.4): put into a plugin's screen before Reelix's bridge when the
// manifest asks for `"kit": 1`. The bridge copies `format` and `spark` onto `window.reelix`. Everything follows the
// owner's language at the time of the call (the frame's <html lang>), with the app's own wording.
(() => {
	const WORDS = {
		en: { units: ["B", "KB", "MB", "GB", "TB", "PB"], justNow: "just now", intl: "en" },
		zh: { units: ["B", "KB", "MB", "GB", "TB", "PB"], justNow: "刚刚", intl: "zh-CN" },
		fr: { units: ["o", "Ko", "Mo", "Go", "To", "Po"], justNow: "à l’instant", intl: "fr" },
		ru: { units: ["Б", "КБ", "МБ", "ГБ", "ТБ", "ПБ"], justNow: "только что", intl: "ru" },
	};
	const words = () => WORDS[(document.documentElement.lang || "en").slice(0, 2).toLowerCase()] ?? WORDS.en;
	const DASH = "—";
	const finite = (n) => typeof n === "number" && Number.isFinite(n);
	const when = (iso) => {
		const t = typeof iso === "string" || typeof iso === "number" ? new Date(iso).getTime() : NaN;
		return Number.isNaN(t) ? undefined : t;
	};

	const format = Object.freeze({
		/** Bytes in 1024s, as the app shows them: "1,8 To" in French. */
		bytes(n) {
			if (!finite(n)) return DASH;
			const w = words();
			const i = n > 0 ? Math.min(w.units.length - 1, Math.floor(Math.log(n) / Math.log(1024))) : 0;
			const v = n / 1024 ** i;
			return `${new Intl.NumberFormat(w.intl, { maximumFractionDigits: v >= 100 || i === 0 ? 0 : v >= 10 ? 1 : 2 }).format(v)} ${w.units[i]}`;
		},
		number(n, options) {
			return finite(n) ? new Intl.NumberFormat(words().intl, options).format(n) : DASH;
		},
		/** A share ratio: two decimals; none (nothing downloaded) is ∞ when Infinity, "—" when absent. */
		ratio(n) {
			if (n === Infinity) return "∞";
			return finite(n) ? new Intl.NumberFormat(words().intl, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n) : DASH;
		},
		/** "3 h ago", "just now"; a week or more is the date. */
		ago(iso) {
			const t = when(iso);
			if (t === undefined) return DASH;
			const w = words();
			const s = Math.round((Date.now() - t) / 1000);
			if (s < 45 && s > -45) return w.justNow;
			const rtf = new Intl.RelativeTimeFormat(w.intl, { numeric: "auto", style: "short" });
			const a = Math.abs(s);
			const sign = s < 0 ? 1 : -1;
			if (a < 3600) return rtf.format(sign * Math.round(a / 60), "minute");
			if (a < 86400) return rtf.format(sign * Math.round(a / 3600), "hour");
			if (a < 86400 * 7) return rtf.format(sign * Math.round(a / 86400), "day");
			return new Date(t).toLocaleDateString(w.intl);
		},
		date(iso) {
			const t = when(iso);
			// A plain day ("2026-12-06") names that day wherever the owner is.
			const day = typeof iso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(iso);
			return t === undefined ? DASH : new Date(t).toLocaleDateString(words().intl, { dateStyle: "medium", timeZone: day ? "UTC" : undefined });
		},
	});

	const SVG = "http://www.w3.org/2000/svg";
	/** A small line of the last 60 numbers in `el` (the class `rx-spark` gives its size and colour). */
	function spark(el, numbers) {
		if (!el || typeof el.replaceChildren !== "function") return;
		const xs = (Array.isArray(numbers) ? numbers : []).filter(finite).slice(-60);
		if (xs.length < 2) return void el.replaceChildren();
		const lo = Math.min(...xs);
		const hi = Math.max(...xs);
		// A small wobble on a large figure stays a small wobble: the line spans at least a tenth of the figure.
		const span = Math.max(hi - lo, Math.abs(hi) * 0.1) || 1;
		const mid = (hi + lo) / 2;
		const points = xs.map((v, i) => `${((i / (xs.length - 1)) * 100).toFixed(2)},${(12 - ((v - mid) / span) * 20).toFixed(2)}`).join(" ");
		const svg = document.createElementNS(SVG, "svg");
		svg.setAttribute("viewBox", "0 0 100 24");
		svg.setAttribute("preserveAspectRatio", "none");
		svg.setAttribute("aria-hidden", "true");
		const line = document.createElementNS(SVG, "polyline");
		line.setAttribute("points", points);
		line.setAttribute("fill", "none");
		line.setAttribute("stroke", "currentColor");
		line.setAttribute("stroke-width", "1.5");
		line.setAttribute("stroke-linejoin", "round");
		line.setAttribute("stroke-linecap", "round");
		line.setAttribute("vector-effect", "non-scaling-stroke");
		svg.append(line);
		el.replaceChildren(svg);
	}

	self.__rxKit = Object.freeze({ format, spark });

	// Each page of the screen keeps its scroll position, like Reelix's own screens: back on a page, the frame
	// scrolls to where the owner left it once the page is tall enough; a touch or a wheel stops that.
	addEventListener("DOMContentLoaded", () => {
		const reelix = self.reelix;
		if (!reelix || typeof reelix.onPath !== "function") return;
		const positions = new Map();
		let current = reelix.path ?? "";
		let frame = 0;
		const stop = () => cancelAnimationFrame(frame);
		addEventListener("scroll", () => positions.set(current, scrollY), { passive: true });
		addEventListener("touchstart", stop, { passive: true });
		addEventListener("wheel", stop, { passive: true });
		reelix.onPath((path) => {
			if (path === current) return;
			current = path;
			stop();
			const want = positions.get(path) ?? 0;
			let frames = 0;
			const step = () => {
				scrollTo(0, want);
				if (Math.abs(scrollY - want) > 1 && ++frames < 120) frame = requestAnimationFrame(step);
			};
			frame = requestAnimationFrame(step);
		});
	});
})();
