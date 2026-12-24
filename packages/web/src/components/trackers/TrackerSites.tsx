import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, Globe, Info, MoreHorizontal, Pencil, Plus, Trash2, Undo2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { endpoints, op, runOp } from "../../lib/api";
import { onPluginScreenChanged } from "../../lib/events";
import { firstVisit, leftSavedOrigin, LOGIN, savedOrigin, savedSites, siteAddress, siteDrop, siteSave, type LoginDraft, type LoginName, type SiteEntry, type SiteRow } from "../../lib/tracker-site";
import type { PluginSettings } from "../../lib/types";
import { cn } from "../../lib/utils";
import type { OwnSetup } from "../../screens/PluginScreen";
import { BrowserHandoffCard } from "../browser/BrowserHandoffCard";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { NumberField } from "../ui/number-field";
import { Select } from "../ui/select";
import { Sheet } from "../ui/sheet";
import { Switch } from "../ui/switch";
import { Disclosure, SecretBadge, SecretInput } from "../settings/form";
import { usePluginSettings, withDefaults } from "../settings/Plugins";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const hostOf = (origin: string) => new URL(origin).host;

/** The form that is open: for a new site (`n` null) or the entry at `n`; `part`: where it opens; `key`: one per opening. */
type Open = { n: number | null; part?: string; key: number };
/** The site added last, while its first visit is followed in the banner; kept while the owner is away in the Inbox. */
let added: string | undefined;

/**
 * Tracker accounts, as far as Reelix draws it itself (docs/plugin-pages.md §2.7): Add site, Edit and Remove in the
 * header, the form with a site's address and login in a side sheet, and the banner that follows a new site's first
 * visit. The plugin's frame never sees a login: these run as the owner, and the frame is only told to read again.
 */
