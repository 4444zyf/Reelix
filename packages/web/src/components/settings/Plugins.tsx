import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ArrowRight, ChevronDown, ChevronRight, MessageSquare, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { endpoints, op, runOp } from "../../lib/api";
import { addEntry, draftKey, freshDrafts, removeEntry, type EntryDrafts } from "../../lib/entry-drafts";
import { useStatus } from "../../app/Sidebar";
import { useChat } from "../../lib/chat";
import type { PluginInfo, PluginReview, PluginSettings, SettingSchema } from "../../lib/types";
import { formatDateTime } from "../../lib/utils";
import { Badge } from "../common/Badge";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { ErrorState, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { NumberField } from "../ui/number-field";
import { Select } from "../ui/select";
import { Switch } from "../ui/switch";
import { Checkbox, Disclosure, FormName, Row, SaveBar, Searchable, SecretBadge, SecretInput, Technical, goTo, usdCap, useSettingsView } from "./form";
import { InstallBox, InstalledActions, RestartBanner, ReviewDialog } from "./PluginInstall";

const PLUGIN_TONE = { active: "success", waiting: "warning", failed: "danger", disabled: "muted", installed: "warning", incompatible: "danger", changed: "danger" } as const;
/** Not loaded until the owner acts: approve, approve again, or update (docs/plugins.md §13.3). */
const HELD = ["installed", "incompatible", "changed"];
const SHOW_WHEN = "x-reelix-show-when";
const OPTIONS_FROM = "x-reelix-options-from";
const ADVANCED = "x-reelix-advanced";
const REQUIRED = "x-reelix-required";
const ON_PAGE = "x-reelix-on-page";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Whether a plugin needs the owner: it failed, waits, or misses something it cannot work without. */
export const pluginNeedsAttention = (p: PluginInfo) => p.state === "failed" || p.state === "waiting" || HELD.includes(p.state) || p.needsSetup.length > 0;

/** The plugin's settings and secrets, read once per language. */
export function usePluginSettings(id: string) {
	const { i18n } = useTranslation();
	return useQuery({ queryKey: ["plugin-settings", id, i18n.language], queryFn: () => endpoints.pluginSettings(id, i18n.language) });
}

// ---------------------------------------------------------------- the generated form (docs/plugins.md §12.2)

/** A value with the schema's defaults filled in, for a new entry of a list. */
export function withDefaults(schema: SettingSchema | undefined, value: unknown): unknown {
	if (value === undefined && schema && "default" in schema) value = structuredClone(schema.default);
	if (schema?.type === "object" && schema.properties && value && typeof value === "object" && !Array.isArray(value)) {
		const out = { ...(value as Record<string, unknown>) };
		for (const [k, s] of Object.entries(schema.properties)) {
			const v = withDefaults(s, out[k]);
			if (v !== undefined) out[k] = v;
		}
		return out;
	}
	return value;
}

const choices = (s: SettingSchema): unknown[] | undefined => s.enum ?? (s.anyOf?.every((x) => "const" in x) ? s.anyOf.map((x) => x.const) : undefined);

/** What the form keeps besides the values: the revision it was loaded at, secrets typed in, and which entry of a list each row was. */
type Extra = EntryDrafts & { revision: string };

type FieldCtx = { data: PluginSettings; errors: Record<string, string>; extra: Extra; setExtra: (f: (x: Extra) => Extra) => void };

/** How wide a plugin's field may grow (docs/settings.md, Rows): an address gets the room, a name or a choice less. */
function fieldWidth(key: string, schema: SettingSchema): "short" | "medium" | "default" | "wide" {
	if (schema.type === "number" || schema.type === "integer" || schema.type === "boolean") return "short";
	if (schema.type === "array") return schema.items?.type === "object" ? "wide" : "default";
	return /url|address|path|folder|dir/i.test(key) ? "default" : "medium";
}

function SettingField({ ctx, path, schema, value, onChange, siblings }: { ctx: FieldCtx; path: (string | number)[]; schema: SettingSchema; value: unknown; onChange: (v: unknown) => void; siblings: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const { data, errors } = ctx;
	const plugin = data.id;
	const key = path.filter((p) => typeof p === "string").join(".");
	const name = String(path[path.length - 1]);
	const label = data.strings[`settings.${key}`] ?? name.replace(/_/g, " ");
	const help = data.strings[`settings.${key}_help`];
	const error = errors[`/${path.join("/")}`];
	const id = `setting-${plugin}-${path.join("-")}`;
	const when = schema[SHOW_WHEN];
	const optionsFrom = schema[OPTIONS_FROM];
	const options = useQuery({ queryKey: ["plugin-options", plugin, optionsFrom], queryFn: () => op<{ value: string; label: string }[]>(`${plugin}.${optionsFrom}`), enabled: !!optionsFrom, retry: false });
	if (when && siblings[when.field] !== when.equals) return null;
	const missing = schema[REQUIRED] && (value === undefined || value === "" || (Array.isArray(value) && !value.length));

	const listed = choices(schema);
	let control: ReactNode;
	if (optionsFrom && !options.data) {
		// The options come from the plugin's code: while it cannot answer, the value is named, never shown raw.
		const named = data.strings[`settings.${key}_${String(value)}`];
		control = (
			<Select id={id} disabled value="" placeholder={options.isLoading ? t("form.loading") : (named ?? t("form.optionsWhenOn"))} onValueChange={() => {}} options={[]} className="flex-1" />
		);
	} else if (optionsFrom || listed) {
		const list = optionsFrom ? options.data! : listed!.map((v) => ({ value: String(v), label: data.strings[`settings.${key}_${String(v)}`] ?? String(v) }));
		control = (
			<Select id={id} value={value === undefined ? "" : String(value)} onValueChange={onChange} options={list} className="flex-1" />
		);
	} else if (schema.type === "boolean") {
		control = <Switch id={id} aria-label={label} checked={!!value} onCheckedChange={(v) => onChange(v)} />;
	} else if (schema.type === "number" || schema.type === "integer") {
		control = <NumberField id={id} value={typeof value === "number" || typeof value === "string" ? value : undefined} min={schema.minimum} max={schema.maximum} integer={schema.type === "integer"} onChange={onChange} />;
	} else if (schema.type === "array" && schema.items?.type === "object") {
		control = <EntryList ctx={ctx} path={path} schema={schema} value={value} onChange={onChange} />;
	} else if (schema.type === "array") {
		const words = Array.isArray(value) ? (value as unknown[]).map(String).join(", ") : "";
		control = <ListInput id={id} value={words} onChange={(text) => onChange(text.split(",").map((x) => x.trim()).filter(Boolean))} />;
	} else {
		control = <Input id={id} value={value === undefined ? "" : String(value)} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)} />;
	}
	return (
		<Row label={label} htmlFor={id} help={help} error={error} width={fieldWidth(key, schema)} technical={`plugins.${plugin}.${path.join(".")}`} badge={missing ? <Badge tone="warning">{t("form.needed")}</Badge> : undefined} attention={!!missing}>
			<div className="flex gap-2">{control}</div>
		</Row>
	);
}

