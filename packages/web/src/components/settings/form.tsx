import i18n from "../../lib/i18n";
import { FieldHelp } from "../ui/field-help";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Copy, FolderOpen, Plus, Trash2, Undo2 } from "lucide-react";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { op, runOp } from "../../lib/api";
import { carry, same } from "../../lib/config-draft";
import { cn } from "../../lib/utils";
import { Badge } from "../common/Badge";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { FolderPicker } from "./FolderPicker";

/*
 * The pieces every Settings form is made of (docs/settings.md, "Forms and saving"): one form per section or card,
 * one Save at its end with Discard beside it, secrets as fields of the same form, and the search over the page.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------- search and filter over the page

export type SettingsView = { query: string; attention: boolean; technical: boolean };
const ViewContext = createContext<SettingsView>({ query: "", attention: false, technical: false });
/** Set by a section or card whose own title matches the search: everything inside it shows. */
const MatchedContext = createContext(false);
/** Inside a row's field: rows there stack their label above the field. */
const InRow = createContext(false);
export const SettingsViewProvider = ViewContext.Provider;
export const useSettingsView = () => useContext(ViewContext);
/** The name of the form a Save bar ends ("Models", "qBittorrent"): its buttons are named for it. */
const FormNameContext = createContext<string | undefined>(undefined);
export const FormName = FormNameContext.Provider;

/** The event SettingsScreen listens to: open the group that holds an element of the page and go there. */
export const GO_TO = "reelix:settings-go-to";
/** Go to a section, card or field of Settings (`service-jellyfin`, `plugin-sites`, `field-downloads`), whichever group holds it. */
export function goTo(id: string) {
	window.dispatchEvent(new CustomEvent(GO_TO, { detail: id }));
}

const fold = (s: string) => s.toLocaleLowerCase().normalize("NFKD").replace(/\p{M}/gu, "");
export function matchesQuery(query: string, ...texts: (string | undefined)[]): boolean {
	const q = fold(query.trim());
	return !q || q.split(/\s+/).every((w) => texts.some((t) => t && fold(t).includes(w)));
}

/**
 * Something the search and the "needs attention" filter can hide: a field, a card. `text` is what it is found by
 * (its label, help, name); `attention`: it needs the owner; `count`: how many things it lists that do (the Status list),
 * for its group's tab. Hidden things stay mounted, so drafts survive a search.
 */
export function Searchable({ text, attention, count, children, className }: { text: (string | undefined)[]; attention?: boolean; count?: number; children: ReactNode; className?: string }) {
	const view = useSettingsView();
	const inMatched = useContext(MatchedContext);
	const own = matchesQuery(view.query, ...text);
	const hidden = (!inMatched && !own) || (view.attention && !attention);
	return (
		<div data-searchable="" data-attention={attention || undefined} data-attention-count={attention ? count : undefined} hidden={hidden} className={className}>
			{/* A card found by its own name shows all it holds. */}
			<MatchedContext.Provider value={inMatched || (!!view.query.trim() && own)}>{children}</MatchedContext.Provider>
		</div>
	);
}

/** A section of the page: hidden while the search or filter leaves nothing in it. */
export function Section({ id, icon, title, description, children, keywords = [], bare }: { id: string; icon: ReactNode; title: string; description?: string; children: ReactNode; keywords?: string[]; bare?: boolean }) {
	const view = useSettingsView();
	const ref = useRef<HTMLElement>(null);
	const titleMatches = !!view.query.trim() && matchesQuery(view.query, title, description, ...keywords);
	const [empty, setEmpty] = useState(false);
	const filtering = !!view.query.trim() || view.attention;
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || !filtering) return setEmpty(false);
		// Whether anything inside is shown, not counting the section's own `hidden` (it may be hidden from the last search).
		const check = () => setEmpty(![...el.querySelectorAll<HTMLElement>("[data-searchable]")].some((x) => !x.hidden && (x.parentElement?.closest("[hidden]") ?? el) === el));
		check();
		const watch = new MutationObserver(check);
		watch.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
		return () => watch.disconnect();
	}, [filtering, view.query, view.attention]);
	const hidden = filtering && empty && !(titleMatches && !view.attention);
	return (
		// `bare`: a section whose parts are cards of their own (Connections) draws no card around them (#15).
		<section id={id} ref={ref} hidden={hidden} className={cn("scroll-mt-48", !bare && "surface-card rounded-xl p-4 md:p-6")}>
			<div className="mb-4 flex items-start gap-3">
				<span className="mt-0.5 text-primary [&_svg]:h-5 [&_svg]:w-5">{icon}</span>
				<div className="min-w-0">
					<h2 className="font-semibold">{title}</h2>
					{description && <p className="text-sm text-muted-foreground">{description}</p>}
				</div>
			</div>
			<MatchedContext.Provider value={titleMatches && !view.attention}>
				<FormName value={title}>
					<div className="space-y-4">{children}</div>
				</FormName>
			</MatchedContext.Provider>
		</section>
	);
}

