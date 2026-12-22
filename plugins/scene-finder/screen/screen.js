// Scene finder standalone screen (docs/scene-finder.md §8.1): kit 1 tokens only, text-only DOM via h(), zero <form>.
const t = (k, v) => reelix.t(`screen.${k}`, v);
const f = reelix.format;
const page = document.getElementById("page");
const SAFE_IMG = /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const SAFE_ID = /^(?:movie|tv|local):[A-Za-z0-9_-]{1,40}$/;
const MEDIA = ["unknown", "anime", "live_action", "movie", "tv"];
const CAPTURES = ["unknown", "screenshot", "photo_of_screen", "collage"];
const ASPECTS = ["unknown", "16:9", "2.39:1", "4:3", "21:9"];
const PAGE_SIZE = 12, MAX_UP = 4, R = 10;

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const defQuad = () => [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 1000 }, { x: 0, y: 1000 }];
const defCrop = () => ({ x: 0, y: 0, w: 1000, h: 1000 });
const copyQuad = (q) => q.map((p) => ({ x: Math.round(clamp(p.x, 0, 1000)), y: Math.round(clamp(p.y, 0, 1000)) }));
const copyCrop = (c) => {
	const x = Math.round(clamp(c.x, 0, 990)), y = Math.round(clamp(c.y, 0, 990));
	return { x, y, w: Math.round(clamp(c.w, 10, 1000 - x)), h: Math.round(clamp(c.h, 10, 1000 - y)) };
};
const cropToQuad = (c) => [{ x: c.x, y: c.y }, { x: c.x + c.w, y: c.y }, { x: c.x + c.w, y: c.y + c.h }, { x: c.x, y: c.y + c.h }];
const fullQuad = (q) => Array.isArray(q) && q.length === 4 && [[0, 0], [1000, 0], [1000, 1000], [0, 1000]].every(([x, y], i) => Math.abs(q[i].x - x) <= 2 && Math.abs(q[i].y - y) <= 2);
const fullCrop = (c) => c && Math.abs(c.x) <= 2 && Math.abs(c.y) <= 2 && Math.abs(c.w - 1000) <= 2 && Math.abs(c.h - 1000) <= 2;
const imgSrc = (u) => (typeof u === "string" && SAFE_IMG.test(u) ? u : undefined);
const extHref = (s) => { try { const u = new URL(s); return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined; } catch { return undefined; } };
const titleOf = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 120) || String(t("title")).slice(0, 120);
const isIdx = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const optInt = (s) => { const x = String(s ?? "").trim(); return /^\d+$/.test(x) && Number.isSafeInteger(+x) ? +x : undefined; };
const csv = (s) => String(s ?? "").split(/[,，]/).map((x) => x.trim()).filter(Boolean).slice(0, 8);
const lines = (s) => String(s ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 8);
const fmtTime = (s) => { if (typeof s !== "number" || !Number.isFinite(s) || s < 0) return ""; const n = Math.floor(s), p = (x) => String(x).padStart(2, "0"); return n >= 3600 ? `${Math.floor(n / 3600)}:${p(Math.floor((n % 3600) / 60))}:${p(n % 60)}` : `${Math.floor(n / 60)}:${p(n % 60)}`; };
const aspectText = (v) => (v === "unknown" ? t("record.aspect_unknown") : v);
const lbl = (ns, v) => { const k = `${ns}.${v}`, o = t(k); return o === `screen.${k}` ? String(v) : o; };
const emptyCorr = () => ({ id: "", mediaType: "unknown", confusedFrom: "", actualTitle: "", actualReelixId: "", season: "", episode: "", visualCues: "", reason: "" });
const emptyPreset = () => ({ key: "", label: "", captureKind: "photo_of_screen", aspectHint: "unknown", mirrored: false, denoise: false, screenQuad: undefined, cropBox: undefined });

function h(tag, props, ...kids) {
	const el = document.createElement(tag), p = props ?? {};
	for (const [k, v] of Object.entries(p)) {
		if (v === undefined || v === false || v === null || k === "value" || k === "checked") continue;
		if (k === "class") el.className = v;
		else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else el.setAttribute(k, v === true ? "" : String(v));
	}
	el.append(...kids.flat().filter((c) => c !== undefined && c !== null && c !== false).map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));
	if (p.checked !== undefined) el.checked = Boolean(p.checked);
	if (p.value !== undefined) el.value = String(p.value);
	return el;
}
const btn = (label, onclick, cls = "", extra = {}) => h("button", { type: "button", class: `rx-button${cls ? " " + cls : ""}`, onclick, ...extra }, label);
const badge = (cls, text) => h("span", { class: `rx-badge ${cls}` }, text);
async function copyText(text) {
	try {
		if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
	} catch {}
	try {
		const ta = h("textarea", { class: "sf-sr", readonly: true, value: text });
		document.body.append(ta); ta.select();
		const ok = document.execCommand("copy");
		ta.remove(); return ok;
	} catch { return false; }
}
const extUrl = (raw) => {
	const href = extHref(raw);
	return href && h("span", { class: "sf-ext-url" },
		h("span", { class: "sf-url sf-mono" }, href),
		btn(t("record.copy_url"), (e) => { e.stopPropagation(); void copyText(href).then((ok) => ok && setNotice("ok", t("record.url_copied"))); }, "quiet"),
	);
};
const field = (label, ctrl) => h("label", { class: "sf-field-label" }, label, ctrl);
const textIn = (obj, key, max, extra = {}) => h("input", { type: "text", maxlength: max, value: obj[key], oninput: (e) => { obj[key] = e.currentTarget.value; }, ...extra });
const numIn = (obj, key) => h("input", { type: "number", min: 0, value: obj[key], oninput: (e) => { obj[key] = e.currentTarget.value; } });
const sel = (opts, val, onchange, textFn, extra = {}) => h("select", { value: val, onchange, ...extra }, ...opts.map((o) => h("option", { value: o }, textFn(o))));
const effectiveBest = (r) => {
	if (r.effectiveBest !== undefined) return r.effectiveBest;
	if (r.feedback === "wrong") return undefined;
	if (r.feedback === "corrected" && r.correctedTo?.title) {
		return { title: r.correctedTo.title, confidence: "confirmed", reelixId: r.correctedTo.reelixId, season: r.correctedTo.season, episode: r.correctedTo.episode };
	}
	return r.best;
};
const epBadge = (x) => {
	if (Array.isArray(x.episodeRange) && x.episodeRange.length === 2) {
		return isIdx(x.season)
			? badge("quiet sf-mono", t("record.season_ep_range", { season: x.season, start: x.episodeRange[0], end: x.episodeRange[1] }))
			: badge("quiet sf-mono", t("record.episode_range", { start: x.episodeRange[0], end: x.episodeRange[1] }));
	}
	if (isIdx(x.season) && isIdx(x.episode)) return badge("quiet sf-mono", t("record.season_ep", { season: x.season, episode: x.episode }));
	const ep = isIdx(x.anilistEpisode) ? x.anilistEpisode : isIdx(x.episode) ? x.episode : undefined;
	return ep !== undefined ? badge("quiet sf-mono", t("record.anilist_ep", { episode: ep })) : undefined;
};
const confBadge = (c) => badge(c === "confirmed" ? "ok" : c === "likely" ? "warn" : "quiet", lbl("confidence", c));
const fbBadge = (c) => badge(c === "confirmed" ? "ok" : c === "corrected" ? "warn" : c === "wrong" ? "bad" : "quiet", lbl("feedback", c));
const stBadge = (s) => badge(s === "ok" ? "ok" : s === "unavailable" ? "bad" : s === "skipped" ? "quiet" : "warn", lbl("engine_status", s));