/** A list of entries (Jackett's servers); a secret declared per entry is a field of its entry. */
function EntryList({ ctx, path, schema, value, onChange }: { ctx: FieldCtx; path: (string | number)[]; schema: SettingSchema; value: unknown; onChange: (v: unknown) => void }) {
	const { t } = useTranslation("settings");
	const listKey = String(path[0]);
	const entries = Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
	const full = schema.maxItems !== undefined && entries.length >= schema.maxItems;
	const perEntry = ctx.data.perEntry.filter((s) => s.per === listKey);
	const uids = ctx.extra.uids[listKey] ?? entries.map((_, i) => i);
	const savedRows = ctx.data.secrets.filter((s) => s.per === listKey);
	return (
		<div className="min-w-0 flex-1 space-y-2">
			{entries.map((entry, i) => {
				const uid = uids[i] ?? i;
				// A saved entry keeps its index as its id until saved again; a new one has no secret yet.
				const saved = (name: string) => savedRows.find((r) => r.name === name && r.entry === uid);
				return (
					<div key={uid} className="space-y-3 border-t border-line pt-3 first:border-t-0 first:pt-0">
						<div className="flex items-center justify-between">
							<span className="text-xs text-muted-foreground">#{i + 1}</span>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="h-7 px-2 text-xs pointer-coarse:h-11"
								onClick={() => {
									onChange(entries.filter((_, j) => j !== i));
									if (perEntry.length) ctx.setExtra((x) => removeEntry(x, listKey, i));
								}}
							>
								<Trash2 /> {t("plugins.removeEntry")}
							</Button>
						</div>
						{Object.entries(schema.items!.properties ?? {}).map(([k, s]) => (
							<SettingField key={k} ctx={ctx} path={[...path, i, k]} schema={s} value={entry?.[k]} siblings={entry ?? {}} onChange={(v) => onChange(entries.map((e, j) => (j === i ? { ...e, [k]: v } : e)))} />
						))}
						{perEntry.map(({ name: n, required }) => {
							const set = !!saved(n)?.set;
							const draft = draftKey(listKey, uid, n);
							return (
								<Row key={n} label={ctx.data.strings[`secrets.${n}`] ?? n} htmlFor={`secret-plugins.${ctx.data.id}.${listKey}.${i}.${n}`} technical={`plugins.${ctx.data.id}.${listKey}.${i}.${n}`} badge={<SecretBadge set={set || !!ctx.extra.secrets[draft]} required={required} />} attention={required && !set}>
									<SecretInput id={`secret-plugins.${ctx.data.id}.${listKey}.${i}.${n}`} set={set} value={ctx.extra.secrets[draft]} required={required} onChange={(v) => ctx.setExtra((x) => ({ ...x, secrets: { ...x.secrets, [draft]: v } }))} />
								</Row>
							);
						})}
					</div>
				);
			})}
			<Button
				type="button"
				variant="outline"
				size="sm"
				disabled={full}
				onClick={() => {
					onChange([...entries, withDefaults(schema.items, {})]);
					if (perEntry.length) ctx.setExtra((x) => addEntry(x, listKey));
				}}
			>
				<Plus /> {t("plugins.addEntry")}
			</Button>
		</div>
	);
}

/**
 * A setting that is set on the plugin's own screen (`SETTINGS.onPage`, docs/plugins.md §12.2): its name, what it is,
 * and the way there. Tracker accounts' sites are the first: Reelix's own form on that page adds and edits them.
 */
function SetOnPage({ data, name }: { data: PluginSettings; name: string }) {
	const { t } = useTranslation("settings");
	const plugins = useQuery({ queryKey: ["plugins"], queryFn: endpoints.plugins });
	const page = plugins.data?.find((p) => p.id === data.id)?.screen?.title;
	return (
		<Row label={data.strings[`settings.${name}`] ?? name.replace(/_/g, " ")} help={data.strings[`settings.${name}_help`]} technical={`plugins.${data.id}.${name}`}>
			<Button asChild variant="outline" size="sm">
				<Link to={`/plugins/${encodeURIComponent(data.id)}`}>
					<ArrowRight /> {page ? t("plugins.setUpOn", { page }) : t("plugins.setUpOnPage")}
				</Link>
			</Button>
		</Row>
	);
}

