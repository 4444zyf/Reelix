// Tracker accounts (docs/plugin-pages.md §2): every site at a glance, the ones that need the owner on top, and a
// page per site at the path of its host. Written with Reelix's page kit (kit 1); it reaches Reelix only through
// window.reelix, which runs this plugin's own operations (sites.status, sites.visit, sites.visit_all). A site's
// address and login never come here: Add a site, Edit and Edit login ask Reelix for its own form with reelix.setup
// (docs/plugin-pages.md §2.7).
const t = (key, values) => reelix.t(`screen.${key}`, values);
const f = reelix.format;
const page = document.getElementById("page");

/** Below these the ratio is drawn in the warning and the destructive colour (docs/sites.md warns at 0.5). */
const LOW_RATIO = 0.5;
const WARN_RATIO = 1;
/** The inactivity limit is "near" a week before, as the plugin's own warning (docs/sites.md). */
const NEAR_DAYS = 7;
/** Problems that need the owner; "checkin" and "error" are only warnings (the plugin's own `needsOwner`). */
const SIGN_IN = new Set(["no_login", "credentials", "no_answer", "steps", "duplicate"]);
/** Problems the owner mends in the site's login: the form opens there. */
const LOGIN = new Set(["no_login", "credentials"]);

let sites;
/** The tracker strategy as a whole (docs/tracker-strategy.md §8), or null while it cannot be read. */
let plan;
let failed;
/** Why Visit now or Visit all now was refused: kept apart from reading the status, so a refresh does not hide it. */
let actionFailed;
let statusRequest = 0;
let path = reelix.path ?? "";
/** The site page last named in the breadcrumb. */
let named;

/** An element with text only: nothing the plugin or a site returns is read as HTML. */
function h(tag, props, ...children) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props ?? {})) {
		if (v === undefined || v === false || v === null) continue;
		if (k === "class") el.className = v;
		else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else el.setAttribute(k, v === true ? "" : String(v));
	}
	el.append(...children.flat().filter((c) => c !== undefined && c !== null && c !== false).map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));
	return el;
}

// ------------------------------------------------------------------ what a site's state is

/**
 * What needs the owner, then what is only a warning; each as a sentence. Whether a site needs the owner is the
 * plugin's own word (`needsOwner`), the same that counts in the navigation; the sentences say why.
 */
function judge(s) {
	const st = s.stats ?? {};
	const needs = [];
	const warns = [];
	if (s.question) needs.push(t("reason.question"));
	if (s.strategy?.tripped) needs.push(t("strategy.tripped", { kind: t(`strategy.trip.${s.strategy.tripped.kind}`) }));
	if (s.problem && SIGN_IN.has(s.problem.code)) needs.push(s.problem.text);
	if (st.warned) needs.push(t("reason.warned"));
	if (typeof st.ratio === "number" && st.ratio < LOW_RATIO) needs.push(t("reason.ratio_low", { ratio: f.ratio(st.ratio), level: f.ratio(LOW_RATIO) }));
	if (s.newHnr) needs.push(t("reason.new_hnr", { count: st.hnr ?? 1 }));
	if (typeof s.daysLeft === "number" && s.daysLeft <= NEAR_DAYS) needs.push(t("reason.inactive", { count: s.daysLeft }));
	if (s.problem && !SIGN_IN.has(s.problem.code)) warns.push(s.problem.text);
	if (s.search && s.lastSearch?.ok === false) warns.push(t(`search_state.${s.lastSearch.problem}`));
	if (typeof st.ratio === "number" && st.ratio >= LOW_RATIO && st.ratio < WARN_RATIO) warns.push(t("reason.below_one", { ratio: f.ratio(st.ratio) }));
	return { needs: s.needsOwner ? needs : [], warns: s.needsOwner ? warns : [...needs, ...warns], level: s.needsOwner ? 2 : needs.length || warns.length ? 1 : 0 };
}

