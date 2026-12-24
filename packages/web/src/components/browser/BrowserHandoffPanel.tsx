import { Check, CheckCircle2, Copy, ExternalLink, MonitorPlay, XCircle } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { Badge } from "../common/Badge";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import type { HandoffManualInputSpec } from "./BrowserHandoffModal";

export type HandoffMode = "builtin" | "external";

export type HandoffState =
	| "pending"
	| "starting_builtin"
	| "active_builtin"
	| "active_external"
	| "completing"
	| "completed"
	| "cancelled"
	| "expired"
	| "failed";

export type HandoffCallbackView =
	| ({ kind: "manual_input" } & HandoffManualInputSpec)
	| { kind: "device_code"; userCode: string; verificationUri: string; expiresInSeconds?: number }
	| { kind: "http_callback"; callbackUrl: string; loopback?: boolean }
	| { kind: "confirm"; label?: string };

export type HandoffExternalView = {
	url: string;
	instructions?: string;
	callbacks: HandoffCallbackView[];
};

export type BrowserHandoffPanelProps = {
	title: string;
	description?: string;
	state: HandoffState;
	modes: HandoffMode[];
	recommendedMode?: HandoffMode;
	builtinDisabledReason?: string;
	external?: HandoffExternalView;
	error?: string;
	busy?: boolean;
	/** Show a secondary status line while e.g. syncing models after OAuth finishes. */
	statusNote?: string;
	onStartBuiltin?: () => void | Promise<void>;
	onStartExternal?: () => void | Promise<void>;
	onSubmit?: (value: string) => void | Promise<void>;
	onConfirm?: () => void | Promise<void>;
	onCancel?: () => void | Promise<void>;
	className?: string;
};

function safeHttpUrl(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}

/** Default smart recommendation: remote NAS highlights built-in; localhost highlights user's browser. */
export function defaultRecommendedMode(modes: HandoffMode[], explicit?: HandoffMode): HandoffMode | undefined {
	if (explicit && modes.includes(explicit)) return explicit;
	if (modes.length === 1) return modes[0];
	if (typeof window === "undefined") return modes[0];
	const host = window.location.hostname.toLowerCase();
	const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.endsWith(".localhost");
	const preferred: HandoffMode = isLocal ? "external" : "builtin";
	return modes.includes(preferred) ? preferred : modes[0];
}

/**
 * Declarative dual-mode Browser Handoff entry card (docs/browser.md §1, §4, §7).
 * Shared by Model Provider OAuth, Inbox handoff items, and inline verification cards.
 */
