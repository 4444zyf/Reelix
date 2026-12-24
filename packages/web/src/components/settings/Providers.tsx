import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink, KeyRound, LogIn, LogOut, MoreHorizontal, Plus } from "lucide-react";
import { type ReactNode, Fragment, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { endpoints, op } from "../../lib/api";
import { POPULAR_PROVIDERS, providerSearchTerms, providerTooltip } from "../../lib/models";
import { Badge } from "../common/Badge";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { ErrorState, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { Sheet } from "../ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { ProviderAvatar } from "../common/ModelAvatar";
import { BrowserHandoffCard } from "../browser/BrowserHandoffCard";
import { ProxyChoice, isProxyAddress } from "./ProxyChoice";
import { goTo, matchesQuery } from "./form";

type ProxySettings = { default?: string; models: Record<string, string> };
type Method = { type: "api_key" | "oauth"; name: string };
type Provider = { id: string; name: string; configured: boolean; source?: string; via?: "account" | "key" | "machine"; models: number; methods: Method[] };
type AuthEvent =
	| { type: "info"; message: string; links?: { url: string; label?: string }[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| { type: "device_code"; userCode: string; verificationUri: string }
	| { type: "progress"; message: string };
type Question = { id: string; type: "text" | "secret" | "select" | "manual_code"; message: string; placeholder?: string; options?: { id: string; label: string; description?: string }[] };
type Login = { id: string; provider: string; status: "running" | "asking" | "done" | "failed" | "cancelled"; events: AuthEvent[]; question?: Question; error?: string; syncing?: boolean; handoffId?: string };

const POLL_MS = 1000;
/** One address that reaches many makers' models: listed under "Gateway or local", not with the makers. */
const GATEWAYS = new Set(["openrouter", "vercel-ai-gateway", "cloudflare-ai-gateway", "opencode", "opencode-go", "radius"]);
type Kind = "account" | "key" | "gateway";
const KINDS: Kind[] = ["account", "key", "gateway"];
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Where the models come from (docs/models-page.md, direction A): one card per connected provider, saying how it is
 * connected, how many models it gives and its proxy, with Sign out in its menu; then "Add a provider", a catalogue
 * by how the owner pays (an account, an API key, a gateway or local server). Signing in runs in the catalogue, in
 * the page, never in a terminal (docs/models.md, "Connecting a provider"). `notes`: a line under a provider's card (magpie's spending).
 */
export function Providers({ notes = {} }: { notes?: Record<string, ReactNode> }) {
	const { t } = useTranslation("models");
	const qc = useQueryClient();
	const config = useQuery({ queryKey: ["config"], queryFn: endpoints.config });
	const proxy: ProxySettings | undefined = config.data?.config.proxy;
	const proxies = proxy?.models ?? {};
	const list = useQuery({ queryKey: ["model.providers"], queryFn: () => op<Provider[]>("model.providers"), retry: false });
	const [adding, setAdding] = useState(false);
	const [signOut, setSignOut] = useState<Provider>();
	if (list.isLoading || config.isLoading) return <Spinner />;
	if (config.error) return <ErrorState error={config.error} onRetry={() => config.refetch()} />;
	if (list.error) return <ErrorState error={list.error} onRetry={() => list.refetch()} />;
	const all = list.data ?? [];
	const connected = all.filter((p) => p.configured);
	return (
		<>
			<ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,15rem),1fr))] gap-3">
				{connected.map((p) => (
					<li key={p.id} className="surface-card flex flex-col gap-3 rounded-lg p-4">
						<div className="flex items-start gap-3">
							<ProviderAvatar provider={p.id} className="size-8" />
							<div className="min-w-0 flex-1">
								<p className="break-words font-medium" title={providerTooltip(p)}>{p.name}</p>
								<p className="text-xs text-muted-foreground">
									{t(`providers.via.${p.via ?? "machine"}`)} · {t("providers.models", { count: p.models })}
								</p>
							</div>
							{p.source === "stored" && (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button variant="ghost" size="icon" className="-mr-2 -mt-1 size-9 shrink-0" aria-label={t("providers.optionsFor", { name: p.name })}>
											<MoreHorizontal />
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										<DropdownMenuItem onSelect={() => setSignOut(p)}>
											<LogOut /> {t("providers.signOut")}
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>
							)}
						</div>
						<div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
							<Badge tone="success">{t("providers.signedIn")}</Badge>
							{proxies[p.id] && (proxies[p.id] !== "default" || proxy?.default) && <span className="text-muted-foreground">{proxies[p.id] === "default" ? t("providers.proxyDefault") : t("providers.proxyOwn")}</span>}
						</div>
						{notes[p.id] && <div className="text-xs text-muted-foreground">{notes[p.id]}</div>}
					</li>
				))}
				<li>
					<button
						type="button"
						onClick={() => setAdding(true)}
						className="flex h-full min-h-28 w-full flex-col items-center justify-center gap-1 rounded-lg border-[1.5px] border-dashed border-input p-4 text-center text-muted-foreground transition-colors hover:border-primary hover:text-foreground"
					>
						<Plus className="size-5" />
						<span className="font-medium text-foreground">{t("providers.add")}</span>
						<span className="text-xs">{t("providers.addHelp")}</span>
					</button>
				</li>
			</ul>
			<Catalogue
				open={adding}
				proxy={proxy}
				providers={all.filter((p) => !p.configured && p.methods.length)}
				onClose={(changed) => {
					setAdding(false);
					if (!changed) return;
					void qc.invalidateQueries({ queryKey: ["model.providers"] });
					void qc.invalidateQueries({ queryKey: ["model.list"] });
					void qc.invalidateQueries({ queryKey: ["status"] });
				}}
			/>
			<ConfirmDialog
				open={!!signOut}
				onOpenChange={(o) => !o && setSignOut(undefined)}
				title={t("providers.signOutTitle", { name: signOut?.name })}
				description={t("providers.signOutBody")}
				confirmLabel={t("providers.signOut")}
				destructive
				onConfirm={async () => {
					try {
						await op("model.logout", { provider: signOut!.id });
					} catch (e) {
						toast({ title: message(e), variant: "destructive" });
					}
					setSignOut(undefined);
					await qc.invalidateQueries({ queryKey: ["model.providers"] });
					qc.invalidateQueries({ queryKey: ["model.list"] });
					qc.invalidateQueries({ queryKey: ["status"] });
				}}
			/>
		</>
	);
}