let routePath = reelix.path ?? "", loadedKey = null, namedPath, loadSeq = 0;
let status, history, pinnedOnly = false, offset = 0, uploads = [];
let idForm = { notes: "", subtitles: "", mediaType: "unknown" }, idBusy = false;
let rec = null, ed = null, corrOpen = false, corr = emptyCorr(), rerunBusy = false, fbBusy = false;
let mem = null, pb = null, propsList = [], mCorrOpen = false, mCorr = emptyCorr(), mPresetOpen = false, mPreset = emptyPreset();
let loading = true, loadErr, notice, keepNotice = false, activeCanvas = null;

function parseRoute(p) {
	const c = String(p ?? "").replace(/^\/+|\/+$/g, "");
	if (!c) return { kind: "root" };
	if (c === "memory") return { kind: "memory" };
	const m = /^record\/([A-Za-z0-9._~-]+)$/.exec(c);
	return m ? { kind: "record", id: m[1] } : { kind: "unknown" };
}
const setNotice = (kind, text) => { notice = text ? { kind, text } : undefined; draw(); };
const go = (p, title, replace = false) => reelix.go(p, { title: titleOf(title), replace });
const namePage = (p, title) => { if (namedPath !== p) { namedPath = p; go(p, title, true); } };

async function load(keep = false) {
	const r = parseRoute(routePath);
	if (r.kind === "unknown") { routePath = ""; go("", t("title"), true); return load(keep); }
	const seq = ++loadSeq;
	if (!keep) { loading = true; loadErr = undefined; draw(); }
	try {
		if (r.kind === "root") {
			const [s, hi] = await Promise.all([reelix.run("status"), reelix.run("history", { limit: PAGE_SIZE, offset, pinnedOnly })]);
			if (seq !== loadSeq) return;
			status = s.output; history = hi.output; loadedKey = ""; loadErr = undefined; namePage("", t("title"));
		} else if (r.kind === "record") {
			const prev = rec?.id, res = await reelix.run("history_get", { id: r.id });
			if (seq !== loadSeq) return;
			rec = res.output; loadedKey = `record/${r.id}`; loadErr = undefined;
			if (!keep || prev !== rec.id || !ed) {
				const i0 = rec.images?.[0];
				const hasCrop = Boolean(i0?.cropBox && !i0?.screenQuad);
				ed = {
					mode: hasCrop ? "crop" : "quad",
					quad: Array.isArray(i0?.screenQuad) && i0.screenQuad.length === 4 ? copyQuad(i0.screenQuad) : defQuad(),
					crop: i0?.cropBox ? copyCrop(i0.cropBox) : defCrop(),
					mirrored: i0?.mirrored === true,
					denoise: i0?.denoise === true,
					aspectHint: ASPECTS.includes(i0?.aspectHint) ? i0.aspectHint : "unknown",
					presetKey: rec.presetKey ?? "",
				};
				corrOpen = false;
				corr = { ...emptyCorr(), mediaType: MEDIA.includes(rec.mediaType) ? rec.mediaType : "unknown", confusedFrom: rec.best?.title ?? "" };
			}
			namePage(`record/${rec.id}`, effectiveBest(rec)?.title ?? t("identify.unmatched"));
		} else {
			const [s, m, p, pr] = await Promise.all([reelix.run("status"), reelix.run("memory_list"), reelix.run("playbook_get"), reelix.run("proposals_list", { status: "open" })]);
			if (seq !== loadSeq) return;
			status = s.output; mem = m.output; pb = p.output; propsList = pr.output?.proposals ?? []; loadedKey = "memory"; loadErr = undefined;
			namePage("memory", t("tabs.memory"));
		}
	} catch (e) {
		if (seq === loadSeq && !keep) { loadErr = e?.message || t("common.failed"); if (r.kind === "record") rec = null; }
	} finally {
		if (seq === loadSeq) { loading = false; draw(); }
	}
}

const tabs = (active) => h("nav", { class: "sf-tabs", role: "tablist" },
	btn(t("tabs.identify"), () => go("", t("title")), active === "root" ? "active" : "", { role: "tab", "aria-selected": String(active === "root"), "data-testid": "sf-tab-identify" }),
	btn(t("tabs.memory"), () => go("memory", t("tabs.memory")), active === "memory" ? "active" : "", { role: "tab", "aria-selected": String(active === "memory"), "data-testid": "sf-tab-memory" }),
);

const corrGrid = (obj, withMeta) => h("div", { class: "sf-field-grid" },
	withMeta && field(t("identify.media_type_label"), sel(MEDIA, obj.mediaType, (e) => { obj.mediaType = e.currentTarget.value; }, (m) => lbl("media_type", m))),
	withMeta && field(t("memory.confused_from"), textIn(obj, "confusedFrom", 120)),
	field(t(withMeta ? "memory.actual_title" : "record.correction_name"), textIn(obj, "actualTitle", 120, { required: true })),
	field(t(withMeta ? "memory.reelix_id" : "record.correction_reelix_id"), textIn(obj, "actualReelixId", 50)),
	field(t(withMeta ? "memory.season" : "record.correction_season"), numIn(obj, "season")),
	field(t(withMeta ? "memory.episode" : "record.correction_episode"), numIn(obj, "episode")),
	field(t(withMeta ? "memory.cues" : "record.correction_cues"), textIn(obj, "visualCues", 200)),
	field(t(withMeta ? "memory.reason" : "record.correction_reason"), textIn(obj, "reason", 200)),
);