export const TrackerSites: OwnSetup = ({ path, asked, changed, children }) => {
	const { t } = useTranslation("trackers");
	const navigate = useNavigate();
	const qc = useQueryClient();
	const settings = usePluginSettings("sites");
	const status = useQuery({ queryKey: ["sites", "status"], queryFn: () => op<{ sites: SiteRow[] }>("sites.status"), retry: false });
	const refetch = status.refetch;
	// The plugin says its sites changed (a visit, a site added in chat): the rows and the list behind the form read again.
	useEffect(
		() =>
			onPluginScreenChanged("sites", () => {
				void refetch();
				void qc.invalidateQueries({ queryKey: ["plugin-settings", "sites"] });
			}),
		[refetch, qc],
	);
	const rows = status.data?.sites;
	const here = path ? rows?.find((r) => r.id === path) : undefined;
	const [form, setForm] = useState<Open>();
	const [removing, setRemoving] = useState<SiteRow>();
	const [browserLogin, setBrowserLogin] = useState<{ site: string; handoffId: string; signal: number }>();
	const [fresh, setFresh] = useState(added);
	const follow = (origin?: string) => setFresh((added = origin));
	const opened = useRef(0);

	const startBrowserLogin = async (row: SiteRow) => {
		try {
			const res = await runOp<{ handoffId: string; verifiedSupported: boolean }>("sites.browser_login", { site: row.id });
			const handoffId = res.output.handoffId;
			setBrowserLogin((cur) => ({ site: row.site, handoffId, signal: (cur?.signal ?? 0) + 1 }));
			if (!res.output.verifiedSupported) {
				toast({ title: t("browserLogin.unsupported") });
			}
		} catch (e) {
			toast({ title: t("browserLogin.failed"), description: message(e), variant: "destructive" });
		}
	};
	/**
	 * Open the form for a new site, or for the site of a row. It opens on the list as it is saved now, so that Save
	 * carries the current revision, and finds the row's entry there by its address: the list may have changed (a site
	 * added or removed in chat) since the rows were read.
	 */
	const open = async (row?: SiteRow, part?: string) => {
		const now = (await settings.refetch()).data;
		if (!now) return;
		const list = savedSites(now.values);
		const n = !row ? null : savedOrigin(list[row.n]) === row.url ? row.n : list.findIndex((e) => savedOrigin(e) === row.url);
		// The site went meanwhile: the page reads again and shows that.
		if (n === -1) return void refetch();
		setForm({ n, part, key: ++opened.current });
	};

	// The frame asked for the set-up (its empty state, Edit login on a card): the form for that site, or for a new one.
	const answered = useRef(0);
	useEffect(() => {
		if (!asked || asked.at === answered.current || !rows) return;
		answered.current = asked.at;
		const row = asked.entry ? rows.find((r) => r.id === asked.entry) : undefined;
		if (asked.part === "browser_login" && row) void startBrowserLogin(row);
		else if (!asked.entry || row) void open(row, asked.part);
	}, [asked, rows]);

	/** Everything that shows the sites reads again: the settings, the plugin's state, the navigation's count and the frame. */
	const reread = async () => {
		await Promise.all([qc.invalidateQueries({ queryKey: ["plugin-settings", "sites"] }), qc.invalidateQueries({ queryKey: ["plugins"] })]);
		void qc.invalidateQueries({ queryKey: ["status"] });
		const now = await refetch();
		changed();
		return now.data?.sites ?? [];
	};

	const visit = async (row: SiteRow) => {
		try {
			await runOp("sites.visit", { site: row.id });
		} catch (e) {
			toast({ title: t("first.notStarted"), description: message(e), variant: "destructive" });
		}
		await refetch();
		changed();
	};

	const fresher = fresh && here?.url === fresh ? here : undefined;
	const data = settings.data;
	// A row that repeats another one's address: only the row and its login go, by saving the list without it.
	const extra = removing?.problem?.code === "duplicate";
	const remove = async (row: SiteRow) => {
		if (row.problem?.code !== "duplicate") return void (await runOp("sites.remove", { site: row.id }));
		const now = (await settings.refetch()).data;
		if (!now) throw new Error(t("remove.notRead"));
		const change = siteDrop(savedSites(now.values), row.n);
		const r = await endpoints.configurePlugin("sites", { revision: now.revision, settings: { ...now.values, sites: change.sites }, origins: { sites: change.origins } });
		if (r.result !== "applied") throw new Error([r.next, ...(r.errors ?? []).map((e) => e.message)].join(" "));
	};
	const around = {
		before: !data || !rows ? undefined : !path ? (
			<Button variant={rows.length ? "outline" : "default"} onClick={() => void open()}>
				<Plus /> {t("addSite")}
			</Button>
		) : here ? (
			<Button variant="outline" onClick={() => void open(here)}>
				<Pencil /> {t("edit")}
			</Button>
		) : undefined,
		after: here && (
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button variant="ghost" size="icon" aria-label={t("more", { site: here.site })} title={t("more", { site: here.site })}>
						<MoreHorizontal />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuItem onSelect={() => void startBrowserLogin(here)}>
						<Globe /> {t("browserLogin.action")}
					</DropdownMenuItem>
					<DropdownMenuItem className="text-destructive-foreground" onSelect={() => setRemoving(here)}>
						<Trash2 /> {t("removeSite")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		),
		above: (fresher || browserLogin) && (
			<div className="space-y-3">
				{fresher && <FirstVisitBanner row={fresher} onVisit={() => visit(fresher)} onEdit={(part) => void open(fresher, part)} onDismiss={() => follow(undefined)} />}
				{browserLogin && (
					<BrowserHandoffCard
						handoffId={browserLogin.handoffId}
						fallbackTitle={browserLogin.site}
						autoOpenBuiltin
						openSignal={browserLogin.signal}
						onStateChange={(state) => {
							if (state === "completed") void reread();
						}}
					/>
				)}
			</div>
		),
	};

	return (
		<>
			{children(around)}
			{form && data && rows && (
				<SiteForm
					key={form.key}
					data={data}
					rows={rows}
					n={form.n}
					part={form.part}
					onClose={() => setForm(undefined)}
					onOpenSite={(row) => {
						setForm(undefined);
						navigate(`/plugins/sites/${row.id}`, { state: { title: row.site } });
					}}
					onRemove={(row) => setRemoving(row)}
					onReload={async (origin) => {
						const row = origin === undefined ? undefined : (await refetch()).data?.sites.find((r) => r.url === origin);
						// The site went meanwhile (removed in chat): nothing is left to edit.
						if (origin !== undefined && !row) setForm(undefined);
						else await open(row, form.part);
					}}
					onSaved={async (origin) => {
						const row = (await reread()).find((r) => r.url === origin);
						toast({ title: t("form.saved", { site: hostOf(origin) }) });
						setForm(undefined);
						if (form.n !== null || !row) return;
						follow(origin);
						navigate(`/plugins/sites/${row.id}`, { state: { title: row.site } });
					}}
				/>
			)}
			<ConfirmDialog
				open={!!removing}
				onOpenChange={(o) => !o && setRemoving(undefined)}
				title={t("remove.title", { site: removing?.site })}
				description={t(extra ? "remove.extra" : "remove.intro", { site: removing?.site })}
				confirmLabel={t("remove.confirm")}
				destructive
				onConfirm={async () => {
					const row = removing!;
					await remove(row);
					if (fresh === row.url) follow(undefined);
					setRemoving(undefined);
					setForm(undefined);
					await reread();
					toast({ title: t("remove.done", { site: row.site }) });
					navigate("/plugins/sites");
				}}
			>
				{!extra && (
					<>
						<ul className="list-disc space-y-1 rounded-md bg-well py-3 pl-8 pr-3 text-sm">
							<li>{t("remove.login")}</li>
							<li>{t("remove.figures")}</li>
							<li>{t("remove.profile")}</li>
						</ul>
						<p className="text-sm text-muted-foreground">{t("remove.kept", { site: removing?.site })}</p>
					</>
				)}
			</ConfirmDialog>
		</>
	);
};

/** A field of the sheet: its label, what it is, the control, and what is wrong with it; the control names the last two. */
function Field({ id, label, badge, help, error, children }: { id: string; label: string; badge?: ReactNode; help?: ReactNode; error?: ReactNode; children: ReactNode }) {
	return (
		<div className="space-y-1.5">
			<div className="flex flex-wrap items-center gap-2">
				<label htmlFor={id} className="text-sm font-medium">
					{label}
				</label>
				{badge}
			</div>
			{help && (
				<p id={`${id}-help`} className="text-xs text-muted-foreground">
					{help}
				</p>
			)}
			{children}
			{error && (
				<div id={`${id}-error`} role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive-foreground">
					{error}
				</div>
			)}
		</div>
	);
}

const SWITCHES = ["visit", "checkin", "search"] as const;

/**
 * One site's form (docs/plugin-pages.md §2.7): one Save sends the site, its login and where each entry was before.
 * Labels and help of the fields are the plugin's own strings, as its generated form showed them.
 */
function SiteForm({ data, rows, n, part, onClose, onSaved, onReload, onRemove, onOpenSite }: { data: PluginSettings; rows: SiteRow[]; n: number | null; part?: string; onClose: () => void; onSaved: (origin: string) => Promise<void>; onReload: (origin: string | undefined) => Promise<void>; onRemove: (row: SiteRow) => void; onOpenSite: (row: SiteRow) => void }) {
	const { t } = useTranslation(["trackers", "settings", "common"]);
	const saved = savedSites(data.values);
	const before = n === null ? undefined : saved[n];
	const row = n === null ? undefined : rows.find((r) => r.n === n);
	const site = row?.site ?? before?.url ?? "";
	// A new entry starts with its address first, as `sites.add` writes one, and the schema's defaults after it.
	const blank = () => before ?? (withDefaults(data.schema?.properties?.sites?.items, { url: "" }) as SiteEntry);
	const [entry, setEntry] = useState<SiteEntry>(blank);
	const [address, setAddress] = useState(before?.url ?? "");
	const [login, setLogin] = useState<LoginDraft>({});
	const [wrong, setWrong] = useState<{ address?: "invalid" | "extra" | "duplicate"; fields: Record<string, string>; form?: string }>({ fields: {} });
	const [busy, setBusy] = useState(false);
	const [leaving, setLeaving] = useState(false);
	const addressField = useRef<HTMLInputElement>(null);
	const label = (key: string) => data.strings[`settings.sites.${key}`] ?? key;
	const help = (key: string) => data.strings[`settings.sites.${key}_help`];

	// Opened to fix the login: the sheet starts there, at the username or at its Replace. Done as the part appears,
	// before the sheet looks for something to focus, so that focus is not taken back to the top.
	const loginPart = useCallback((el: HTMLFieldSetElement | null) => {
		if (!el || part !== "login") return;
		el.scrollIntoView({ block: "center" });
		el.querySelector<HTMLElement>("input, button")?.focus({ preventScroll: true });
	}, []);

	const moved = leftSavedOrigin(before, address);
	const stored = (name: LoginName) => !moved && !!data.secrets.find((s) => s.per === "sites" && s.entry === n && s.name === name)?.set;
	const typed = LOGIN.some((name) => login[name] === null || (typeof login[name] === "string" && login[name] !== ""));
	const dirty = address.trim() !== (before?.url ?? "") || JSON.stringify({ ...entry, url: undefined }) !== JSON.stringify({ ...blank(), url: undefined }) || typed;
	const twin = (origin: string) => saved.findIndex((e, i) => i !== n && savedOrigin(e) === origin);
	// More options starts open when one of them is set; what the owner then does with it is theirs.
	const [detailsSet] = useState(() => entry.engine !== "auto" || entry.inactive_days !== 0 || stored("totp"));
	const detailsOpen = detailsSet || !!wrong.fields.engine || !!wrong.fields.inactive_days;

	const save = async () => {
		const read = siteAddress(address);
		const problem = "problem" in read ? read.problem : twin(read.origin) >= 0 ? "duplicate" : undefined;
		if ("problem" in read || problem) {
			setWrong({ address: problem, fields: {} });
			addressField.current?.focus();
			return;
		}
		setBusy(true);
		try {
			const change = siteSave(saved, n, { ...entry, url: read.origin }, login);
			const r = await endpoints.configurePlugin("sites", { revision: data.revision, settings: { ...data.values, sites: change.sites }, ...(Object.keys(change.secrets).length && { secrets: change.secrets }), origins: { sites: change.origins } });
			if (r.result === "applied") return await onSaved(read.origin);
			// What the server refused: under its field when it names one of this site's, else above the buttons.
			const mine = `/sites/${n ?? saved.length}/`;
			const fields = Object.fromEntries((r.errors ?? []).filter((e) => e.path.startsWith(mine)).map((e) => [e.path.slice(mine.length), e.message]));
			const rest = (r.errors ?? []).filter((e) => !e.path.startsWith(mine)).map((e) => e.message);
			setWrong({ fields, form: Object.keys(fields).length ? rest.join(" ") || undefined : [r.next, ...rest].join(" ") });
		} catch (e) {
			setWrong({ fields: {}, form: message(e) });
		} finally {
			setBusy(false);
		}
	};
	const discard = () => {
		if (n === null) return onClose();
		setEntry(blank());
		setAddress(before?.url ?? "");
		setLogin({});
		setWrong({ fields: {} });
	};
	const twinRow = wrong.address === "duplicate" ? rows.find((r) => { const read = siteAddress(address); return "origin" in read && r.url === read.origin; }) : undefined;

	const secret = (name: LoginName, more?: { help?: string; visible?: boolean; needed?: boolean }) => {
		const id = `site-${name}`;
		const set = stored(name);
		return (
			<Field key={name} id={id} label={data.strings[`secrets.${name}`] ?? name} help={more?.help} badge={<SecretBadge set={set || !!login[name]} required={more?.needed} />}>
				<SecretInput id={id} set={set} value={login[name]} visible={more?.visible} onChange={(v) => setLogin((old) => ({ ...old, [name]: v }))} />
			</Field>
		);
	};

	return (
		<>
			<Sheet
				open
				onOpenChange={(o) => !o && !busy && (dirty ? setLeaving(true) : onClose())}
				className="max-w-xl"
				title={n === null ? t("form.addTitle") : t("form.editTitle", { site })}
				description={n === null ? t("form.addDescription") : t("form.editDescription")}
				footer={
					<div className="flex w-full flex-wrap items-center justify-end gap-2">
						{dirty && <span className="mr-auto text-xs text-warning">{t("settings:form.unsaved")}</span>}
						<Button type="button" variant="ghost" disabled={!dirty || busy} onClick={discard}>
							<Undo2 /> {t("settings:form.discard")}
						</Button>
						<Button type="submit" form="site-form" disabled={!dirty || busy}>
							{busy && <Spinner />}
							{t("common:actions.save")}
						</Button>
					</div>
				}
			>
				<form
					id="site-form"
					className="space-y-6"
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						void save();
					}}
				>
					<Field
						id="site-address"
						label={label("url")}
						help={help("url")}
						error={
							wrong.address && (
								<>
									<span>{t(`form.address.${wrong.address}`, { site: twinRow?.site ?? address.trim() })}</span>
									{twinRow && (
										<Button type="button" variant="outline" size="sm" onClick={() => onOpenSite(twinRow)}>
											{t("form.address.open", { site: twinRow.site })}
										</Button>
									)}
								</>
							)
						}
					>
						<Input
							ref={addressField}
							id="site-address"
							type="url"
							inputMode="url"
							autoCapitalize="none"
							autoComplete="off"
							spellCheck={false}
							autoFocus={part !== "login"}
							placeholder="https://hdsky.me"
							value={address}
							aria-invalid={!!wrong.address}
							aria-describedby={`site-address-help${wrong.address ? " site-address-error" : ""}`}
							onChange={(e) => {
								// A login typed for the saved site is not kept for another one, nor the other way round.
								if (leftSavedOrigin(before, e.target.value) !== moved) setLogin({});
								setAddress(e.target.value);
								setWrong((old) => ({ ...old, address: undefined }));
							}}
						/>
					</Field>

					<fieldset ref={loginPart} className="space-y-4">
						<legend className="text-sm font-semibold">{t("form.login")}</legend>
						{moved && (
							<p role="status" className="rounded-md bg-warning/10 px-3 py-2 text-sm text-warning">
								{t("form.moved", { site })}
							</p>
						)}
						{n === null && <p className="text-xs text-muted-foreground">{t("form.loginLater")}</p>}
						{secret("username", { visible: true, needed: n !== null })}
						{secret("password", { needed: n !== null })}
					</fieldset>

					<fieldset className="space-y-1">
						<legend className="text-sm font-semibold">{t("form.may")}</legend>
						<div className="pb-2 text-xs text-muted-foreground">
							<p>{t("form.rules")}</p>
							{n === null && <p>{t("form.startOff")}</p>}
						</div>
						{SWITCHES.map((key) => (
							<div key={key} className="flex items-start gap-4 border-t border-line py-3">
								<div className="min-w-0 flex-1">
									<label htmlFor={`site-${key}`} className="text-sm font-medium">
										{label(key)}
									</label>
									<p id={`site-${key}-help`} className="text-xs text-muted-foreground">
										{help(key)}
									</p>
								</div>
								<Switch id={`site-${key}`} aria-describedby={`site-${key}-help`} checked={entry[key]} onCheckedChange={(v) => setEntry((old) => ({ ...old, [key]: v }))} />
							</div>
						))}
					</fieldset>

					<Disclosure title={t("form.more")} open={detailsOpen}>
						{secret("totp", { help: t("form.totpHelp") })}
						<Field id="site-engine" label={label("engine")} help={
								<>
									{help("engine")}
									{entry.engine === "auto" && row?.engine && <span className="block">{t("form.found", { engine: data.strings[`settings.sites.engine_${row.engine}`] ?? row.engine })}</span>}
								</>
							}
							error={wrong.fields.engine}
						>
							<Select id="site-engine" value={entry.engine} onValueChange={(v) => setEntry((old) => ({ ...old, engine: v }))} options={["auto", "nexusphp", "mteam", "other"].map((v) => ({ value: v, label: label(`engine_${v}`) }))} />
						</Field>
						<Field id="site-inactive" label={label("inactive_days")} help={help("inactive_days")} error={wrong.fields.inactive_days}>
							<NumberField id="site-inactive" integer min={0} max={3650} value={entry.inactive_days} onChange={(v) => setEntry((old) => ({ ...old, inactive_days: (v ?? 0) as number }))} />
						</Field>
					</Disclosure>

					{row && (
						<div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
							<div className="min-w-0 flex-1">
								<p className="text-sm font-medium">{t("form.removeTitle")}</p>
								<p className="text-xs text-muted-foreground">{t("form.removeHelp")}</p>
							</div>
							<Button type="button" variant="ghost" size="sm" className="text-destructive-foreground" disabled={busy} onClick={() => onRemove(row)}>
								<Trash2 /> {t("removeSite")}
							</Button>
						</div>
					)}

					{wrong.form && (
						<div role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-destructive/15 px-3 py-2 text-sm text-destructive-foreground">
							<span className="min-w-0 flex-1">{wrong.form}</span>
							<Button type="button" variant="outline" size="sm" onClick={() => void onReload(savedOrigin(before))}>
								{t("form.reload")}
							</Button>
						</div>
					)}
				</form>
			</Sheet>
			<ConfirmDialog open={leaving} onOpenChange={setLeaving} title={t("leave.title")} description={n === null ? t("leave.add") : t("leave.edit", { site })} confirmLabel={t("leave.confirm")} destructive onConfirm={onClose} />
		</>
	);
}

