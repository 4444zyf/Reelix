import { CheckCircle2, ExternalLink, Maximize2, Minimize2, XCircle } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { Spinner } from "../common/States";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { BrowserViewport } from "./BrowserViewport";

export type HandoffManualInputSpec = {
	label: string;
	placeholder?: string;
	secret?: boolean;
	hint?: "redirect_url" | "code" | "token" | "cookie" | "text";
};

export type BrowserHandoffModalProps = {
	open: boolean;
	title: string;
	description?: string;
	tabId?: string;
	handoffId?: string;
	ephemeral?: boolean;
	allowManualConfirm?: boolean;
	canSwitchExternal?: boolean;
	/** Present when a manual code/URL prompt remains open even during built-in mode (e.g. copy-code OAuth). */
	manualInput?: HandoffManualInputSpec;
	busy?: boolean;
	error?: string;
	onClose: () => void;
	onComplete?: () => void | Promise<void>;
	onCancel?: () => void | Promise<void>;
	onSwitchExternal?: () => void | Promise<void>;
	onSubmitManual?: (value: string) => void | Promise<void>;
};

/**
 * In-place modal hosting the live built-in browser for a Handoff flow (docs/browser.md §1, §6.3, §7).
 * Supports fullscreen expansion, opening in /browser, manual code entry when required, and mode switching.
 */
export function BrowserHandoffModal({
	open,
	title,
	description,
	tabId,
	handoffId,
	ephemeral = false,
	allowManualConfirm = false,
	canSwitchExternal = false,
	manualInput,
	busy = false,
	error,
	onClose,
	onComplete,
	onCancel,
	onSwitchExternal,
	onSubmitManual,
}: BrowserHandoffModalProps) {
	const { t } = useTranslation(["activity", "common"]);
	const manualId = useId();
	const [fullscreen, setFullscreen] = useState(false);
	const [manualValue, setManualValue] = useState("");

	const handleSubmitManual = (e: FormEvent) => {
		e.preventDefault();
		const trimmed = manualInput?.secret ? manualValue : manualValue.trim();
		if (!trimmed || !onSubmitManual) return;
		void Promise.resolve()
			.then(() => onSubmitManual(trimmed))
			.then(() => setManualValue(""))
			.catch(() => {});
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
		>
			<DialogContent
				className={cn(
					"flex flex-col gap-3 overflow-hidden p-3 sm:p-4",
					fullscreen
						? "h-[100dvh] w-screen max-w-none rounded-none border-0"
						: "max-h-[94dvh] w-[calc(100vw-1rem)] max-w-5xl rounded-xl",
				)}
			>
				<DialogHeader className="shrink-0 space-y-1 pr-8 text-left">
					<DialogTitle className="truncate text-base sm:text-lg">{title}</DialogTitle>
					{description && <DialogDescription className="text-xs sm:text-sm">{description}</DialogDescription>}
				</DialogHeader>

				{error && (
					<div role="alert" className="shrink-0 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground sm:text-sm">
						{error}
					</div>
				)}

				<div className="min-h-0 flex-1 overflow-y-auto">
					{tabId ? (
						<BrowserViewport
							tabId={tabId}
							showTabs
							fullscreen={fullscreen}
							onToggleFullscreen={() => setFullscreen((v) => !v)}
							openInBrowserHref={
								ephemeral
									? undefined
									: handoffId
										? `/browser?tab=${encodeURIComponent(tabId)}&handoff=${encodeURIComponent(handoffId)}`
										: `/browser?tab=${encodeURIComponent(tabId)}`
							}
							maxViewportHeight={fullscreen ? "calc(100dvh - 13rem)" : "calc(94dvh - 17rem)"}
						/>
					) : (
						<div className="flex min-h-60 items-center justify-center gap-2 rounded-lg border border-line bg-well text-sm text-muted-foreground">
							<Spinner /> {t("handoff.startingBuiltin")}
						</div>
					)}
				</div>

				{manualInput && onSubmitManual && (
					<form className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line pt-2" onSubmit={handleSubmitManual}>
						<label htmlFor={manualId} className="w-full text-xs font-medium text-muted-foreground sm:w-auto">
							{manualInput.label}
						</label>
						<Input
							id={manualId}
							type={manualInput.secret ? "password" : "text"}
							autoComplete={manualInput.secret ? "new-password" : "off"}
							placeholder={manualInput.placeholder}
							value={manualValue}
							onChange={(e) => setManualValue(e.target.value)}
							className="h-9 min-w-0 flex-1 font-mono text-xs"
						/>
						<Button type="submit" size="sm" className="h-9 shrink-0" disabled={busy || !(manualInput.secret ? manualValue : manualValue.trim())}>
							{busy && <Spinner />}
							{t("handoff.submit")}
						</Button>
					</form>
				)}

				<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
					<div className="flex flex-wrap items-center gap-2">
						<Button type="button" variant="ghost" size="sm" onClick={() => setFullscreen((v) => !v)}>
							{fullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
							{fullscreen ? t("browser.exitFullscreen") : t("browser.fullscreen")}
						</Button>
						{canSwitchExternal && onSwitchExternal && (
							<Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void Promise.resolve().then(() => onSwitchExternal()).catch(() => {})}>
								<ExternalLink className="size-4" />
								{t("handoff.switchExternal")}
							</Button>
						)}
					</div>
					<div className="flex flex-wrap items-center gap-2">
						{onCancel && (
							<Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void Promise.resolve().then(() => onCancel()).catch(() => {})}>
								<XCircle className="size-4" />
								{t("common:actions.cancel")}
							</Button>
						)}
						{allowManualConfirm && onComplete && (
							<Button type="button" size="sm" disabled={busy || !tabId} onClick={() => void Promise.resolve().then(() => onComplete()).catch(() => {})}>
								{busy ? <Spinner /> : <CheckCircle2 className="size-4" />}
								{t("handoff.markDone")}
							</Button>
						)}
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