/** The state as a badge, in a word: never told by colour alone. */
function badge(s, j) {
	if (s.visiting) return h("span", { class: "rx-badge quiet" }, h("span", { class: "rx-spinner", "aria-hidden": "true" }), t("state.visiting"));
	if (s.queued) return h("span", { class: "rx-badge quiet" }, t("state.queued"));
	if (j.level === 2) return h("span", { class: "rx-badge bad" }, t("state.needs"));
	if (j.level === 1) return h("span", { class: "rx-badge warn" }, t("state.warning"));
	if (!s.lastVisit) return h("span", { class: "rx-badge quiet" }, t("state.not_visited"));
	if (!s.visit && !s.checkin) return h("span", { class: "rx-badge quiet" }, t("state.off"));
	return h("span", { class: "rx-badge ok" }, t("state.ok"));
}

/** What the owner can do about a problem, beyond Visit now; a failed check-in says it itself. */
const advice = (s) => (s.problem && !["checkin", "duplicate"].includes(s.problem.code) ? t(`advice.${s.problem.code}`) : undefined);
/** The site's software by its own name. */
const ENGINES = { nexusphp: "NexusPHP", mteam: "M-Team" };
const engine = (s) => (s.engine ? (ENGINES[s.engine] ?? t("engine_other")) : t("engine_unknown"));

const ratioClass = (r) => (typeof r !== "number" ? undefined : r < LOW_RATIO ? "rx-bad" : r < WARN_RATIO ? "rx-warn" : undefined);
const series = (s, key) => (s.history ?? []).map((d) => d[key]).filter((n) => typeof n === "number");
const today = (iso) => !!iso && new Date(iso).toDateString() === new Date().toDateString();

/** The change over the days kept, as an arrow and a figure; nothing when there is none. */
function change(n, show) {
	if (typeof n !== "number" || n === 0) return undefined;
	return h("span", { class: `rx-stat-change ${n > 0 ? "up" : "down"}`, title: t("change_hint") }, show(Math.abs(n)));
}

function spark(numbers, trend) {
	const el = h("span", { class: `rx-spark${trend > 0 ? " up" : trend < 0 ? " down" : ""}` });
	reelix.spark(el, numbers);
	return el;
}

function stat(label, value, cls) {
	return h("div", { class: "rx-stat" }, h("span", { class: "rx-stat-label" }, label), h("b", { class: cls }, value));
}

function visitButton(s, cls = "rx-button") {
	const busy = s.visiting || s.queued || s.problem?.code === "duplicate";
	return h(
		"button",
		{
			type: "button",
			class: cls,
			disabled: busy,
			onclick: (e) => {
				e.stopPropagation();
				void visit(s.id);
			},
		},
		(s.visiting || s.queued) && h("span", { class: "rx-spinner", "aria-hidden": "true" }),
		s.visiting ? t("state.visiting") : s.queued ? t("state.queued") : t("visit_now"),
	);
}

const open = (s) => reelix.go(s.id, { title: s.site });

/** Edit login, for a site whose login is missing or was refused: Reelix's own form, opened at the login. */
function loginButton(s) {
	if (!s.problem || !LOGIN.has(s.problem.code)) return undefined;
	return h("button", { type: "button", class: "rx-button", onclick: (e) => (e.stopPropagation(), reelix.setup(s.id, "login")) }, t("edit_login"));
}

function browserLoginButton(s) {
	if (s.problem?.code === "duplicate") return undefined;
	return h("button", { type: "button", class: "rx-button", onclick: (e) => (e.stopPropagation(), reelix.setup(s.id, "browser_login")) }, t("browser_login"));
}

/** A card that opens the site's page on a click or Enter, like a link. */
function linkCard(s, cls, ...children) {
	return h("article", { class: `rx-card ${cls}`, role: "link", tabindex: "0", "aria-label": t("open_site", { site: s.site }), onclick: () => open(s), onkeydown: (e) => e.key === "Enter" && e.target === e.currentTarget && open(s) }, ...children);
}

// ------------------------------------------------------------------ the overview