export function BrowserHandoffPanel({
	title,
	description,
	state,
	modes,
	recommendedMode,
	builtinDisabledReason,
	external,
	error,
	busy = false,
	statusNote,
	onStartBuiltin,
	onStartExternal,
	onSubmit,
	onConfirm,
	onCancel,
	className,
}: BrowserHandoffPanelProps) {
	const { t } = useTranslation(["activity", "common"]);
	const idBase = useId();
	const [inputValues, setInputValues] = useState<Record<number, string>>({});
	const [copiedCode, setCopiedCode] = useState<string>();

	const hasBuiltin = modes.includes("builtin");
	const hasExternal = modes.includes("external");
	const rec = defaultRecommendedMode(
		builtinDisabledReason ? modes.filter((m) => m !== "builtin") : modes,
		recommendedMode,
	);
	const terminal = state === "completed" || state === "cancelled" || state === "expired" || state === "failed";
	const activeExternal = state === "active_external";
	const startingBuiltin = state === "starting_builtin";
	const visibleExternalCallbacks =
		!terminal && external
			? activeExternal || !hasBuiltin
				? external.callbacks
				: external.callbacks.filter((c) => c.kind === "device_code" || (state === "active_builtin" && c.kind === "manual_input"))
			: [];
	const showExternalBox = !terminal && !!external && (activeExternal || !hasBuiltin || visibleExternalCallbacks.length > 0);

	const copyCode = async (code: string) => {
		try {
			await navigator.clipboard.writeText(code);
			setCopiedCode(code);
			toast({ title: t("handoff.codeCopied") });
			setTimeout(() => setCopiedCode((cur) => (cur === code ? undefined : cur)), 2000);
		} catch {
			toast({ title: t("browser.copyBlocked"), description: code });
		}
	};

	const submitInput = (idx: number, cb: HandoffManualInputSpec, e: FormEvent) => {
		e.preventDefault();
		const raw = inputValues[idx] ?? "";
		const value = cb.secret ? raw : raw.trim();
		if (!value || !onSubmit) return;
		void Promise.resolve()
			.then(() => onSubmit(value))
			.then(() => {
				setInputValues((prev) => ({ ...prev, [idx]: "" }));
			})
			.catch(() => {});
	};

	return (
		<div className={cn("space-y-3 rounded-lg border border-line bg-well p-3 sm:p-4", className)}>
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0 space-y-0.5">
					<p className="font-medium leading-snug">{title}</p>
					{description && <p className="text-xs text-muted-foreground sm:text-sm">{description}</p>}
				</div>
				{state === "completed" && <Badge tone="success">{t("handoff.state.completed")}</Badge>}
				{state === "cancelled" && <Badge tone="muted">{t("handoff.state.cancelled")}</Badge>}
				{state === "expired" && <Badge tone="warning">{t("handoff.state.expired")}</Badge>}
				{state === "failed" && <Badge tone="danger">{t("handoff.state.failed")}</Badge>}
				{state === "completing" && (
					<Badge tone="primary">
						<Spinner className="mr-1 size-3" /> {t("handoff.state.completing")}
					</Badge>
				)}
			</div>

			{statusNote && (
				<p className="flex items-center gap-2 text-xs text-muted-foreground sm:text-sm">
					<Spinner className="size-3.5" /> {statusNote}
				</p>
			)}

			{error && state !== "completed" && (
				<p role="alert" className="break-words rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground sm:text-sm">
					{error}
				</p>
			)}

			{!terminal && (hasBuiltin || hasExternal) && (
				<div className="flex flex-wrap gap-2">
					{hasBuiltin && onStartBuiltin && (
						<Button
							type="button"
							variant={rec === "builtin" ? "default" : "outline"}
							disabled={busy || startingBuiltin || !!builtinDisabledReason}
							onClick={() => void Promise.resolve().then(() => onStartBuiltin()).catch(() => {})}
							className="min-h-10"
						>
							{startingBuiltin ? <Spinner /> : <MonitorPlay className="size-4" />}
							<span>{state === "active_builtin" ? t("handoff.reopenBuiltin") : t("handoff.useBuiltin")}</span>
							{rec === "builtin" && modes.length > 1 && !builtinDisabledReason && (
								<span className="ml-1 rounded bg-primary-foreground/20 px-1.5 py-0.5 text-[10px] font-medium">
									{t("handoff.recommended")}
								</span>
							)}
						</Button>
					)}
					{hasExternal && onStartExternal && (
						<Button
							type="button"
							variant={rec === "external" ? "default" : "outline"}
							disabled={busy}
							onClick={() => void Promise.resolve().then(() => onStartExternal()).catch(() => {})}
							className="min-h-10"
						>
							<ExternalLink className="size-4" />
							<span>{t("handoff.useExternal")}</span>
							{rec === "external" && modes.length > 1 && (
								<span className="ml-1 rounded bg-primary-foreground/20 px-1.5 py-0.5 text-[10px] font-medium">
									{t("handoff.recommended")}
								</span>
							)}
						</Button>
					)}
				</div>
			)}

			{!terminal && hasBuiltin && builtinDisabledReason && (
				<p className="text-xs text-warning">{builtinDisabledReason}</p>
			)}

			{/* External callbacks (shown when active_external, external-only, device_code, or open manual_input during built-in mode) */}
			{showExternalBox && external && (() => {
				const safeExternalUrl = safeHttpUrl(external.url);
				return (
				<div className="space-y-3 rounded-md border border-line bg-surface p-3">
					{(activeExternal || !hasBuiltin) && safeExternalUrl && (
						<div className="space-y-1">
							<a
								href={safeExternalUrl}
								target="_blank"
								rel="noreferrer noopener"
								className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
							>
								<ExternalLink className="size-4 shrink-0" />
								{t("handoff.openExternalLink")}
							</a>
							{external.instructions && <p className="text-xs text-muted-foreground">{external.instructions}</p>}
						</div>
					)}

					{visibleExternalCallbacks.map((cb, idx) => {
						if (cb.kind === "device_code") {
							const safeVerifyUrl = safeHttpUrl(cb.verificationUri);
							return (
								<div key={idx} className="space-y-1.5 rounded-md bg-well p-3">
									<p className="text-xs text-muted-foreground">{t("handoff.deviceCodePrompt")}</p>
									<div className="flex flex-wrap items-center gap-2">
										<code className="font-mono text-2xl font-semibold tracking-widest">{cb.userCode}</code>
										<Button type="button" variant="outline" size="sm" onClick={() => void copyCode(cb.userCode)}>
											{copiedCode === cb.userCode ? <Check className="size-4" /> : <Copy className="size-4" />}
											{copiedCode === cb.userCode ? t("handoff.copied") : t("handoff.copyCode")}
										</Button>
									</div>
									{safeVerifyUrl && (
										<a
											href={safeVerifyUrl}
											target="_blank"
											rel="noreferrer noopener"
											className="inline-flex items-center gap-1.5 break-all text-xs text-primary hover:underline"
										>
											<ExternalLink className="size-3.5 shrink-0" />
											{safeVerifyUrl}
										</a>
									)}
								</div>
							);
						}
						if (cb.kind === "http_callback") {
							return (
								<p key={idx} className="flex items-center gap-2 text-xs text-muted-foreground">
									<Spinner className="size-3.5" />
									{cb.loopback ? t("handoff.waitingLoopback") : t("handoff.waitingCallback")}
								</p>
							);
						}
						if (cb.kind === "manual_input") {
							const val = inputValues[idx] ?? "";
							const ready = cb.secret ? !!val : !!val.trim();
							return (
								<form key={idx} className="space-y-1.5" onSubmit={(e) => submitInput(idx, cb, e)}>
									<label htmlFor={`${idBase}-${idx}`} className="block text-xs font-medium">
										{cb.label}
									</label>
									<div className="flex gap-2">
										<Input
											id={`${idBase}-${idx}`}
											type={cb.secret ? "password" : "text"}
											autoComplete={cb.secret ? "new-password" : "off"}
											placeholder={cb.placeholder}
											value={val}
											onChange={(e) => setInputValues((prev) => ({ ...prev, [idx]: e.target.value }))}
											className="h-9 min-w-0 flex-1 font-mono text-xs"
										/>
										<Button type="submit" size="sm" className="h-9 shrink-0" disabled={busy || !ready || !onSubmit}>
											{busy && <Spinner />}
											{t("handoff.submit")}
										</Button>
									</div>
								</form>
							);
						}
						if (cb.kind === "confirm") {
							return (
								<Button key={idx} type="button" size="sm" disabled={busy || !onConfirm} onClick={() => void Promise.resolve().then(() => onConfirm?.()).catch(() => {})}>
									{busy ? <Spinner /> : <CheckCircle2 className="size-4" />}
									{cb.label ?? t("handoff.markDone")}
								</Button>
							);
						}
						return null;
					})}
				</div>
				);
			})()}

			{!terminal && onCancel && (
				<div className="flex justify-end">
					<Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void Promise.resolve().then(() => onCancel()).catch(() => {})}>
						<XCircle className="size-4" />
						{t("common:actions.cancel")}
					</Button>
				</div>
			)}
		</div>
	);
}