/** "Add a provider": the providers not yet connected, by how the owner pays; a search looks through all of them. */
function Catalogue({ open, providers, proxy, onClose }: { open: boolean; proxy?: ProxySettings; providers: Provider[]; onClose: (changed: boolean) => void }) {
	const { t } = useTranslation("models");
	const [kind, setKind] = useState<Kind>("account");
	const [find, setFind] = useState("");
	const [login, setLogin] = useState<{ provider: Provider; method: Method }>();
	const [changed, setChanged] = useState(false);
	const rank = (p: Provider) => (POPULAR_PROVIDERS.includes(p.id) ? POPULAR_PROVIDERS.indexOf(p.id) : POPULAR_PROVIDERS.length);
	const sorted = [...providers].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
	const kindOf = (p: Provider, m: Method): Kind => (GATEWAYS.has(p.id) ? "gateway" : m.type === "oauth" ? "account" : "key");
	const q = find.trim();
	// Searching looks through every kind; otherwise a provider is listed with the ways in of the chosen kind.
	const shown = sorted.flatMap((p) => {
		const methods = q ? (matchesQuery(q, p.name, p.id, ...p.methods.map((m) => m.name), ...providerSearchTerms(p.id)) ? p.methods : []) : p.methods.filter((m) => kindOf(p, m) === kind);
		return methods.length ? [{ p, methods }] : [];
	});
	const close = () => {
		onClose(changed);
		setLogin(undefined);
		setFind("");
		setChanged(false);
	};
	return (
		<Sheet open={open} onOpenChange={(o) => !o && close()} title={login ? t("providers.loginTitle", { name: login.provider.name }) : t("providers.addTitle")} description={login ? undefined : t("providers.addDescription")}>
			{login ? (
				<div className="space-y-3">
					<Button variant="ghost" size="sm" onClick={() => setLogin(undefined)}>
						<ArrowLeft /> {t("providers.back")}
					</Button>
					<LoginFlow
						provider={login.provider}
						proxy={proxy}
						method={login.method}
						onDone={() => setChanged(true)}
						onClose={() => {
							setLogin(undefined);
							if (changed) close();
						}}
					/>
				</div>
			) : (
				<div className="space-y-4">
					<Tabs value={q ? "" : kind} onValueChange={(v) => (setKind(v as Kind), setFind(""))}>
						<TabsList className="h-auto flex-wrap">
							{KINDS.map((k) => (
								<TabsTrigger key={k} value={k}>
									{t(`providers.kind.${k}`)}
								</TabsTrigger>
							))}
						</TabsList>
					</Tabs>
					<Input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder={t("providers.find", { count: providers.length })} aria-label={t("providers.find", { count: providers.length })} />
					{!q && <p className="text-sm text-muted-foreground">{t(`providers.kindHelp.${kind}`)}</p>}
					<ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,12rem),1fr))] gap-2">
						{shown.map(({ p, methods }) => (
							<li key={p.id} className="surface-card flex flex-col gap-2 rounded-md p-3">
								<div className="flex items-center gap-2">
									<ProviderAvatar provider={p.id} />
									<span className="min-w-0 flex-1 break-words text-sm font-medium" title={providerTooltip(p)}>{p.name}</span>
								</div>
								{methods.length === 1 && methods[0]!.type === "oauth" && methods[0]!.name !== p.name && <p className="text-xs text-muted-foreground">{methods[0]!.name}</p>}
								<div className="mt-auto flex flex-wrap gap-1">
									{methods.map((m) => (
										// The visible words are short; the name says whose sign-in it is (several tiles show the same button).
										<Button key={m.type} size="sm" variant="outline" aria-label={t(m.type === "oauth" ? "providers.signInTo" : "providers.enterKeyFor", { name: p.name })} onClick={() => setLogin({ provider: p, method: m })}>
											{m.type === "oauth" ? <LogIn /> : <KeyRound />}
											{t(m.type === "oauth" ? "providers.signIn" : "providers.enterKey")}
										</Button>
									))}
								</div>
							</li>
						))}
						{kind === "gateway" && !q && (
							<li className="surface-card flex flex-col gap-2 rounded-md p-3">
								<div className="flex items-center gap-2">
									<ProviderAvatar provider="magpie" />
									<span className="min-w-0 flex-1 text-sm font-medium">magpie</span>
								</div>
								<p className="text-xs text-muted-foreground">{t("providers.magpieHelp")}</p>
								<Button size="sm" variant="outline" className="mt-auto" onClick={() => (close(), goTo("service-magpie"))}>
									{t("providers.magpieOpen")}
								</Button>
							</li>
						)}
					</ul>
					{!shown.length && q && <p className="text-sm text-muted-foreground">{t("providers.none")}</p>}
				</div>
			)}
		</Sheet>
	);
}

