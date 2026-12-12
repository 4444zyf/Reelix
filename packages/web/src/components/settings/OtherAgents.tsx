import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, History, MoreHorizontal, Pencil, Plus, Trash2, X } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { op, runOp } from "../../lib/api";
import type { McpClientInfo } from "../../lib/types";
import { formatDateTime, formatNumber, timeAgo } from "../../lib/utils";
import { Badge } from "../common/Badge";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { ErrorState, Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { NumberField } from "../ui/number-field";
import { Select } from "../ui/select";
import { Switch } from "../ui/switch";
import { Disclosure, LIST_BUTTON, Row, SaveBar, useConfigDraft } from "./form";
import { ServiceCard } from "./Services";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Kind = McpClientInfo["kind"];
type AllowFrom = { address: string; via: "proxy" | "tunnel" }[];

/** A block of text with a Copy button: the configuration and the token, each copied on its own. */
function CopyBlock({ text, label }: { text: string; label: string }) {
	const { t } = useTranslation("settings");
	const [copied, setCopied] = useState(false);
	const block = useRef<HTMLPreElement>(null);
	async function copy() {
		if (navigator.clipboard) {
			try {
				await navigator.clipboard.writeText(text);
				setCopied(true);
				return;
			} catch {
				// Select the text for manual copying when clipboard access is unavailable.
			}
		}
		if (!block.current) return;
		const range = document.createRange();
		range.selectNodeContents(block.current);
		const selection = window.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
	}
	return (
		<div className="space-y-1">
			<div className="flex items-center justify-between gap-2">
				<span className="text-xs font-medium text-muted-foreground">{label}</span>
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => void copy()}
				>
					{copied ? <Check /> : <Copy />} {copied ? t("agents.copied") : t("form.copy")}
				</Button>
			</div>
			<pre ref={block} className="overflow-x-auto rounded-md bg-well p-3 font-mono text-xs">{text}</pre>
		</div>
	);
}

/** Shown once, after Add: the configuration for the client, and the token alone, never on a command line (§7.1). */
function OncePanel({ name, kind, token, onDone }: { name: string; kind: Kind; token: string; onDone: () => void }) {
	const { t } = useTranslation("settings");
	const url = `${location.origin}/mcp`;
	const config = JSON.stringify({ mcpServers: { reelix: { type: "http", url, headers: { Authorization: "Bearer ${REELIX_MCP_TOKEN}" } } } }, null, 2);
	return (
		<div className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-3" data-testid="mcp-once">
			<p className="text-sm font-medium">{t("agents.onceTitle", { name })}</p>
			<p className="text-sm text-warning">{t("agents.onceWarning")}</p>
			{kind === "claude_code" ? (
				<>
					<CopyBlock label={t("agents.configLabel")} text={config} />
					<CopyBlock label={t("agents.tokenLabel")} text={token} />
					<p className="text-sm text-muted-foreground">{t("agents.tokenWhere")}</p>
				</>
			) : (
				<>
					<CopyBlock label={t("agents.addressLabel")} text={url} />
					<CopyBlock label={t("agents.tokenLabel")} text={token} />
					<p className="text-sm text-muted-foreground">{t("agents.otherHow")}</p>
				</>
			)}
			{location.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) && <p className="text-sm text-muted-foreground">{t("agents.addressNote")}</p>}
			<Button type="button" onClick={onDone}>
				{t("agents.done")}
			</Button>
		</div>
	);
}

