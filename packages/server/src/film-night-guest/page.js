// The guest page of a film night (docs/film-night.md §5.2). The invitation's token is in the link's fragment, which
// browsers never send; this script sends it in a header on every request. Nothing is kept in the browser but the
// language chosen. Every word here comes from the strings below or from TMDB's facts the listener answers with.
(() => {
	const STRINGS = /*STRINGS*/ {};
	const LANGS = ["en", "zh", "fr", "ru"];
	const KEY = "reelix.vote.language";
	const app = document.getElementById("app");
	const token = location.hash.slice(1);

	const stored = () => {
		try {
			return localStorage.getItem(KEY);
		} catch {
			return null;
		}
	};
	const pick = () => {
		const s = stored();
		if (LANGS.includes(s)) return s;
		for (const l of navigator.languages ?? [navigator.language]) {
			const base = String(l).toLowerCase().split("-")[0];
			if (LANGS.includes(base)) return base;
		}
		return "en";
	};
	let lang = pick();
	let view;
	let note = "";
	let posters = {};

	const t = (key, vars = {}) => String(STRINGS[lang][key] ?? STRINGS.en[key]).replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ""));
	const el = (tag, attrs = {}, ...kids) => {
		const e = document.createElement(tag);
		for (const [k, v] of Object.entries(attrs)) {
			if (k === "class") e.className = v;
			else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
			else if (v === true) e.setAttribute(k, "");
			else if (v !== false && v !== undefined && v !== null) e.setAttribute(k, String(v));
		}
		for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
		return e;
	};
	const date = (iso, o) => new Intl.DateTimeFormat(lang, { ...o, timeZone: view.time_zone }).format(new Date(iso));
	const closes = () => date(view.closes_at, { weekday: "long", hour: "2-digit", minute: "2-digit" });

	const request = (path, init = {}) => fetch(path, { ...init, credentials: "omit", cache: "no-store", headers: { ...(init.headers ?? {}), "x-reelix-vote": token } });

	function message(text, cls = "") {
		app.replaceChildren(languages(), el("p", { class: `note ${cls}` }, text));
	}

	function languages() {
		return el(
			"nav",
			{ class: "langs", "aria-label": t("language") },
			LANGS.map((l) =>
				el(
					"button",
					{
						type: "button",
						lang: l,
						"aria-pressed": String(l === lang),
						onclick: () => {
							lang = l;
							try {
								localStorage.setItem(KEY, l);
							} catch {}
							document.documentElement.lang = l;
							void load();
						},
					},
					STRINGS[l].self,
				),
			),
		);
	}

	async function loadPosters() {
		for (const f of view.films) {
			if (!f.poster || posters[f.position]) continue;
			const res = await request(`/poster/${f.position}`).catch(() => undefined);
			if (res?.ok) posters[f.position] = URL.createObjectURL(await res.blob());
		}
	}

	function film(f, form) {
		const won = view.result && view.result.winner === f.position;
		const facts = [f.year, f.runtime ? t("minutes", { n: f.runtime }) : "", f.genres.join(", ")].filter(Boolean).join(" · ");
		const ticked = view.ballot.ticks.includes(f.position);
		const choices = form
			? el(
					"div",
					{ class: "choices" },
					el("label", { class: "choice" }, el("input", { type: "checkbox", name: "tick", value: f.position, checked: ticked, onchange: syncFavourites }), el("span", {}, t("tick"))),
					el("label", { class: "choice" }, el("input", { type: "checkbox", name: "favourite", value: f.position, checked: view.ballot.favourite === f.position, disabled: !ticked, onchange: selectFavourite }), el("span", {}, t("favourite"))),
				)
			: view.result
				? el("p", { class: "count" }, t("votes", { count: view.result.ticks[f.position] ?? 0 }))
				: null;
		return el(
			"li",
			{ class: `film${won ? " won" : ""}` },
			posters[f.position] ? el("img", { class: "poster", src: posters[f.position], alt: "" }) : el("div", { class: "poster", "aria-hidden": "true" }),
			el("div", {}, el("h2", {}, f.title), el("p", { class: "facts" }, facts), el("p", { class: "overview" }, f.overview), choices),
		);
	}

	function syncFavourites() {
		const form = app.querySelector("form");
		for (const box of form.querySelectorAll('input[name="tick"]')) {
			const star = form.querySelector(`input[name="favourite"][value="${box.value}"]`);
			star.disabled = !box.checked;
			if (!box.checked) star.checked = false;
		}
	}

	function selectFavourite(event) {
		const selected = event.currentTarget;
		if (!selected.checked) return;
		for (const other of selected.form.querySelectorAll('input[name="favourite"]')) {
			if (other !== selected) other.checked = false;
		}
	}

	async function send(e) {
		e.preventDefault();
		const form = e.currentTarget;
		const button = form.querySelector("button.send");
		const ticks = [...form.querySelectorAll('input[name="tick"]:checked')].map((x) => Number(x.value));
		const star = form.querySelector('input[name="favourite"]:checked');
		const name = form.querySelector('input[name="name"]').value.trim();
		button.disabled = true;
		const res = await request("/vote", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: name || undefined, ticks, favourite: star ? Number(star.value) : undefined }) }).catch(() => undefined);
		button.disabled = false;
		if (res?.ok) {
			note = name ? t("thanks", { name, closes: closes() }) : t("thanksNoName", { closes: closes() });
			return load();
		}
		if (res?.status === 409) return load();
		form.querySelector(".error").textContent = res?.status === 429 ? t("busy") : res?.status === 404 ? t("dead") : t("failed");
	}

	function render() {
		document.documentElement.lang = lang;
		document.title = t("title");
		const heading = t("heading", { date: date(view.starts_at, { weekday: "long", day: "numeric", month: "long" }) });
		const voting = view.state === "voting";
		const list = el("ul", { class: "films" }, view.films.map((f) => film(f, voting)));
		const parts = [languages(), el("h1", {}, heading)];
		if (voting) {
			parts.push(el("p", { class: "muted" }, t("intro")), el("p", { class: "muted" }, t("closes", { closes: closes() })));
			if (note) parts.push(el("p", { class: "note", role: "status" }, note));
			parts.push(
				el(
					"form",
					{ onsubmit: send },
					list,
					el("label", { class: "name" }, el("span", { class: "muted" }, t("name")), el("input", { name: "name", maxlength: 24, autocomplete: "given-name", value: view.ballot.name ?? "" })),
					el("button", { class: "send", type: "submit" }, t("send")),
					el("p", { class: "error", role: "alert" }),
				),
			);
		} else {
			const winner = view.films.find((f) => f.position === view.result?.winner);
			parts.push(el("p", { class: "note" }, t("closed")));
			if (winner) parts.push(el("p", {}, t("winner", { title: winner.title })));
			parts.push(list);
		}
		app.replaceChildren(...parts);
	}

	async function load() {
		if (!/^[A-Za-z0-9_-]{22}$/.test(token)) return message(t("broken"), "error");
		const res = await request(`/vote?lang=${lang}`).catch(() => undefined);
		if (!res) return message(t("failed"), "error");
		if (res.status === 404) return message(t("dead"), "error");
		if (res.status === 429) return message(t("busy"), "error");
		if (!res.ok) return message(t("failed"), "error");
		view = await res.json();
		if (view.ballot.cast_at && !note && view.state === "voting") note = view.ballot.name ? t("thanks", { name: view.ballot.name, closes: closes() }) : t("thanksNoName", { closes: closes() });
		render();
		await loadPosters();
		render();
	}

	message(t("loading"));
	void load();
})();