const tbl = (cols, rows) => h("div", { class: "rx-table" }, h("table", {}, h("thead", {}, h("tr", {}, ...cols.map((c) => h("th", { scope: "col" }, c)))), h("tbody", {}, ...rows)));

// ------------------------------------------------------------------ root

function rootView() {
	const items = history?.items ?? [], total = history?.total ?? 0, pages = Math.max(1, Math.ceil(total / PAGE_SIZE)), cur = Math.floor(offset / PAGE_SIZE) + 1;
	const thumbs = uploads.length > 0 && h("div", { class: "sf-thumbs" }, ...uploads.map((a) => {
		const s = imgSrc(a.thumbDataUrl);
		return h("div", { class: "sf-thumb-card" }, s ? h("img", { src: s, alt: t("record.original") }) : h("div", { class: "sf-history-placeholder" }, "—"), btn("×", () => { uploads = uploads.filter((u) => u.attachmentId !== a.attachmentId); draw(); }, "danger", { "aria-label": t("identify.remove_image") }));
	}));
	const cards = items.length > 0 ? h("div", { class: "rx-grid" }, ...items.map((it) => {
		const s = imgSrc(it.thumbDataUrl), eff = effectiveBest(it), title = eff?.title ?? t("identify.unmatched"), open = () => go(`record/${it.id}`, title);
		return h("article", { class: "rx-card sf-history-card", role: "link", tabindex: "0", "aria-label": t("identify.open_record", { title }), onclick: open, onkeydown: (e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(); } },
			s ? h("img", { class: "sf-history-thumb", src: s, alt: title }) : h("div", { class: "sf-history-placeholder" }, title),
			h("div", { class: "rx-card-head" }, h("strong", {}, title), eff && confBadge(eff.confidence)),
			h("div", { class: "sf-meta" }, eff && epBadge(eff), fbBadge(it.feedback), h("span", { class: "sf-muted" }, f.ago(it.createdAt))),
			h("div", { class: "rx-card-foot" },
				h("span", {}, lbl("media_type", it.mediaType)),
				h("div", { class: "sf-row" },
					btn(it.pinned ? t("common.unpin") : t("common.pin"), (e) => { e.stopPropagation(); void pin(it.id, !it.pinned); }, "quiet"),
					btn(t("common.delete"), (e) => { e.stopPropagation(); void delHist(it.id); }, "danger"),
				),
			),
		);
	})) : h("div", { class: "rx-empty" }, h("p", {}, t("common.empty")));
	return [
		tabs("root"),
		status?.external_search === false && h("div", { class: "sf-notice warn", "data-testid": "sf-privacy-banner" }, t("identify.privacy_local")),
		h("section", { class: "rx-card sf-stack" },
			h("div", { class: "sf-between" }, btn(t("identify.upload"), () => reelix.setup("upload"), "", { "data-testid": "sf-upload-btn", disabled: uploads.length >= MAX_UP || idBusy }), h("span", { class: "sf-muted" }, t("identify.upload_hint", { max: MAX_UP }))),
			thumbs,
			h("div", { class: "sf-field-grid" },
				field(t("identify.notes_label"), h("textarea", { rows: 2, maxlength: 500, "data-testid": "sf-notes", placeholder: t("identify.notes_placeholder"), value: idForm.notes, oninput: (e) => { idForm.notes = e.currentTarget.value; } })),
				field(t("identify.subtitles_label"), h("textarea", { rows: 2, "data-testid": "sf-subtitles", placeholder: t("identify.subtitles_placeholder"), value: idForm.subtitles, oninput: (e) => { idForm.subtitles = e.currentTarget.value; } })),
			),
			h("div", { class: "sf-between" },
				field(t("identify.media_type_label"), sel(MEDIA, idForm.mediaType, (e) => { idForm.mediaType = e.currentTarget.value; }, (m) => lbl("media_type", m))),
				h("button", { type: "button", class: "rx-button primary", "data-testid": "sf-identify-btn", disabled: idBusy || uploads.length === 0, onclick: () => void runIdentify() }, idBusy && h("span", { class: "rx-spinner", "aria-hidden": "true" }), idBusy ? t("identify.running") : t("identify.run")),
			),
		),
		h("section", { class: "rx-section" },
			h("header", {}, h("h2", {}, t("tabs.history")), h("div", { class: "sf-row" },
				h("span", { class: "sf-muted" }, t("identify.history_count", { total, pinned: history?.pinnedCount ?? 0, maxPinned: history?.maxPinned ?? 0 })),
				btn(t("identify.history_all"), () => { if (pinnedOnly) { pinnedOnly = false; offset = 0; void load(); } }, !pinnedOnly ? "primary" : ""),
				btn(t("identify.history_pinned"), () => { if (!pinnedOnly) { pinnedOnly = true; offset = 0; void load(); } }, pinnedOnly ? "primary" : ""),
			)),
			cards,
			total > PAGE_SIZE && h("div", { class: "sf-between" },
				btn(t("identify.prev_page"), () => { offset = Math.max(0, offset - PAGE_SIZE); void load(); }, "", { disabled: offset === 0 }),
				h("span", { class: "sf-muted sf-mono" }, t("identify.page_of", { page: cur, pages })),
				btn(t("identify.next_page"), () => { offset += PAGE_SIZE; void load(); }, "", { disabled: offset + PAGE_SIZE >= total }),
			),
		),
	];
}

async function runIdentify() {
	if (idBusy) return;
	if (!uploads.length) return setNotice("warn", t("identify.no_uploads"));
	idBusy = true; notice = undefined; draw();
	try {
		const notes = idForm.notes.trim(), subtitles = lines(idForm.subtitles);
		const input = { attachmentIds: uploads.map((u) => u.attachmentId), ...(idForm.mediaType !== "unknown" ? { mediaType: idForm.mediaType } : {}), ...(notes ? { notes } : {}), ...(subtitles.length > 0 ? { subtitles } : {}) };
		const { output } = await reelix.run("identify", input);
		uploads = []; idForm = { notes: "", subtitles: "", mediaType: "unknown" };
		if (output?.historyId) go(`record/${output.historyId}`, output.best?.title ?? t("identify.unmatched"));
		else await load();
	} catch (e) { setNotice("error", e?.message || t("common.failed")); }
	finally { idBusy = false; draw(); }
}