/** A comma-separated list, kept as typed until the field is left. */
function ListInput({ id, value, onChange }: { id: string; value: string; onChange: (text: string) => void }) {
	const [text, setText] = useState(value);
	useEffect(() => setText(value), [value]);
	return <Input id={id} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(text)} />;
}

/** Settings of config.yaml that belong in the same card (a provider's path map): saved with the same Save. */
export type AlsoInForm = { node: ReactNode; dirty: boolean; save: () => Promise<void>; discard: () => void };

/** Secrets shown in groups (one per subtitle site): a heading, a line about it, and the secrets whose names it claims. */
export type SecretGroup = { id: string; title: ReactNode; note?: ReactNode; owns: (secret: string) => boolean };

/**
 * A plugin's settings and secrets as one form with one Save (docs/settings.md, "Forms and saving"): the plugin
 * restarts once. Fields marked advanced go under Advanced; secrets it makes itself show as a state.
 */
export function PluginForm({ data, footer, also, groups, onSaved }: { data: PluginSettings; footer?: ReactNode; also?: AlsoInForm; groups?: SecretGroup[]; onSaved?: (state: PluginInfo["state"]) => void }) {
	const { t } = useTranslation(["settings", "common"]);
	const qc = useQueryClient();
	const schema = data.schema;
	const lists = [...new Set(data.perEntry.map((s) => s.per))];
	const fresh = (): Extra => ({ revision: data.revision, ...freshDrafts(Object.fromEntries(lists.map((k) => [k, Array.isArray(data.values[k]) ? (data.values[k] as unknown[]).length : 0]))) });
	const [values, setValues] = useState(data.values);
	const [extra, setExtra] = useState<Extra>(fresh);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const savedKey = JSON.stringify([data.revision, data.values, data.secrets]);
	useEffect(() => {
		setValues(data.values);
		setExtra(fresh());
	}, [savedKey]);
	const secretsTyped = Object.entries(extra.secrets).filter(([, v]) => v !== undefined && v !== "");
	const own = !same(values, data.values) || secretsTyped.length > 0;
	const dirty = own || !!also?.dirty;
	const plain = data.secrets.filter((s) => !s.per);
	const all = Object.entries(schema?.properties ?? {});
	const onPage = all.filter(([, s]) => s[ON_PAGE]);
	const fields = all.filter(([, s]) => !s[ON_PAGE]);
	const ctx: FieldCtx = { data, errors, extra, setExtra };

	const save = async () => {
		setBusy(true);
		try {
			if (also?.dirty) await also.save();
			if (!own) return;
			// Per-entry secrets get the entry's index now; each list says where its entries were before.
			const secrets: Record<string, string | null> = {};
			const origins: Record<string, (number | null)[]> = {};
			for (const k of lists) {
				const before = Array.isArray(data.values[k]) ? (data.values[k] as unknown[]).length : 0;
				const uids = extra.uids[k] ?? [];
				origins[k] = uids.map((u) => (u < before ? u : null));
			}
			for (const [key, v] of secretsTyped) {
				const m = /^([^#]+)#(\d+)\.(.+)$/.exec(key);
				if (!m) secrets[key] = v as string | null;
				else {
					const index = (extra.uids[m[1]!] ?? []).indexOf(Number(m[2]));
					if (index >= 0) secrets[`${m[1]}.${index}.${m[3]}`] = v as string | null;
				}
			}
			const r = await endpoints.configurePlugin(data.id, { revision: extra.revision, ...(schema ? { settings: values } : {}), ...(Object.keys(secrets).length ? { secrets } : {}), ...(Object.keys(origins).length ? { origins } : {}) });
			setErrors(Object.fromEntries((r.errors ?? []).map((e) => [e.path, e.message])));
			toast({ title: t(r.result === "applied" ? "plugins.saved" : "plugins.notSaved", { id: data.id }), description: r.next, variant: r.result === "applied" ? undefined : "destructive" });
			if (r.result === "applied") await qc.invalidateQueries({ queryKey: ["plugin-settings", data.id] });
			await qc.invalidateQueries({ queryKey: ["plugins"] });
			if (r.result === "applied") onSaved?.(r.state);
			qc.invalidateQueries({ queryKey: ["status"] });
		} catch (e) {
			toast({ title: t("plugins.notSaved", { id: data.id }), description: message(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};

	const secretRow = (s: PluginSettings["secrets"][number]) => {
		const label = data.strings[`secrets.${s.name}`] ?? s.name;
		if (s.managed)
			return (
				<Row key={s.key} label={label} technical={s.key}>
					<p className="flex min-h-10 items-center text-sm text-muted-foreground">{data.strings[`secrets.${s.name}_${s.set ? "set" : "unset"}`] ?? t(s.set ? "form.managedSet" : "form.managedNotYet")}</p>
				</Row>
			);
		return (
			<Row key={s.key} width="medium" label={label} htmlFor={`secret-${s.key}`} technical={s.key} badge={<SecretBadge set={s.set} required={s.required} />} attention={s.required && !s.set}>
				<SecretInput id={`secret-${s.key}`} set={s.set} required={s.required} value={extra.secrets[s.name]} onChange={(v) => setExtra((x) => ({ ...x, secrets: { ...x.secrets, [s.name]: v } }))} />
			</Row>
		);
	};
	const grouped = (s: PluginSettings["secrets"][number]) => !!groups?.some((g) => g.owns(s.name));
	const field = ([k, s]: [string, SettingSchema]) => <SettingField key={k} ctx={ctx} path={[k]} schema={s} value={values[k]} siblings={values} onChange={(v) => setValues((old) => ({ ...old, [k]: v }))} />;
	// Fields marked advanced fold under Advanced only below others: alone (Bangumi's, Browser's), they are the settings.
	const foldAdvanced = fields.some(([, s]) => !s[ADVANCED]) || plain.some((s) => !s.managed) || !!also || !!groups?.length;
	const advanced = fields.filter(([, s]) => s[ADVANCED]);
	if (!all.length && !data.secrets.length) return data.note ? <p className="text-xs text-muted-foreground">{data.note}</p> : null;
	return (
		<form
			className="space-y-4"
			// Reelix checks the values against the schema and says what is wrong; the browser does not stop the form first.
			noValidate
			onSubmit={(e) => {
				e.preventDefault();
				void save();
			}}
		>
			{also?.node}
			{onPage.map(([k]) => (
				<SetOnPage key={k} data={data} name={k} />
			))}
			{fields.filter(([, s]) => !s[ADVANCED]).map(field)}
			{plain.filter((s) => !grouped(s)).map(secretRow)}
			{groups?.map((g) => (
				<Searchable key={g.id} text={[typeof g.title === "string" ? g.title : g.id]}>
					<div className="space-y-3 rounded-md bg-well p-3">
						<div>
							<div className="flex flex-wrap items-center gap-2 text-sm font-medium">{g.title}</div>
							{g.note && <div className="text-xs text-muted-foreground">{g.note}</div>}
						</div>
						{plain.filter((s) => g.owns(s.name)).map(secretRow)}
					</div>
				</Searchable>
			))}
			{advanced.length > 0 && (foldAdvanced ? <Disclosure title={t("form.advanced")}>{advanced.map(field)}</Disclosure> : advanced.map(field))}
			{errors["/"] && <p className="text-xs text-destructive-foreground">{errors["/"]}</p>}
			{footer}
			{(fields.length > 0 || plain.some((s) => !s.managed) || also) && (
				<SaveBar
					dirty={dirty}
					busy={busy}
					onSave={() => void save()}
					onDiscard={() => {
						also?.discard();
						setValues(data.values);
						setExtra(fresh());
						setErrors({});
					}}
				/>
			)}
		</form>
	);
}

/** Buttons that run one of the plugin's operations, such as "test" or "pair". What it answers is shown as it is. */
function PluginButtons({ data }: { data: PluginSettings }) {
	const { t } = useTranslation("settings");
	const [busy, setBusy] = useState<string>();
	const [answer, setAnswer] = useState<string>();
	const buttons = data.buttons;
	if (!buttons.length) return null;
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap gap-2">
				{buttons.map((name) => {
					const label = data.strings[`buttons.${name.slice(data.id.length + 1)}`] ?? name;
					return (
						<Button
							key={name}
							type="button"
							variant="outline"
							disabled={!!busy}
							onClick={async () => {
								setBusy(name);
								try {
									setAnswer((await runOp(name)).text);
								} catch (e) {
									toast({ title: t("plugins.buttonFailed", { label }), description: message(e), variant: "destructive" });
								} finally {
									setBusy(undefined);
								}
							}}
						>
							{busy === name && <Spinner />}
							{label}
						</Button>
					);
				})}
			</div>
			{answer && <pre className="whitespace-pre-wrap break-words rounded-md bg-well p-3 text-xs">{answer}</pre>}
		</div>
	);
}

function TrialResult({ p }: { p: PluginInfo }) {
	const { t } = useTranslation("settings");
	const r = p.trialResult;
	if (!r?.calls)
		return (
			<p className="text-xs text-muted-foreground" data-testid={`trial-${p.id}`}>
				{t("plugins.trialNone")}
			</p>
		);
	const parts = [r.hidden ? t("plugins.trialHidden", { count: r.hidden }) : "", r.firstChanged ? t("plugins.trialFirst", { count: r.firstChanged }) : "", r.changed - r.firstChanged > 0 ? t("plugins.trialChanged", { count: r.changed }) : ""].filter(Boolean);
	return (
		<p className="text-xs" data-testid={`trial-${p.id}`}>
			{t("plugins.trialSince", { count: r.calls, since: formatDateTime(r.since) })} {parts.join("; ") || t("plugins.trialNothing")}
		</p>
	);
}

function Toggle({ id, on, disabled, onChange, title, help, children }: { id: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void; title: string; help: string; children?: ReactNode }) {
	return (
		<div className="flex items-start gap-3">
			<Switch id={id} aria-label={title} checked={on} disabled={disabled} onCheckedChange={onChange} />
			<label htmlFor={id} className="min-w-0 space-y-1 text-sm">
				<span className="font-medium">{title}</span>
				<span className="block text-xs text-muted-foreground">{help}</span>
				{children}
			</label>
		</div>
	);
}

/** Change how a plugin runs: what the change does is told, and the lists read again. */
function usePluginChange(p: PluginInfo) {
	const qc = useQueryClient();
	return async (fn: () => Promise<{ next: string }>) => {
		try {
			toast({ title: p.name, description: (await fn()).next });
		} catch (e) {
			toast({ title: p.name, description: message(e), variant: "destructive" });
		} finally {
			await qc.invalidateQueries({ queryKey: ["plugins"] });
			qc.invalidateQueries({ queryKey: ["plugin-hooks"] });
		}
	};
}

/** How a plugin runs, for those who need it: trial, prompt text in jobs, its own process, typed tools (docs/plugins.md §12.1). */
export function PluginAdvanced({ p }: { p: PluginInfo }) {
	const { t } = useTranslation("settings");
	const change = usePluginChange(p);
	const parts = [
		p.hooks.length > 0 && (
			<Toggle key="trial" id={`trial-${p.id}`} on={p.trial} onChange={(on) => void change(() => endpoints.setPluginTrial(p.id, on))} title={t("plugins.trial")} help={t("plugins.trialHelp")}>
				{(p.trial || !!p.trialResult?.calls) && <TrialResult p={p} />}
			</Toggle>
		),
		p.jobPrompt !== undefined && <Toggle key="job" id={`job-prompt-${p.id}`} on={p.jobPrompt} onChange={(on) => void change(() => endpoints.setPluginJobPrompt(p.id, on))} title={t("plugins.jobPrompt")} help={t("plugins.jobPromptHelp")} />,
		p.kind === "plugin" && (
			<Toggle
				key="runtime"
				id={`runtime-${p.id}`}
				on={p.runtime === "process"}
				disabled={!p.processAllowed && p.runtime !== "process"}
				onChange={(on) => void change(() => endpoints.setPluginRuntime(p.id, on ? "process" : "in-process"))}
				title={t("plugins.runtime")}
				help={p.processAllowed ? t("plugins.runtimeHelp", { default: t(p.runtimeDefault === "process" ? "plugins.runtimeProcess" : "plugins.runtimeInProcess") }) : t("plugins.runtimeNotPossible")}
			/>
		),
		p.tools.length > 0 && <Toggle key="tools" id={`tools-${p.id}`} on={p.toolsOn} onChange={(on) => void change(() => endpoints.setPluginTools(p.id, on))} title={t("plugins.tools")} help={t("plugins.toolsHelp", { tools: p.tools.join(", ") })} />,
	].filter(Boolean);
	if (!parts.length) return null;
	return <Disclosure title={t("plugins.howItRuns")}>{parts}</Disclosure>;
}

/** What a plugin is, for operators: id, version, what it provides, listens to and runs. */
export function PluginTechnical({ p }: { p: PluginInfo }) {
	const { t } = useTranslation("settings");
	const rows = [
		[t("plugins.idVersion"), [`${p.id} ${p.version}`]],
		[t("plugins.provides"), p.provides],
		[t("plugins.operations"), p.operations],
		[t("plugins.jobs"), p.jobs],
		[t("plugins.events"), p.events],
		[t("plugins.runs"), p.runs],
		[t("plugins.skills"), p.skills],
		[t("plugins.toolIds"), p.tools],
		[t("plugins.hooksLabel"), p.hooks],
	] as const;
	return (
		// Not "Technical details": that is the page's own switch, one level up.
		<Disclosure title={t("plugins.internals")}>
			<dl className="grid gap-1 text-xs sm:grid-cols-[160px_1fr]">
				{rows
					.filter(([, v]) => v.length)
					.map(([label, v]) => (
						<div key={label} className="contents">
							<dt className="text-muted-foreground">{label}</dt>
							<dd className="break-words font-mono">{v.join(", ")}</dd>
						</div>
					))}
			</dl>
		</Disclosure>
	);
}

const ROLES = ["chat", "background", "glossary", "translate", "review"] as const;

/**
 * A plugin's use of the owner's models: spend today, its daily budget, the roles it may use (docs/plugins.md §10.2).
 * Shown with its settings, not under How it runs: for a plugin such as Subtitle translation it is the setting.
 */
export function ModelUse({ p }: { p: PluginInfo }) {
	const { t } = useTranslation("settings");
	const change = usePluginChange(p);
	const m = p.model!;
	const { data: status } = useStatus();
	const [budget, setBudget] = useState<number | string | undefined>(m.budgetUsd);
	const set = (input: Record<string, unknown>) => change(() => op<{ next: string }>("plugin.model", { id: p.id, ...input }));
	return (
		<div className="space-y-2 text-sm">
			<p className="font-medium">{t("plugins.model.title")}</p>
			<p className={`text-xs ${m.reached ? "text-warning" : "text-muted-foreground"}`}>
				{m.unmetered ? t("plugins.model.spentUnmetered", { usd: m.spentUsd.toFixed(2), tokens: m.tokens, background: usdCap(status?.spend.capUsd) }) : t("plugins.model.spent", { usd: m.spentUsd.toFixed(2), budget: usdCap(m.budgetUsd), tokens: m.tokens })}
				{m.reached && ` ${t("plugins.model.reached")}`}
			</p>
			<div className="flex items-center gap-3">
				<Switch id={`unmetered-${p.id}`} aria-label={t("plugins.model.unmetered")} checked={m.unmetered} onCheckedChange={(on) => void set({ unmetered: on })} />
				<label htmlFor={`unmetered-${p.id}`} className="text-xs">
					{t("plugins.model.unmetered")}
				</label>
			</div>
			{!m.unmetered && (
				<form
					className="flex items-center gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (typeof budget === "number") void set({ daily_usd: budget });
					}}
				>
					<label htmlFor={`budget-${p.id}`} className="text-xs">
						{t("plugins.model.budget")}
					</label>
					<NumberField id={`budget-${p.id}`} className="w-40" min={0} step={0.05} zeroLabel={t("plugins.model.unlimited")} value={budget} onChange={setBudget} />
					<Button type="submit" size="sm" variant="outline" disabled={typeof budget !== "number" || budget === m.budgetUsd}>
						{t("plugins.model.save")}
					</Button>
				</form>
			)}
			<div className="flex flex-wrap items-center gap-x-4 text-xs">
				<span>{t("plugins.model.roles")}</span>
				{ROLES.filter((r) => r !== "background").map((r) => (
					<label key={r} className="flex min-h-9 items-center gap-2 text-sm pointer-coarse:min-h-11">
						<Checkbox checked={m.roles.includes(r)} onChange={(e) => void set({ roles: e.target.checked ? [...m.roles, r] : m.roles.filter((x) => x !== r) })} />
						{t(`models.role.${r}`)}
					</label>
				))}
			</div>
		</div>
	);
}

/** The order plugins run in, per pipeline hook; the owner's to change (docs/plugins.md §8). */
export function HookOrder() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const { data } = useQuery({ queryKey: ["plugin-hooks"], queryFn: endpoints.pluginHooks });
	const [busy, setBusy] = useState(false);
	const hooks = (data ?? []).filter((h) => h.mode === "pipeline" && h.plugins.length > 1);
	if (!hooks.length) return null;
	const move = async (hook: string, order: string[]) => {
		setBusy(true);
		try {
			toast({ title: hook, description: (await endpoints.setHookOrder(hook, order)).next });
		} catch (e) {
			toast({ title: hook, description: message(e), variant: "destructive" });
		} finally {
			setBusy(false);
			await qc.invalidateQueries({ queryKey: ["plugin-hooks"] });
		}
	};
	return (
		<Row label={t("plugins.hookOrder")} help={t("plugins.hookOrderHelp")}>
			<div className="space-y-2">
				{hooks.map((h) => {
					const ids = h.plugins.map((x) => x.plugin);
					const swap = (i: number, j: number) => {
						const next = [...ids];
						[next[i], next[j]] = [next[j]!, next[i]!];
						void move(h.hook, next);
					};
					return (
						<div key={h.hook} data-testid={`hook-${h.hook}`}>
							<p className="font-mono text-xs text-muted-foreground">{h.hook}</p>
							<ol className="space-y-1">
								{h.plugins.map((x, i) => (
									<li key={x.plugin} className="flex items-center gap-2 text-sm">
										<span className="w-5 text-right text-xs text-muted-foreground">{i + 1}.</span>
										<span>{x.plugin}</span>
										{x.trial && <Badge tone="warning">{t("plugins.inTrial")}</Badge>}
										<Button variant="ghost" size="icon" className="h-7 w-7 pointer-coarse:size-11" aria-label={t("plugins.moveUp", { id: x.plugin })} disabled={busy || i === 0} onClick={() => swap(i, i - 1)}>
											<ArrowUp />
										</Button>
										<Button variant="ghost" size="icon" className="h-7 w-7 pointer-coarse:size-11" aria-label={t("plugins.moveDown", { id: x.plugin })} disabled={busy || i === h.plugins.length - 1} onClick={() => swap(i, i + 1)}>
											<ArrowDown />
										</Button>
									</li>
								))}
							</ol>
						</div>
					);
				})}
			</div>
		</Row>
	);
}

/** The plugin's setup skill: a conversation where the assistant walks the owner through its settings; secrets go through the secret field (§4). */
function SetupOffer({ p, offered }: { p: PluginInfo; offered: boolean }) {
	const { t } = useTranslation("settings");
	const navigate = useNavigate();
	const { setActive } = useChat();
	const [busy, setBusy] = useState(false);
	const start = async () => {
		setBusy(true);
		try {
			const thread = await endpoints.createThread(t("plugins.setupThread", { id: p.id }));
			await endpoints.sendMessage(thread.id, t("plugins.setupMessage", { id: p.id, skill: p.setup }));
			setActive(thread.id);
			navigate(`/chat/${encodeURIComponent(thread.id)}`);
		} catch (e) {
			toast({ title: p.id, description: message(e), variant: "destructive" });
			setBusy(false);
		}
	};
	return (
		<div className={`mt-1 flex flex-wrap items-center gap-2 ${offered ? "rounded-md bg-info/10 px-3 py-2" : ""}`} data-testid={`setup-${p.id}`}>
			{offered && <span className="text-sm">{t("plugins.setupOffer", { id: p.name })}</span>}
			{/* Unoffered, it is a line action like Settings below it: same height, same edge. */}
			<Button size="sm" variant={offered ? "default" : "ghost"} className={offered ? "" : "-ml-2 h-9 px-2 pointer-coarse:h-11"} disabled={busy} onClick={start}>
				{busy ? <Spinner /> : <MessageSquare />}
				{t("plugins.setupStart")}
			</Button>
		</div>
	);
}

/** What a plugin may reach on the network, in words: its consequence for the owner, not the manifest's terms. */
function Reach({ p }: { p: PluginInfo }) {
	const { t } = useTranslation("settings");
	if (!p.reach.length) return null;
	const words = [...new Set(p.reach.map((r) => (r === "*" ? t("plugins.anyHost") : r.startsWith("config:") ? t("plugins.reachSetting") : r)))];
	return <p className="break-words text-xs text-muted-foreground">{t("plugins.canReach", { what: words.join(", ") })}</p>;
}

/** What stops a plugin, in words, or nothing. */
export function PluginProblem({ p, setup = true }: { p: PluginInfo; setup?: boolean }) {
	const { t } = useTranslation("settings");
	return (
		<>
			{setup && p.needsSetup.length > 0 && <p className="text-xs text-warning">{t("plugins.needsSetupOpen")}</p>}
			{p.waitingFor.length > 0 && <p className="break-words text-xs text-warning">{t("plugins.waitingFor", { seams: p.waitingFor.join(", ") })}</p>}
			{p.waitingForPlugins.map((q) => (
				<p key={q.id} className="break-words text-xs text-warning" data-testid={`waits-${p.id}-${q.id}`}>
					{q.version === undefined ? t("plugins.waitsForMissing", { id: q.id, range: q.range }) : t("plugins.waitsForPlugin", { id: q.id, range: q.range, version: q.version, state: t(`plugins.state.${q.state}` as "plugins.state.active", { defaultValue: q.state }) })}
				</p>
			))}
			{p.error && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-warning">{t(HELD.includes(p.state) ? "plugins.why" : "plugins.lastError", { error: p.error })}</p>}
		</>
	);
}

/** One plugin's page: its form and its use of your models, its buttons, how it runs, what it is. */
function PluginPanel({ p }: { p: PluginInfo }) {
	const { data, isLoading, error, refetch } = usePluginSettings(p.id);
	if (isLoading) return <Spinner />;
	if (error || !data) return <ErrorState error={error} onRetry={() => refetch()} />;
	// "This plugin has no settings" would be wrong beside its model budget.
	const hasForm = Object.keys(data.schema?.properties ?? {}).length > 0 || data.secrets.length > 0;
	return (
		<div className="mt-3 space-y-4 border-t border-border pt-3">
			{(hasForm || !p.model) && (
				<FormName value={p.name}>
					<PluginForm data={data} />
				</FormName>
			)}
			{p.model && <ModelUse p={p} />}
			<PluginButtons data={data} />
			<PluginAdvanced p={p} />
			<PluginTechnical p={p} />
		</div>
	);
}

type Show = "all" | "on" | "off";
/** The groups of the list, in order (the manifest's `category`; none: other). */
const CATEGORIES = ["connections", "library", "subtitles", "notifications", "assistant", "other", "example"] as const;

/** Settings → Plugins (docs/plugins.md §12.1): the list, the on/off switch, and each plugin's own page. */
export function Plugins() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const view = useSettingsView();
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["plugins"], queryFn: endpoints.plugins });
	const [busy, setBusy] = useState<string>();
	const [open, setOpen] = useState<string>();
	const [show, setShow] = useState<Show>("all");
	const [confirming, setConfirming] = useState<{ id: string; next: string }>();
	const [review, setReview] = useState<PluginReview>();
	/** A plugin with a setup skill was just switched on: the assistant offers to walk the owner through it (docs/plugins.md §4). */
	const [setupOffer, setSetupOffer] = useState<string>();
	const opened = useRef<string | undefined>(undefined);
	// A plugin reached from a link (#plugin-<id>) opens.
	useEffect(() => {
		const id = /^#plugin-(.+)$/.exec(location.hash)?.[1];
		if (id && data?.some((p) => p.id === id) && opened.current !== id) {
			opened.current = id;
			setOpen(id);
		}
	}, [data]);
	const toggle = async (id: string, on: boolean, withDependents?: boolean) => {
		setBusy(id);
		try {
			const r = await endpoints.setPluginEnabled(id, on, withDependents);
			if (r.result === "needs_confirmation") {
				setConfirming({ id, next: r.next });
				return;
			}
			setSetupOffer(on && r.state === "active" && data?.find((x) => x.id === id)?.setup ? id : undefined);
			// Switched on but missing what it needs: its settings open, so "needs setup" is never a surprise.
			if (on) {
				await qc.invalidateQueries({ queryKey: ["plugins"] });
				const now = qc.getQueryData<PluginInfo[]>(["plugins"])?.find((x) => x.id === id);
				if (now?.needsSetup.length) setOpen(id);
			}
			toast({ title: t(r.result === "applied" ? "plugins.applied" : "plugins.failed", { id }), description: r.next, variant: r.result === "applied" ? undefined : "destructive" });
		} catch (e) {
			toast({ title: t("plugins.failed", { id }), description: message(e), variant: "destructive" });
		} finally {
			setBusy(undefined);
			await qc.invalidateQueries({ queryKey: ["plugins"] });
			qc.invalidateQueries({ queryKey: ["plugin-settings", id] });
			qc.invalidateQueries({ queryKey: ["plugin-hooks"] });
		}
	};
	if (isLoading) return <Spinner />;
	if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
	const isOn = (p: PluginInfo) => p.state === "active" || p.state === "waiting";
	const list = (data ?? []).filter((p) => show === "all" || (show === "on") === isOn(p));
	const card = (p: PluginInfo) => {
		// A connection is set up on its card under Connections; this list only switches it.
		const elsewhere = p.category === "connections";
		const details = () => {
			if (elsewhere && document.getElementById(`service-${p.id}`)) goTo(`service-${p.id}`);
			else setOpen(open === p.id ? undefined : p.id);
		};
		return (
			<Searchable key={p.id} text={[p.id, p.name, p.description, ...p.provides]} attention={pluginNeedsAttention(p)}>
				<div id={`plugin-${p.id}`} className="scroll-mt-48 rounded-md bg-surface px-3 py-2.5" data-testid={`plugin-${p.id}`}>
					<div className="flex items-start gap-3">
						<div className="min-w-0 flex-1">
							<p className="flex flex-wrap items-center gap-2 text-sm">
								<span className="font-medium">{p.name}</span>
								{/* The switch already says on or off; a badge shows only a state it does not. */}
								{p.state !== "active" && p.state !== "disabled" && <Badge tone={PLUGIN_TONE[p.state]}>{t(`plugins.state.${p.state}`)}</Badge>}
								{p.kind === "skills" && <Badge tone="info">{t("plugins.skillPack")}</Badge>}
								{p.restartNeeded && <Badge tone="warning">{t("plugins.afterRestart")}</Badge>}
								{p.update && <Badge tone="info">{t("plugins.updateStaged", { version: p.update.version })}</Badge>}
								{p.trial && <Badge tone="warning">{t("plugins.inTrial")}</Badge>}
								{p.failures > 0 && <Badge tone="warning">{t("plugins.failures", { count: p.failures })}</Badge>}
							</p>
							{p.description && <p className="max-w-prose text-xs text-muted-foreground">{p.description}</p>}
							<Reach p={p} />
							{view.technical && <Technical>{`${p.id} ${p.version}`}</Technical>}
							<PluginProblem p={p} />
							{p.source && <InstalledActions p={p} onReview={setReview} />}
							{p.setup && p.state === "active" && <SetupOffer p={p} offered={setupOffer === p.id} />}
							<Button variant="ghost" size="sm" className="-ml-2 mt-1 h-9 px-2 pointer-coarse:h-11" aria-expanded={elsewhere ? undefined : open === p.id} onClick={details}>
								{elsewhere ? <ArrowRight /> : open === p.id ? <ChevronDown /> : <ChevronRight />}
								{elsewhere ? t("plugins.setUpInConnections") : p.hasSettings ? t("plugins.open") : t("plugins.details")}
							</Button>
						</div>
						<Switch aria-label={t("plugins.toggle", { id: p.name })} checked={isOn(p)} disabled={busy === p.id || HELD.includes(p.state)} onCheckedChange={(on) => void toggle(p.id, on)} />
					</div>
					{open === p.id && <PluginPanel p={p} />}
				</div>
			</Searchable>
		);
	};
	const groups = CATEGORIES.map((c) => ({ c, plugins: list.filter((p) => (p.category && (CATEGORIES as readonly string[]).includes(p.category) ? p.category : "other") === c) })).filter((g) => g.plugins.length);
	return (
		<div className="space-y-4">
			<RestartBanner plugins={data ?? []} />
			<div className="flex flex-wrap items-center gap-1" role="group" aria-label={t("plugins.show")}>
				{(["all", "on", "off"] as const).map((s) => (
					<Button key={s} type="button" size="sm" variant={show === s ? "secondary" : "ghost"} aria-pressed={show === s} className="h-9 px-3 text-xs pointer-coarse:h-11" onClick={() => setShow(s)}>
						{t(`plugins.showWhich.${s}`, { count: (data ?? []).filter((p) => s === "all" || (s === "on") === isOn(p)).length })}
					</Button>
				))}
			</div>
			{!data?.length && <p className="text-sm text-muted-foreground">{t("plugins.empty")}</p>}
			{groups.map(({ c, plugins }) =>
				c === "example" ? (
					// The reference plugins are for plugin authors: folded, unless the search or filter looks inside.
					<div key={c} className="[&:not(:has([data-searchable]:not([hidden])))]:hidden">
						<Disclosure title={t("plugins.examples", { count: plugins.length })} open={!!view.query.trim() || view.attention || undefined}>
							<p className="-mt-2 max-w-prose text-xs text-muted-foreground">{t("plugins.examplesHelp")}</p>
							<div className="space-y-2">{plugins.map(card)}</div>
						</Disclosure>
					</div>
				) : (
					<section key={c} aria-labelledby={`plugins-${c}`} className="space-y-2">
						<h3 id={`plugins-${c}`} className="text-xs font-semibold text-muted-foreground">
							{t(`plugins.category.${c}`)}
						</h3>
						{c === "connections" && <p className="max-w-prose text-xs text-muted-foreground">{t("plugins.connectionsHelp")}</p>}
						{plugins.map(card)}
					</section>
				),
			)}
			<Searchable text={[t("plugins.installTitle")]}>
				<InstallBox onReview={setReview} />
			</Searchable>
			<ReviewDialog
				review={review}
				onClose={() => setReview(undefined)}
				onApproved={(r) => toast({ title: t(r.result === "failed" ? "plugins.failed" : "plugins.approved", { id: r.id }), description: r.next, variant: r.result === "failed" ? "destructive" : undefined })}
			/>
			<ConfirmDialog open={!!confirming} onOpenChange={(o) => !o && setConfirming(undefined)} title={t("plugins.confirmTitle", { id: confirming?.id })} description={confirming?.next} destructive confirmLabel={t("plugins.confirmLabel")} onConfirm={() => toggle(confirming!.id, false, true).then(() => setConfirming(undefined))} />
		</div>
	);
}

/** Switch a plugin on from somewhere else (a service card). */
export function usePluginSwitch() {
	const qc = useQueryClient();
	const { t } = useTranslation("settings");
	return async (id: string, on: boolean) => {
		try {
			const r = await endpoints.setPluginEnabled(id, on);
			toast({ title: t(r.result === "applied" ? "plugins.applied" : "plugins.failed", { id }), description: r.next, variant: r.result === "applied" ? undefined : "destructive" });
		} catch (e) {
			toast({ title: t("plugins.failed", { id }), description: message(e), variant: "destructive" });
		} finally {
			await qc.invalidateQueries({ queryKey: ["plugins"] });
			qc.invalidateQueries({ queryKey: ["plugin-settings", id] });
		}
	};
}
