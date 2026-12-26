// Reelix UI rearchitecture mock-ups: the shell (grouped Sidebar, BottomNav + More sheet), the preview bar
// (theme · state · viewport · page scenarios), poster art and the few interactions a reviewer needs.
// Not part of the design; the spec (docs/ui-redesign-opus.md) is the contract.
(function () {
	"use strict";
	const root = document.documentElement;
	const store = {
		get(k, d) { try { return localStorage.getItem(`reelix-uirearch-${k}`) ?? d; } catch { return d; } },
		set(k, v) { try { localStorage.setItem(`reelix-uirearch-${k}`, v); } catch { /* private window */ } },
	};
	const url = new URL(location.href);
	const pick = (k, d, allowed) => {
		const v = url.searchParams.get(k) ?? store.get(k, d);
		return allowed.includes(v) ? v : d;
	};
	root.dataset.theme = pick("theme", "marquee", ["marquee", "paper"]);
	root.dataset.state = pick("state", "populated", ["populated", "quiet"]);
	root.dataset.viewport = pick("viewport", "desktop", ["desktop", "short", "mobile"]);
	root.dataset.collapsed = store.get("collapsed", "0");

	// ---------------------------------------------------------------- icons (lucide geometry, 24px grid)
	const ICONS = {
		chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
		inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
		library: '<path d="m16 6 4 14"/><path d="M12 6v14"/><path d="M8 8v12"/><path d="M4 4v16"/>',
		rss: '<path d="M4 11a9 9 0 0 1 9 9"/><path d="M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1"/>',
		compass: '<circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>',
		download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
		globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
		activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
		browser: '<path d="m10 7 5 3-5 3z"/><rect width="20" height="14" x="2" y="3" rx="2"/><path d="M12 17v4"/><path d="M8 21h8"/>',
		settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
		book: '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/>',
		chevronLeft: '<path d="m15 18-6-6 6-6"/>',
		chevronRight: '<path d="m9 18 6-6-6-6"/>',
		chevronDown: '<path d="m6 9 6 6 6-6"/>',
		arrowLeft: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
		menu: '<line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="18" y2="18"/>',
		more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
		search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
		sliders: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
		folderIn: '<path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1"/><path d="M2 13h10"/><path d="m9 16 3-3-3-3"/>',
		sparkles: '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>',
		refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
		plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
		x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
		undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
		trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
		restore: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
		drive: '<line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/>',
		clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
		calendar: '<rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/>',
		layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
		lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
		popcorn: '<path d="M18 8a2 2 0 0 0 0-4 2 2 0 0 0-4 0 2 2 0 0 0-4 0 2 2 0 0 0-4 0 2 2 0 0 0 0 4"/><path d="M10 22 9 8"/><path d="m14 22 1-14"/><path d="M20 8c.5 0 .9.4.8 1l-2.6 12c-.1.5-.7 1-1.2 1H7c-.6 0-1.1-.4-1.2-1L3.2 9c-.1-.6.3-1 .8-1Z"/>',
		star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
		play: '<polygon points="6 3 20 12 6 21 6 3"/>',
		pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
		check: '<path d="M20 6 9 17l-5-5"/>',
		alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
		info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
		eyeOff: '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>',
		keep: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z"/><path d="m9 10 2 2 4-4"/>',
		ask: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
		bellOff: '<path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5"/><path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path d="m2 2 20 20"/>',
		logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
		user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
		link: '<path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/>',
		hourglass: '<path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"/><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/>',
		wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
		film: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/><path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/><path d="M17 16.5h4"/>',
		sort: '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
		filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
	};
	const icon = (n, cls = "") => `<svg class="i ${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[n] ?? ""}</svg>`;

	// ---------------------------------------------------------------- poster art (abstract, local, theme-agnostic)
	const P = {
		dune: ["#d9822b", "#3a1f0f", "#f6d08a"], arrival: ["#8fa9b8", "#1f2b33", "#e9e4d8"], br2049: ["#e46a3b", "#2b0f22", "#f9b86a"],
		severance: ["#3f86a8", "#0d1e29", "#dbe7ec"], frieren: ["#86c3a0", "#1b3836", "#f3e8c9"], spirited: ["#d46a4a", "#1e2c3a", "#f2d27a"],
		pastlives: ["#d78f8f", "#2a1e2b", "#f6d8c9"], bear: ["#4b7fb5", "#11161d", "#e8e2d2"], shogun: ["#b2312b", "#150b0b", "#e9c17e"],
		perfect: ["#6a9a83", "#172520", "#ece5c8"], anatomy: ["#c9b89e", "#29241f", "#f3ede3"], oppen: ["#ec7a2d", "#130a05", "#ffd38c"],
		sunrise: ["#f0a35e", "#2c2433", "#ffe0b0"], sunset: ["#e0704a", "#2a1c2e", "#ffc58a"], midnight: ["#6b7fc4", "#10142a", "#e6e2ff"],
		shoplifters: ["#b6a06a", "#1d2219", "#efe6c4"], broker: ["#7fa0b0", "#1c2228", "#e8e1d0"], monster: ["#5a8f9a", "#0f1d22", "#d9e9e8"],
		expanse: ["#5c7fd1", "#0b0f1e", "#f0c26b"], andor: ["#a8604a", "#1a1412", "#e5c8a8"], slowhorses: ["#9c8f5a", "#1a1a14", "#e8e0b8"],
		madmax: ["#e28a2f", "#2a1a0c", "#ffd27a"], leaves: ["#c9483a", "#18202a", "#f0d8b8"], aftersun: ["#4fa3b5", "#102a33", "#f4e3c2"],
		godzilla: ["#6aa0a0", "#0a1414", "#e8e8d8"], interstellar: ["#c7b28a", "#0c0e12", "#f4ecd8"], mononoke: ["#6aa36f", "#1a2e22", "#f0d98a"],
		totoro: ["#7fae6a", "#1c2a20", "#f2e6b0"], blade: ["#3fa0c9", "#0c0f1c", "#f08a5b"], sicario: ["#c8a46a", "#1a140c", "#f2dcae"],
		incendies: ["#b8573c", "#1d120e", "#efcfa8"], enemy: ["#c9b04a", "#1a1810", "#f2e6a8"], prisoners: ["#7d8a92", "#12161a", "#dfe4e6"],
		howl: ["#c58ab8", "#1f1a33", "#f4dcef"], kiki: ["#d06a6a", "#1b2232", "#f4d6a0"], nausicaa: ["#7aa6c2", "#1a2430", "#efe3c0"],
		marnie: ["#8aa7c9", "#151d2b", "#efe8d6"], porco: ["#d0583c", "#16222e", "#f5d9a6"], wind: ["#9db88a", "#1c241a", "#efe9cc"],
		pantheon: ["#7c5cc4", "#140f24", "#e6dcff"], fallout: ["#9bbf4a", "#14180c", "#f0f0b0"], silo: ["#8a8f96", "#101214", "#e4e6e8"],
		apothecary: ["#d27a9a", "#2a1624", "#f7dbe6"], dandadan: ["#e0485a", "#14101c", "#ffe08a"], wicked: ["#5fae6a", "#1a1424", "#f0c0e8"],
		nosferatu: ["#8a7a6a", "#0c0a08", "#e8dcc8"], conclave: ["#b0303a", "#180a0c", "#f0d8c8"], brutalist: ["#a89a80", "#16140f", "#ece4d0"],
	};
	const motif = (key) => ([...key].reduce((h, c) => h * 31 + c.charCodeAt(0), 7) >>> 0) % 6 + 1;
	const art = (key, m, mark = "") => {
		const [a, b, c] = P[key] ?? P.dune;
		return `<div class="art" data-m="${m ?? motif(key)}" style="--a:${a};--b:${b};--c:${c}">${mark ? `<span class="mark" aria-hidden="true">${mark}</span>` : ""}</div>`;
	};
	const thumb = (key, m, w = 44, extra = "") => `<span class="thumb ${extra}" style="width:${w}px">${art(key, m)}</span>`;
	/** One MediaCard. d: { name, year, rating, files, kind, art, m, followed, isNew, play, href, dim, hideKind } */
	const poster = (d) => {
		const slot = d.followed || d.isNew
			? `<span class="p-slot">${d.followed ? `<span class="fol" title="Followed">${icon("rss")}<span class="sr-only">Followed</span></span>` : ""}${d.isNew ? `<span class="new">New<span class="sr-only">, filed in the last 7 days</span></span>` : ""}</span>`
			: "";
		const kind = d.kind && d.kind !== "movie" && !d.hideKind ? `<span class="p-kind">${d.kind === "show" ? "Show" : "Anime"}</span>` : "";
		const files = d.files === 0 ? "No files" : `${d.files ?? 1} file${(d.files ?? 1) === 1 ? "" : "s"}`;
		return `<div class="pcard${d.dim ? " dim" : ""}${d.missing ? " missing" : ""}" data-kind="${d.kind ?? "movie"}" data-name="${d.name}">
			<a href="${d.href ?? "detail.html"}" aria-label="${d.name}${d.year ? `, ${d.year}` : ""}${d.followed ? ", followed" : ""}${d.isNew ? ", new" : ""}">
				<div class="poster">${art(d.art, d.m, d.mark ?? "")}
					<div class="p-meta"><p class="n">${d.name}</p><div class="m"><span>${d.year ?? "—"}</span>${d.rating ? `<span class="r">${icon("star")}${d.rating}</span>` : ""}<span class="f${d.foot?.startsWith("+") ? " fresh" : ""}">${d.foot ?? files}</span></div></div>
					${slot}${kind}
				</div>
			</a>
			${d.play ? `<button class="p-play" aria-label="Play ${d.name}">${icon("play")}</button>` : ""}
		</div>`;
	};

	// ---------------------------------------------------------------- navigation model (nav.ts → groups)
	const Q = () => root.dataset.state === "quiet";
	const signals = () => {
		if (Q()) return { inbox: 0, sites: 0, active: 0, attention: 0 };
		const dl = root.dataset.dl ?? "attention";
		return { inbox: 2, sites: dl === "idle" || dl === "active" ? 0 : 1, active: dl === "idle" ? 0 : 2, attention: dl === "attention" ? 1 : 0 };
	};
	const GROUPS = () => {
		const s = signals();
		return [
			{ id: "workspace", label: "Workspace", items: [
				{ key: "chat", label: "Chat", icon: "chat", href: "#" },
				{ key: "inbox", label: "Inbox", icon: "inbox", href: "inbox-settings.html?screen=inbox", count: s.inbox, sr: "open" },
			] },
			{ id: "media", label: "Media", items: [
				{ key: "library", label: "Library", icon: "library", href: "library.html" },
				{ key: "following", label: "Following", icon: "rss", href: "following.html" },
				{ key: "discover", label: "Discover", icon: "compass", href: "discover.html" },
			] },
			{ id: "system", label: "System", items: [
				{ key: "downloads", label: "Downloads", icon: "download", href: "inbox-settings.html?screen=downloads" },
				{ key: "sites", label: "Sites", icon: "globe", href: "#", count: s.sites, sr: "need attention", plugin: true },
				{ key: "activity", label: "Activity", icon: "activity", href: "#" },
				{ key: "browser", label: "Browser", icon: "browser", href: "#" },
				{ key: "settings", label: "Settings", icon: "settings", href: "inbox-settings.html?screen=settings" },
			] },
			{ id: "plugins", label: "Plugins", items: [{ key: "douban", label: "Douban", icon: "book", href: "#" }] },
		];
	};
	const current = () => (typeof window.MOCK_CURRENT === "function" ? window.MOCK_CURRENT() : document.body.dataset.current);
	const countHtml = (n, sr) => (n ? `<span class="count"><span aria-hidden="true">${n > 99 ? "99+" : n}</span><span class="sr-only">, ${n} ${sr}</span></span>` : "");

	function renderSidebar(el) {
		const cur = current();
		const collapsed = root.dataset.collapsed === "1";
		el.innerHTML = `
			<div class="side-head">
				<span class="logo">Reelix<b>.</b></span>
				<button class="btn ghost icon sm" data-collapse aria-label="${collapsed ? "Expand sidebar" : "Collapse sidebar"}">${icon(collapsed ? "menu" : "chevronLeft")}</button>
			</div>
			<nav class="side-nav" aria-label="Main navigation">
				${GROUPS().map((g) => `
					<div class="nav-group" role="group" aria-labelledby="ng-${g.id}">
						<div class="nav-rule" aria-hidden="true"></div>
						<p class="nav-label" id="ng-${g.id}">${g.label}</p>
						${g.items.map((it) => `<a class="nav-row" href="${it.href}"${it.key === cur ? ' aria-current="page"' : ""}${collapsed ? ` title="${it.label}${it.count ? ` (${it.count})` : ""}"` : ""}>${icon(it.icon)}<span class="t">${it.label}</span>${countHtml(it.count, it.sr)}${it.count ? '<span class="pip" aria-hidden="true"></span>' : ""}</a>`).join("")}
					</div>`).join("")}
			</nav>
			<div class="side-threads">
				<p class="label">Conversations</p>
				<ul>${["Film night for Saturday", "Why is Shōgun S2 stalled?", "Find 4K Dune: Part Two", "Clean up old rips", "Subtitles for Perfect Days", "What arrived this week?", "Compare Severance releases", "Ghibli marathon order"].map((t) => `<li><a href="#">${t}</a></li>`).join("")}</ul>
			</div>
			<div class="side-foot"><button class="owner"><span class="avatar">${icon("user")}</span><span>Owner</span></button></div>`;
	}

	function moreLabel(s) {
		const parts = [];
		if (s.sites) parts.push(`Sites: ${s.sites} needs attention`);
		if (s.attention) parts.push(`Downloads: ${s.attention} needs attention`);
		if (s.active) parts.push(`${s.active} downloads active`);
		return parts.length ? `More. ${parts.join(". ")}.` : "More";
	}
	function renderBottomNav(el) {
		const cur = current();
		const s = signals();
		const inMore = ["following", "downloads", "sites", "activity", "browser", "settings", "douban"].includes(cur);
		const sig = s.sites || s.attention ? '<span class="sig attention" aria-hidden="true"></span>' : s.active ? '<span class="sig active" aria-hidden="true"></span>' : "";
		const tab = (k, label, ic, href, extra = "") => `<a href="${href}"${cur === k ? ' aria-current="page"' : ""}>${icon(ic, "lg")}<span>${label}</span>${extra}</a>`;
		el.setAttribute("aria-label", "Main navigation");
		el.innerHTML =
			tab("chat", "Chat", "chat", "#") +
			tab("inbox", "Inbox", "inbox", "inbox-settings.html?screen=inbox", countHtml(s.inbox, "open")) +
			tab("library", "Library", "library", "library.html") +
			tab("discover", "Discover", "compass", "discover.html") +
			`<button type="button" data-open="more-sheet" aria-haspopup="dialog" aria-expanded="false" aria-label="${moreLabel(s)}"${inMore ? ' aria-current="page"' : ""} style="${inMore ? "color:var(--primary)" : ""}">${icon("more", "lg")}<span aria-hidden="true">More</span>${sig}</button>`;
		const sheet = document.getElementById("more-sheet");
		if (sheet) {
			const row = (k, label, ic, href, meta = "") => `<a class="menu-item" href="${href}"${cur === k ? ' aria-current="page"' : ""}>${icon(ic)}<span>${label}</span>${meta}</a>`;
			const dlMeta = s.attention || s.active
				? `<span class="meta xs tnum">${s.attention ? `<span style="color:var(--primary);font-weight:600">${s.attention} needs you</span>` : ""}${s.attention && s.active ? '<span class="kbd-sep"> · </span>' : ""}${s.active ? `<span class="muted">${s.active} active</span>` : ""}</span>`
				: "";
			sheet.querySelector(".body").innerHTML = `
				<nav aria-label="More">
					${row("following", "Following", "rss", "following.html")}
					${row("downloads", "Downloads", "download", "inbox-settings.html?screen=downloads", dlMeta)}
					${row("sites", "Sites", "globe", "#", countHtml(s.sites, "need attention"))}
					${row("activity", "Activity", "activity", "#")}
					${row("browser", "Browser", "browser", "#")}
					${row("settings", "Settings", "settings", "inbox-settings.html?screen=settings")}
					<div class="menu-sep"></div>
					<p class="label" style="padding:4px 10px">Plugins</p>
					${row("douban", "Douban", "book", "#")}
					<div class="menu-sep"></div>
					<button class="menu-item" type="button">${icon("logout")}<span>Sign out</span></button>
				</nav>`;
		}
	}
	function renderShell() {
		document.querySelectorAll("[data-sidebar]").forEach(renderSidebar);
		document.querySelectorAll("[data-bottomnav]").forEach(renderBottomNav);
	}

	// ---------------------------------------------------------------- preview bar
	const PAGES = [["index.html", "Overview"], ["library.html", "Library"], ["discover.html", "Discover"], ["following.html", "Following"], ["detail.html", "Detail"], ["inbox-settings.html", "Inbox · Settings"]];
	const here = location.pathname.split("/").pop() || "index.html";
	const extras = () => window.MOCK_TOGGLES ?? [];
	function seg(key, label, options, value) {
		return `<span class="seg" role="group" aria-label="${label}">${options.map(([v, l]) => `<button type="button" data-mock="${key}" data-v="${v}" class="${v === value ? "on" : ""}" aria-pressed="${v === value}">${l}</button>`).join("")}</span>`;
	}
	function setMock(key, v, persist = true) {
		root.dataset[key] = v;
		if (persist && ["theme", "state", "viewport"].includes(key)) store.set(key, v);
		const u = new URL(location.href);
		u.searchParams.set(key, v);
		history.replaceState(null, "", u);
		document.querySelectorAll(`[data-mock="${key}"]`).forEach((b) => { b.classList.toggle("on", b.dataset.v === v); b.setAttribute("aria-pressed", String(b.dataset.v === v)); });
		document.querySelectorAll(`[data-set^="${key}:"]`).forEach((b) => b.setAttribute(b.getAttribute("role") === "tab" ? "aria-selected" : "aria-pressed", String(b.dataset.set === `${key}:${v}`)));
		renderShell();
		updateLabel();
		document.dispatchEvent(new CustomEvent("mock:change", { detail: { key, value: v } }));
	}
	function updateLabel() {
		const v = root.dataset.viewport;
		document.querySelectorAll("[data-frame-label]").forEach((el) => (el.textContent = v === "mobile" ? "Phone · 390 × 844 · BottomNav" : v === "short" ? "Short desktop · 1280 × 620 · grouped nav scrolls" : "Desktop · 1360 × 900 · grouped Sidebar"));
	}
	function buildBar() {
		const bar = document.createElement("div");
		bar.className = "mockbar";
		bar.setAttribute("role", "toolbar");
		bar.setAttribute("aria-label", "Mock-up controls (not part of the design)");
		bar.innerHTML =
			`<span class="seg">${PAGES.map(([f, l]) => `<a href="${f}" class="${f === here ? "on" : ""}">${l}</a>`).join("")}</span>` +
			seg("theme", "Theme", [["marquee", "Marquee"], ["paper", "Paper"]], root.dataset.theme) +
			seg("state", "State", [["populated", "Populated"], ["quiet", "Quiet · Empty"]], root.dataset.state) +
			seg("viewport", "Viewport", [["desktop", "1360"], ["short", "Short"], ["mobile", "390"]], root.dataset.viewport) +
			extras().map((t) => `<span class="tag">${t.label}</span>` + seg(t.key, t.label, t.options, root.dataset[t.key])).join("");
		bar.addEventListener("click", (e) => {
			const b = e.target.closest("button[data-mock]");
			if (b) setMock(b.dataset.mock, b.dataset.v);
		});
		document.body.prepend(bar);
		const pad = () => (document.body.style.paddingTop = `${bar.offsetHeight + 28}px`);
		pad();
		addEventListener("resize", pad);
	}
	// Page scenarios start from the URL, else their default.
	(window.MOCK_TOGGLES ?? []).forEach((t) => {
		const v = url.searchParams.get(t.key);
		root.dataset[t.key] = t.options.some(([o]) => o === v) ? v : t.default ?? t.options[0][0];
	});

	// ---------------------------------------------------------------- toasts
	function toast(text, action) {
		const frame = document.querySelector(".frame");
		if (!frame) return;
		let host = frame.querySelector(".toast-host");
		if (!host) {
			host = document.createElement("div");
			host.className = "toast-host";
			host.setAttribute("role", "status");
			host.setAttribute("aria-live", "polite");
			frame.appendChild(host);
		}
		const t = document.createElement("div");
		t.className = "toast raised";
		t.innerHTML = `<span class="grow">${text}</span>${action ? `<button class="btn sm outline">${icon("undo")}${action}</button>` : ""}`;
		host.appendChild(t);
		t.querySelector("button")?.addEventListener("click", () => { t.remove(); toast("Undone."); });
		setTimeout(() => t.remove(), 5000);
	}

	// ---------------------------------------------------------------- dialogs: open, trap focus, close, restore focus
	let opener = null;
	const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';
	function openDialog(id, from) {
		const d = document.getElementById(id);
		if (!d) return;
		opener = from ?? document.activeElement;
		d.closest(".layer")?.classList.add("open");
		d.classList.add("open");
		d.setAttribute("aria-hidden", "false");
		from?.setAttribute?.("aria-expanded", "true");
		requestAnimationFrame(() => (d.querySelector("[autofocus]") ?? d.querySelector(FOCUSABLE))?.focus({ preventScroll: true }));
	}
	function closeDialogs() {
		document.querySelectorAll(".dialog.open").forEach((d) => { d.classList.remove("open"); d.setAttribute("aria-hidden", "true"); });
		document.querySelectorAll(".layer.open").forEach((l) => l.classList.remove("open"));
		document.querySelectorAll('[aria-expanded="true"][data-open]').forEach((b) => b.setAttribute("aria-expanded", "false"));
		if (opener?.isConnected) opener.focus({ preventScroll: true });
		opener = null;
	}

	// ---------------------------------------------------------------- the rest of the wiring
	function onScreenScroll(screen) {
		const head = screen.querySelector(".screen-head");
		if (!head) return;
		let scrolled = false;
		const ro = new ResizeObserver(() => screen.style.setProperty("--screen-header", `${head.offsetHeight}px`));
		ro.observe(head);
		screen.addEventListener("scroll", () => {
			const y = screen.scrollTop;
			head.classList.toggle("covered", y > 0);
			scrolled = scrolled ? y > 12 : y > 48;
			head.classList.toggle("scrolled", scrolled);
		}, { passive: true });
	}

	document.addEventListener("click", (e) => {
		const t = e.target;
		const op = t.closest("[data-open]");
		if (op) { e.preventDefault(); openDialog(op.dataset.open, op); return; }
		if (t.closest("[data-close]") || t.classList?.contains("overlay")) { closeDialogs(); return; }
		if (t.closest("[data-collapse]")) {
			root.dataset.collapsed = root.dataset.collapsed === "1" ? "0" : "1";
			store.set("collapsed", root.dataset.collapsed);
			renderShell();
			document.querySelector("[data-collapse]")?.focus();
			return;
		}
		const set = t.closest("[data-set]");
		if (set) { const [k, v] = set.dataset.set.split(":"); setMock(k, v, false); }
		const tab = t.closest('[role="tab"]:not([data-set])');
		if (tab) {
			const list = tab.closest('[role="tablist"]');
			list.querySelectorAll('[role="tab"]').forEach((x) => x.setAttribute("aria-selected", String(x === tab)));
			const ctl = tab.getAttribute("aria-controls");
			if (ctl) list.querySelectorAll('[role="tab"]').forEach((x) => { const p = document.getElementById(x.getAttribute("aria-controls")); if (p) p.hidden = x !== tab; });
		}
		const radio = t.closest('[role="radio"]');
		if (radio) {
			const g = radio.closest('[role="radiogroup"]');
			g.querySelectorAll('[role="radio"]').forEach((r) => { r.setAttribute("aria-checked", String(r === radio)); r.tabIndex = r === radio ? 0 : -1; });
			document.dispatchEvent(new CustomEvent("mock:radio", { detail: { group: g.id, value: radio.dataset.v } }));
		}
		const gone = t.closest("[data-gone]");
		if (gone) {
			const target = gone.dataset.gone ? document.getElementById(gone.dataset.gone) : gone.closest(".hint, [data-gone-target]");
			if (target) {
				target.classList.add("gone");
				setTimeout(() => (target.hidden = true), 260);
			}
		}
		const tst = t.closest("[data-toast]");
		if (tst) toast(tst.dataset.toast, tst.dataset.toastAction);
		const pop = t.closest("[data-pop]");
		if (pop) {
			const p = document.getElementById(pop.dataset.pop);
			const show = p.hidden;
			document.querySelectorAll(".popover").forEach((x) => (x.hidden = true));
			p.hidden = !show;
			pop.setAttribute("aria-expanded", String(show));
			if (show) p.querySelector(FOCUSABLE)?.focus({ preventScroll: true });
			return;
		}
		if (!t.closest(".popover")) document.querySelectorAll(".popover").forEach((x) => (x.hidden = true));
		const exp = t.closest("[data-expand]");
		if (exp) {
			const box = exp.closest("[data-capped]");
			const capped = box.dataset.capped === "1";
			box.dataset.capped = capped ? "0" : "1";
			exp.setAttribute("aria-expanded", String(capped));
			exp.querySelector(".lbl").textContent = capped ? exp.dataset.less : exp.dataset.more;
		}
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			if (document.querySelector(".popover:not([hidden])")) { document.querySelectorAll(".popover").forEach((x) => (x.hidden = true)); return; }
			closeDialogs();
		}
		if (e.key === "Tab") {
			const d = document.querySelector(".dialog.open");
			if (!d) return;
			const f = [...d.querySelectorAll(FOCUSABLE)].filter((x) => x.offsetParent !== null);
			if (!f.length) return;
			if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1).focus(); }
			else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0].focus(); }
		}
		// Arrow keys move within a radiogroup or tablist (roving tabindex).
		if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
			const item = e.target.closest('[role="radio"], [role="tab"]');
			if (!item) return;
			const group = item.closest('[role="radiogroup"], [role="tablist"]');
			const all = [...group.querySelectorAll('[role="radio"], [role="tab"]')];
			const next = all[(all.indexOf(item) + (e.key === "ArrowRight" ? 1 : -1) + all.length) % all.length];
			next.focus();
			next.click();
		}
	});

	document.addEventListener("DOMContentLoaded", () => {
		buildBar();
		document.querySelectorAll(".frame").forEach((frame) => {
			let layer = frame.querySelector(".layer");
			if (!layer) { layer = document.createElement("div"); layer.className = "layer"; layer.innerHTML = '<div class="overlay"></div>'; frame.appendChild(layer); }
			if (frame.querySelector("[data-bottomnav]") && !document.getElementById("more-sheet")) {
				layer.insertAdjacentHTML("beforeend", `<div class="dialog" id="more-sheet" role="dialog" aria-modal="true" aria-labelledby="more-title" aria-hidden="true" style="--w:360px"><div class="grab"></div><header><h2 id="more-title" style="font-size:18px">More</h2><button class="btn ghost icon sm ml-auto" data-close aria-label="Close">${icon("x")}</button></header><div class="body"></div></div>`);
			}
		});
		renderShell();
		updateLabel();
		document.querySelectorAll("[data-set]").forEach((b) => {
			const [k, v] = b.dataset.set.split(":");
			b.setAttribute(b.getAttribute("role") === "tab" ? "aria-selected" : "aria-pressed", String((root.dataset[k] ?? "") === v));
		});
		document.querySelectorAll("i[data-i]").forEach((i) => { i.outerHTML = icon(i.dataset.i, i.className); });
		document.querySelectorAll(".screen").forEach(onScreenScroll);
		document.querySelectorAll(".dialog:not(.open)").forEach((d) => d.setAttribute("aria-hidden", "true"));
		document.dispatchEvent(new CustomEvent("mock:ready"));
	});

	window.R = { icon, art, thumb, poster, toast, openDialog, closeDialogs, setMock, signals };
})();