async function pin(id, pinned) {
	try { await reelix.run("memory_upsert", { kind: "pin", id, pinned }); await load(true); }
	catch (e) { setNotice("error", e?.message || t("common.failed")); }
}

async function delHist(id) {
	try { await reelix.run("history_delete", { id }); setNotice("ok", t("record.deleted")); await load(); }
	catch (e) { setNotice("error", e?.message || t("common.failed")); }
}

// ------------------------------------------------------------------ record detail

function recordView() {
	if (!rec) return [h("div", { class: "rx-empty" }, h("strong", {}, t("record.not_found")), btn(t("common.back"), () => go("", t("title"))))];
	const best = effectiveBest(rec), hasId = Boolean(best?.reelixId && SAFE_ID.test(best.reelixId));
	const figs = [];
	const pushFig = (art, cap) => { const s = imgSrc(art?.dataUrl); if (s) figs.push(h("figure", { class: "sf-figure" }, h("img", { src: s, alt: cap }), h("figcaption", {}, art.truncated ? `${cap} · ${t("record.truncated_notice")}` : cap))); };
	pushFig(rec.originalArtifact, t("record.original"));
	pushFig(rec.preparedArtifact, t("record.processed"));
	for (const [i, pv] of (rec.previewArtifacts ?? []).slice(0, 2).entries()) pushFig(pv, t("record.preview", { index: i + 1 }));
	const canRerun = (rec.images ?? []).some((img) => img.sourceAttachmentId || img.originalArtifactId || img.artifactId);
	const coordTxt = (e) => e.mode === "crop"
		? t("record.crop_coords", { x: Math.round(e.crop.x), y: Math.round(e.crop.y), w: Math.round(e.crop.w), h: Math.round(e.crop.h) })
		: t("record.quad_coords", { tl: `${Math.round(e.quad[0].x)},${Math.round(e.quad[0].y)}`, tr: `${Math.round(e.quad[1].x)},${Math.round(e.quad[1].y)}`, br: `${Math.round(e.quad[2].x)},${Math.round(e.quad[2].y)}`, bl: `${Math.round(e.quad[3].x)},${Math.round(e.quad[3].y)}` });
	const coordsEl = h("p", { class: "sf-muted sf-mono" }, coordTxt(ed));
	const canvas = h("canvas", { width: 640, height: 360, "data-testid": "sf-canvas", "aria-label": t(ed.mode === "crop" ? "record.crop_hint" : "record.quad_hint") });
	mountCanvas(canvas, imgSrc(rec.originalArtifact?.dataUrl) ?? imgSrc(rec.preparedArtifact?.dataUrl) ?? imgSrc(rec.thumbDataUrl), ed, coordsEl, coordTxt);
	return [
		tabs("record"),
		h("div", { class: "sf-between" }, btn(t("common.back"), () => go("", t("title"))), h("div", { class: "sf-actions" }, !rec.ephemeral && btn(rec.pinned ? t("common.unpin") : t("common.pin"), () => void pin(rec.id, !rec.pinned)), btn(t("record.delete"), async () => { try { await reelix.run("history_delete", { id: rec.id }); setNotice("ok", t("record.deleted")); go("", t("title")); } catch (e) { setNotice("error", e?.message || t("common.failed")); } }, "danger"))),
		rec.ephemeral && h("div", { class: "sf-notice warn" }, t("record.ephemeral_notice")),
		Array.isArray(rec.warnings) && rec.warnings.length > 0 && h("div", { class: "sf-notice warn sf-stack", role: "status" }, h("strong", {}, t("record.warnings_title")), h("ul", { class: "sf-subtitle-list" }, ...rec.warnings.map((w) => h("li", {}, w)))),
		h("section", { class: "rx-card sf-stack" },
			h("div", { class: "rx-card-head" }, h("div", {}, h("h3", {}, best ? `${best.title}${best.year ? ` (${best.year})` : ""}` : t("record.no_match")), h("small", {}, [best?.kind ? lbl("kind", best.kind) : "", f.ago(rec.createdAt)].filter(Boolean).join(" · "))), h("div", { class: "sf-row" }, best && confBadge(best.confidence), fbBadge(rec.feedback))),
			best && h("div", { class: "sf-meta" }, epBadge(best), typeof best.timestampS === "number" && badge("quiet sf-mono", fmtTime(best.timestampS)), best.timestampSource && badge("quiet", lbl("timestamp_source", best.timestampSource)), extUrl(best.url)),
			best?.subtitleNote && h("p", { class: "sf-note" }, best.subtitleNote),
			rec.correctedTo?.title && h("div", { class: "sf-notice warn" }, t("record.corrected_to", { title: rec.correctedTo.title })),
			best?.evidence?.length > 0 && h("div", { class: "sf-meta" }, ...best.evidence.map((e) => badge("quiet", e))),
			h("div", { class: "sf-actions" },
				hasId && btn(t("record.play"), () => { const tg = { kind: "play", titleId: best.reelixId }; if (isIdx(best.season)) tg.season = best.season; if (isIdx(best.episode)) tg.episode = best.episode; reelix.open(tg); }, "primary", { "data-testid": "sf-play-btn" }),
				hasId && btn(t("record.open_title"), () => reelix.open({ kind: "title", id: best.reelixId }), "", { "data-testid": "sf-title-btn" }),
				btn(t("record.ask_chat"), () => reelix.open({ kind: "chat", draft: String(best?.title ? t("record.chat_draft", { title: best.title }) : t("record.chat_draft_unknown", { id: rec.id })).slice(0, 500) }), "", { "data-testid": "sf-chat-btn" }),
			),
			h("div", { class: "sf-actions" },
				btn(t("record.confirm"), () => void sendFeedback("confirmed"), "", { "data-testid": "sf-confirm-btn", disabled: fbBusy || rec.feedback === "corrected" || rec.feedback === "confirmed" }),
				btn(t("record.correct"), () => { corrOpen = !corrOpen; draw(); }, "", { "data-testid": "sf-correct-btn", disabled: fbBusy }),
				btn(t("record.wrong"), () => void sendFeedback("wrong"), "danger", { "data-testid": "sf-wrong-btn", disabled: fbBusy }),
			),
			corrOpen && h("div", { class: "sf-stack" },
				h("strong", {}, t("record.correction_title")),
				corrGrid(corr, false),
				h("div", { class: "sf-actions" }, btn(t("record.correction_submit"), () => void sendFeedback("corrected"), "primary", { disabled: fbBusy }), btn(t("common.cancel"), () => { corrOpen = false; draw(); }, "quiet")),
			),
		),
		h("section", { class: "rx-section" },
			h("h2", {}, t("record.compare_title")),
			rec.originalExpired && h("div", { class: "sf-notice warn sf-between" }, h("span", {}, t("record.original_expired")), btn(t("record.reupload"), () => reelix.setup("upload"))),
			figs.length > 0 ? h("div", { class: "sf-compare" }, ...figs) : h("p", { class: "sf-muted" }, t("common.empty")),
		),
		h("section", { class: "rx-card sf-stack" },
			h("div", { class: "sf-between" },
				h("h3", {}, t("record.quad_title")),
				h("div", { class: "sf-row" },
					btn(t("record.mode_quad"), () => { ed.mode = "quad"; draw(); }, ed.mode === "quad" ? "primary" : "quiet"),
					btn(t("record.mode_crop"), () => { ed.mode = "crop"; draw(); }, ed.mode === "crop" ? "primary" : "quiet"),
				),
			),
			h("p", { class: "sf-muted" }, t(ed.mode === "crop" ? "record.crop_hint" : "record.quad_hint")),
			h("div", { class: "sf-canvas-wrap" }, canvas),
			coordsEl,
			h("div", { class: "sf-row" },
				h("label", { class: "sf-check" }, h("input", { type: "checkbox", "data-testid": "sf-mirror", checked: ed.mirrored, onchange: (e) => { ed.mirrored = e.currentTarget.checked; } }), t("record.mirror")),
				h("label", { class: "sf-check" }, h("input", { type: "checkbox", "data-testid": "sf-denoise", checked: ed.denoise, onchange: (e) => { ed.denoise = e.currentTarget.checked; } }), t("record.denoise")),
			),
			h("div", { class: "sf-field-grid" },
				field(t("record.aspect_hint"), sel(ASPECTS, ed.aspectHint, (e) => { ed.aspectHint = e.currentTarget.value; }, aspectText, { "data-testid": "sf-aspect-hint" })),
				field(t("record.preset_key"), textIn(ed, "presetKey", 60, { placeholder: t("record.preset_placeholder") })),
			),
			h("div", { class: "sf-actions" },
				h("button", { type: "button", class: "rx-button primary", "data-testid": "sf-rerun-btn", disabled: rerunBusy || !canRerun, onclick: () => void runRerun() }, rerunBusy && h("span", { class: "rx-spinner", "aria-hidden": "true" }), rerunBusy ? t("record.rerunning") : t("identify.rerun")),
				btn(t(ed.mode === "crop" ? "record.reset_crop" : "record.reset_corners"), () => {
					if (ed.mode === "crop") ed.crop = defCrop();
					else ed.quad = defQuad();
					coordsEl.textContent = coordTxt(ed);
					activeCanvas?.paint();
				}),
			),
		),
		(rec.notes || rec.subtitles?.length > 0) && h("section", { class: "rx-section" }, h("h2", {}, t("record.subtitles_title")), rec.notes && h("p", { class: "sf-note" }, rec.notes), rec.subtitles?.length > 0 && h("ul", { class: "sf-subtitle-list" }, ...rec.subtitles.map((l) => h("li", {}, l)))),
		rec.candidates?.length > 0 && h("section", { class: "rx-section" }, h("h2", {}, t("record.candidates_title")), h("ul", { class: "rx-list" }, ...rec.candidates.map((c) => h("li", { class: "rx-row sf-list-row" },
			h("div", {}, h("strong", {}, `${c.title}${c.year ? ` (${c.year})` : ""}`), h("small", {}, [lbl("kind", c.kind), typeof c.timestampS === "number" ? fmtTime(c.timestampS) : "", c.timestampSource ? lbl("timestamp_source", c.timestampSource) : ""].filter(Boolean).join(" · "))),
			h("div", { class: "sf-meta" }, epBadge(c), confBadge(c.confidence), extUrl(c.url)),
		)))),
		h("section", { class: "rx-section" }, h("h2", {}, t("record.engines_title")), rec.enginesRun?.length > 0 ? tbl(["col_engine", "col_status", "col_hits", "col_duration", "col_cached", "col_message"].map((k) => t(`record.${k}`)), rec.enginesRun.map((e) => h("tr", {}, h("td", { class: "sf-mono" }, e.engineId), h("td", {}, stBadge(e.status)), h("td", { class: "sf-mono" }, f.number(e.hitCount)), h("td", { class: "sf-mono" }, `${f.number(e.durationMs)} ms`), h("td", {}, e.cached ? t("record.yes") : t("record.no")), h("td", {}, e.message ?? "—")))) : h("p", { class: "sf-muted" }, t("common.empty"))),
	];
}