/** A config key or other technical name, shown only with "Technical details" on, with a copy button. */
export function Technical({ children }: { children: string }) {
	const { t } = useTranslation("settings");
	if (!useSettingsView().technical) return null;
	return (
		<span className="mt-0.5 flex min-w-0 items-center gap-1 font-mono text-[11px] text-muted-foreground">
			<span className="break-all">{children}</span>
			<button type="button" aria-label={t("form.copy")} title={t("form.copy")} className="shrink-0 rounded p-0.5 hover:bg-accent" onClick={() => void navigator.clipboard?.writeText(children)}>
				<Copy className="size-3" />
			</button>
		</span>
	);
}

/** One field: its label (with a badge that wraps under it, never clipped), the control, help and error. */
/** How wide a row's controls may grow (docs/settings.md, Rows): `short` for a number or a switch, `medium` for a name, a password or a choice, `wide` for path maps and lists. */
const WIDTH = { short: "md:max-w-xs", medium: "md:max-w-md", default: "md:max-w-2xl", wide: "" } as const;

/**
 * A labelled field. On a wide screen the label and its help share the left column and the controls take the right,
 * sized by `width`, so neither column stands empty; inside another row, and on a phone, they stack in that order
 * (label, help, controls), so the help is never a screen below its label. The control is described by the help and
 * by the error, when there is one.
 */
export function Row({ label, badge, help, error, htmlFor, technical, search = [], attention, width = "default", children }: { label: ReactNode; badge?: ReactNode; help?: ReactNode; error?: string; htmlFor?: string; technical?: string; search?: (string | undefined)[]; attention?: boolean; width?: keyof typeof WIDTH; children: ReactNode }) {
	// A row inside another row (a list's entries) puts its label above its field: two label columns leave the field no room (#14).
	const nested = useContext(InRow);
	const helpId = useId();
	const errorId = `${helpId}-error`;
	const describedBy = [help && helpId, error && errorId].filter(Boolean).join(" ") || undefined;
	return (
		<Searchable text={[typeof label === "string" ? label : undefined, typeof help === "string" ? help : undefined, technical, ...search]} attention={attention}>
			{/* `field-<setting>`: where Doctor's actions and links land. One help element, under the label at every width. */}
			<div id={technical ? `field-${technical}` : undefined} className={cn("scroll-mt-48 grid min-w-0 gap-1.5", !nested && "md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] md:grid-rows-[auto_1fr] md:gap-x-6 md:gap-y-0")}>
				<div className="min-w-0 md:col-start-1 md:row-start-1">
					<label htmlFor={htmlFor} className="text-sm font-medium">
						{label}
					</label>
					{badge && <div className="mt-1 flex flex-wrap gap-1">{badge}</div>}
					{technical && <Technical>{technical}</Technical>}
				</div>
				{help && (
					<div id={helpId} className={cn("text-xs text-muted-foreground", !nested && "md:col-start-1 md:row-start-2 md:mt-1.5 md:leading-relaxed")}>
						{help}
					</div>
				)}
				<div className={cn("min-w-0", !nested && cn("md:col-start-2 md:row-span-2 md:row-start-1", WIDTH[width]))}>
					<FieldHelp.Provider value={describedBy}>
						<InRow.Provider value={true}>{children}</InRow.Provider>
					</FieldHelp.Provider>
					{error && (
						<p id={errorId} className="mt-1 text-xs text-destructive-foreground">
							{error}
						</p>
					)}
				</div>
			</div>
		</Searchable>
	);
}

