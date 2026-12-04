// The mock-up toolbar: switch direction and theme. Not part of the design.
(function () {
	const KEY = "reelix-mock-theme";
	let theme = "marquee";
	try { theme = localStorage.getItem(KEY) || theme; } catch {}
	document.documentElement.dataset.theme = theme;
	const here = location.pathname.split("/").pop();
	const bar = document.createElement("nav");
	bar.className = "mockbar";
	bar.setAttribute("aria-label", "Mock-up");
	const pages = [["a-assignments.html", "A"], ["b-tree.html", "B"], ["c-library.html", "C"]];
	bar.innerHTML =
		pages.map(([f, l]) => `<a href="${f}" class="${f === here ? "on" : ""}">${l}</a>`).join("") +
		`<span>|</span>` +
		["marquee", "paper"].map((t) => `<button type="button" data-t="${t}" class="${t === theme ? "on" : ""}">${t === "marquee" ? "Marquee" : "Paper"}</button>`).join("");
	bar.addEventListener("click", (e) => {
		const t = e.target.closest("button[data-t]")?.dataset.t;
		if (!t) return;
		document.documentElement.dataset.theme = t;
		try { localStorage.setItem(KEY, t); } catch {}
		bar.querySelectorAll("button[data-t]").forEach((b) => b.classList.toggle("on", b.dataset.t === t));
	});
	document.addEventListener("DOMContentLoaded", () => document.body.appendChild(bar));
	// Sheets: [data-open="id"] opens, [data-close] or the overlay or Escape closes.
	document.addEventListener("click", (e) => {
		const open = e.target.closest("[data-open]");
		if (open) return show(open.dataset.open, true);
		if (e.target.closest("[data-close]") || e.target.classList.contains("overlay")) document.querySelectorAll(".sheet.open").forEach((s) => show(s.id, false));
	});
	document.addEventListener("keydown", (e) => e.key === "Escape" && document.querySelectorAll(".sheet.open").forEach((s) => show(s.id, false)));
	function show(id, on) {
		document.getElementById(id)?.classList.toggle("open", on);
		document.querySelector(".overlay")?.classList.toggle("open", on);
	}
	// Toggle chips and tab groups.
	document.addEventListener("click", (e) => {
		const chip = e.target.closest(".chip[aria-pressed]");
		if (chip) chip.setAttribute("aria-pressed", chip.getAttribute("aria-pressed") === "true" ? "false" : "true");
		const tab = e.target.closest("[role=tab]");
		if (tab) {
			const list = tab.closest("[role=tablist]");
			list.querySelectorAll("[role=tab]").forEach((t) => t.setAttribute("aria-selected", t === tab ? "true" : "false"));
			document.querySelectorAll(`[data-tabs="${list.id}"] > [role=tabpanel]`).forEach((p) => (p.hidden = p.id !== tab.getAttribute("aria-controls")));
		}
	});
})();