const TONE = { info: "bg-info/10", warning: "bg-warning/10", success: "bg-success/10", danger: "bg-destructive/15" } as const;

/** Above a new site's page until dismissed: what to do next, and how its first visit is going (docs/plugin-pages.md §2.7). */
function FirstVisitBanner({ row, onVisit, onEdit, onDismiss }: { row: SiteRow; onVisit: () => Promise<void>; onEdit: (part?: string) => void; onDismiss: () => void }) {
	const { t } = useTranslation(["trackers", "common"]);
	const navigate = useNavigate();
	const [asking, setAsking] = useState(false);
	const phase = asking ? "visiting" : firstVisit(row);
	const visit = async () => {
		setAsking(true);
		await onVisit();
		setAsking(false);
	};
	const allOff = !row.visit && !row.checkin && !row.search;
	const tone = phase === "question" || phase === "no_login" ? "warning" : phase === "refused" ? "danger" : phase === "done" ? "success" : "info";
	const urgent = phase === "question" || phase === "refused";
	return (
		<div role={urgent ? "alert" : "status"} className={cn("mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg px-4 py-3 text-sm", TONE[tone])}>
			<span className="shrink-0" aria-hidden>
				{phase === "visiting" ? <Spinner /> : phase === "done" ? <CircleCheck className="size-4 text-success" /> : urgent || phase === "no_login" ? <CircleAlert className={cn("size-4", phase === "refused" ? "text-destructive-foreground" : "text-warning")} /> : <Info className="size-4 text-info" />}
			</span>
			<div className="min-w-0 flex-[1_1_16rem]">
				<p className="font-medium">{t(`first.${phase}.title`, { site: row.site })}</p>
				{(phase !== "done" || allOff) && <p className="text-muted-foreground">{phase === "refused" ? row.problem?.text : phase === "done" ? t("first.done.off") : t(`first.${phase}.body`)}</p>}
			</div>
			<div className="flex flex-wrap gap-2">
				{phase === "ready" && (
					<Button size="sm" onClick={() => void visit()}>
						{t("first.visit")}
					</Button>
				)}
				{(phase === "no_login" || phase === "refused") && (
					<Button size="sm" onClick={() => onEdit("login")}>
						<Pencil /> {t("first.editLogin")}
					</Button>
				)}
				{phase === "refused" && (
					<Button size="sm" variant="outline" onClick={() => void visit()}>
						{t("common:actions.retry")}
					</Button>
				)}
				{phase === "question" && (
					<Button size="sm" onClick={() => navigate("/inbox")}>
						{t("first.openQuestion")}
					</Button>
				)}
				{phase === "done" && allOff && (
					<Button size="sm" variant="outline" onClick={() => onEdit()}>
						<Pencil /> {t("edit")}
					</Button>
				)}
				{phase !== "visiting" && phase !== "question" && (
					<Button size="sm" variant="ghost" onClick={onDismiss}>
						{phase === "done" || phase === "refused" ? t("common:actions.dismiss") : t("first.later")}
					</Button>
				)}
			</div>
		</div>
	);
}