/** A collapsed part of a form or card: Advanced, Technical details. A line and a chevron, not another box (#15). */
export function Disclosure({ title, children, open }: { title: string; children: ReactNode; open?: boolean }) {
	return (
		<details className="group border-t border-line pt-3" open={open}>
			<summary className="min-h-9 select-none text-sm font-medium text-muted-foreground hover:text-foreground group-open:mb-3">{title}</summary>
			<div className="space-y-4">{children}</div>
		</details>
	);
}

/**
 * The end of every form: what is unsaved, Discard and Save, right-aligned, shown once something changed.
 * With unsaved changes it sticks to the bottom of the window while its form is on screen, so Save stays in reach;
 * only while it is stuck over the form does it cast a shadow, so in its own place it covers no field. Settings keeps
 * a focused field clear of it (`data-save-bar`, SettingsScreen).
 */
export function SaveBar({ dirty, busy, onSave, onDiscard, error, label }: { dirty: boolean; busy: boolean; onSave: () => void; onDiscard: () => void; error?: string; label?: string }) {
	const { t } = useTranslation(["settings", "common"]);
	const name = useContext(FormNameContext);
	const save = label ?? t("common:actions.save");
	const bar = useRef<HTMLDivElement>(null);
	const [stuck, setStuck] = useState(false);
	// Stuck to the bottom it sits one pixel below the scroller's edge (`-bottom-px`), so it is not wholly in view.
	useEffect(() => {
		const el = bar.current;
		if (!el || !dirty) return setStuck(false);
		const watch = new IntersectionObserver(([e]) => setStuck(!!e && e.intersectionRatio > 0 && e.intersectionRatio < 1 && e.boundingClientRect.bottom > (e.rootBounds?.bottom ?? innerHeight) - 2), { root: el.closest<HTMLElement>(".overflow-y-auto"), threshold: [0, 1] });
		watch.observe(el);
		return () => watch.disconnect();
	}, [dirty]);
	// Nothing to save, nothing shown: an idle bar under every form is noise (#15).
	if (!dirty && !error) return null;
	return (
		<div ref={bar} data-save-bar={dirty || undefined} className={cn("space-y-1", dirty && "sticky -bottom-px z-10 bg-card pb-2", stuck && "shadow-[0_-10px_14px_-12px_rgb(0_0_0/0.45)]")}>
			<div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
				{dirty && <span className="mr-auto text-xs text-warning">{t("form.unsaved")}</span>}
				<Button type="button" variant="ghost" disabled={!dirty || busy} onClick={onDiscard} aria-label={name ? t("form.discardNamed", { name }) : undefined}>
					<Undo2 /> {t("form.discard")}
				</Button>
				<Button type="submit" disabled={!dirty || busy} onClick={(e) => (e.preventDefault(), onSave())} aria-label={name ? t("form.saveNamed", { action: save, name }) : undefined}>
					{busy && <Spinner />}
					{save}
				</Button>
			</div>
			{error && <p className="text-right text-xs text-destructive-foreground">{error}</p>}
		</div>
	);
}

// ---------------------------------------------------------------- a section's settings from config.yaml

/**
 * The draft of some settings of config.yaml, saved together with config.set (each path validated and recorded by
 * the server). `errors` is per path; `prepare` turns a path's draft into what is saved; `checks` say what is wrong
 * with a path's draft before anything is sent (a time, a time zone): once a save was refused for one, they follow the
 * typing. Paths are saved in the order given, which a form may rely on (Settings → Proxy does).
 */