function mountCanvas(canvas, src, edState, coordsEl, coordTxt) {
	const names = ["tl", "tr", "br", "bl"].map((k) => t(`record.corner_${k}`));
	const tok = (a, b) => { const cs = getComputedStyle(document.documentElement); return cs.getPropertyValue(a).trim() || (b && cs.getPropertyValue(b).trim()) || "CanvasText"; };
	const getPts = () => (edState.mode === "crop" ? cropToQuad(edState.crop) : edState.quad);
	const setCorner = (i, pt) => {
		if (edState.mode === "crop") {
			const c = edState.crop, x1 = c.x, y1 = c.y, x2 = c.x + c.w, y2 = c.y + c.h;
			const nx1 = i === 0 || i === 3 ? clamp(pt.x, 0, x2 - 10) : x1;
			const ny1 = i === 0 || i === 1 ? clamp(pt.y, 0, y2 - 10) : y1;
			const nx2 = i === 1 || i === 2 ? clamp(pt.x, x1 + 10, 1000) : x2;
			const ny2 = i === 2 || i === 3 ? clamp(pt.y, y1 + 10, 1000) : y2;
			edState.crop = copyCrop({ x: nx1, y: ny1, w: nx2 - nx1, h: ny2 - ny1 });
		} else {
			edState.quad[i] = pt;
		}
	};
	let img = null, drag = -1;
	const paint = () => {
		const ctx = canvas.getContext("2d"); if (!ctx) return;
		const w = canvas.width, ht = canvas.height, pri = tok("--primary", "--fg"), fg = tok("--fg"), pfg = tok("--primary-fg", "--bg");
		ctx.clearRect(0, 0, w, ht); ctx.fillStyle = tok("--well", "--surface"); ctx.fillRect(0, 0, w, ht);
		if (img?.complete && img.naturalWidth > 0) ctx.drawImage(img, 0, 0, w, ht);
		const pts = getPts().map((p) => ({ x: (p.x / 1000) * w, y: (p.y / 1000) * ht }));
		ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y); ctx.closePath();
		if (edState.mode === "crop") ctx.setLineDash([6, 4]); else ctx.setLineDash([]);
		ctx.strokeStyle = pri; ctx.lineWidth = 2.5; ctx.stroke(); ctx.setLineDash([]);
		ctx.font = "600 10px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
		for (let i = 0; i < 4; i++) {
			const dx = clamp(pts[i].x, R + 2, w - R - 2), dy = clamp(pts[i].y, R + 2, ht - R - 2);
			ctx.beginPath(); ctx.arc(dx, dy, R, 0, Math.PI * 2); ctx.fillStyle = pri; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = fg; ctx.stroke();
			ctx.fillStyle = pfg; ctx.fillText(names[i], dx, dy + 0.5);
		}
	};
	const toPt = (e) => { const r = canvas.getBoundingClientRect(); return { x: clamp(Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * 1000), 0, 1000), y: clamp(Math.round(((e.clientY - r.top) / Math.max(1, r.height)) * 1000), 0, 1000) }; };
	canvas.addEventListener("pointerdown", (e) => {
		const r = canvas.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top, pts = getPts();
		let hit = -1, best = 28;
		for (let i = 0; i < 4; i++) { const d = Math.hypot(px - (pts[i].x / 1000) * r.width, py - (pts[i].y / 1000) * r.height); if (d <= best) { best = d; hit = i; } }
		if (hit === -1) return;
		drag = hit; try { canvas.setPointerCapture(e.pointerId); } catch {}
		setCorner(drag, toPt(e)); coordsEl.textContent = coordTxt(edState); paint();
	});
	canvas.addEventListener("pointermove", (e) => { if (drag === -1) return; setCorner(drag, toPt(e)); coordsEl.textContent = coordTxt(edState); paint(); });
	canvas.addEventListener("pointerup", () => { drag = -1; });
	canvas.addEventListener("pointercancel", () => { drag = -1; });
	if (src) { img = new Image(); img.onload = () => { canvas.width = Math.min(720, Math.max(320, img.naturalWidth)); canvas.height = Math.max(180, Math.round(canvas.width * (img.naturalHeight / Math.max(1, img.naturalWidth)))); paint(); }; img.src = src; }
	activeCanvas = { paint }; paint();
}

