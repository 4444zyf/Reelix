import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bell, Bot, CheckCircle2, ChevronRight, Cpu, Film, FolderOpen, FolderTree, Gauge, Globe, HardDrive, Lock, MessageSquare, Play, Plug, Popcorn, Puzzle, Search, Send, ShieldCheck, SlidersHorizontal, Stethoscope, Subtitles, Trash2, Wrench } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useParams } from "react-router";
import { useStatus } from "../app/Sidebar";
import { Badge } from "../components/common/Badge";
import { ConfirmDialog } from "../components/common/ConfirmDialog";
import { ProviderAvatar } from "../components/common/ModelAvatar";
import { Screen } from "../components/common/Screen";
import { AppearanceSection } from "../components/common/ThemePicker";
import { ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { FolderPicker } from "../components/settings/FolderPicker";
import { type Folder, LibraryFolders, tidyFolders } from "../components/settings/LibraryFolders";
import { CheckRow, Doctor, FolderChecks } from "../components/settings/Doctor";
import { HookOrder, Plugins, pluginNeedsAttention } from "../components/settings/Plugins";
import { StandingApprovals } from "../components/settings/StandingApprovals";
import { StorageReadout } from "../components/settings/StorageReadout";
import { ROLES, type Role, RoleSheet, RoleTable, TestSheet } from "../components/settings/Roles";
import { ProxyAddressBar, ProxyItemChip, ProxyLegend, isProxyAddress } from "../components/settings/ProxyChoice";
import { ModelSetup } from "../components/settings/ModelSetup";
import { useProviderNames } from "../components/settings/modelFacts";
import { Providers } from "../components/settings/Providers";
import { Services } from "../components/settings/Services";
import { BaomihuaSetup } from "../components/settings/BaomihuaSetup";
import { type ConfigDraft, Disclosure, GO_TO, OrderedPicker, Row, SaveBar, Searchable, Section, type SettingsView, SettingsViewProvider, Technical, getPath, goTo, matchesQuery, useConfigDraft, useSettingsView } from "../components/settings/form";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { NumberField } from "../components/ui/number-field";
import { Select } from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { useFieldHelp } from "../components/ui/field-help";
import { ApiError, endpoints, op, runOp } from "../lib/api";
import { useChat } from "../lib/chat";
import { disablePush, enablePush, isIos, pushState, testPush, type PushState } from "../lib/push";
import { intlLocale } from "../lib/i18n";
import { POPULAR_PROVIDERS, modelDisplayName, parseModelSpec, providerSearchTerms, providerTooltip } from "../lib/models";
import { useCuratorFindings } from "../lib/curator";
import { cn, formatNumber, timeAgo } from "../lib/utils";
import { serviceChoice, withServiceChoice, withoutEmpty } from "../lib/proxy-choice";
import { readsAloud, setReadsAloud } from "../lib/speak";

/** A dollar amount in the UI language's format (magpie limits are in USD). */
const usd = (x: number) => new Intl.NumberFormat(intlLocale(), { style: "currency", currency: "USD", maximumFractionDigits: x > 0 && x < 0.01 ? 4 : 2 }).format(x);

/** The operation does not exist: its plugin is switched off. */
const isPluginOff = (e: unknown) => e instanceof ApiError && e.code === "unknown_operation";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A form that saves with its SaveBar (Enter in a field saves too). */
function DraftForm({ draft, children }: { draft: ConfigDraft; children: React.ReactNode }) {
	return (
		<form
			className="space-y-4"
			noValidate
			onSubmit={(e) => {
				e.preventDefault();
				if (draft.dirty) void draft.save();
			}}
		>
			{children}
			<SaveBar dirty={draft.dirty} busy={draft.busy} onSave={() => void draft.save()} onDiscard={draft.discard} />
		</form>
	);
}

/** A text field of a config draft; `folder`: a path, in the same type as the library folders' paths. */
function TextField({ draft, path, label, help, placeholder, width, folder }: { draft: ConfigDraft; path: string; label: string; help?: string; placeholder?: string; width?: "short" | "medium"; folder?: boolean }) {
	const v = draft.get(path);
	return (
		<Row label={label} htmlFor={path} help={help} technical={path} error={draft.errors[path]} width={width}>
			<Input id={path} type="text" value={v === undefined || v === null ? "" : String(v)} placeholder={placeholder} className={cn(folder && "font-mono text-xs")} onChange={(e) => draft.set(path, e.target.value === "" ? undefined : e.target.value)} />
		</Row>
	);
}

/** A number of a config draft, with the theme's stepper (#22); `zeroLabel` says what 0 means. */
function NumberRow({ draft, path, label, help, min = 0, max, step = 1, integer, zeroLabel }: { draft: ConfigDraft; path: string; label: string; help?: string; min?: number; max?: number; step?: number; integer?: boolean; zeroLabel?: string }) {
	const v = draft.get(path);
	return (
		<Row width="short" label={label} htmlFor={path} help={help} technical={path} error={draft.errors[path]}>
			<NumberField id={path} value={typeof v === "number" || typeof v === "string" ? v : undefined} onChange={(n) => draft.set(path, n)} min={min} max={max} step={step} integer={integer} zeroLabel={zeroLabel} />
		</Row>
	);
}

// ---------------------------------------------------------------- Status: what needs the owner, most important first

type Attention = { key: string; cause: string; effect: string; action: string; target: string };

function StatusSection({ warning }: { warning?: string }) {
	const { t } = useTranslation("settings");
	const providerName = useProviderNames();
	const { data: status } = useStatus();
	const plugins = useQuery({ queryKey: ["plugins"], queryFn: endpoints.plugins });
	const secrets = useQuery({ queryKey: ["secrets"], queryFn: endpoints.secrets });
	// Doctor's quick checks add what the states above do not know (a folder, a path map, a tool).
	const quick = useQuery({ queryKey: ["doctor-quick"], queryFn: () => endpoints.doctor(true), staleTime: 60_000 });
	const items: Attention[] = [];
	if (warning) items.push({ key: "config", cause: warning, effect: t("attention.configEffect"), action: t("attention.openDoctor"), target: "doctor" });
	if (status && !status.models.length) items.push({ key: "model", cause: t("attention.noModel"), effect: t("attention.noModelEffect"), action: t("attention.connectModel"), target: "models" });
	if (secrets.data && !secrets.data.find((s) => s.key === "tmdb.api_key")?.set) items.push({ key: "tmdb", cause: t("attention.noTmdb"), effect: t("attention.noTmdbEffect"), action: t("attention.addKey"), target: "service-tmdb" });
	const services = ["qbittorrent", "jackett", "jellyfin", "subtitle-sites", "telegram"];
	for (const p of plugins.data ?? []) {
		if (p.state === "disabled" || !pluginNeedsAttention(p)) continue;
		const where = services.includes(p.id) ? `service-${p.id}` : `plugin-${p.id}`;
		const cause = p.needsSetup.length ? t("attention.needsSetup", { name: p.id }) : p.state === "waiting" ? t("attention.waiting", { name: p.id }) : t("attention.failed", { name: p.id });
		items.push({ key: p.id, cause, effect: p.description, action: p.needsSetup.length ? t("attention.setUp") : t("attention.look"), target: where });
	}
	if (status?.spend.reached) items.push({ key: "spend", cause: t("attention.capReached"), effect: t("attention.capReachedEffect"), action: t("attention.openLimits"), target: "limits" });
	const shown = new Set([...items.map((i) => i.key), "tmdb"]);
	const checks = (quick.data ?? []).filter((c) => (c.state === "failed" || c.state === "degraded") && !shown.has(c.name) && !c.also?.some((n) => shown.has(n)));
	const roles = status?.model.roles;
	const available = status?.models ?? [];
	// A model the settings name that no connected provider offers is said to be so: this never contradicts "No model connected".
	const named = (models: string[] | undefined) =>
		models
			?.map((m) => {
				const { id, thinking } = parseModelSpec(m);
				const label = modelDisplayName(id, providerName) + (thinking ? ` (${t(`models.thinkingLevel.${thinking}`)})` : "");
				return available.includes(id) ? label : t("status.modelOff", { model: label });
			})
			.join(" › ");
	const spend = status?.spend;
	return (
		<Section id="status" icon={<Gauge />} title={t("status.title")} keywords={[t("attention.title")]}>
			<Searchable text={[t("attention.title"), ...items.map((i) => i.cause), ...checks.map((c) => c.name)]} attention={items.length + checks.length > 0} count={items.length + checks.length}>
				{items.length + checks.length ? (
					<ul className="space-y-2">
						{items.map((i) => (
							<li key={i.key} className="flex flex-wrap items-start gap-x-3 gap-y-2 rounded-md bg-warning/10 px-3 py-2">
								<AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
								{/* Wide enough to read before the button wraps under it (a phone). */}
								<div className="min-w-0 flex-1 basis-52 text-sm">
									<p className="font-medium">{i.cause}</p>
									<p className="text-xs text-muted-foreground">{i.effect}</p>
								</div>
								<Button size="sm" variant="outline" onClick={() => goTo(i.target)}>
									{i.action}
								</Button>
							</li>
						))}
						{checks.map((c) => (
							<li key={c.name}>
								<CheckRow check={c} onRerun={() => void quick.refetch()} />
							</li>
						))}
					</ul>
				) : (
					<p className="flex items-center gap-2 text-sm text-muted-foreground">
						<CheckCircle2 className="size-4 text-success" /> {t("attention.none")}
					</p>
				)}
			</Searchable>
			<Searchable text={[t("status.mainModel"), t("status.spendToday"), t("status.jobs")]}>
				<div className="grid gap-2 text-sm sm:grid-cols-2">
					<p>
						<span className="text-muted-foreground">{t("status.mainModel")} </span>
						{named(roles?.chat?.uses) || t("status.notSet")}
					</p>
					<p>
						<span className="text-muted-foreground">{t("status.backgroundModel")} </span>
						{named(roles?.background?.own) || t("status.sameAsMain")}
					</p>
					<p>
						<span className="text-muted-foreground">{t("status.spendToday")} </span>
						{t(spend?.capUsd ? "status.spendOf" : "status.spendNoCap", { spent: usd(spend?.usd ?? 0), cap: usd(spend?.capUsd ?? 0) })}
						{" · "}
						{t(spend?.capTokens ? "status.tokensOf" : "status.tokensNoCap", { spent: formatNumber(spend?.tokens ?? 0), cap: formatNumber(spend?.capTokens ?? 0) })}
					</p>
					<p>
						<span className="text-muted-foreground">{t("status.jobs")} </span>
						{t("status.jobsValue", { running: status?.jobs.running ?? 0, queued: status?.jobs.queued ?? 0, parked: status?.jobs.parked ?? 0 })}
					</p>
				</div>
			</Searchable>
		</Section>
	);
}

// ---------------------------------------------------------------- Models

type ProviderChoice = { active: string; running: boolean; providers: { id: string; label: string; plugin: string }[] };

/**
 * Settings → Models (docs/models-page.md, direction A): the connected providers as cards with "Add a provider";
 * "Who does what", one row per role, each edited in a side sheet; reasoning effort and the translator; Test a role.
 */
function ModelsSection({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const { data: status } = useStatus();
	const translators = useQuery({ queryKey: ["translators", config.translator], queryFn: () => op<ProviderChoice>("subtitle.translators") });
	const listeners = useQuery({ queryKey: ["speech", config.speech], queryFn: () => op<ProviderChoice>("voice.providers") });
	const providers = useQuery({ queryKey: ["model.providers"], queryFn: () => op<{ id: string; name: string }[]>("model.providers"), retry: false });
	const draft = useConfigDraft(config, [...ROLES.map((r) => `models.roles.${r}`), "translator", "speech"]);
	const [editing, setEditing] = useState<Role>();
	const [testing, setTesting] = useState(false);
	const available = status?.models ?? [];
	const magpie = status?.model.magpie;
	const magpieNote = magpie?.ok
		? [
				...(magpie.limits ?? [])
					.filter((l) => l.costLimit)
					.map((l) => t(l.spent ? "models.magpieSpent" : "models.magpieLimit", { used: usd(l.cost ?? 0), limit: usd(l.costLimit ?? 0), period: t(`models.magpiePeriod.${(["day", "week", "month", "total"].includes(l.period) ? l.period : "other") as "day"}`), reset: l.reset ? new Date(l.reset).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" }) : "" })),
				t(magpie.admin ? "models.magpieAdmin" : "models.magpieReadOnly"),
			].join(" ")
		: undefined;
	return (
		<Section id="models" icon={<Cpu />} title={t("models.title")} description={t("models.descriptionShort")}>
			<Searchable text={[t("attention.noModel")]} attention={!!status && !available.length}>
				<ModelSetup />
			</Searchable>
			<Searchable text={[t("models.connected"), t("models.providers"), ...(providers.data ?? []).flatMap((p) => [p.name, p.id, ...providerSearchTerms(p.id)]), "magpie"]}>
				<div className="space-y-3">
					<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
						<h3 className="mr-auto text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("models.connected")}</h3>
						{!!available.length && <span className="text-xs text-muted-foreground">{t("models.modelCount", { count: available.length })}</span>}
						<Button type="button" variant="outline" size="sm" disabled={!available.length} onClick={() => setTesting(true)}>
							<Play /> {t("models.testRole")}
						</Button>
					</div>
					<Providers notes={magpieNote ? { magpie: magpieNote } : {}} />
				</div>
			</Searchable>
			<DraftForm draft={draft}>
				<div className="space-y-3">
					<div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
						<h3 className="mr-auto text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("models.whoDoesWhat")}</h3>
						<span className="text-xs text-muted-foreground">{t("models.inheritHint")}</span>
					</div>
					<RoleTable draft={draft} status={status?.model} onEdit={setEditing} />
				</div>
				<h3 className="pt-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("models.fineTuning")}</h3>
				<Row width="medium" label={t("models.translator")} htmlFor="translator" help={t("models.translatorHelpShort")} technical="translator" error={draft.errors.translator}>
					{translators.data ? (
						<Select id="translator" value={(draft.get("translator") as string | undefined) ?? translators.data.active} onValueChange={(v) => draft.set("translator", v)} options={translators.data.providers.map((p) => ({ value: p.id, label: p.label }))} />
					) : (
						<Spinner />
					)}
					{translators.data && !translators.data.running && <p className="mt-1 text-xs text-warning">{t("models.translatorNotRunning", { id: translators.data.active })}</p>}
				</Row>
				<Row width="medium" label={t("voice.speech")} htmlFor="speech" help={t("voice.speechHelp")} technical="speech" error={draft.errors.speech}>
					{listeners.data ? (
						<Select id="speech" value={(draft.get("speech") as string | undefined) ?? listeners.data.active} onValueChange={(v) => draft.set("speech", v)} options={[{ value: "", label: t("voice.speechNone") }, ...listeners.data.providers.map((p) => ({ value: p.id, label: p.label }))]} />
					) : (
						<Spinner />
					)}
					{listeners.data && !listeners.data.providers.length && <p className="mt-1 text-xs text-muted-foreground">{t("voice.speechSetUp")}</p>}
					{listeners.data?.active && !listeners.data.running && <p className="mt-1 text-xs text-warning">{t("voice.speechNotRunning", { id: listeners.data.active })}</p>}
				</Row>
			</DraftForm>
			<RoleSheet role={editing} draft={draft} models={available} onClose={() => setEditing(undefined)} />
			<TestSheet open={testing} onClose={() => setTesting(false)} disabled={!available.length} />
		</Section>
	);
}

// ---------------------------------------------------------------- Folders

const KINDS = ["movies", "shows", "anime"] as const;

function FoldersSection({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const libraryPaths = KINDS.map((k) => `library.${k}`);
	const draft = useConfigDraft(config, ["media_root", "downloads", ...libraryPaths], Object.fromEntries(libraryPaths.map((p) => [p, (v: unknown) => tidyFolders((v as Folder[]) ?? [])])));
	const [picking, setPicking] = useState(false);
	const downloads = (draft.get("downloads") as string | undefined) ?? "";
	return (
		<Section id="folders" icon={<FolderTree />} title={t("folders.title")} description={t("folders.description")}>
			<DraftForm draft={draft}>
				<TextField draft={draft} path="media_root" label={t("folders.mediaRoot")} help={t("folders.mediaRootHelp")} folder />
				<Row label={t("folders.downloads")} htmlFor="downloads" help={t("folders.downloadsHelp")} technical="downloads" error={draft.errors.downloads} attention={!downloads}>
					<div className="flex gap-2">
						<Input id="downloads" value={downloads} className="font-mono text-xs" onChange={(e) => draft.set("downloads", e.target.value || undefined)} />
						<Button type="button" variant="outline" className="shrink-0" onClick={() => setPicking(true)}>
							<FolderOpen />
							{t("folderPicker.browse")}
						</Button>
					</div>
					<FolderPicker open={picking} onOpenChange={setPicking} start={downloads} onChoose={(p) => draft.set("downloads", p)} level="downloads" />
					{typeof config.downloads === "string" && config.downloads === downloads && <FolderChecks path={downloads} className="mt-2" />}
				</Row>
				<p className="text-xs text-muted-foreground">{t("folders.libraryIntro")}</p>
				{KINDS.map((k) => (
					<LibraryFolders
						key={k}
						kind={k}
						label={t(`folders.${k}`)}
						value={(draft.get(`library.${k}`) as Folder[] | undefined) ?? []}
						onChange={(v) => draft.set(`library.${k}`, v)}
						showsFolders={((draft.get("library.shows") as unknown[]) ?? []).length}
						learn={((getPath(config, `library.${k}`) as unknown[]) ?? []).length > 1 && !draft.dirty}
						error={draft.errors[`library.${k}`]}
						saved={((getPath(config, `library.${k}`) as Folder[] | undefined) ?? []).map((f) => f.path)}
					/>
				))}
			</DraftForm>
		</Section>
	);
}

// ---------------------------------------------------------------- Subtitles, playback, proxy

const SUB_LANGS = ["zh", "en", "fr", "ru", "ja"] as const;
type Site = { id: string; label: string; ready: string };

function SubtitlesSection({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const sites = useQuery({ queryKey: ["site.status"], queryFn: () => op<Site[]>("site.status"), retry: false });
	const draft = useConfigDraft(config, ["subtitles.sources", "subtitles.languages"]);
	const keyless = sites.data?.some((s) => s.ready !== "ready");
	return (
		<Section id="subtitles" icon={<Subtitles />} title={t("subtitles.title")} description={t("subtitles.description")}>
			<DraftForm draft={draft}>
				<Row label={t("subtitles.sources")} help={t("subtitles.sourcesHelp")} technical="subtitles.sources" error={draft.errors["subtitles.sources"]}>
					{sites.data ? (
						<div className="space-y-1">
							<OrderedPicker
								items={sites.data.map((s) => ({ id: s.id, label: s.label, note: s.ready === "ready" ? undefined : t("services.subtitles.noKey"), warn: s.ready !== "ready" }))}
								value={(draft.get("subtitles.sources") as string[] | undefined) ?? []}
								onChange={(v) => draft.set("subtitles.sources", v)}
								unknownNote={t("subtitles.notRunning")}
							/>
							{keyless && (
								<Button type="button" variant="link" size="sm" className="h-auto px-0 py-1" onClick={() => goTo("service-subtitle-sites")}>
									{t("subtitles.addKeys")}
								</Button>
							)}
						</div>
					) : isPluginOff(sites.error) ? (
						<p className="text-sm text-muted-foreground">{t("subtitles.sitesOff")}</p>
					) : (
						<Spinner />
					)}
				</Row>
				<Row label={t("subtitles.languages")} help={t("subtitles.languagesHelp")} technical="subtitles.languages" error={draft.errors["subtitles.languages"]}>
					<OrderedPicker items={SUB_LANGS.map((l) => ({ id: l, label: t(`subtitles.lang.${l}`) }))} value={(draft.get("subtitles.languages") as string[] | undefined) ?? []} onChange={(v) => draft.set("subtitles.languages", v.length ? v : undefined)} />
				</Row>
			</DraftForm>
		</Section>
	);
}

type Player = { id: string; label: string; needs_media_server: boolean; works: boolean };

function PlaybackSection({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const players = useQuery({ queryKey: ["library.players", config.media_server], queryFn: () => op<Player[]>("library.players"), retry: false });
	const draft = useConfigDraft(config, ["players"]);
	return (
		<Section id="playback" icon={<Play />} title={t("playback.title")} description={t("playback.description")}>
			<DraftForm draft={draft}>
				<Row label={t("playback.players")} help={t("playback.playersHelp")} technical="players" error={draft.errors.players}>
					{players.data ? (
						<OrderedPicker
							items={players.data.map((p) => ({ id: p.id, label: p.label, note: p.needs_media_server ? t(p.works ? "playback.needsServer" : "playback.needsServerMissing") : undefined, warn: !p.works }))}
							value={(draft.get("players") as string[] | undefined) ?? []}
							onChange={(v) => draft.set("players", v)}
							unknownNote={t("playback.notRunning")}
						/>
					) : (
						<Spinner />
					)}
				</Row>
			</DraftForm>
			<BaomihuaSetup config={config} />
		</Section>
	);
}

type ProxyService = { id: string; label: string; group: string };

const PROXY_GROUPS = ["models", "metadata", "services", "subtitles", "messaging", "other"] as const;

/**
 * One list of everything that connects outside, grouped into scannable bands of one-click chips (docs/settings.md,
 * "Proxy"). A service's choice is saved as proxy.use_for and proxy.per_service, a model provider's as proxy.models.
 */
function ProxySection({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const pageQuery = useSettingsView().query.trim();
	const services = useQuery({ queryKey: ["proxy.services"], queryFn: () => op<ProxyService[]>("proxy.services") });
	const providers = useQuery({ queryKey: ["model.providers"], queryFn: () => op<{ id: string; name: string; configured: boolean; methods?: { type: "api_key" | "oauth"; name: string }[] }[]>("model.providers"), retry: false });
	// Saved in this order: the shared proxy's list before the addresses (lib/proxy-choice.ts says why).
	const stored = (config.proxy ?? {}) as { per_service?: Record<string, string>; models?: Record<string, string> };
	const draft = useConfigDraft({ ...config, proxy: { ...stored, per_service: withoutEmpty(stored.per_service), models: withoutEmpty(stored.models) } }, ["proxy.default", "proxy.use_for", "proxy.per_service", "proxy.models"], {}, {
		"proxy.default": (v) => (isProxyAddress(String(v)) ? undefined : t("proxy.badAddress")),
		"proxy.per_service": (v) => (Object.values(v as Record<string, string>).every((x) => x === "none" || isProxyAddress(x)) ? undefined : t("proxy.badAddress")),
		"proxy.models": (v) => (Object.values(v as Record<string, string>).every((x) => x === "default" || isProxyAddress(x)) ? undefined : t("proxy.badAddress")),
	});
	// The address being typed: whose, a count that moves the focus into its field, and the choice it had before, which Escape goes back to.
	const [editing, setEditing] = useState<{ id: string; tick: number; before?: string }>();
	const [providersOpen, setProvidersOpen] = useState(false);
	const [providerFilter, setProviderFilter] = useState("");
	const chipButtons = useRef(new Map<string, HTMLButtonElement>());
	const hasDefault = !!String(draft.get("proxy.default") ?? "").trim();
	const useFor = (draft.get("proxy.use_for") as string[] | undefined) ?? [];
	const perService = (draft.get("proxy.per_service") as Record<string, string> | undefined) ?? {};
	const models = (draft.get("proxy.models") as Record<string, string> | undefined) ?? {};
	const without = (o: Record<string, string>, id: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== id));
	const isOwn = (v?: string): v is string => v !== undefined && v !== "default";

	// A row's choice: undefined is direct, "default" the proxy above, anything else its own address.
	type Entry = { id: string; label: string; tooltip?: string; group: string; configured?: boolean; value?: string; set: (v?: string) => void };
	const service = (s: ProxyService): Entry => ({
		id: s.id,
		label: s.label,
		group: (PROXY_GROUPS as readonly string[]).includes(s.group) && s.group !== "models" ? s.group : "other",
		value: serviceChoice({ useFor, perService }, s.id),
		set(v) {
			const next = withServiceChoice({ useFor, perService }, s.id, v);
			draft.set("proxy.use_for", next.useFor);
			draft.set("proxy.per_service", next.perService);
		},
	});
	const provider = (m: { id: string; name: string; configured: boolean; methods?: { type: "api_key" | "oauth"; name: string }[] }): Entry => ({
		id: m.id,
		label: m.name,
		tooltip: providerTooltip(m),
		group: "models",
		configured: m.configured,
		value: models[m.id],
		set: (v) => draft.set("proxy.models", v === undefined ? without(models, m.id) : { ...models, [m.id]: v }),
	});
	// What the server names, then whatever the settings still hold for a service or provider it no longer names.
	const known = services.data ?? [];
	const named = providers.data ?? [];
	const kept = (ids: string[], have: { id: string }[]) => [...new Set(ids)].filter((id) => !have.some((x) => x.id === id));
	const entries = [
		...named.map(provider),
		...kept(Object.keys(models), named).map((id) => provider({ id, name: id, configured: false })),
		...known.map(service),
		...kept([...useFor, ...Object.keys(perService)], known).map((id) => service({ id, label: id, group: "other" })),
	];
	const setAll = (toProxy: boolean) => {
		// "All through the proxy" leaves a row with an address of its own as it is.
		const own = (v?: string) => toProxy && isOwn(v);
		const rows = (isModels: boolean) => entries.filter((e) => (e.group === "models") === isModels);
		draft.set("proxy.models", Object.fromEntries(rows(true).flatMap((e) => (own(e.value) ? [[e.id, e.value]] : toProxy ? [[e.id, "default"]] : []))));
		draft.set("proxy.per_service", Object.fromEntries(rows(false).flatMap((e) => (own(e.value) ? [[e.id, e.value]] : []))));
		draft.set("proxy.use_for", toProxy ? rows(false).filter((e) => !own(e.value)).map((e) => e.id) : []);
		if (!toProxy) setEditing(undefined);
	};
	const rank = (id: string) => {
		const i = POPULAR_PROVIDERS.indexOf(id);
		return i === -1 ? POPULAR_PROVIDERS.length : i;
	};
	const byRank = (a: Entry, b: Entry) => rank(a.id) - rank(b.id) || a.label.localeCompare(b.label);
	// An address being typed, or one that cannot be saved as it is, shows its field.
	const needsBar = (e: Entry) => isOwn(e.value) && (editing?.id === e.id || !e.value || !isProxyAddress(e.value));
	// Opening the field for a row that has no address of its own yet starts one; `toggle` shuts a field that is open.
	const openEditor = (e: Entry, toggle: boolean) => {
		if (!isOwn(e.value)) e.set("");
		setEditing((cur) => (toggle && cur?.id === e.id ? undefined : { id: e.id, tick: (cur?.tick ?? 0) + 1, before: cur?.id === e.id ? cur.before : e.value }));
	};
	// The field goes away with its focus, which returns to the row's chip.
	const closeEditor = (e: Entry) => {
		setEditing((cur) => (cur?.id === e.id ? undefined : cur));
		chipButtons.current.get(e.id)?.focus();
	};
	const chips = (list: Entry[], isModels: boolean, showUnconfiguredNote: boolean) => (
		<div className="flex flex-wrap items-center gap-2">
			{list.map((e) => (
				<ProxyItemChip
					key={e.id}
					name={e.label}
					tooltip={e.tooltip}
					value={e.value}
					hasDefault={hasDefault}
					icon={isModels ? <ProviderAvatar provider={e.id} className="size-4" /> : undefined}
					note={showUnconfiguredNote && !e.configured ? t("proxy.notSignedIn") : undefined}
					editing={needsBar(e)}
					buttonRef={(el) => void (el ? chipButtons.current.set(e.id, el) : chipButtons.current.delete(e.id))}
					onChange={(v) => {
						e.set(v);
						if (editing?.id === e.id) setEditing(undefined);
					}}
					onEditOwn={(toggle) => openEditor(e, toggle)}
				/>
			))}
		</div>
	);
	const renderBars = (list: Entry[], groupError?: string) =>
		list.filter(needsBar).map((e) => (
			<ProxyAddressBar
				key={e.id}
				name={e.label}
				value={e.value ?? ""}
				hasDefault={hasDefault}
				showError={!!groupError}
				focusTick={editing?.id === e.id ? editing.tick : 0}
				onChange={(v) => {
					e.set(v);
					if (!isOwn(v)) closeEditor(e);
				}}
				onDone={() => closeEditor(e)}
				onCancel={() => {
					// Back to the choice it had when the field opened; a field nobody opened (an address that cannot be saved) has none.
					e.set(editing?.id === e.id ? editing.before : e.value || undefined);
					closeEditor(e);
				}}
			/>
		));
	// Before both lists have arrived, "all" would be only the rows already here.
	const allListed = !!services.data && !!providers.data;
	const unshownError =
		draft.errors["proxy.use_for"] ??
		(draft.errors["proxy.per_service"] && !entries.some((e) => e.group !== "models" && needsBar(e)) ? draft.errors["proxy.per_service"] : undefined) ??
		(draft.errors["proxy.models"] && !entries.some((e) => e.group === "models" && needsBar(e)) ? draft.errors["proxy.models"] : undefined);

	return (
		<Section id="proxy" icon={<Globe />} title={t("proxy.title")} description={t("proxy.description")}>
			<DraftForm draft={draft}>
				<TextField draft={draft} path="proxy.default" label={t("proxy.url")} placeholder={t("proxy.urlPlaceholder")} />
				<Searchable
					text={[
						t("proxy.useFor"),
						t("proxy.useForHelpNamed"),
						"proxy.use_for",
						"proxy.per_service",
						"proxy.models",
						...PROXY_GROUPS.map((g) => t(`proxy.group.${g}`)),
						...entries.map((e) => e.label),
						...entries.map((e) => e.id),
						...entries.flatMap((e) => providerSearchTerms(e.id)),
					]}
				>
					<div id="field-proxy.use_for" className="scroll-mt-48 border-t border-line pt-5">
						<div className="grid gap-y-3 pb-4 md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] md:gap-x-6">
							<div className="min-w-0">
								<h3 className="text-sm font-medium text-foreground">{t("proxy.useFor")}</h3>
								<Technical>proxy.use_for</Technical>
								<p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t("proxy.useForHelpNamed")}</p>
							</div>
							<div className="min-w-0 space-y-2.5">
								<div className="flex flex-wrap gap-2">
									<Button type="button" variant="outline" size="sm" className="max-sm:min-h-11" disabled={!allListed || entries.every((e) => e.value === undefined)} onClick={() => setAll(false)}>
										{t("proxy.allDirect")}
									</Button>
									<Button type="button" variant="outline" size="sm" className="max-sm:min-h-11" disabled={!allListed || !hasDefault || entries.every((e) => e.value !== undefined)} onClick={() => setAll(true)}>
										{t("proxy.allProxy")}
									</Button>
								</div>
								<ProxyLegend hasDefault={hasDefault} />
							</div>
						</div>
						<div className="divide-y divide-line border-t border-line">
							{PROXY_GROUPS.map((g) => {
								const inGroup = entries.filter((e) => e.group === g);
								if (!inGroup.length && g !== "models") return null;
								const isModels = g === "models";
								const groupError = isModels ? draft.errors["proxy.models"] : draft.errors["proxy.per_service"];
								let shown = inGroup;
								let folded: Entry[] = [];
								let hasConnected = false;
								if (isModels) {
									const connected = inGroup.filter((e) => e.configured).sort(byRank);
									const unconnected = inGroup.filter((e) => !e.configured).sort(byRank);
									hasConnected = connected.length > 0;
									if (hasConnected) {
										const configured = unconnected.filter((e) => e.value !== undefined);
										const custom = unconnected.filter((e) => isOwn(e.value));
										const promoteConfigured = !providersOpen && configured.length > 0 && configured.length <= 6 && configured.length < unconnected.length;
										const promoted = new Set((promoteConfigured ? configured : !providersOpen ? custom : []).map((e) => e.id));
										shown = [...connected, ...unconnected.filter((e) => promoted.has(e.id))];
										folded = unconnected.filter((e) => !promoted.has(e.id));
									} else {
										const nonPopular = unconnected.filter((e) => !POPULAR_PROVIDERS.includes(e.id));
										const configured = nonPopular.filter((e) => e.value !== undefined);
										const custom = nonPopular.filter((e) => isOwn(e.value));
										const promoteConfigured = !providersOpen && configured.length > 0 && configured.length <= 6 && configured.length < nonPopular.length;
										const promoted = new Set((promoteConfigured ? configured : !providersOpen ? custom : []).map((e) => e.id));
										shown = unconnected.filter((e) => POPULAR_PROVIDERS.includes(e.id) || promoted.has(e.id));
										folded = nonPopular.filter((e) => !promoted.has(e.id));
									}
								}
								// A search of the whole page opens the fold on what it found, whatever was typed into the fold's own field.
								const matchesFolded = !!pageQuery && folded.some((e) => matchesQuery(pageQuery, e.label, e.id, ...providerSearchTerms(e.id)));
								const showFolded = providersOpen || matchesFolded;
								const q = matchesFolded ? pageQuery : providerFilter.trim();
								const filteredFolded = q ? folded.filter((e) => matchesQuery(q, e.label, e.id, ...providerSearchTerms(e.id))) : folded;
								const foldedProxiedCount = folded.filter((e) => e.value !== undefined).length;
								const hasMissingDefault = inGroup.some((e) => e.value === "default") && !hasDefault;

								return (
									<div key={g} role="group" aria-labelledby={`proxy-group-${g}`} className="grid gap-y-2.5 py-4 last:pb-0 md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] md:gap-x-6">
										<div className="min-w-0 md:pt-1.5">
											<h4 id={`proxy-group-${g}`} className="text-sm font-medium text-foreground">
												{t(`proxy.group.${g}`)}
											</h4>
											{isModels && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t("proxy.modelsHelp")}</p>}
										</div>
										<div className="min-w-0">
											{isModels && !inGroup.length && <p className="text-sm text-muted-foreground">{providers.isPending ? <Spinner /> : t("proxy.noProviders")}</p>}
											{shown.length > 0 && chips(shown, isModels, hasConnected)}
											{renderBars(shown, groupError)}
											{isModels && folded.length > 0 && (
												<div className="mt-2.5">
													<button
														type="button"
														aria-expanded={showFolded}
														aria-controls="proxy-folded-providers"
														onClick={() => {
															setProvidersOpen(!showFolded);
															setProviderFilter("");
														}}
														className="-ml-1 inline-flex min-h-11 items-center gap-1.5 rounded-md px-1 text-sm text-muted-foreground transition-colors hover:text-foreground sm:min-h-9 pointer-coarse:min-h-11"
													>
														<ChevronRight aria-hidden className={cn("size-4 shrink-0 transition-transform duration-150", showFolded && "rotate-90")} />
														<span>{t(hasConnected ? "proxy.notConnected" : "proxy.moreProviders", { n: folded.length })}</span>
														{!showFolded && foldedProxiedCount > 0 && <Badge tone="primary">{t("proxy.countViaProxy", { count: foldedProxiedCount })}</Badge>}
													</button>
													{showFolded && (
														<div id="proxy-folded-providers" className="mt-2.5 space-y-3 border-t border-line pt-3">
															{!matchesFolded && (
																<div className="relative max-w-xs">
																	<Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
																	<Input
																		type="search"
																		value={providerFilter}
																		onChange={(e) => setProviderFilter(e.target.value)}
																		placeholder={t("proxy.findProvider")}
																		aria-label={t("proxy.findProvider")}
																		className="h-9 pl-9 max-sm:h-11 pointer-coarse:h-11"
																	/>
																</div>
															)}
															{filteredFolded.length > 0 ? chips(filteredFolded, true, false) : <p className="text-sm text-muted-foreground">{t("proxy.noProvidersMatch")}</p>}
															{renderBars(folded, groupError)}
														</div>
													)}
												</div>
											)}
											{hasMissingDefault && (
												<p className="mt-2 flex items-center gap-1.5 text-xs text-warning">
													<AlertTriangle aria-hidden className="size-3.5 shrink-0" />
													{t("proxy.noDefault")}
												</p>
											)}
										</div>
									</div>
								);
							})}
						</div>
						{unshownError && <p className="mt-3 text-xs text-destructive-foreground">{unshownError}</p>}
					</div>
				</Searchable>
			</DraftForm>
		</Section>
	);
}

// ---------------------------------------------------------------- Limits and Advanced

function LimitsSection({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const { data: status } = useStatus();
	const draft = useConfigDraft(config, ["limits.background_daily_usd", "limits.background_daily_tokens", "limits.plugin_daily_usd", "limits.suggestions_daily_usd", "limits.stalled_after_h", "limits.trash_days", "schedule.nightly_at", "schedule.timezone"], {}, {
		// As the job scheduler reads it ("daily H:MM"), and a zone the runtime knows.
		"schedule.nightly_at": (v) => (/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(v)) ? undefined : t("limits.badTime")),
		"schedule.timezone": (v) => (isTimeZone(String(v)) ? undefined : t("limits.badTimezone")),
	});
	return (
		<Section id="limits" icon={<Gauge />} title={t("limits.title")} description={t("limits.description")}>
			{status?.spend.reached && (
				<p className="flex items-center gap-2 text-sm text-warning">
					<AlertTriangle className="size-4" /> {t("attention.capReachedEffect")}
				</p>
			)}
			<DraftForm draft={draft}>
				<NumberRow draft={draft} path="limits.background_daily_usd" step={0.5} zeroLabel={t("limits.unlimited")} label={t("limits.dailyUsd")} help={t("limits.dailyUsdHelp")} />
				<NumberRow draft={draft} path="limits.background_daily_tokens" step={100_000} integer zeroLabel={t("limits.unlimited")} label={t("limits.dailyTokens")} help={t("limits.dailyTokensHelp")} />
				<NumberRow draft={draft} path="limits.plugin_daily_usd" step={0.05} zeroLabel={t("limits.unlimited")} label={t("limits.pluginDailyUsd")} help={t("limits.pluginDailyUsdHelp")} />
				<NumberRow draft={draft} path="limits.suggestions_daily_usd" step={0.05} zeroLabel={t("limits.unlimited")} label={t("limits.suggestionsDailyUsd")} help={t("limits.suggestionsHelp")} />
				<NumberRow draft={draft} path="limits.stalled_after_h" min={1} label={t("limits.stalledAfter")} help={t("limits.stalledHelp")} />
				<NumberRow draft={draft} path="limits.trash_days" integer label={t("limits.trashDays")} help={t("limits.trashHelp")} />
				<TextField draft={draft} path="schedule.nightly_at" label={t("limits.nightlyAt")} placeholder="03:30" help={t("limits.nightlyHelp")} width="short" />
				<TextField draft={draft} path="schedule.timezone" label={t("limits.timezone")} placeholder="Asia/Shanghai" width="medium" />
			</DraftForm>
		</Section>
	);
}

/** A time zone name the runtime knows (IANA, such as Europe/Paris). */
function isTimeZone(v: string) {
	try {
		new Intl.DateTimeFormat("en", { timeZone: v });
		return true;
	} catch {
		return false;
	}
}

/** The film night guests' own port and the address invitations carry (docs/film-night.md §5.3). */
function FilmNightSection({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const draft = useConfigDraft(config, ["web.guest_port", "web.guest_url"], {}, {
		"web.guest_url": (v) => {
			if (v === undefined || v === "") return undefined;
			try {
				const u = new URL(String(v));
				return (u.protocol === "http:" || u.protocol === "https:") && u.href === `${u.origin}/` ? undefined : t("filmNight.badUrl");
			} catch {
				return t("filmNight.badUrl");
			}
		},
	});
	return (
		<Section id="film-night" icon={<Popcorn />} title={t("filmNight.title")} description={t("filmNight.description")}>
			<DraftForm draft={draft}>
				<NumberRow draft={draft} path="web.guest_port" min={1} max={65535} integer label={t("filmNight.port")} help={t("filmNight.portHelp")} />
				<TextField draft={draft} path="web.guest_url" label={t("filmNight.url")} placeholder="https://vote.example.com" help={t("filmNight.urlHelp")} width="medium" />
			</DraftForm>
		</Section>
	);
}

function AdvancedSection({ config, summary }: { config: Record<string, unknown>; summary?: string }) {
	const { t } = useTranslation("settings");
	const draft = useConfigDraft(config, ["limits.shell_timeout_s", "limits.shell_timeout_max_s"]);
	return (
		<Section id="advanced" icon={<SlidersHorizontal />} title={t("advanced.title")} description={t("advanced.description")}>
			<DraftForm draft={draft}>
				<NumberRow draft={draft} path="limits.shell_timeout_s" min={1} step={30} integer label={t("limits.shellTimeout")} help={t("advanced.shellHelp")} />
				<NumberRow draft={draft} path="limits.shell_timeout_max_s" min={1} step={60} integer label={t("limits.shellTimeoutMax")} help={t("advanced.shellMaxHelp")} />
			</DraftForm>
			{summary && (
				<Searchable text={[t("status.summary")]}>
					<Disclosure title={t("status.summary")}>
						<pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-well p-3 text-xs text-muted-foreground">{summary}</pre>
					</Disclosure>
				</Searchable>
			)}
		</Section>
	);
}

// ---------------------------------------------------------------- Notifications and chat apps

/** Native notifications on this device, and the other devices that have them (docs/web-app.md). */
function Notifications() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const info = useQuery({ queryKey: ["push"], queryFn: endpoints.push, retry: false });
	const [state, setState] = useState<PushState>();
	const [busy, setBusy] = useState<string>();
	const devices = info.data?.devices;
	useEffect(() => {
		if (devices) void pushState(devices).then(setState);
	}, [devices]);
	const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
		setBusy(key);
		try {
			await fn();
			if (done) toast({ title: done });
			await qc.invalidateQueries({ queryKey: ["push"] });
			setState(await pushState((await endpoints.push()).devices));
		} catch (e) {
			toast({ title: t("notifications.failed"), description: message(e), variant: "destructive" });
		} finally {
			setBusy(undefined);
		}
	};
	if (isPluginOff(info.error))
		return (
			<Searchable text={[t("notifications.thisDevice")]}>
				<p className="text-sm text-muted-foreground">{t("notifications.pluginOff")}</p>
			</Searchable>
		);
	const hint = state === "needs_https" ? null : state === "needs_install" ? t("notifications.needsInstall") : state === "unsupported" ? t(isIos() ? "notifications.unsupportedIos" : "notifications.unsupported") : state === "denied" ? t("notifications.denied") : null;
	return (
		<Row label={t("notifications.thisDevice")} badge={<Badge tone={state === "on" ? "success" : state === "off" ? "muted" : "warning"}>{state === "on" ? t("notifications.on") : state === "off" ? t("notifications.off") : t("notifications.notReady")}</Badge>} search={[hint ?? undefined]}>
			<div className="space-y-2">
				{hint && <p className="text-sm text-muted-foreground">{hint}</p>}
				{state === "needs_https" && <HttpsHelp />}
				<div className="flex flex-wrap items-center gap-2">
					{state === "off" && (
						<Button variant="outline" disabled={!!busy} onClick={() => run("on", enablePush)}>
							{busy === "on" ? <Spinner /> : <Bell />}
							{t("notifications.enable")}
						</Button>
					)}
					{state === "on" && (
						<>
							<Button variant="outline" disabled={!!busy} onClick={() => run("test", testPush, t("notifications.sent"))}>
								{busy === "test" ? <Spinner /> : <Send />}
								{t("notifications.sendTest")}
							</Button>
							<Button variant="ghost" disabled={!!busy} onClick={() => run("off", disablePush)}>
								{t("notifications.disable")}
							</Button>
						</>
					)}
					{state && state !== "on" && state !== "off" && <span className="text-xs text-muted-foreground">{t("notifications.inboxWorks")}</span>}
				</div>
				{!!devices?.length && (
					<div className="space-y-1">
						<p className="text-xs font-semibold text-muted-foreground">{t("notifications.devices")}</p>
						{devices.map((d) => (
							<div key={d.id} className="flex items-center gap-2 rounded-md bg-surface px-2.5 py-1.5 text-xs">
								<div className="min-w-0 flex-1">
									<p className="font-medium">{d.label}</p>
									<p className={cn("break-words text-muted-foreground", d.last_error && "text-warning")}>{d.last_error ?? (d.last_ok_at ? t("notifications.lastSent", { ago: timeAgo(d.last_ok_at) }) : t("notifications.notSentYet"))}</p>
								</div>
								<Button variant="ghost" size="icon" className="h-8 w-8 pointer-coarse:size-11" aria-label={t("notifications.remove")} title={t("notifications.remove")} disabled={!!busy} onClick={() => run(d.id, () => endpoints.pushUnsubscribe({ id: d.id }))}>
									<Trash2 />
								</Button>
							</div>
						))}
					</div>
				)}
			</div>
		</Row>
	);
}

/** Voice on this device (docs/voice.md): reading answers to spoken questions aloud, and what the microphone needs. */
function VoiceSetting() {
	const { t } = useTranslation("settings");
	const { data: status } = useStatus();
	const [on, setOn] = useState(readsAloud);
	const https = typeof window !== "undefined" && window.isSecureContext;
	return (
		<Row label={t("voice.title")} search={[t("voice.readAloud"), t("voice.readAloudHelp")]}>
			<div className="space-y-2">
				<div className="flex items-start gap-3">
					<Switch
						id="voice-read-aloud"
						aria-label={t("voice.readAloud")}
						checked={on}
						onCheckedChange={(v) => {
							setReadsAloud(v);
							setOn(v);
						}}
					/>
					<label htmlFor="voice-read-aloud" className="min-w-0 text-sm">
						<span className="font-medium">{t("voice.readAloud")}</span>
						<span className="block text-xs text-muted-foreground">{t("voice.readAloudHelp")}</span>
					</label>
				</div>
				{!https && <p className="text-sm text-muted-foreground">{t("voice.needsHttps")}</p>}
				{https && status && !status.voice && <p className="text-sm text-muted-foreground">{t("voice.noService")}</p>}
			</div>
		</Row>
	);
}

/** Why this device gets no notifications over plain HTTP, what still works, and how to get HTTPS (docs/web-app.md). */
function HttpsHelp() {
	const { t } = useTranslation("settings");
	const channels = useQuery({ queryKey: ["channels"], queryFn: endpoints.channels });
	const linked = channels.data?.filter((c) => c.linked) ?? [];
	return (
		<div className="space-y-1 text-sm text-muted-foreground">
			<p>{t("notifications.needsHttpsInbox")}</p>
			<p>
				{t("notifications.httpsHow")}{" "}
				<a href="https://github.com/4444zyf/Reelix/blob/main/docs/web-app.md" target="_blank" rel="noreferrer noopener" className="text-primary hover:underline">
					{t("notifications.httpsGuide")}
				</a>
			</p>
			<p className="font-mono text-xs">tailscale serve --bg 7878</p>
			{linked.length > 0 && <p>{t("notifications.otherChannels", { channels: linked.map((c) => c.label).join(", ") })}</p>}
		</div>
	);
}

/** Chat apps the owner talks to Reelix from: who is linked and whether answers there may approve (docs/plugins.md §7.4). */
function Channels() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const channels = useQuery({ queryKey: ["channels"], queryFn: endpoints.channels, refetchInterval: 15_000 });
	const [busy, setBusy] = useState<string>();
	const [unlink, setUnlink] = useState<string>();
	const change = async (key: string, fn: () => Promise<unknown>) => {
		setBusy(key);
		try {
			await fn();
			await qc.invalidateQueries({ queryKey: ["channels"] });
		} catch (e) {
			toast({ title: t("channels.notChanged"), description: message(e), variant: "destructive" });
		} finally {
			setBusy(undefined);
		}
	};
	if (channels.isLoading) return <Spinner />;
	if (channels.error) return <ErrorState error={channels.error} onRetry={() => channels.refetch()} />;
	return (
		<Row label={t("channels.title")} help={t("channels.setUpHere")}>
			<div className="space-y-2">
				{!channels.data?.length && <p className="text-sm text-muted-foreground">{t("channels.empty")}</p>}
				{channels.data?.map((c) => (
					<div key={c.id} className="space-y-2 rounded-md bg-surface px-3 py-2">
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-sm font-medium">{c.label}</span>
							<Badge tone={c.linked ? "success" : "muted"}>{c.linked ? t("channels.linked") : t("channels.notLinked")}</Badge>
							{c.linked ? (
								<Button variant="ghost" size="sm" className="ml-auto h-7 px-2 text-xs pointer-coarse:h-11" disabled={!!busy} onClick={() => setUnlink(c.id)}>
									{t("channels.unlink")}
								</Button>
							) : (
								<Button variant="ghost" size="sm" className="ml-auto h-7 px-2 text-xs pointer-coarse:h-11" onClick={() => goTo(`service-${c.id}`)}>
									{t("channels.link")}
								</Button>
							)}
						</div>
						{c.last_error && <p className="break-words text-xs text-warning">{t("channels.sendFailed", { ago: c.last_error_at ? timeAgo(c.last_error_at) : "", error: c.last_error })}</p>}
						{c.linked && (
							<div className="flex items-start gap-3">
								<Switch id={`approve-${c.id}`} aria-label={t("channels.mayApprove")} checked={c.may_approve} disabled={!!busy} onCheckedChange={(on) => void change(c.id, () => endpoints.allowChannelApproval(c.id, on))} />
								<label htmlFor={`approve-${c.id}`} className="min-w-0 text-sm">
									<span className="font-medium">{t("channels.mayApprove")}</span>
									<span className="block text-xs text-muted-foreground">{t("channels.mayApproveHelp")}</span>
								</label>
							</div>
						)}
					</div>
				))}
			</div>
			<ConfirmDialog open={!!unlink} onOpenChange={(o) => !o && setUnlink(undefined)} title={t("channels.unlinkTitle", { channel: unlink })} description={t("channels.unlinkBody")} confirmLabel={t("channels.unlink")} destructive onConfirm={() => change(unlink!, () => endpoints.unlinkChannel(unlink!)).then(() => setUnlink(undefined))} />
		</Row>
	);
}

// ---------------------------------------------------------------- Assistant

/** The preferences note, edited in place; or in chat, when a model can be used. */
function Preferences() {
	const { t } = useTranslation("settings");
	const { askAbout } = useChat();
	const { data: status } = useStatus();
	const qc = useQueryClient();
	const note = useQuery({ queryKey: ["preferences"], queryFn: () => op<{ text: string }>("preferences.show") });
	const [text, setText] = useState<string>();
	const [busy, setBusy] = useState(false);
	useEffect(() => setText(note.data?.text), [note.data?.text]);
	const dirty = text !== undefined && text !== note.data?.text;
	const save = async () => {
		setBusy(true);
		try {
			await runOp("preferences.set", { text: text ?? "" });
			toast({ title: t("field.saved") });
			await qc.invalidateQueries({ queryKey: ["preferences"] });
		} catch (e) {
			toast({ title: t("field.notSaved"), description: message(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};
	return (
		<Row label={t("assistant.preferences")} htmlFor="preferences" help={t("assistant.preferencesHelp")}>
			<form className="space-y-2" onSubmit={(e) => (e.preventDefault(), void save())}>
				<NoteField id="preferences" value={text ?? ""} onChange={(e) => setText(e.target.value)} rows={Math.min(14, Math.max(4, (text ?? "").split("\n").length + 1))} placeholder={t("assistant.preferencesEmpty")} className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
				{!!status?.models.length && (
					<Button type="button" variant="ghost" size="sm" onClick={() => askAbout(t("agent.editPrefsPrompt"))}>
						<MessageSquare /> {t("assistant.editInChat")}
					</Button>
				)}
				<SaveBar dirty={dirty} busy={busy} onSave={() => void save()} onDiscard={() => setText(note.data?.text)} />
			</form>
		</Row>
	);
}

/** A text area described by the help of the row it is in, as `Input` is. */
function NoteField(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
	return <textarea aria-describedby={useFieldHelp()} {...props} />;
}

/** Skills the assistant wrote: the description first; the name and body under Technical details. */
/** Whether the model writes each step's line in the chat itself (docs/2026-11-17-reelix-design.md §7, "Steps in an answer"). Applies at once. */
function DescribeSteps({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	const on = getPath(config, "chat.describe_steps") !== false;
	const change = async (value: boolean) => {
		setBusy(true);
		try {
			await runOp("config.set", { path: "chat.describe_steps", value });
			await qc.invalidateQueries({ queryKey: ["config"] });
		} catch (e) {
			toast({ title: t("field.notSaved"), description: message(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};
	return (
		<Row label={t("assistant.steps")} search={[t("assistant.describeSteps"), t("assistant.describeStepsHelp")]} technical="chat.describe_steps">
			<div className="flex items-start gap-3">
				<Switch id="describe-steps" aria-label={t("assistant.describeSteps")} checked={on} disabled={busy} onCheckedChange={(v) => void change(v)} />
				<label htmlFor="describe-steps" className="min-w-0 text-sm">
					<span className="font-medium">{t("assistant.describeSteps")}</span>
					<span className="block text-xs text-muted-foreground">{t("assistant.describeStepsHelp")}</span>
				</label>
			</div>
		</Row>
	);
}

function Learned() {
	const { t } = useTranslation(["settings", "common"]);
	const qc = useQueryClient();
	const { askAbout } = useChat();
	const { data: status } = useStatus();
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["skills"], queryFn: endpoints.skills });
	const [remove, setRemove] = useState<string>();
	if (isLoading) return <Spinner />;
	if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
	return (
		<Row label={t("assistant.learned")} search={[t("learned.description")]}>
			<div className="space-y-2">
				{!data?.length && <p className="text-sm text-muted-foreground">{t("learned.empty")}</p>}
				{data?.map((s) => (
					<div key={s.name} className="space-y-1 rounded-md bg-surface px-3 py-2">
						<p className="text-sm">{s.description}</p>
						<div className="flex flex-wrap gap-1">
							{!!status?.models.length && (
								<Button variant="ghost" size="sm" className="h-7 px-2 text-xs pointer-coarse:h-11" onClick={() => askAbout(t("learned.changePrompt", { name: s.name }))}>
									<MessageSquare /> {t("learned.changeInChat")}
								</Button>
							)}
							<Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-destructive-foreground pointer-coarse:h-11" onClick={() => setRemove(s.name)}>
								<Trash2 /> {t("learned.delete")}
							</Button>
						</div>
						<Disclosure title={t("form.technical")}>
							<p className="font-mono text-xs">{s.name}</p>
							<pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-well p-3 text-xs text-muted-foreground">{s.body}</pre>
						</Disclosure>
					</div>
				))}
			</div>
			<ConfirmDialog
				open={!!remove}
				onOpenChange={(o) => !o && setRemove(undefined)}
				title={t("learned.deleteTitle", { name: remove })}
				description={t("learned.deleteDescription")}
				destructive
				confirmLabel={t("learned.delete")}
				onConfirm={async () => {
					await runOp("skills.delete", { name: remove });
					await qc.invalidateQueries({ queryKey: ["skills"] });
				}}
			/>
		</Row>
	);
}

/** The sign-in password: each field with its own label, and each error under the field it is about. */
function PasswordForm() {
	const { t } = useTranslation("settings");
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ field: "current" | "next" | "form"; text: string }>();
	return (
		<form
			className="space-y-4"
			noValidate
			onSubmit={async (e) => {
				e.preventDefault();
				setError(undefined);
				if (next.length < 8) return setError({ field: "next", text: t("account.tooShort") });
				setBusy(true);
				try {
					await endpoints.changePassword(current, next);
					setCurrent("");
					setNext("");
					toast({ title: t("account.changed") });
				} catch (err) {
					// The server names its two refusals with a code, each said under its field; anything else (no connection) under the form.
					const code = err instanceof ApiError ? err.code : undefined;
					setError(code === "wrong_current_password" ? { field: "current", text: t("account.wrongCurrent") } : code === "too_short" ? { field: "next", text: t("account.tooShort") } : { field: "form", text: t("account.failed", { error: message(err) }) });
				} finally {
					setBusy(false);
				}
			}}
		>
			<Row width="medium" label={t("account.current")} htmlFor="password-current" error={error?.field === "current" ? error.text : undefined}>
				<Input id="password-current" type="password" autoComplete="current-password" aria-invalid={error?.field === "current" || undefined} value={current} onChange={(e) => setCurrent(e.target.value)} />
			</Row>
			<Row width="medium" label={t("account.new")} htmlFor="password-new" help={t("account.newHelp")} error={error?.field === "next" ? error.text : undefined}>
				<Input id="password-new" type="password" autoComplete="new-password" aria-invalid={error?.field === "next" || undefined} value={next} onChange={(e) => setNext(e.target.value)} />
			</Row>
			<div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
				{error?.field === "form" && (
					<p role="alert" className="mr-auto text-xs text-destructive-foreground">
						{error.text}
					</p>
				)}
				<Button type="submit" disabled={busy || !current || !next}>
					{busy && <Spinner />}
					{t("account.change")}
				</Button>
			</div>
		</form>
	);
}

// ---------------------------------------------------------------- Library → Maintenance (docs/ui-redesign-opus.md §5.8)

const MaintenanceDialog = lazy(() => import("../components/settings/MaintenanceDialog"));

/** The one recovery home: cleanup suggestions, kept and dismissed items, removed files. `?maintenance=open` opens it. */
function MaintenanceSection() {
	const { t } = useTranslation("settings");
	const location = useLocation();
	const navigate = useNavigate();
	const findings = useCuratorFindings();
	const wanted = new URLSearchParams(location.search).get("maintenance") === "open";
	const [open, setOpen] = useState(wanted);
	useEffect(() => {
		if (!wanted) return;
		setOpen(true);
		navigate({ pathname: location.pathname, hash: location.hash }, { replace: true });
	}, [wanted]);
	const looked = findings.meta.looked_at ? new Intl.DateTimeFormat(intlLocale(), { day: "numeric", month: "short" }).format(new Date(findings.meta.looked_at)) : undefined;
	return (
		<Section id="maintenance" icon={<Wrench />} title={t("maintenance.sectionTitle")} description={t("maintenance.sectionDescription")}>
			<Searchable text={[t("maintenance.sectionTitle"), t("maintenance.row"), t("maintenance.title")]}>
				<div className="flex flex-wrap items-center gap-3">
					<p className="min-w-0 flex-1 text-sm text-muted-foreground">
						{t("maintenance.row")}
						{looked ? ` · ${t("maintenance.lastLook", { date: looked })}` : ""}
					</p>
					<Button size="sm" onClick={() => setOpen(true)}>
						<Wrench />
						{t("maintenance.open")}
					</Button>
				</div>
			</Searchable>
			<Suspense fallback={null}>{open && <MaintenanceDialog open={open} onOpenChange={setOpen} />}</Suspense>
		</Section>
	);
}

// ---------------------------------------------------------------- the page: six groups (docs/settings.md, "Settings in groups")

const GROUPS = [
	{ id: "overview", icon: Gauge },
	{ id: "models", icon: Cpu },
	{ id: "connections", icon: Plug },
	{ id: "library", icon: FolderTree },
	{ id: "plugins", icon: Puzzle },
	{ id: "system", icon: SlidersHorizontal },
] as const;
type GroupId = (typeof GROUPS)[number]["id"];
const groupPath = (g: GroupId) => (g === "overview" ? "/settings" : `/settings/${g}`);

/**
 * Per group, what its entry counts: while searching or filtering, the sections it shows; otherwise the things in
 * it that need attention (each counted once, not again for what it holds).
 */
function useGroupCounts(body: React.RefObject<HTMLDivElement | null>, filtering: boolean, ready: boolean) {
	const [counts, setCounts] = useState<Record<string, number>>({});
	useEffect(() => {
		const el = body.current;
		if (!el) return;
		const count = () => {
			const next: Record<string, number> = {};
			for (const g of el.querySelectorAll<HTMLElement>("[data-group]")) {
				next[g.dataset.group!] = filtering
					? [...g.querySelectorAll<HTMLElement>("section[id]")].filter((s) => !s.hidden).length
					: // What "Needs attention" would show: flagged, inside nothing unflagged, and counted once (not again for what it
						// holds); a list of them (Status) counts what it lists.
						[...g.querySelectorAll<HTMLElement>("[data-attention]")].filter((a) => !a.parentElement?.closest("[data-attention], [data-searchable]:not([data-attention])")).reduce((n, a) => n + Number(a.dataset.attentionCount ?? 1), 0);
			}
			setCounts((c) => (JSON.stringify(c) === JSON.stringify(next) ? c : next));
		};
		count();
		const watch = new MutationObserver(count);
		watch.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "data-attention"] });
		return () => watch.disconnect();
	}, [body, filtering, ready]);
	return counts;
}

/** The six groups as one row of tabs under the title (docs/settings.md): no second column beside the app's sidebar. */
function GroupTabs({ active, counts, filtering, onPick }: { active: GroupId; counts: Record<string, number>; filtering: boolean; onPick: (g: GroupId) => void }) {
	const { t } = useTranslation("settings");
	const ref = useRef<HTMLElement>(null);
	// Where the row scrolls (a phone), the current tab is kept in view.
	useEffect(() => {
		ref.current?.querySelector<HTMLElement>("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "center" });
	}, [active]);
	return (
		// Where the row scrolls (a phone), its right edge fades, so a cut-off tab reads as more to scroll to.
		<nav ref={ref} aria-label={t("groups.label")} className="-mx-4 flex gap-1 overflow-x-auto px-4 pb-1 [mask-image:linear-gradient(to_right,black_calc(100%-2.5rem),transparent)] md:-mx-6 md:px-6 md:[mask-image:none]">
			{GROUPS.map(({ id, icon: Icon }) => {
				const n = counts[id] ?? 0;
				const current = !filtering && id === active;
				return (
					<a
						key={id}
						href={groupPath(id)}
						aria-current={current ? "page" : undefined}
						onClick={(e) => {
							e.preventDefault();
							onPick(id);
						}}
						className={cn(
							"flex min-h-10 shrink-0 items-center gap-2.5 rounded-md px-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
							current ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
						)}
					>
						<Icon className="size-4 shrink-0" />
						<span className="whitespace-nowrap">{t(`groups.${id}`)}</span>
						{n > 0 && (
							<span className={cn("ml-auto min-w-5 rounded-full px-1.5 text-center text-[11px] font-semibold tabular-nums leading-5", filtering ? "bg-primary/10 text-primary" : "bg-warning/15 text-warning")} aria-label={t(filtering ? "groups.matches" : "groups.attention", { count: n })}>
								{n}
							</span>
						)}
					</a>
				);
			})}
			{/* A scrolled row of tabs keeps room after its last one, clear of the fade. */}
			<span aria-hidden className="w-8 shrink-0 md:w-2" />
		</nav>
	);
}

function Toolbar({ view, setView, groups }: { view: SettingsView; setView: (v: SettingsView) => void; groups: ReactNode }) {
	const { t } = useTranslation("settings");
	return (
		<div className="space-y-2">
			<div className="flex max-w-5xl flex-wrap items-center gap-2">
				<label className="relative min-w-0 flex-1 basis-56">
					<Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
					<Input type="search" value={view.query} onChange={(e) => setView({ ...view, query: e.target.value })} placeholder={t("search.placeholder")} aria-label={t("search.label")} className="h-10 pl-9" />
				</label>
				<Button type="button" size="sm" variant={view.attention ? "secondary" : "ghost"} aria-pressed={view.attention} className="h-10" onClick={() => setView({ ...view, attention: !view.attention })}>
					<AlertTriangle /> {t("search.attention")}
				</Button>
				<Button type="button" size="sm" variant={view.technical ? "secondary" : "ghost"} aria-pressed={view.technical} className="h-10" onClick={() => setView({ ...view, technical: !view.technical })}>
					{t("search.technical")}
				</Button>
			</div>
			{groups}
		</div>
	);
}

/** Settings (docs/settings.md): six groups, each a set of sections that each save with one Save; search looks through all. */
export function SettingsScreen() {
	const { t } = useTranslation("settings");
	const config = useQuery({ queryKey: ["config"], queryFn: endpoints.config });
	const { data: status } = useStatus();
	const { group } = useParams();
	const navigate = useNavigate();
	const location = useLocation();
	const [view, setView] = useState<SettingsView>({ query: "", attention: false, technical: false });
	const [pending, setPending] = useState<string>();
	const body = useRef<HTMLDivElement>(null);
	const active: GroupId = GROUPS.some((g) => g.id === group) ? (group as GroupId) : "overview";
	const filtering = !!view.query.trim() || view.attention;
	const counts = useGroupCounts(body, filtering, !!config.data);
	const c = (config.data?.config ?? {}) as Record<string, unknown>;

	// Going to a part of Settings: open the group that holds it (all are mounted, only hidden), then scroll there.
	const open = (id: string) => {
		const el = document.getElementById(id);
		if (!el) return false;
		const holder = el.closest<HTMLElement>("[data-group]")?.dataset.group as GroupId | undefined;
		if (holder && holder !== active && !filtering) navigate(`${groupPath(holder)}#${id}`);
		else history.replaceState(null, "", `${location.pathname}#${id}`);
		setPending(id);
		return true;
	};
	useEffect(() => {
		const on = (e: Event) => void open((e as CustomEvent<string>).detail);
		window.addEventListener(GO_TO, on);
		return () => window.removeEventListener(GO_TO, on);
	});
	// What it goes to may be folded (a Connections card opens itself on the same event): wait a few frames for it.
	useEffect(() => {
		if (!pending) return;
		let frame = 0;
		let tries = 0;
		const go = () => {
			const el = document.getElementById(pending);
			if (el && !el.closest("[hidden]")) {
				setPending(undefined);
				el.scrollIntoView({ behavior: "smooth", block: "start" });
				el.querySelector<HTMLElement>("input, select, textarea, button")?.focus({ preventScroll: true });
			} else if (++tries < 30) frame = requestAnimationFrame(go);
			else setPending(undefined);
		};
		go();
		return () => cancelAnimationFrame(frame);
	}, [pending, active, filtering]);
	// A link to a part of the page (/settings#service-qbittorrent) lands there once it has loaded (cards load their own data).
	useEffect(() => {
		const id = location.hash.slice(1);
		if (!config.data || !id) return;
		let tries = 0;
		const timer = setInterval(() => (open(id) || ++tries > 30) && clearInterval(timer), 100);
		return () => clearInterval(timer);
	}, [!!config.data, location.hash]);

	const pick = (g: GroupId) => {
		if (filtering) document.querySelector(`[data-group="${g}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
		else navigate(groupPath(g));
	};
	const sections: Record<GroupId, ReactNode> = {
		overview: (
			<>
				<StatusSection warning={config.data?.warning ?? status?.configWarning} />
				{/* Measured only while Overview is the open group: the other groups stay mounted, hidden (docs/ui-rearchitecture.md §8.1). */}
				<Section id="storage" icon={<HardDrive />} title={t("storage.title")} description={t("storage.description")}>
					<Searchable text={[t("storage.title"), t("storage.description")]}>
						<StorageReadout enabled={active === "overview"} onMaintenance={() => navigate("/settings/library?maintenance=open")} />
					</Searchable>
				</Section>
				<Section id="doctor" icon={<Stethoscope />} title={t("doctor.title")} description={t("doctor.description")}>
					<Searchable text={[t("doctor.title"), t("doctor.description")]}>
						<Doctor />
					</Searchable>
				</Section>
			</>
		),
		models: (
			<>
				<ModelsSection config={c} />
				<LimitsSection config={c} />
			</>
		),
		connections: (
			<>
				<Section bare id="services" icon={<Plug />} title={t("services.title")} description={t("services.descriptionCards")}>
					<Services config={c} />
				</Section>
				<ProxySection config={c} />
				<Section id="notifications" icon={<Bell />} title={t("notifications.title")} description={t("notifications.description")}>
					<Notifications />
					<VoiceSetting />
					<Channels />
				</Section>
			</>
		),
		library: (
			<>
				<FoldersSection config={c} />
				<MaintenanceSection />
				<SubtitlesSection config={c} />
				<PlaybackSection config={c} />
			</>
		),
		plugins: (
			<>
				<Section id="plugins" icon={<Puzzle />} title={t("plugins.title")} description={t("plugins.description")}>
					<Plugins />
					<HookOrder />
				</Section>
				<Section id="standing" icon={<ShieldCheck />} title={t("standing.title")} description={t("standing.description")}>
					<StandingApprovals />
				</Section>
			</>
		),
		system: (
			<>
				<AppearanceSection />
				<Section id="assistant" icon={<Bot />} title={t("assistant.title")} description={t("assistant.description")}>
					<Preferences />
					<DescribeSteps config={c} />
					<Learned />
				</Section>
				<Section id="account" icon={<Lock />} title={t("account.title")} description={t("account.description")}>
					<PasswordForm />
				</Section>
				<FilmNightSection config={c} />
				<AdvancedSection config={c} summary={config.data?.summary} />
			</>
		),
	};
	return (
		<Screen
			title={t("title")}
			subtitle={t("subtitle")}
			toolbar={<Toolbar view={view} setView={setView} groups={<GroupTabs active={active} counts={counts} filtering={filtering} onPick={pick} />} />}
		>
			{config.isLoading ? (
				<Loading />
			) : config.error ? (
				<ErrorState error={config.error} onRetry={() => config.refetch()} />
			) : (
				<SettingsViewProvider value={view}>
					{/* One readable column, however wide the screen (#14). */}
					<div className="max-w-5xl">
						{/* While a form's Save bar sticks to the bottom, a field focused in that form scrolls clear of it (WCAG 2.4.11). */}
						<div ref={body} className="min-w-0 space-y-8 [&_form:has([data-save-bar])_*]:scroll-mb-24">
							{GROUPS.map((g) => (
								<div key={g.id} data-group={g.id} hidden={!filtering && g.id !== active} className="scroll-mt-40 space-y-4">
									{filtering && !!counts[g.id] && <h2 className="display text-xl">{t(`groups.${g.id}`)}</h2>}
									{sections[g.id]}
								</div>
							))}
							{filtering && <NothingFound attention={view.attention} query={!!view.query.trim()} />}
						</div>
					</div>
				</SettingsViewProvider>
			)}
		</Screen>
	);
}

/** Shown under the groups while searching or filtering; visible only when every section is hidden. */
function NothingFound({ attention, query }: { attention: boolean; query: boolean }) {
	const { t } = useTranslation("settings");
	const [none, setNone] = useState(false);
	useEffect(() => {
		const check = () => setNone(![...document.querySelectorAll<HTMLElement>("[data-group] section[id]")].some((s) => !s.hidden));
		check();
		const watch = new MutationObserver(check);
		watch.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
		return () => watch.disconnect();
	}, []);
	if (!none) return null;
	return (
		<p className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
			<Film className="size-4" /> {!query ? t("search.nothingNeedsAttention") : attention ? t("search.nothingWithAttention") : t("search.nothing")}
		</p>
	);
}