export function useConfigDraft(config: Record<string, unknown>, paths: string[], prepare: Record<string, (v: unknown) => unknown> = {}, checks: Record<string, (v: unknown) => string | undefined> = {}) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const saved = Object.fromEntries(paths.map((p) => [p, getPath(config, p)]));
	const [draft, setDraft] = useState<Record<string, unknown>>(saved);
	const [busy, setBusy] = useState(false);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [checked, setChecked] = useState(false);
	const key = JSON.stringify(saved);
	// When what is saved moves under the form (another form saved, a sign-in chose its proxy), a path the owner is
	// changing keeps their change (`carry`); a path this form has just sent, and they have not touched since, follows the save.
	const followed = useRef<{ saved: Record<string, unknown>; sent: Record<string, unknown> }>({ saved, sent: {} });
	useEffect(() => {
		const now: Record<string, unknown> = JSON.parse(key);
		const { saved: was, sent } = followed.current;
		followed.current = { saved: now, sent: {} };
		setDraft((d) => Object.fromEntries(paths.map((p) => [p, p in sent && same(d[p], sent[p]) ? now[p] : carry(was[p], now[p], d[p])])));
	}, [key]);
	const changed = paths.filter((p) => !same(draft[p], saved[p]));
	const wrong = Object.fromEntries(changed.flatMap((p) => (checks[p] && draft[p] !== undefined && draft[p] !== "" ? [[p, checks[p](draft[p])]] : [])).filter(([, m]) => m)) as Record<string, string>;
	return {
		get: (p: string) => draft[p],
		set: (p: string, v: unknown) => setDraft((d) => ({ ...d, [p]: v })),
		dirty: changed.length > 0,
		busy,
		errors: checked ? { ...errors, ...wrong } : errors,
		discard: () => (setDraft(JSON.parse(key)), setErrors({}), setChecked(false)),
		async save() {
			if (Object.keys(wrong).length) return setChecked(true);
			// A number field holding text it could not read already says why under it: nothing is sent, the field gets the focus.
			if (changed.some((p) => typeof draft[p] === "string" && typeof saved[p] === "number")) return document.querySelector<HTMLElement>('form [aria-invalid="true"]')?.focus();
			setChecked(false);
			setBusy(true);
			const failed: Record<string, string> = {};
			const sent: Record<string, unknown> = {};
			followed.current.sent = sent;
			for (const p of changed) {
				try {
					const v = prepare[p] ? prepare[p](draft[p]) : draft[p];
					await runOp("config.set", { path: p, value: v === undefined || v === "" ? null : v });
					sent[p] = draft[p];
				} catch (e) {
					failed[p] = message(e);
				}
			}
			setErrors(failed);
			setBusy(false);
			if (!Object.keys(failed).length) toast({ title: t("field.saved") });
			await qc.invalidateQueries({ queryKey: ["config"] });
			qc.invalidateQueries({ queryKey: ["status"] });
		},
	};
}
export type ConfigDraft = ReturnType<typeof useConfigDraft>;

export function getPath(obj: unknown, path: string): unknown {
	return path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
}

// ---------------------------------------------------------------- secrets

/**
 * A secret as a field of its form. `value`: undefined, unchanged; a string, the new value; null, remove it on save.
 * A stored one shows masked with "Saved" and Replace; Remove is under its menu. `visible`: shown while it is typed
 * (a username, where a typing mistake costs more than a glance does); a stored one is masked all the same.
 */
export function SecretInput({ id, set, value, onChange, required, visible }: { id: string; set: boolean; value: string | null | undefined; onChange: (v: string | null | undefined) => void; required?: boolean; visible?: boolean }) {
	const { t } = useTranslation("settings");
	if (value === null)
		return (
			<div className="flex min-h-10 items-center gap-2 rounded-md border border-dashed border-input px-3 text-sm text-muted-foreground">
				<span className="flex-1">{t("form.secretRemoved")}</span>
				<Button type="button" variant="ghost" size="sm" onClick={() => onChange(undefined)}>
					{t("form.undo")}
				</Button>
			</div>
		);
	if (set && value === undefined)
		return (
			<div className="flex min-h-10 flex-wrap items-center gap-2 rounded-md border border-input bg-background px-3 text-sm">
				<span className="tracking-widest text-muted-foreground">••••••••</span>
				<Badge tone="success">{t("form.secretSaved")}</Badge>
				<span className="ml-auto flex min-w-0 flex-wrap gap-1">
					<Button type="button" variant="ghost" size="sm" onClick={() => onChange("")}>
						{t("form.replace")}
					</Button>
					<Button type="button" variant="ghost" size="sm" className="text-destructive-foreground" onClick={() => onChange(null)}>
						<Trash2 /> {t("form.remove")}
					</Button>
				</span>
			</div>
		);
	return (
		<div className="flex gap-2">
			<Input id={id} type={visible ? "text" : "password"} autoComplete={visible ? "off" : "new-password"} autoCapitalize="none" spellCheck={false} value={value ?? ""} onChange={(e) => onChange(e.target.value || (set ? "" : undefined))} placeholder={set ? t("form.secretNew") : required ? t("form.secretNeeded") : undefined} />
			{set && (
				<Button type="button" variant="ghost" className="shrink-0" onClick={() => onChange(undefined)}>
					{t("form.cancel")}
				</Button>
			)}
		</div>
	);
}