const geoOnly = (e) => ({
	mirrored: e.mirrored,
	denoise: e.denoise,
	aspectHint: e.aspectHint,
	...(e.mode === "crop"
		? (!fullCrop(e.crop) ? { cropBox: copyCrop(e.crop) } : {})
		: (!fullQuad(e.quad) ? { screenQuad: copyQuad(e.quad) } : {})),
});
const geoFrom = (e, captureKind) => ({ captureKind, ...geoOnly(e) });

async function sendFeedback(kind) {
	if (!rec || fbBusy) return;
	const payload = { action: "feedback", historyId: rec.id, feedback: kind, mediaType: rec.mediaType };
	if (kind === "corrected") {
		const title = corr.actualTitle.trim(); if (!title) return setNotice("warn", t("record.correction_required"));
		const sn = optInt(corr.season), ep = optInt(corr.episode), rid = corr.actualReelixId.trim(), rs = corr.reason.trim(), cues = csv(corr.visualCues);
		payload.correctedTo = { title, ...(rid ? { reelixId: rid } : {}), ...(sn !== undefined ? { season: sn } : {}), ...(ep !== undefined ? { episode: ep } : {}) };
		if (rs) payload.reason = rs; if (cues.length > 0) payload.visualCues = cues;
		if (ed?.presetKey?.trim()) payload.preset = { key: ed.presetKey.trim(), ...geoFrom(ed, rec.captureKind) };
	}
	fbBusy = true; draw();
	try { await reelix.run("memory", payload); corrOpen = false; setNotice("ok", t("feedback.saved")); await load(true); }
	catch (e) { setNotice("error", e?.message || t("common.failed")); }
	finally { fbBusy = false; draw(); }
}

async function runRerun() {
	if (rerunBusy || !rec || !ed) return;
	const imgs = (rec.images ?? []).slice(0, MAX_UP);
	const attachmentIds = [], artifactIds = [];
	for (const img of imgs) {
		if (img?.sourceAttachmentId) attachmentIds.push(img.sourceAttachmentId);
		else if (img?.originalArtifactId || img?.artifactId) artifactIds.push(img.originalArtifactId || img.artifactId);
	}
	if (attachmentIds.length === 0 && artifactIds.length === 0) return setNotice("warn", t("record.original_expired"));
	const input = {
		overrideGeometry: geoOnly(ed),
		forceRerun: true,
		skipDiagnosis: true,
		...(rec.mediaType && rec.mediaType !== "unknown" ? { mediaType: rec.mediaType } : {}),
		...(rec.captureKind && rec.captureKind !== "unknown" ? { captureKind: rec.captureKind } : {}),
		...(rec.notes ? { notes: rec.notes } : {}),
		...(rec.subtitles?.length > 0 ? { subtitles: rec.subtitles } : {}),
		...(attachmentIds.length > 0 ? { attachmentIds } : {}),
		...(artifactIds.length > 0 ? { artifactIds, runId: rec.runId } : {}),
	};
	rerunBusy = true; notice = undefined; draw();
	try {
		const { output } = await reelix.run("identify", input);
		// Save preset ONLY AFTER rerun succeeds.
		if (ed.presetKey.trim()) {
			try { await reelix.run("memory_upsert", { kind: "preset", preset: { key: ed.presetKey.trim(), ...geoFrom(ed, rec.captureKind) } }); }
			catch (pe) { keepNotice = true; setNotice("warn", t("record.preset_save_failed", { error: pe?.message || t("common.failed") })); }
		}
		if (output?.historyId && output.historyId !== rec.id) go(`record/${output.historyId}`, output.best?.title ?? t("identify.unmatched"));
		else { keepNotice = false; await load(); }
	} catch (e) { setNotice("error", e?.message || t("common.failed")); }
	finally { rerunBusy = false; draw(); }
}