/** A wide card for a site that needs the owner: the problem in words, the figures that matter, its buttons. */
function needsCard(s, j) {
	const st = s.stats ?? {};
	const figures = [stat(t("ratio"), f.ratio(st.ratio), ratioClass(st.ratio))];
	if (st.hnr !== undefined) figures.push(stat(t("hnr"), f.number(st.hnr), st.hnr > 0 ? "rx-bad" : undefined));
	figures.push(s.daysLeft !== undefined ? stat(t("inactivity"), t("days", { count: s.daysLeft }), s.daysLeft <= NEAR_DAYS ? "rx-bad" : undefined) : stat(t("last_visit"), s.lastVisit ? f.ago(s.lastVisit) : t("never")));
	return linkCard(
		s,
		"needs",
		h("div", { class: "rx-card-head" }, h("div", {}, h("span", { class: "host" }, s.site), h("small", {}, engine(s))), badge(s, j)),
		h("ul", { class: "reasons" }, ...[...j.needs, ...j.warns].map((r) => h("li", {}, r))),
		h("p", { class: "foot-text" }, searchLine(s)),
		advice(s) && h("p", { class: "advice" }, advice(s)),
		h("div", { class: "rx-stats" }, ...figures),
		h("div", { class: "buttons" }, visitButton(s, "rx-button primary"), loginButton(s), browserLoginButton(s), h("button", { type: "button", class: "rx-button quiet", onclick: (e) => (e.stopPropagation(), open(s)) }, t("see_site"))),
	);
}

/** The search switch, and whether the last search passed; a failed one is among the card's warnings (judge). */
const searchLine = (s) => t(`search_state.${!s.search ? "search_off" : s.lastSearch?.ok ? "search_ok" : "search_on"}`);

/** A small tile for a site that is looked after (mock-up A). */
function tile(s, j) {
	const st = s.stats ?? {};
	const ch = s.change ?? {};
	const figures = [stat(t("upload"), f.bytes(st.uploaded)), stat(t("download"), f.bytes(st.downloaded))];
	if (st.bonus !== undefined) figures.push(stat(t("bonus"), f.number(Math.round(st.bonus))));
	if (st.seeding !== undefined) figures.push(stat(t("seeding"), f.number(st.seeding)));
	if (st.hnr !== undefined) figures.push(stat(t("hnr"), f.number(st.hnr), st.hnr > 0 ? "rx-bad" : undefined));
	const foot = [
		searchLine(s),
		!s.checkin ? t("checkin_off") : s.noCheckin ? t("no_checkin") : today(s.lastCheckin) ? `✓ ${t("checked_in_today")}` : undefined,
		s.lastVisit ? f.ago(s.lastVisit) : t("never_visited"),
		s.daysLeft !== undefined && s.daysLeft < 30 ? t("days_left", { count: s.daysLeft }) : undefined,
		st.messages ? t("unread", { count: st.messages }) : undefined,
	].filter(Boolean);
	return linkCard(
		s,
		"tile",
		h("div", { class: "rx-card-head" }, h("div", {}, h("span", { class: "host" }, s.site), h("small", {}, engine(s))), badge(s, j)),
		h(
			"div",
			{ class: "ratio" },
			h("div", { class: "rx-stat large" }, h("b", { class: ratioClass(st.ratio) }, f.ratio(st.ratio))),
			change(ch.ratio, (n) => f.ratio(n)),
			h("span", { class: "rx-stat-label" }, t("ratio_word")),
		),
		h("div", { class: "figures" }, ...figures),
		spark(series(s, "ratio"), ch.ratio),
		s.problem && h("p", { class: `problem ${s.problem.code === "checkin" ? "rx-warn" : "rx-bad"}` }, s.problem.text),
		h("div", { class: "rx-card-foot" }, h("span", { class: "foot-text" }, foot.join(" · ")), visitButton(s)),
	);
}

const order = (a, b) => b.j.level - a.j.level || a.s.site.localeCompare(b.s.site);

