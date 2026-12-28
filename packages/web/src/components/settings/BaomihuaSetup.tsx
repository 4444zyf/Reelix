import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, ExternalLink, Plug, QrCode as QrIcon, RefreshCw, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { endpoints, op } from "../../lib/api";
import { buildBaomihuaImportUrl } from "../../lib/baomihua-import";
import type { DoctorCheck, MediaServerShare } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Badge, type Tone } from "../common/Badge";
import { QrCode } from "../common/QrCode";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { CheckRow } from "./Doctor";
import { Disclosure, Row, SaveBar, Searchable, goTo } from "./form";
import { usePluginSettings, usePluginSwitch } from "./Plugins";
import { pluginServiceState, type ServiceState } from "./Services";

const DEFAULT_MACOS_BMH = "/Applications/网易爆米花.app/Contents/MacOS/bmh";
const DEFAULT_WINDOWS_BMH = "bmh-cli.exe";

const STATE_TONE: Record<ServiceState, Tone> = {
	unused: "muted",
	off: "muted",
	paused: "warning",
	needs_setup: "warning",
	unreachable: "danger",
	connected: "success",
	not_tested: "default",
	failed: "danger",
	waiting: "warning",
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type BmhSource = { id: string; name?: string; type?: string };

function BaomihuaDesktopCard() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const plugins = useQuery({ queryKey: ["plugins"], queryFn: endpoints.plugins });
	const p = plugins.data?.find((x) => x.id === "baomihua");
	const settings = usePluginSettings("baomihua");
	const turn = usePluginSwitch();

	const [cliPath, setCliPath] = useState("");
	const [sshTarget, setSshTarget] = useState("");
	const [credentialsId, setCredentialsId] = useState("");
	const [revision, setRevision] = useState<string>("");
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [readingSources, setReadingSources] = useState(false);
	const [turningOn, setTurningOn] = useState(false);
	const [results, setResults] = useState<DoctorCheck[]>();
	const [sources, setSources] = useState<BmhSource[]>();
	const [sourcesRaw, setSourcesRaw] = useState<string>();
	const [sourcesError, setSourcesError] = useState<string>();

	useEffect(() => {
		if (!settings.data) return;
		const v = settings.data.values ?? {};
		setCliPath(typeof v.cli_path === "string" ? v.cli_path : "");
		setSshTarget(typeof v.ssh_target === "string" ? v.ssh_target : "");
		setCredentialsId(typeof v.credentials_id === "string" ? v.credentials_id : "");
		setRevision(settings.data.revision);
	}, [settings.data]);

	if (plugins.isLoading) return <Spinner />;
	if (!p) return null;

	const savedValues = settings.data?.values ?? {};
	const savedCli = typeof savedValues.cli_path === "string" ? savedValues.cli_path : "";
	const savedSsh = typeof savedValues.ssh_target === "string" ? savedValues.ssh_target : "";
	const savedCred = typeof savedValues.credentials_id === "string" ? savedValues.credentials_id : "";
	const dirty = cliPath !== savedCli || sshTarget !== savedSsh || credentialsId !== savedCred;

	const state = pluginServiceState(p, results);
	const badgeKey = (["connected", "unreachable", "unused", "off"].includes(state) ? state : state === "failed" || state === "paused" || state === "needs_setup" || state === "waiting" ? "unreachable" : "not_tested") as
		| "connected"
		| "unreachable"
		| "unused"
		| "off"
		| "not_tested";

	const runTest = async () => {
		setTesting(true);
		try {
			const res = await op<DoctorCheck[]>("plugin.check", { plugin: "baomihua" });
			setResults(res);
		} catch (e) {
			toast({ title: message(e), variant: "destructive" });
		} finally {
			setTesting(false);
			void qc.invalidateQueries({ queryKey: ["plugins"] });
		}
	};

	const save = async () => {
		if (!settings.data) return;
		setBusy(true);
		try {
			const next: Record<string, string> = {};
			if (cliPath.trim()) next.cli_path = cliPath.trim();
			if (sshTarget.trim()) next.ssh_target = sshTarget.trim();
			if (credentialsId.trim()) next.credentials_id = credentialsId.trim();
			const r = await endpoints.configurePlugin("baomihua", { revision, settings: next });
			if (r.result === "applied") {
				toast({ title: t("playback.baomihua.desktop.saved") });
				await Promise.all([
					qc.invalidateQueries({ queryKey: ["plugins"] }),
					qc.invalidateQueries({ queryKey: ["plugin-settings", "baomihua"] }),
					qc.invalidateQueries({ queryKey: ["library.players"] }),
				]);
			} else {
				const err = r.errors?.map((e) => e.message).join("; ") || r.next;
				toast({ title: t("playback.baomihua.desktop.saveFailed"), description: err, variant: "destructive" });
			}
		} catch (e) {
			toast({ title: t("playback.baomihua.desktop.saveFailed"), description: message(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};

	const discard = () => {
		setCliPath(savedCli);
		setSshTarget(savedSsh);
		setCredentialsId(savedCred);
	};

	const readSources = async () => {
		setReadingSources(true);
		setSourcesError(undefined);
		try {
			const res = await op<{ sources: BmhSource[]; raw: string }>("baomihua.sources");
			setSources(res.sources);
			setSourcesRaw(res.raw);
		} catch (e) {
			setSources(undefined);
			setSourcesRaw(undefined);
			setSourcesError(message(e));
		} finally {
			setReadingSources(false);
		}
	};

	return (
		<div className="space-y-4 rounded-xl border border-line bg-well/40 p-4">
			<div className="flex flex-wrap items-start gap-2">
				<Terminal className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
				<div className="min-w-0 flex-1 space-y-1">
					<div className="flex flex-wrap items-center gap-2">
						<h4 className="text-sm font-medium">{t("playback.baomihua.desktop.title")}</h4>
						<Badge tone={STATE_TONE[state]}>{t(`playback.baomihua.desktop.state.${badgeKey}`)}</Badge>
					</div>
					<p className="text-xs text-muted-foreground">{t("playback.baomihua.desktop.description")}</p>
				</div>
			</div>

			{p.state === "disabled" ? (
				<Button
					type="button"
					variant="outline"
					disabled={turningOn}
					onClick={async () => {
						setTurningOn(true);
						await turn("baomihua", true);
						setTurningOn(false);
						void qc.invalidateQueries({ queryKey: ["library.players"] });
					}}
				>
					{turningOn ? <Spinner /> : <Plug />}
					{t("playback.baomihua.desktop.turnOn")}
				</Button>
			) : (
				<form
					className="space-y-4"
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						if (dirty) void save();
					}}
				>
					<Row
						label={t("playback.baomihua.desktop.cliPath")}
						htmlFor="baomihua-cli-path"
						help={t("playback.baomihua.desktop.cliPathHelp")}
						technical="plugins.baomihua.cli_path"
					>
						<div className="space-y-2">
							<Input
								id="baomihua-cli-path"
								className="font-mono text-xs"
								value={cliPath}
								placeholder={t("playback.baomihua.desktop.cliPathPlaceholder")}
								onChange={(e) => setCliPath(e.target.value)}
							/>
							<div className="flex flex-wrap gap-2">
								<Button type="button" variant="outline" size="sm" onClick={() => setCliPath(DEFAULT_MACOS_BMH)}>
									{t("playback.baomihua.desktop.useMacos")}
								</Button>
								<Button type="button" variant="outline" size="sm" onClick={() => setCliPath(DEFAULT_WINDOWS_BMH)}>
									{t("playback.baomihua.desktop.useWindows")}
								</Button>
							</div>
						</div>
					</Row>

					<Disclosure title={t("playback.baomihua.desktop.advanced")}>
						<Row
							width="medium"
							label={t("playback.baomihua.desktop.sshTarget")}
							htmlFor="baomihua-ssh-target"
							help={t("playback.baomihua.desktop.sshTargetHelp")}
							technical="plugins.baomihua.ssh_target"
						>
							<Input
								id="baomihua-ssh-target"
								className="font-mono text-xs"
								value={sshTarget}
								placeholder={t("playback.baomihua.desktop.sshTargetPlaceholder")}
								onChange={(e) => setSshTarget(e.target.value)}
							/>
						</Row>
						<Row
							width="medium"
							label={t("playback.baomihua.desktop.credentialsId")}
							htmlFor="baomihua-credentials-id"
							help={t("playback.baomihua.desktop.credentialsIdHelp")}
							technical="plugins.baomihua.credentials_id"
						>
							<div className="space-y-2">
								<div className="flex flex-wrap gap-2">
									<Input
										id="baomihua-credentials-id"
										className="min-w-0 flex-1 font-mono text-xs"
										value={credentialsId}
										onChange={(e) => setCredentialsId(e.target.value)}
									/>
									<Button type="button" variant="outline" size="sm" disabled={!savedCli || dirty || readingSources} onClick={() => void readSources()}>
										{readingSources ? <Spinner /> : <RefreshCw />}
										{t("playback.baomihua.desktop.readSources")}
									</Button>
								</div>
								{sourcesError && <p className="text-xs text-warning">{t("playback.baomihua.desktop.sourcesFailed")}: {sourcesError}</p>}
								{sources && sources.length > 0 && (
									<div className="flex flex-wrap gap-1.5">
										{sources.map((s) => (
											<button
												key={s.id}
												type="button"
												onClick={() => setCredentialsId(s.id)}
												className={cn(
													"rounded-full border px-2.5 py-1 text-xs transition-colors",
													credentialsId === s.id
														? "border-primary bg-primary/15 text-primary"
														: "border-line bg-surface text-foreground hover:bg-surface-hover",
												)}
											>
												{s.name || s.id}
												{s.type ? ` · ${s.type}` : ""}
											</button>
										))}
									</div>
								)}
								{sources && sources.length === 0 && (
									<p className="text-xs text-muted-foreground">{sourcesRaw || t("playback.baomihua.desktop.noSources")}</p>
								)}
							</div>
						</Row>
					</Disclosure>

					<div className="space-y-2">
						<Button type="button" variant="outline" size="sm" disabled={!savedCli || dirty || testing} onClick={() => void runTest()}>
							{testing && <Spinner />}
							{t("playback.baomihua.desktop.test")}
						</Button>
						{(results ?? p.lastCheck?.results)?.map((r, i) => (
							<CheckRow key={i} check={r} onRerun={() => void runTest()} />
						))}
					</div>

					<SaveBar dirty={dirty} busy={busy} onSave={() => void save()} onDiscard={discard} />
				</form>
			)}
		</div>
	);
}

function BaomihuaImportCard({ mediaServer }: { mediaServer: unknown }) {
	const { t } = useTranslation("settings");
	const share = useQuery({ queryKey: ["library.media_server_share", mediaServer], queryFn: () => op<MediaServerShare>("library.media_server_share"), retry: false });

	const [url, setUrl] = useState("");
	const [name, setName] = useState("Jellyfin");
	const [username, setUsername] = useState("");
	const [verifyTlsCert, setVerifyTlsCert] = useState(true);
	const [touched, setTouched] = useState({ url: false, name: false, username: false });
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!share.data) return;
		if (!touched.url && share.data.public_url) setUrl(share.data.public_url);
		if (!touched.name) setName(share.data.name || (share.data.active === "emby" ? "Emby" : "Jellyfin"));
		if (!touched.username && share.data.default_user) setUsername(share.data.default_user);
	}, [share.data, touched.name, touched.url, touched.username]);

	const service: "jellyfin" | "emby" = share.data?.active === "emby" ? "emby" : "jellyfin";
	const isHttps = /^https:\/\//i.test(url.trim());

	const built = useMemo(
		() => buildBaomihuaImportUrl({ url, username, name, service, verifyTlsCert: isHttps ? verifyTlsCert : undefined }),
		[isHttps, name, service, url, username, verifyTlsCert],
	);

	const copy = async () => {
		if (!built.ok) return;
		try {
			await navigator.clipboard.writeText(built.url);
			setCopied(true);
			toast({ title: t("playback.baomihua.import.copied") });
			window.setTimeout(() => setCopied(false), 1800);
		} catch (e) {
			toast({ title: t("playback.baomihua.import.copyFailed"), description: message(e), variant: "destructive" });
		}
	};

	const users = share.data?.users ?? [];
	const errorKey = !built.ok
		? built.reason === "missing_url"
			? "playback.baomihua.import.missingUrl"
			: built.reason === "invalid_url"
				? "playback.baomihua.import.invalidUrl"
				: built.reason === "unsupported_scheme"
					? "playback.baomihua.import.unsupportedScheme"
					: "playback.baomihua.import.missingUsername"
		: undefined;

	return (
		<div className="space-y-4 rounded-xl border border-line bg-well/40 p-4">
			<div className="flex flex-wrap items-start gap-2">
				<QrIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
				<div className="min-w-0 flex-1 space-y-1">
					<h4 className="text-sm font-medium">{t("playback.baomihua.import.title")}</h4>
					<p className="text-xs text-muted-foreground">{t("playback.baomihua.import.description")}</p>
				</div>
			</div>

			<div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_auto]">
				<div className="space-y-4">
					<Row label={t("playback.baomihua.import.url")} htmlFor="baomihua-import-url" help={t("playback.baomihua.import.urlHelp")}>
						<Input
							id="baomihua-import-url"
							type="url"
							className="font-mono text-xs"
							value={url}
							placeholder={t("playback.baomihua.import.urlPlaceholder")}
							onChange={(e) => {
								setTouched((x) => ({ ...x, url: true }));
								setUrl(e.target.value);
							}}
						/>
					</Row>
					<Row width="medium" label={t("playback.baomihua.import.name")} htmlFor="baomihua-import-name">
						<Input
							id="baomihua-import-name"
							value={name}
							placeholder={t("playback.baomihua.import.namePlaceholder")}
							onChange={(e) => {
								setTouched((x) => ({ ...x, name: true }));
								setName(e.target.value);
							}}
						/>
					</Row>
					<Row width="medium" label={t("playback.baomihua.import.username")} htmlFor="baomihua-import-user">
						<div className="space-y-2">
							<Input
								id="baomihua-import-user"
								value={username}
								placeholder={t("playback.baomihua.import.usernamePlaceholder")}
								onChange={(e) => {
									setTouched((x) => ({ ...x, username: true }));
									setUsername(e.target.value);
								}}
							/>
							{users.length > 0 && (
								<div className="flex flex-wrap gap-1.5">
									{users.map((u) => (
										<button
											key={u}
											type="button"
											onClick={() => {
												setTouched((x) => ({ ...x, username: true }));
												setUsername(u);
											}}
											className={cn(
												"rounded-full border px-2.5 py-0.5 text-xs transition-colors",
												username === u
													? "border-primary bg-primary/15 text-primary"
													: "border-line bg-surface text-foreground hover:bg-surface-hover",
											)}
										>
											{u}
										</button>
									))}
								</div>
							)}
						</div>
					</Row>
					{isHttps && (
						<Row label={t("playback.baomihua.import.verifyTls")} htmlFor="baomihua-import-tls" help={t("playback.baomihua.import.verifyTlsHelp")}>
							<Switch id="baomihua-import-tls" checked={verifyTlsCert} onCheckedChange={setVerifyTlsCert} />
						</Row>
					)}

					{built.ok ? (
						<div className="space-y-2">
							<div className="flex flex-wrap gap-2">
								<Button asChild variant="outline" size="sm">
									<a href={built.url} target="_blank" rel="noreferrer">
										<ExternalLink />
										{t("playback.baomihua.import.openLink")}
									</a>
								</Button>
								<Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
									{copied ? <Check /> : <Copy />}
									{t("playback.baomihua.import.copyLink")}
								</Button>
							</div>
							<p className="break-all font-mono text-[11px] text-muted-foreground">{built.url}</p>
							<p className="text-xs text-muted-foreground">{t("playback.baomihua.import.noSecrets")}</p>
						</div>
					) : (
						<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
							<span>{errorKey ? t(errorKey) : null}</span>
							{!share.data?.public_url && (
								<Button type="button" variant="link" size="sm" className="h-auto px-0 py-0 text-xs" onClick={() => goTo("service-jellyfin")}>
									{t("playback.baomihua.import.setupServer")}
								</Button>
							)}
						</div>
					)}
				</div>

				{built.ok && (
					<div className="flex shrink-0 flex-col items-center justify-start gap-2">
						<QrCode value={built.url} label={t("playback.baomihua.import.qrLabel")} />
					</div>
				)}
			</div>
		</div>
	);
}

/** NetEase Popcorn (网易爆米花 / Filmly) integration inside Settings → Library → Playback. */
export function BaomihuaSetup({ config }: { config: Record<string, unknown> }) {
	return (
		<Searchable text={["网易爆米花", "爆米花", "NetEase Popcorn", "Filmly", "bmh", "QR", "Jellyfin"]}>
			<div className="space-y-4 border-t border-line pt-5">
				<BaomihuaDesktopCard />
				<BaomihuaImportCard mediaServer={config.media_server} />
			</div>
		</Searchable>
	);
}