// ------------------------------------------------------------------ memory & evolution

function memoryView() {
	const p = pb ?? { version: 0, rulesCount: 0, bytes: 0, content: "" }, corrs = mem?.corrections ?? [], presets = mem?.capturePresets ?? [], stats = mem?.engineStats ?? [], cache = status?.cache;
	return [
		tabs("memory"),
		h("section", { class: "rx-card sf-stack" },
			h("div", { class: "rx-card-head" }, h("div", {}, h("h3", {}, t("memory.playbook")), h("small", {}, t("memory.playbook_meta", { version: p.version, rules: p.rulesCount ?? 0, bytes: p.bytes ?? 0 }))), btn(t("memory.manage_playbook"), () => reelix.setup("playbook"), "primary", { "data-testid": "sf-manage-playbook-btn" })),
			h("pre", { class: "sf-pre" }, p.content || t("memory.playbook_empty")),
			h("strong", {}, t("memory.proposals")),
			propsList.length > 0 ? h("ul", { class: "rx-list" }, ...propsList.map((pr) => h("li", { class: "rx-row sf-list-row" }, h("div", {}, h("strong", {}, pr.title), h("small", {}, pr.rationale || pr.op)), btn(t("memory.review_proposal"), () => reelix.setup("playbook", pr.id))))) : h("p", { class: "sf-muted" }, t("memory.no_proposals")),
		),
		h("section", { class: "rx-section" },
			h("header", {}, h("h2", {}, t("memory.corrections")), btn(t("memory.add_correction"), () => { mCorr = emptyCorr(); mCorrOpen = !mCorrOpen; draw(); })),
			mCorrOpen && h("div", { class: "rx-card sf-stack" }, corrGrid(mCorr, true), h("div", { class: "sf-actions" }, btn(t("common.save"), () => void saveCorr(), "primary"), btn(t("common.cancel"), () => { mCorrOpen = false; draw(); }, "quiet"))),
			corrs.length > 0 ? h("ul", { class: "rx-list" }, ...corrs.map((c) => h("li", { class: "rx-row sf-list-row" },
				h("div", {}, h("strong", {}, c.confusedFrom ? `${c.confusedFrom} → ${c.actualTitle}` : c.actualTitle), h("small", {}, [lbl("media_type", c.mediaType), t("memory.repeat_count", { count: c.repeatCount }), isIdx(c.season) && isIdx(c.episode) ? t("record.season_ep", { season: c.season, episode: c.episode }) : "", c.reason].filter(Boolean).join(" · "))),
				h("div", { class: "sf-actions" }, btn(t("memory.edit_correction"), () => { mCorr = { id: c.id, mediaType: MEDIA.includes(c.mediaType) ? c.mediaType : "unknown", confusedFrom: c.confusedFrom ?? "", actualTitle: c.actualTitle ?? "", actualReelixId: c.actualReelixId ?? "", season: isIdx(c.season) ? String(c.season) : "", episode: isIdx(c.episode) ? String(c.episode) : "", visualCues: (c.visualCues ?? []).join(", "), reason: c.reason ?? "" }; mCorrOpen = true; draw(); }, "quiet"), btn(t("common.delete"), () => void delMem("correction", c.id), "danger")),
			))) : h("p", { class: "sf-muted" }, t("common.empty")),
		),
		h("section", { class: "rx-section" },
			h("header", {}, h("h2", {}, t("memory.presets")), btn(t("memory.add_preset"), () => { mPreset = emptyPreset(); mPresetOpen = !mPresetOpen; draw(); })),
			mPresetOpen && h("div", { class: "rx-card sf-stack" },
				h("div", { class: "sf-field-grid" },
					field(t("memory.preset_key"), textIn(mPreset, "key", 60, { required: true })),
					field(t("memory.preset_label"), textIn(mPreset, "label", 80)),
					field(t("memory.preset_capture_kind"), sel(CAPTURES, mPreset.captureKind, (e) => { mPreset.captureKind = e.currentTarget.value; }, (c) => lbl("capture_kind", c))),
					field(t("record.aspect_hint"), sel(ASPECTS, mPreset.aspectHint, (e) => { mPreset.aspectHint = e.currentTarget.value; }, aspectText)),
				),
				h("div", { class: "sf-row" },
					h("label", { class: "sf-check" }, h("input", { type: "checkbox", checked: mPreset.mirrored, onchange: (e) => { mPreset.mirrored = e.currentTarget.checked; } }), t("record.mirror")),
					h("label", { class: "sf-check" }, h("input", { type: "checkbox", checked: mPreset.denoise, onchange: (e) => { mPreset.denoise = e.currentTarget.checked; } }), t("record.denoise")),
				),
				h("div", { class: "sf-actions" }, btn(t("common.save"), () => void savePreset(), "primary"), btn(t("common.cancel"), () => { mPresetOpen = false; draw(); }, "quiet")),
			),
			presets.length > 0 ? h("ul", { class: "rx-list" }, ...presets.map((pr) => h("li", { class: "rx-row sf-list-row" },
				h("div", {}, h("strong", {}, pr.label || pr.key), h("small", {}, [t("memory.preset_meta", { kind: lbl("capture_kind", pr.captureKind), aspect: aspectText(pr.aspectHint) }), pr.mirrored ? t("memory.preset_mirror") : "", pr.denoise ? t("memory.preset_denoise") : "", t("memory.preset_uses", { count: pr.uses })].filter(Boolean).join(" · "))),
				h("div", { class: "sf-actions" },
					btn(t("memory.edit_preset"), () => { mPreset = { key: pr.key, label: pr.label ?? "", captureKind: CAPTURES.includes(pr.captureKind) ? pr.captureKind : "photo_of_screen", aspectHint: ASPECTS.includes(pr.aspectHint) ? pr.aspectHint : "unknown", mirrored: pr.mirrored === true, denoise: pr.denoise === true, screenQuad: pr.screenQuad, cropBox: pr.cropBox }; mPresetOpen = true; draw(); }, "quiet"),
					btn(t("common.delete"), () => void delMem("preset", pr.id), "danger"),
				),
			))) : h("p", { class: "sf-muted" }, t("common.empty")),
		),
		h("section", { class: "rx-section" },
			h("header", {}, h("h2", {}, t("memory.stats")), h("div", { class: "sf-actions" }, cache && h("span", { class: "sf-muted sf-mono" }, t("memory.cache_summary", { entries: cache.entries, maxEntries: cache.maxEntries, bytes: f.bytes(cache.bytes) })), btn(t("memory.clear_cache"), () => void actMem("cache_clear", "memory.cache_cleared", "clearedEntries")), btn(t("memory.reset_stats"), () => void actMem("stats_reset", "memory.stats_reset_done", "clearedBuckets"), "danger"))),
			stats.length > 0 ? tbl(["col_engine", "col_scope", "col_runs", "col_hits", "col_confirmed", "col_wrong", "col_rate_limits", "col_quota", "col_latency", "col_win_rate"].map((k) => t(`memory.${k}`)), stats.map((b) => h("tr", {}, h("td", { class: "sf-mono" }, b.engineId), h("td", {}, `${lbl("media_type", b.mediaType)} / ${b.captureKind}`), h("td", { class: "sf-mono" }, f.number(b.runs)), h("td", { class: "sf-mono" }, f.number(b.hits)), h("td", { class: "sf-mono" }, f.number(b.confirmed)), h("td", { class: "sf-mono" }, f.number(b.wrong)), h("td", { class: "sf-mono" }, f.number(b.rateLimited)), h("td", { class: "sf-mono" }, f.number(b.quotaExceeded)), h("td", { class: "sf-mono" }, f.number(b.runs > 0 ? Math.round(b.totalDurationMs / b.runs) : 0)), h("td", { class: "sf-mono" }, `${Math.round(((b.confirmed + 1) / (b.confirmed + b.wrong + 2)) * 100)}%`)))) : h("p", { class: "sf-muted" }, t("common.empty")),
		),
	];
}