function overview() {
	// With no site there is nothing to visit: the header's one button is Reelix's own Add site.
	reelix.actions(sites.length ? [{ id: "visit_all", label: t("visit_all"), primary: true, busy: sites.some((s) => s.visiting || s.queued) }, ...(sites.some((s) => s.question) ? [{ id: "question", label: t("open_question"), open: "inbox" }] : [])] : []);
	if (!sites.length) return [h("div", { class: "rx-empty" }, h("strong", {}, t("empty.title")), h("p", {}, t("empty.body")), h("button", { type: "button", class: "rx-button primary", onclick: () => reelix.setup() }, t("add_site")))];
	const all = sites.map((s) => ({ s, j: judge(s) })).sort(order);
	const attention = all.filter((x) => x.j.level > 0);
	const fine = all.filter((x) => x.j.level === 0);
	const need = all.filter((x) => x.j.level === 2).length;
	const next = sites.map((s) => s.nextVisit).filter(Boolean).sort()[0];
	const summary = [t("summary.sites", { count: sites.length }), need > 0 && t("summary.need", { count: need }), next && t("summary.next", { when: f.ago(next) })].filter(Boolean).join(" · ");
	return [
		h("p", { class: "summary" }, summary),
		strategyLine(),
		h(
			"section",
			{ class: "rx-section" },
			h("h2", {}, t("needs_title", { count: attention.length })),
			attention.length ? h("div", { class: "rx-grid wide" }, ...attention.map((x) => needsCard(x.s, x.j))) : h("p", { class: "quiet-line" }, t("all_fine")),
		),
		fine.length > 0 && h("section", { class: "rx-section" }, h("h2", {}, t("fine_title", { count: fine.length })), h("div", { class: "rx-grid" }, ...fine.map((x) => tile(x.s, x.j)))),
	];
}

// ------------------------------------------------------------------ improving accounts (docs/tracker-strategy.md §8)

/** The overview's one line: accounts improved, torrents held, space of the budget; Stop. */
function strategyLine() {
	if (!plan || (!plan.sites && !plan.torrents)) return undefined;
	const text = plan.stopped ? t("strategy.stopped_line", { why: t(`strategy.stop_why.${plan.stopped.why}`) }) : t("strategy.line", { accounts: plan.sites, torrents: plan.torrents, used: f.bytes(plan.reserved), budget: f.bytes(plan.budget) });
	return h("section", { class: "rx-card strategy-line" }, h("div", { class: "rx-card-head" }, h("span", { class: plan.stopped ? "rx-bad" : undefined }, text), !plan.stopped && h("button", { type: "button", class: "rx-button danger", onclick: () => void act("stop", {}) }, t("strategy.stop"))));
}

const hours = (n) => f.number(Math.floor(n));

/**
 * A site's "Improving this account": its goal, rule card and switch as they stand, the plan, the torrents held. They are
 * set in Settings → Services → Improving accounts, as the owner; from here only Plan now and Stop are run.
 */