/** One sign-in, in the catalogue, following pi's own steps: a link or a code to show, a key, a code or a choice to give. */
function LoginFlow({ provider, method, proxy, onDone, onClose }: { provider: Provider; proxy?: ProxySettings; method: Method; onDone: () => void; onClose: () => void }) {
	const { t } = useTranslation(["models", "common", "settings"]);
	const qc = useQueryClient();
	const saved = proxy?.models[provider.id];
	const [choice, setChoice] = useState(saved);
	const active = useRef<{ id?: string; closed?: boolean }>({});
	const [login, setLogin] = useState<Login>();
	const [error, setError] = useState<string>();
	const [value, setValue] = useState("");
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		const session = active.current;
		session.closed = false;
		return () => {
			session.closed = true;
			if (session.id) cancel(session.id);
		};
	}, []);
	const start = async () => {
		if (choice !== undefined && choice !== "default" && !isProxyAddress(choice)) return setError(t("settings:proxy.badAddress"));
		setBusy(true);
		setError(undefined);
		try {
			const result = await op<Login>("model.login", { provider: provider.id, type: method.type, proxy: choice ?? null });
			void qc.invalidateQueries({ queryKey: ["config"] });
			if (active.current.closed) return cancel(result.id);
			active.current.id = result.id;
			setLogin(result);
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy(false);
		}
	};
	const running = login?.status === "running" || login?.status === "asking";
	useEffect(() => {
		if (!running) {
			active.current.id = undefined;
			return;
		}
		const timer = setInterval(() => void op<Login>("model.login_state", { id: login.id }).then(setLogin).catch(() => undefined), POLL_MS);
		return () => clearInterval(timer);
	}, [login?.id, running]);
	useEffect(() => {
		if (login?.status === "done") {
			setError(undefined);
			onDone();
		}
	}, [login?.status]);
	const answer = async (v: string) => {
		if (!login?.question) return;
		setBusy(true);
		setError(undefined);
		try {
			setLogin(await op<Login>("model.login_answer", { id: login.id, question: login.question.id, value: v }));
			setValue("");
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy(false);
		}
	};
	const q = login?.question;
	const ready = q ? (q.type === "secret" ? !!value : !!value.trim()) : false;
	return (
		<div role="group" aria-label={t("providers.loginTitle", { name: provider.name })} className="space-y-3 rounded-md bg-well p-3">
			<p className="text-xs text-muted-foreground">{method.name}</p>
			<div className="space-y-3 text-sm">
				{!login && (
					<fieldset disabled={busy} className="space-y-2">
						<legend className="font-medium">{t("providers.connectThrough")}</legend>
						<ProxyChoice
							name={provider.name}
							value={choice}
							defaultUrl={proxy?.default}
							onChange={(v) => {
								setChoice(v);
								setError(undefined);
							}}
						/>
					</fieldset>
				)}
				{login?.handoffId && (
					<BrowserHandoffCard
						handoffId={login.handoffId}
						fallbackTitle={provider.name}
						statusNote={login.syncing ? t("providers.syncingModels", { name: provider.name }) : undefined}
					/>
				)}
				{!login?.handoffId && login?.syncing && (
					<p className="flex items-center gap-2 text-muted-foreground">
						<Spinner className="size-3" /> {t("providers.syncingModels", { name: provider.name })}
					</p>
				)}
				{login?.events.map((e, i) =>
					e.type === "auth_url" ? (
						login.handoffId ? null : (
							<div key={i} className="space-y-1 rounded-md bg-background p-3">
								<a href={e.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-2 font-medium text-primary hover:underline">
									<ExternalLink className="size-4" /> {t("providers.openSignIn")}
								</a>
								<p className="text-xs text-muted-foreground">{e.instructions ?? t("providers.afterSignIn")}</p>
							</div>
						)
					) : e.type === "device_code" ? (
						login.handoffId ? null : (
							<div key={i} className="space-y-1 rounded-md bg-background p-3">
								<p>{t("providers.deviceCode")}</p>
								<p className="font-mono text-2xl tracking-widest">{e.userCode}</p>
								<a href={e.verificationUri} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-2 text-primary hover:underline">
									<ExternalLink className="size-4" /> {e.verificationUri}
								</a>
							</div>
						)
					) : e.type === "info" ? (
						<p key={i} className="text-muted-foreground">
							{e.message}{" "}
							{e.links?.map((l, j) => (
								<Fragment key={l.url}>
									{j > 0 && " "}
									<a href={l.url} target="_blank" rel="noreferrer noopener" className="text-primary hover:underline">
										{l.label ?? l.url}
									</a>
								</Fragment>
							))}
						</p>
					) : i === login.events.length - 1 && running ? (
						<p key={i} className="flex items-center gap-2 text-muted-foreground">
							<Spinner className="size-3" /> {e.message}
						</p>
					) : null,
				)}
				{q && !(login?.handoffId && q.type === "manual_code") && (
					<form
						className="space-y-2"
						onSubmit={(e) => {
							e.preventDefault();
							if (ready) void answer(q.type === "secret" ? value : value.trim());
						}}
					>
						<label htmlFor="login-answer" className="block font-medium">
							{q.message}
						</label>
						{q.type === "select" ? (
							<div className="grid gap-2">
								{q.options?.map((o) => (
									<Button key={o.id} type="button" variant="outline" className="h-auto justify-start whitespace-normal py-2 text-left" disabled={busy} onClick={() => void answer(o.id)}>
										<span>
											{o.label}
											{o.description && <span className="block text-xs text-muted-foreground">{o.description}</span>}
										</span>
									</Button>
								))}
							</div>
						) : (
							<div className="flex gap-2">
								<Input id="login-answer" autoFocus type={q.type === "secret" ? "password" : "text"} autoComplete={q.type === "secret" ? "new-password" : "off"} placeholder={q.placeholder} value={value} onChange={(e) => setValue(e.target.value)} />
								<Button type="submit" disabled={!ready || busy} className="shrink-0">
									{busy && <Spinner />}
									{t("providers.continue")}
								</Button>
							</div>
						)}
						{q.type === "secret" && <p className="text-xs text-muted-foreground">{t("providers.keyStays")}</p>}
					</form>
				)}
				{login?.status === "running" && !q && !login.events.length && (
					<p className="flex items-center gap-2 text-muted-foreground">
						<Spinner className="size-3" /> {t("providers.working")}
					</p>
				)}
				{login?.status === "done" && <p className="text-success">{t("providers.done", { name: provider.name })}</p>}
				{login?.status !== "done" && (login?.status === "failed" || error) && <p className="break-words text-destructive-foreground">{t("providers.failed", { error: login?.error ?? error })}</p>}
			</div>
			<div className="flex justify-end gap-2">
				<Button size="sm" variant={login?.status === "done" ? "default" : "ghost"} onClick={onClose}>
					{!login || running ? t("common:actions.cancel") : t("providers.close")}
				</Button>
				{/* "The proxy above" with no proxy above cannot continue: the pills say so, and the owner picks another. */}
				{!login && <Button size="sm" disabled={busy || (choice === "default" && !proxy?.default)} onClick={start}>{busy && <Spinner />}{t("providers.saveContinue")}</Button>}
			</div>
		</div>
	);
}

function cancel(id: string) {
	void op("model.login_cancel", { id }).catch(() => undefined);
}