/** The badge beside a secret's label: only a needed one that is missing is marked; a field without it is optional. */
export function SecretBadge({ set, required }: { set: boolean; required?: boolean }) {
	const { t } = useTranslation("settings");
	if (set || !required) return null;
	return <Badge tone="warning">{t("form.needed")}</Badge>;
}

// ---------------------------------------------------------------- editors

export type ListItem = { id: string; label: string; note?: string; warn?: boolean };

/** A check box in the theme's colour, 20 px; put it inside a label of at least 44 px so the whole row toggles it. */
export function Checkbox({ className, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
	return <input type="checkbox" className={cn("size-5 shrink-0 cursor-pointer rounded accent-primary disabled:cursor-not-allowed", className)} {...props} />;
}

/** The small buttons in lists (up, down, remove): 36 px, 44 px on a touch screen. */
export const LIST_BUTTON = "size-9 shrink-0 pointer-coarse:size-11";

/**
 * An ordered choice among named items (subtitle sites, languages, players): the chosen ones in order, with up and
 * down; the others below. A row's check box (the whole row) adds or removes it. Items the value names but `items`
 * lacks are kept and marked.
 */
export function OrderedPicker({ items, value, onChange, unknownNote, id }: { items: ListItem[]; value: string[]; onChange: (v: string[]) => void; unknownNote?: string; id?: string }) {
	const { t } = useTranslation("settings");
	const byId = new Map(items.map((i) => [i.id, i]));
	const chosen = value.map((v) => byId.get(v) ?? { id: v, label: v, note: unknownNote, warn: true });
	const rest = items.filter((i) => !value.includes(i.id));
	const move = (i: number, by: number) => {
		const c = [...value];
		[c[i], c[i + by]] = [c[i + by]!, c[i]!];
		onChange(c);
	};
	const text = (item: ListItem, muted?: boolean) => (
		<span className="min-w-0 flex-1 py-2 text-sm">
			{item.label}
			{item.note && <span className={cn("block text-xs", item.warn ? "text-warning" : !muted && "text-muted-foreground")}>{item.note}</span>}
		</span>
	);
	return (
		<ul id={id} className="divide-y divide-border rounded-md border border-border">
			{chosen.map((item, i) => (
				<li key={item.id} className="flex items-center gap-1 pr-1">
					<label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 pl-3">
						<Checkbox checked onChange={() => onChange(value.filter((v) => v !== item.id))} />
						<span className="w-5 text-right text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
						{text(item)}
					</label>
					<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("form.moveUp", { name: item.label })} disabled={i === 0} onClick={() => move(i, -1)}>
						<ArrowUp />
					</Button>
					<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("form.moveDown", { name: item.label })} disabled={i === chosen.length - 1} onClick={() => move(i, 1)}>
						<ArrowDown />
					</Button>
				</li>
			))}
			{rest.map((item) => (
				<li key={item.id}>
					<label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 text-muted-foreground">
						<Checkbox checked={false} onChange={() => onChange([...value, item.id])} />
						<span className="w-5" />
						{text(item, true)}
					</label>
				</li>
			))}
			{!chosen.length && !rest.length && <li className="px-3 py-2 text-sm text-muted-foreground">{t("form.nothingToChoose")}</li>}
		</ul>
	);
}

export type PathMap = { theirs: string; ours: string }[];