function strategySection(s) {
	const x = s.strategy;
	if (!x) return undefined;
	const head = h("h2", {}, t("strategy.title"));
	if (!x.verified) return h("section", { class: "rx-section" }, head, h("p", { class: "quiet-line" }, t("strategy.not_verified")));
	const st = s.stats ?? {};
	const goal = x.goal
		? t(x.goal.kind === "ratio" ? "strategy.goal_ratio" : "strategy.goal_upload", { target: x.goal.kind === "ratio" ? f.ratio(x.goal.target) : f.number(x.goal.target), now: x.goal.kind === "ratio" ? f.ratio(st.ratio) : f.bytes(Math.max(0, (st.uploaded ?? 0) - (x.goal.from ?? 0))) })
		: t("strategy.no_goal");
	const card = x.card;
	const draft = x.draft;
	const fields = card ?? draft;
	const quotes = fields?.quotes ?? {};
	const cardFacts = fields
		? h(
				"dl",
				{ class: "facts" },
				...[
					["min_seed_hours", t("strategy.card.hours", { hours: fields.min_seed_hours, days: fields.within_days })],
					["applies", t(`strategy.card.applies_${fields.applies}`)],
					["fits", t(fields.fits ? "strategy.card.fits_yes" : "strategy.card.fits_no")],
					["automation", t(`strategy.card.automation_${fields.automation}`)],
				].map(([k, v]) => h("div", {}, h("dt", {}, v), h("dd", {}, quotes[k] ? h("q", { lang: "" }, quotes[k]) : ""))),
			)
		: h("p", { class: "quiet-line" }, t("strategy.card.none"));
	const rows = x.torrents ?? [];
	const table = rows.length
		? h(
				"div",
				{ class: "rx-table" },
				h(
					"table",
					{},
					h("thead", {}, h("tr", {}, ...[t("strategy.col.name"), t("strategy.col.size"), t("strategy.col.state"), t("strategy.col.free_until"), t("strategy.col.hours"), t("strategy.col.uploaded")].map((c) => h("th", { scope: "col" }, c)))),
					h("tbody", {}, ...rows.map((r) => h("tr", {}, h("td", { class: "name" }, r.name), h("td", {}, f.bytes(r.size)), h("td", {}, t(`strategy.state.${r.state}`), r.stop_wanted && !r.stop_confirmed ? ` · ${t("strategy.stop_pending")}` : ""), h("td", {}, r.free_until && r.state === "downloading" ? f.ago(r.free_until) : "—"), h("td", {}, t("strategy.hours_of", { hours: hours(r.seeded_hours), required: hours(Math.ceil(r.required_hours)) })), h("td", {}, f.bytes(r.uploaded))))),
				),
			)
		: h("p", { class: "quiet-line" }, t("strategy.no_torrents"));
	const why = x.cardProblem ? t(`strategy.card_problem.${x.cardProblem}`) : undefined;
	return h(
		"section",
		{ class: "rx-section" },
		head,
		x.tripped && h("p", { class: "rx-bad" }, t("strategy.tripped", { kind: t(`strategy.trip.${x.tripped.kind}`) })),
		// The goal, the rule card and the switch are the owner's: a page runs as its plugin, which may not set them.
		h("p", { class: "advice" }, t("strategy.owner_hint")),
		h("div", { class: "rx-card" }, h("div", { class: "rx-card-head" }, h("strong", {}, t("strategy.goal_title")), h("span", {}, goal))),
		h("div", { class: "rx-card" }, h("div", { class: "rx-card-head" }, h("strong", {}, card ? t("strategy.card.title_confirmed", { version: card.version, date: f.date(card.confirmed_at) }) : t("strategy.card.title_draft")), draft && card && h("span", { class: "rx-badge warn" }, t("strategy.card.new_draft"))), cardFacts, why && h("p", { class: "advice" }, why)),
		h(
			"div",
			{ class: "rx-card" },
			h("div", { class: "rx-card-head" }, h("strong", {}, x.on ? t("strategy.on") : t("strategy.off")), h("button", { type: "button", class: "rx-button", disabled: !x.on || !x.goal, onclick: () => void act("plan", { site: s.id }) }, t("strategy.plan_now"))),
			x.plan && h("p", {}, t("strategy.open_plan")),
			x.lastPlan && h("p", { class: "advice" }, t("strategy.last_plan", { when: f.ago(x.lastPlan.at), outcome: x.lastPlan.outcome })),
			plan && h("p", { class: "advice" }, t("strategy.space", { used: f.bytes(plan.reserved), budget: f.bytes(plan.budget) })),
			h("p", { class: "advice" }, t("strategy.risks")),
		),
		table,
	);
}

// ------------------------------------------------------------------ a site's page

function figureCard(label, value, cls, delta, show, numbers) {
	return h("div", { class: "rx-card" }, h("div", { class: "rx-stat large" }, h("span", { class: "rx-stat-label" }, label), h("b", { class: cls }, value)), change(delta, show), spark(numbers, delta));
}