async function saveCorr() {
	const actualTitle = mCorr.actualTitle.trim(); if (!actualTitle) return setNotice("warn", t("record.correction_required"));
	const season = optInt(mCorr.season), episode = optInt(mCorr.episode), actualReelixId = mCorr.actualReelixId.trim(), reason = mCorr.reason.trim(), visualCues = csv(mCorr.visualCues);
	try {
		await reelix.run("memory_upsert", { kind: "correction", ...(mCorr.id ? { id: mCorr.id } : {}), mediaType: mCorr.mediaType, confusedFrom: mCorr.confusedFrom.trim(), actualTitle, ...(actualReelixId ? { actualReelixId } : {}), ...(season !== undefined ? { season } : {}), ...(episode !== undefined ? { episode } : {}), ...(visualCues.length > 0 ? { visualCues } : {}), ...(reason ? { reason } : {}) });
		mCorrOpen = false; setNotice("ok", t("memory.saved")); await load();
	} catch (e) { setNotice("error", e?.message || t("common.failed")); }
}
async function savePreset() {
	const key = mPreset.key.trim(); if (!key) return setNotice("warn", t("memory.preset_required"));
	const label = mPreset.label.trim();
	const preset = { key, ...(label ? { label } : {}), captureKind: mPreset.captureKind, aspectHint: mPreset.aspectHint, mirrored: mPreset.mirrored, denoise: mPreset.denoise, ...(mPreset.screenQuad ? { screenQuad: mPreset.screenQuad } : {}), ...(mPreset.cropBox ? { cropBox: mPreset.cropBox } : {}) };
	try {
		await reelix.run("memory_upsert", { kind: "preset", preset });
		mPresetOpen = false; setNotice("ok", t("memory.saved")); await load();
	} catch (e) { setNotice("error", e?.message || t("common.failed")); }
}
const delMem = async (kind, id) => { try { await reelix.run("memory_delete", { kind, id }); await load(); } catch (e) { setNotice("error", e?.message || t("common.failed")); } };
const actMem = async (opName, key, fieldKey) => { try { const { output } = await reelix.run(opName, {}); setNotice("ok", t(key, { count: output?.[fieldKey] ?? 0 })); await load(); } catch (e) { setNotice("error", e?.message || t("common.failed")); } };

// ------------------------------------------------------------------ render & bridge

function draw() {
	activeCanvas = null; reelix.actions([]);
	if (loading && !loadErr) return void page.replaceChildren(h("div", { class: "rx-empty" }, h("span", { class: "rx-spinner", "aria-hidden": "true" }), h("p", {}, t("common.loading"))));
	if (loadErr) return void page.replaceChildren(h("div", { class: "rx-error" }, h("strong", {}, t("common.failed")), h("p", {}, loadErr), btn(t("common.retry"), () => void load())));
	const r = parseRoute(routePath), bar = notice && h("div", { class: `sf-notice ${notice.kind === "error" ? "error" : notice.kind === "ok" ? "ok" : "warn"} sf-between`, role: notice.kind === "error" ? "alert" : "status" }, h("span", {}, notice.text), btn(t("common.dismiss"), () => setNotice(undefined, undefined), "quiet"));
	page.replaceChildren(...[bar, ...(r.kind === "memory" ? memoryView() : r.kind === "record" ? recordView() : rootView())].filter(Boolean));
}

reelix.onPath((p) => { routePath = String(p ?? ""); if (routePath.replace(/^\/+|\/+$/g, "") !== loadedKey) { if (keepNotice) keepNotice = false; else notice = undefined; namedPath = undefined; void load(); } });
reelix.onChanged(() => void load(true));
reelix.onContext(() => { namedPath = undefined; draw(); activeCanvas?.paint(); });
reelix.onUploaded((a) => {
	if (!a || typeof a.attachmentId !== "string" || !a.attachmentId) return;
	if (!uploads.some((u) => u.attachmentId === a.attachmentId) && uploads.length < MAX_UP) uploads = [...uploads, { attachmentId: a.attachmentId, thumbDataUrl: imgSrc(a.thumbDataUrl) ?? "" }];
	if (parseRoute(routePath).kind !== "root") go("", t("title")); else draw();
});
draw(); void load();