/** How a service names the same folders (`path_maps`), as rows: its path, and the folder as Reelix sees it. */
export function PathMapEditor({ service, value, onChange, example }: { service: string; value: PathMap; onChange: (v: PathMap) => void; example: { theirs: string; ours: string } }) {
	const { t } = useTranslation("settings");
	const [picking, setPicking] = useState<number>();
	const rows = value.length ? value : [];
	const edit = (i: number, k: "theirs" | "ours", v: string) => onChange(rows.map((r, n) => (n === i ? { ...r, [k]: v } : r)));
	return (
		<div className="space-y-2">
			<div className="hidden grid-cols-[1fr_1fr_auto] gap-2 text-xs font-medium text-muted-foreground sm:grid">
				<span>{t("pathMap.theirs", { service })}</span>
				<span>{t("pathMap.ours")}</span>
				<span className="w-9" />
			</div>
			{rows.map((r, i) => (
				<div key={i} className="space-y-1">
					<div className="grid items-center gap-2 rounded-md border border-border p-2 sm:grid-cols-[1fr_1fr_auto] sm:border-0 sm:p-0">
						{/* On a phone, Remove sits on the row's first line, beside its label, not on a line of its own (#14). */}
						<div className="flex items-center justify-between gap-2 sm:hidden">
							<span className="text-xs text-muted-foreground">{t("pathMap.theirs", { service })}</span>
							<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("pathMap.remove")} onClick={() => onChange(rows.filter((_, n) => n !== i))}>
								<Trash2 />
							</Button>
						</div>
						<Input value={r.theirs} placeholder={example.theirs} aria-label={t("pathMap.theirs", { service })} onChange={(e) => edit(i, "theirs", e.target.value)} />
						<span className="text-xs text-muted-foreground sm:hidden">{t("pathMap.ours")}</span>
						<div className="flex gap-1">
							<Input value={r.ours} placeholder={example.ours} aria-label={t("pathMap.ours")} onChange={(e) => edit(i, "ours", e.target.value)} />
							<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("folderPicker.browse")} onClick={() => setPicking(i)}>
								<FolderOpen />
							</Button>
						</div>
						<Button type="button" variant="ghost" size="icon" className="hidden justify-self-end sm:inline-flex" aria-label={t("pathMap.remove")} onClick={() => onChange(rows.filter((_, n) => n !== i))}>
							<Trash2 />
						</Button>
						{/* Under the column it is about: the folder as Reelix sees it. */}
						<FolderCheck path={r.ours} className="sm:col-start-2" />
					</div>
				</div>
			))}
			{!rows.length && <p className="text-xs text-muted-foreground">{t("pathMap.none", { service, theirs: example.theirs, ours: example.ours })}</p>}
			<Button type="button" variant="outline" size="sm" onClick={() => onChange([...rows, { theirs: "", ours: "" }])}>
				<Plus /> {t("pathMap.add")}
			</Button>
			<FolderPicker open={picking !== undefined} onOpenChange={(o) => !o && setPicking(undefined)} start={picking !== undefined ? rows[picking]?.ours : undefined} level="downloads" rootAllowed onChoose={(p) => picking !== undefined && edit(picking, "ours", p)} />
		</div>
	);
}

type Listing = { path: string; folders: { name: string; path: string }[] };

/** Whether a folder Reelix should see exists, and if not, one that differs only in letter case. */
export function FolderCheck({ path, className }: { path: string; className?: string }) {
	const { t } = useTranslation("settings");
	const [state, setState] = useState<{ kind: "ok" | "missing" | "case" | "outside"; hint?: string }>();
	useEffect(() => {
		const p = path.trim().replace(/\/+$/, "");
		if (!p.startsWith("/")) return setState(undefined);
		let live = true;
		const timer = setTimeout(async () => {
			const parent = p.split("/").slice(0, -1).join("/") || "/";
			const name = p.split("/").pop() ?? "";
			try {
				const here = await op<Listing>("media.folders", { path: p }).catch(() => undefined);
				if (here) return live && setState({ kind: "ok" });
				const up = await op<Listing>("media.folders", { path: parent });
				const near = up.folders.find((f) => f.name.toLowerCase() === name.toLowerCase());
				if (live) setState(near ? { kind: "case", hint: near.path } : { kind: "missing" });
			} catch {
				if (live) setState({ kind: "outside" });
			}
		}, 400);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [path]);
	if (!state || state.kind === "ok") return null;
	return <p className={cn("text-xs text-warning", className)}>{t(`pathMap.check.${state.kind}`, { path: state.hint })}</p>;
}

/** A daily cap in dollars for a sentence: "$5", or "no limit" for 0 (#23). */
export const usdCap = (cap: number | undefined) => (cap ? i18n.t("settings:limits.usd", { n: cap }) : i18n.t("settings:limits.noCap"));