function sitePage(host) {
	const s = sites.find((x) => x.id === host);
	if (!s) {
		reelix.actions([]);
		return [h("div", { class: "rx-empty" }, h("strong", {}, t("not_found.title", { site: host })), h("p", {}, t("not_found.body")), h("button", { type: "button", class: "rx-button", onclick: () => reelix.go("", { title: t("title") }) }, t("not_found.back")))];
	}
	// Opened from its address, the page is named by its host rather than its id.
	if (named !== s.id) {
		named = s.id;
		reelix.go(s.id, { title: s.site, replace: true });
	}
	// The header takes two buttons: with a visit and a question, the section below still says that a plan waits in the Inbox.
	reelix.actions([...(s.problem?.code === "duplicate" ? [] : [{ id: "visit", label: s.visiting ? t("state.visiting") : s.queued ? t("state.queued") : t("visit_now"), primary: true, busy: s.visiting || s.queued }]), ...(s.question ? [{ id: "question", label: t("open_question"), open: "inbox" }] : []), ...(s.strategy?.plan ? [{ id: "plan", label: t("strategy.to_inbox"), open: "inbox" }] : [])].slice(0, 2));
	const j = judge(s);
	const st = s.stats ?? {};
	const ch = s.change ?? {};
	const bytes = (n) => f.bytes(n);
	const figures = [figureCard(t("ratio"), f.ratio(st.ratio), ratioClass(st.ratio), ch.ratio, (n) => f.ratio(n), series(s, "ratio")), figureCard(t("upload"), f.bytes(st.uploaded), undefined, ch.uploaded, bytes, series(s, "uploaded")), figureCard(t("download"), f.bytes(st.downloaded), undefined, ch.downloaded, bytes, series(s, "downloaded"))];
	if (st.bonus !== undefined) figures.push(figureCard(t("bonus"), f.number(Math.round(st.bonus)), undefined, ch.bonus, (n) => f.number(Math.round(n)), series(s, "bonus")));
	if (st.seeding !== undefined) figures.push(figureCard(t("seeding"), f.number(st.seeding), undefined, undefined, undefined, series(s, "seeding")));
	if (st.hnr !== undefined) figures.push(figureCard(t("hnr"), f.number(st.hnr), st.hnr > 0 ? "rx-bad" : undefined));
	const onOff = (on) => (on ? t("on") : t("off"));
	const facts = [
		[t("state_label"), badge(s, j)],
		[t("engine"), engine(s)],
		st.userClass && [t("user_class"), st.userClass],
		[t("last_visit"), s.lastVisit ? f.ago(s.lastVisit) : t("never")],
		[t("last_login"), s.lastLogin ? f.ago(s.lastLogin) : t("never")],
		[t("last_checkin"), s.noCheckin ? t("no_checkin") : s.lastCheckin ? f.ago(s.lastCheckin) : t("never")],
		s.nextVisit && [t("next_visit"), f.ago(s.nextVisit)],
		[t("visit_daily"), onOff(s.visit)],
		[t("checkin_daily"), onOff(s.checkin)],
		[t("search_label"), onOff(s.search)],
		s.search && [t("last_search"), s.lastSearch ? `${t(`search_state.${s.lastSearch.ok ? "search_ok" : s.lastSearch.problem}`)} · ${f.ago(s.lastSearch.at)}` : t("never")],
		s.daysLeft !== undefined && [t("inactivity"), t("days", { count: s.daysLeft })],
		st.messages ? [t("messages"), f.number(st.messages)] : undefined,
	].filter(Boolean);
	const days = [...(s.history ?? [])].reverse();
	const yes = (v) => (v === true ? "✓" : v === false ? "—" : "");
	return [
		(j.needs.length > 0 || j.warns.length > 0) &&
			h("section", { class: "rx-card" }, h("div", { class: "rx-card-head" }, h("strong", {}, t("what_is_wrong")), badge(s, j)), h("ul", { class: "reasons" }, ...[...j.needs, ...j.warns].map((r) => h("li", {}, r))), s.problem?.detail && h("p", { class: "advice" }, s.problem.detail), advice(s) && h("p", {}, advice(s)), h("div", { class: "buttons" }, loginButton(s), browserLoginButton(s))),
		h("section", { class: "rx-section site-figures" }, h("h2", {}, t("figures_title")), ch.since && h("p", {}, t("since", { date: f.date(ch.since) })), h("div", { class: "rx-grid" }, ...figures)),
		strategySection(s),
		h("section", { class: "rx-section" }, h("header", {}, h("h2", {}, t("account_title")), h("button", { type: "button", class: "rx-button", onclick: () => reelix.setup(s.id) }, t("edit"))), h("p", {}, t("switches_hint")), h("dl", { class: "facts" }, ...facts.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v))))),
		h(
			"section",
			{ class: "rx-section" },
			h("h2", {}, t("days_title")),
			days.length
				? h(
						"div",
						{ class: "rx-table" },
						h(
							"table",
							{},
							h("thead", {}, h("tr", {}, ...[t("date"), t("visited"), t("checked_in"), t("ratio"), t("upload"), t("download")].map((c) => h("th", { scope: "col" }, c)))),
							h("tbody", {}, ...days.map((d) => h("tr", {}, h("td", {}, f.date(d.day)), h("td", {}, yes(d.visited ?? true)), h("td", {}, yes(d.checkedIn)), h("td", { class: ratioClass(d.ratio) }, f.ratio(d.ratio)), h("td", {}, f.bytes(d.uploaded)), h("td", {}, f.bytes(d.downloaded))))),
						),
					)
				: h("p", { class: "quiet-line" }, t("no_days")),
		),
	];
}