/** Add a client: a name and a kind, one button; the token is then shown once. */
function AddClient() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const [name, setName] = useState("");
	const [kind, setKind] = useState<Kind>("claude_code");
	const [busy, setBusy] = useState(false);
	const [made, setMade] = useState<{ name: string; kind: Kind; token: string }>();
	if (made) return <OncePanel {...made} onDone={() => setMade(undefined)} />;
	const add = async () => {
		setBusy(true);
		try {
			const r = await op<{ client: McpClientInfo; token: string }>("mcp.client_add", { name: name.trim(), kind });
			setMade({ name: r.client.name, kind, token: r.token });
			setName("");
			qc.invalidateQueries({ queryKey: ["mcp.clients"] });
		} catch (e) {
			toast({ title: t("agents.notAdded"), description: message(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};
	return (
		<form className="space-y-3" onSubmit={(e) => (e.preventDefault(), void add())}>
			<p className="text-sm font-medium">{t("agents.addTitle")}</p>
			<div className="flex flex-wrap items-end gap-2">
				<label className="min-w-0 flex-1 space-y-1 text-sm">
					<span className="block text-xs text-muted-foreground">{t("agents.name")}</span>
					<Input value={name} maxLength={80} placeholder="Claude Code" onChange={(e) => setName(e.target.value)} />
				</label>
				<label className="w-full space-y-1 text-sm sm:w-48">
					<span className="block text-xs text-muted-foreground">{t("agents.kind")}</span>
					<Select
						value={kind}
						onValueChange={(v) => setKind(v as Kind)}
						options={[
							{ value: "claude_code", label: t("agents.kinds.claude_code") },
							{ value: "other", label: t("agents.kinds.other") },
						]}
					/>
				</label>
				<Button type="submit" disabled={busy || !name.trim()}>
					{busy ? <Spinner /> : <Plus />} {t("agents.add")}
				</Button>
			</div>
		</form>
	);
}

/** Change: the name, the two switches (both off at first) and the client's day. One Save. */
function ChangeDialog({ client, open, onOpenChange }: { client: McpClientInfo; open: boolean; onOpenChange: (o: boolean) => void }) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const [draft, setDraft] = useState(() => ({ name: client.name, may_ask: client.may_ask, may_download: client.may_download, limits: { ...client.limits } as Record<string, number | string | undefined> }));
	const [busy, setBusy] = useState(false);
	const limit = (key: keyof McpClientInfo["limits"], label: string, zero?: string, step = 1) => (
		<Row width="short" label={label} htmlFor={`mcp-${key}`}>
			<NumberField id={`mcp-${key}`} value={draft.limits[key]} min={0} step={step} integer={step === 1} zeroLabel={zero} onChange={(v) => setDraft((d) => ({ ...d, limits: { ...d.limits, [key]: v } }))} />
		</Row>
	);
	const save = async () => {
		setBusy(true);
		try {
			await runOp("mcp.client_change", { id: client.id, name: draft.name.trim(), may_ask: draft.may_ask, may_download: draft.may_download, limits: draft.limits });
			await qc.invalidateQueries({ queryKey: ["mcp.clients"] });
			onOpenChange(false);
		} catch (e) {
			toast({ title: t("field.notSaved"), description: message(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
			<DialogContent className="surface-card max-h-[90dvh] max-w-lg overflow-y-auto rounded-xl">
				<DialogHeader>
					<DialogTitle>{t("agents.changeTitle", { name: client.name })}</DialogTitle>
				</DialogHeader>
				<form id={`mcp-change-${client.id}`} className="space-y-4" onSubmit={(e) => (e.preventDefault(), void save())}>
					<Row label={t("agents.name")} htmlFor={`mcp-name-${client.id}`}>
						<Input id={`mcp-name-${client.id}`} value={draft.name} maxLength={80} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
					</Row>
					<Row label={t("agents.mayAsk")} help={t("agents.mayAskHelp")} htmlFor={`mcp-ask-${client.id}`}>
						<Switch id={`mcp-ask-${client.id}`} checked={draft.may_ask} onCheckedChange={(on) => setDraft((d) => ({ ...d, may_ask: on }))} />
					</Row>
					<Row label={t("agents.mayDownload")} help={t("agents.mayDownloadHelp")} htmlFor={`mcp-dl-${client.id}`}>
						<Switch id={`mcp-dl-${client.id}`} checked={draft.may_download} onCheckedChange={(on) => setDraft((d) => ({ ...d, may_download: on }))} />
					</Row>
					<Disclosure title={t("agents.dayLimits")}>
						<div className="space-y-3">
							{limit("asks_per_day", t("agents.asksPerDay"))}
							{limit("downloads_per_day", t("agents.downloadsPerDay"))}
							{limit("tokens_per_day", t("agents.tokensPerDay"), t("agents.none"))}
							{limit("usd_per_day", t("agents.usdPerDay"), t("agents.none"), 0.1)}
						</div>
					</Disclosure>
				</form>
				<DialogFooter className="gap-2">
					<Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
						{t("agents.cancel")}
					</Button>
					<Button type="submit" form={`mcp-change-${client.id}`} disabled={busy || !draft.name.trim()}>
						{busy && <Spinner />} {t("agents.save")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** One client: name, what it may do, last used, today's use, a menu (Change, Revoke); it opens to its last 20 calls. */
function ClientRow({ client }: { client: McpClientInfo }) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const [changing, setChanging] = useState(false);
	const [revoking, setRevoking] = useState(false);
	const live = !client.revoked_at;
	return (
		<div className="space-y-2 rounded-lg border border-line bg-surface px-3 py-2.5" data-testid={`mcp-client-${client.id}`}>
			<div className="flex flex-wrap items-center gap-2">
				<p className="min-w-0 flex-1 break-words text-sm font-semibold">{client.name}</p>
				{live ? (
					<>
						<Badge tone="muted">{t("agents.reads")}</Badge>
						{client.may_ask && <Badge tone="info">{t("agents.asks")}</Badge>}
						{client.may_download && <Badge tone="warning">{t("agents.downloads")}</Badge>}
					</>
				) : (
					<Badge tone="muted">{t("agents.revoked")}</Badge>
				)}
				{live && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("agents.actions", { name: client.name })}>
								<MoreHorizontal />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-40">
							<DropdownMenuItem onClick={() => setChanging(true)}>
								<Pencil className="mr-2 h-4 w-4" /> {t("agents.change")}
							</DropdownMenuItem>
							<DropdownMenuItem className="text-destructive-foreground" onClick={() => setRevoking(true)}>
								<Trash2 className="mr-2 h-4 w-4" /> {t("agents.revoke")}
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>
			<p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
				<span>{t(`agents.kinds.${client.kind}`)}</span>
				<span>{client.last_used_at ? t("agents.lastUsed", { when: timeAgo(client.last_used_at) }) : t("agents.neverUsed")}</span>
				{live && <span>{t("agents.today", { calls: formatNumber(client.today.calls), asks: formatNumber(client.today.asks), downloads: formatNumber(client.today.downloads) })}</span>}
				{client.revoked_at && <span>{t("agents.revokedAt", { date: formatDateTime(client.revoked_at) })}</span>}
			</p>
			{client.last_calls.length > 0 && (
				<Disclosure title={t("agents.lastCalls")}>
					<ul className="space-y-1">
						{client.last_calls.map((c, i) => (
							<li key={i} className="rounded-md bg-well px-2.5 py-1.5 text-xs">
								<span className="flex flex-wrap items-center gap-x-2">
									<History className="size-3 text-muted-foreground" aria-hidden />
									<span className="font-mono">{c.tool}</span>
									<Badge tone={c.outcome === "ok" ? "success" : c.outcome === "refused" ? "warning" : "danger"}>{t(`agents.outcome.${c.outcome}`)}</Badge>
									<span className="ml-auto text-muted-foreground" title={formatDateTime(c.at)}>
										{timeAgo(c.at)}
									</span>
								</span>
								<span className="mt-0.5 block break-words font-mono text-muted-foreground">{c.words}</span>
							</li>
						))}
					</ul>
				</Disclosure>
			)}
			{changing && <ChangeDialog client={client} open={changing} onOpenChange={setChanging} />}
			<ConfirmDialog
				open={revoking}
				onOpenChange={setRevoking}
				title={t("agents.revokeTitle", { name: client.name })}
				description={t("agents.revokeBody")}
				destructive
				confirmLabel={t("agents.revoke")}
				onConfirm={async () => {
					await runOp("mcp.client_revoke", { id: client.id });
					await qc.invalidateQueries({ queryKey: ["mcp.clients"] });
				}}
			/>
		</div>
	);
}

/** Where agents may connect from besides this machine (`mcp.allow_from`): HTTPS proxies and encrypted tunnels. One Save. */
function AllowFrom({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const draft = useConfigDraft(config, ["mcp.allow_from"]);
	const list = (draft.get("mcp.allow_from") as AllowFrom | undefined) ?? [];
	const set = (next: AllowFrom) => draft.set("mcp.allow_from", next);
	return (
		<form className="space-y-3" onSubmit={(e) => (e.preventDefault(), void draft.save())}>
			<Row width="wide" label={t("agents.allowFrom")} help={t("agents.allowFromHelp")} technical="mcp.allow_from" error={draft.errors["mcp.allow_from"]}>
				<div className="space-y-2">
					{list.length === 0 && <p className="text-sm text-muted-foreground">{t("agents.onlyHere")}</p>}
					{list.map((e, i) => (
						<div key={i} className="flex flex-wrap items-center gap-2">
							<Input className="min-w-0 flex-1 font-mono" aria-label={t("agents.address")} placeholder="10.8.0.0/24" value={e.address} onChange={(ev) => set(list.map((x, j) => (j === i ? { ...x, address: ev.target.value } : x)))} />
							<Select
								className="w-full sm:w-56"
								aria-label={t("agents.via")}
								value={e.via}
								onValueChange={(v) => set(list.map((x, j) => (j === i ? { ...x, via: v as "proxy" | "tunnel" } : x)))}
								options={[
									{ value: "proxy", label: t("agents.viaProxy") },
									{ value: "tunnel", label: t("agents.viaTunnel") },
								]}
							/>
							<Button type="button" variant="ghost" size="icon" className={LIST_BUTTON} aria-label={t("agents.removeAddress")} onClick={() => set(list.filter((_, j) => j !== i))}>
								<X />
							</Button>
						</div>
					))}
					<Button type="button" variant="outline" size="sm" onClick={() => set([...list, { address: "", via: "proxy" }])}>
						<Plus /> {t("agents.addAddress")}
					</Button>
				</div>
			</Row>
			<SaveBar dirty={draft.dirty} busy={draft.busy} onSave={() => void draft.save()} onDiscard={draft.discard} />
		</form>
	);
}

/**
 * Settings → Services → Other agents (docs/mcp-server.md §7.4): where agents may connect from, the clients with what
 * each may do and asked lately, and Add a client with its configuration shown once.
 */
export function OtherAgentsCard({ config }: { config: Record<string, unknown> }) {
	const { t } = useTranslation("settings");
	const clients = useQuery({ queryKey: ["mcp.clients"], queryFn: () => op<McpClientInfo[]>("mcp.clients") });
	const live = (clients.data ?? []).filter((c) => !c.revoked_at);
	return (
		<ServiceCard id="agents" title={t("agents.title")} state={live.length ? "connected" : "unused"} effect={live.length ? t("agents.what", { names: live.map((c) => c.name).join(", ") }) : t("agents.unused")} search={["mcp", "claude code", "agent", "token"]}>
			<p className="text-sm text-muted-foreground">{t("agents.intro")}</p>
			<AllowFrom config={config} />
			{clients.isLoading ? (
				<Spinner />
			) : clients.error ? (
				<ErrorState error={clients.error} onRetry={() => void clients.refetch()} />
			) : (
				<div className="space-y-2">
					{clients.data!.map((c) => (
						<ClientRow key={c.id} client={c} />
					))}
				</div>
			)}
			<p className="text-xs text-muted-foreground">{t("agents.preferences")}</p>
			<AddClient />
		</ServiceCard>
	);
}