// ------------------------------------------------------------------ reading, drawing, acting

function draw() {
	if (failed) {
		reelix.actions([]);
		page.replaceChildren(h("div", { class: "rx-error" }, h("strong", {}, t("failed")), h("p", {}, failed), h("button", { type: "button", class: "rx-button", onclick: () => void load() }, t("retry"))));
	} else if (!sites) page.replaceChildren(h("div", { class: "rx-empty" }, h("span", { class: "rx-spinner", "aria-hidden": "true" })));
	else page.replaceChildren(...[actionNotice(), ...(path ? sitePage(path) : overview())].filter(Boolean));
}

function actionNotice() {
	if (!actionFailed) return undefined;
	const dismiss = () => {
		actionFailed = undefined;
		draw();
	};
	return h("section", { class: "rx-card", role: "alert" }, h("div", { class: "rx-card-head" }, h("strong", { class: "rx-bad" }, t("visit_failed")), h("button", { type: "button", class: "rx-button", onclick: dismiss }, t("dismiss"))), h("p", { class: "advice" }, actionFailed));
}

/** Run a visit operation; its failure stays on the page until the owner dismisses it or acts again. */
async function act(name, input) {
	actionFailed = undefined;
	draw();
	try {
		await reelix.run(name, input);
	} catch (e) {
		actionFailed = e.message;
	}
	await load();
}

async function load() {
	const request = ++statusRequest;
	try {
		const { output } = await reelix.run("status");
		if (request !== statusRequest) return;
		sites = output.sites ?? [];
		plan = output.strategy ?? null;
		failed = undefined;
	} catch (e) {
		if (request !== statusRequest) return;
		failed = e.message;
	}
	draw();
}

/** Visit the site with this route-safe id now. */
async function visit(id) {
	const s = sites?.find((x) => x.id === id);
	if (s) s.queued = true;
	await act("visit", { site: id });
}

reelix.onAction(async (id) => {
	if (id === "visit" && path) return visit(path);
	if (id !== "visit_all" || !sites) return;
	for (const s of sites) if (s.visit) s.queued = true;
	await act("visit_all");
});
reelix.onPath((p) => {
	path = p;
	draw();
});
reelix.onChanged(() => void load());
reelix.onContext(() => draw());
draw();
void load();
