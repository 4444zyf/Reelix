import { AlertTriangle, Check, MoreHorizontal, Route } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { shownAddress } from "../../lib/proxy-choice";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";

function DirectDot({ selected }: { selected?: boolean }) {
	if (selected) return <span aria-hidden className="size-2.5 shrink-0 rounded-full bg-foreground" />;
	return <span aria-hidden className="size-3.5 shrink-0 rounded-full border border-input" />;
}

function ProxyCheckDot() {
	return (
		<span aria-hidden className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
			<Check className="size-2.5 stroke-[3]" />
		</span>
	);
}

/**
 * How one model provider connects during sign-in (Settings → Models → Add a provider):
 * native radio pills sharing the three-state visual language with ProxySection.
 * `value`: undefined is direct, "default" the shared proxy, anything else its own address.
 */
export function ProxyChoice({ name, value, defaultUrl, onChange }: { name: string; value?: string; defaultUrl?: string; onChange: (value?: string) => void }) {
	const { t } = useTranslation("settings");
	const mode = value === undefined ? "direct" : value === "default" ? "default" : "other";
	const hasDefault = !!defaultUrl?.trim();
	// A provider saved as "the proxy above" keeps that choice when the proxy above has been removed: the owner picks another, knowingly.
	const missingDefault = mode === "default" && !hasDefault;
	const groupName = useId();
	const inputRef = useRef<HTMLInputElement>(null);
	const prevMode = useRef(mode);

	useEffect(() => {
		if (prevMode.current !== "other" && mode === "other") {
			const id = requestAnimationFrame(() => inputRef.current?.focus());
			prevMode.current = mode;
			return () => cancelAnimationFrame(id);
		}
		prevMode.current = mode;
	}, [mode]);

	const pill =
		"inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-control border px-3 text-sm transition-colors sm:min-h-9 pointer-coarse:min-h-11 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background";
	const idle = "border-border bg-transparent text-muted-foreground hover:border-input hover:text-foreground";

	return (
		<div className="space-y-2">
			<div className="flex flex-wrap gap-2">
				<label className={cn(pill, mode === "direct" ? "border-input bg-background font-medium text-foreground" : idle)}>
					<input type="radio" name={groupName} value="direct" checked={mode === "direct"} onChange={() => onChange(undefined)} className="sr-only focus-visible:outline-none" />
					<DirectDot selected={mode === "direct"} />
					<span>{t("proxy.direct")}</span>
				</label>
				{(hasDefault || missingDefault) && (
					<label className={cn(pill, missingDefault ? "border-warning/70 bg-warning/10 font-medium text-foreground" : mode === "default" ? "border-primary/70 bg-primary/10 font-medium text-foreground" : idle)}>
						<input type="radio" name={groupName} value="default" checked={mode === "default"} onChange={() => onChange("default")} className="sr-only focus-visible:outline-none" />
						{missingDefault ? <AlertTriangle aria-hidden className="size-3.5 shrink-0 text-warning" /> : mode === "default" ? <ProxyCheckDot /> : <DirectDot />}
						<span>{t("proxy.useDefault")}</span>
					</label>
				)}
				<label className={cn(pill, mode === "other" ? "border-info/70 bg-info/10 font-medium text-foreground" : idle)}>
					<input type="radio" name={groupName} value="other" checked={mode === "other"} onChange={() => mode !== "other" && onChange("")} className="sr-only focus-visible:outline-none" />
					<Route aria-hidden className={cn("size-3.5 shrink-0", mode === "other" && "text-info")} />
					<span>{t("proxy.ownAddress")}</span>
				</label>
			</div>
			{mode === "default" && hasDefault && <p className="break-all font-mono text-xs text-muted-foreground">{shownAddress(defaultUrl!)}</p>}
			{missingDefault && <p className="text-xs text-warning">{t("proxy.noDefaultChoose")}</p>}
			{mode === "other" && (
				<Input
					ref={inputRef}
					className="font-mono text-xs"
					aria-label={t("proxy.addressFor", { name })}
					value={value}
					placeholder={t("proxy.urlPlaceholder")}
					onChange={(e) => onChange(e.target.value)}
				/>
			)}
		</div>
	);
}

/** Compact three-state key shown under the bulk actions in Settings → Proxy. */
export function ProxyLegend({ hasDefault }: { hasDefault: boolean }) {
	const { t } = useTranslation("settings");
	return (
		<div className="space-y-1">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
				<span className="inline-flex items-center gap-1.5">
					<DirectDot />
					{t("proxy.direct")}
				</span>
				<span className="inline-flex items-center gap-1.5">
					<ProxyCheckDot />
					{t("proxy.useDefault")}
				</span>
				<span className="inline-flex items-center gap-1.5">
					<Route aria-hidden className="size-3.5 shrink-0 text-info" />
					{t("proxy.ownAddress")}
				</span>
			</div>
			{!hasDefault && <p className="text-xs text-muted-foreground">{t("proxy.noDefaultHint")}</p>}
		</div>
	);
}

/**
 * One service or model provider chip in Settings → Proxy: clicking toggles between direct and the shared proxy
 * (or opens and shuts the address field when it has an address of its own); its quiet trailing menu offers all three
 * states. `editing` is whether its address field is showing; `onEditOwn(toggle)` opens it, or with `toggle` shuts an open one.
 */
export function ProxyItemChip({
	name,
	tooltip,
	value,
	hasDefault,
	icon,
	note,
	editing,
	buttonRef,
	onChange,
	onEditOwn,
}: {
	name: string;
	tooltip?: string;
	value?: string;
	hasDefault: boolean;
	icon?: ReactNode;
	note?: string;
	editing: boolean;
	buttonRef: (el: HTMLButtonElement | null) => void;
	onChange: (value?: string) => void;
	onEditOwn: (toggle: boolean) => void;
}) {
	const { t } = useTranslation("settings");
	const skipCloseFocus = useRef(false);
	const mode = value === undefined ? "direct" : value === "default" ? "default" : "other";
	const missingDefault = mode === "default" && !hasDefault;
	const stateText =
		mode === "direct"
			? t("proxy.direct")
			: missingDefault
				? t("proxy.noDefault")
				: mode === "default"
					? t("proxy.useDefault")
					: value
						? `${t("proxy.ownAddress")}: ${shownAddress(value)}`
						: t("proxy.ownAddress");

	return (
		<div
			title={tooltip ?? name}
			className={cn(
				"inline-flex max-w-full items-stretch rounded-control border text-sm transition-colors",
				mode === "direct" && "border-border bg-surface text-muted-foreground",
				mode === "default" && !missingDefault && "border-primary/70 bg-primary/10 text-foreground",
				missingDefault && "border-warning/70 bg-warning/10 text-foreground",
				mode === "other" && "border-info/70 bg-info/10 text-foreground",
				mode === "other" && editing && "ring-1 ring-info",
			)}
		>
			<button
				ref={buttonRef}
				type="button"
				disabled={mode === "direct" && !hasDefault}
				aria-pressed={mode === "other" ? undefined : mode === "default"}
				aria-expanded={mode === "other" ? editing : undefined}
				aria-label={t("proxy.itemState", { name, state: stateText })}
				onClick={() => {
					if (mode === "direct") onChange("default");
					else if (mode === "default") onChange(undefined);
					else onEditOwn(true);
				}}
				className="inline-flex min-h-11 min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-l-[var(--radius-control)] py-1 pl-3 pr-1.5 text-left transition-colors enabled:hover:text-foreground focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card disabled:cursor-not-allowed sm:min-h-9 pointer-coarse:min-h-11"
			>
				{/* The name keeps the first line; on a narrow screen the note and the address go under it. */}
				<span className="inline-flex min-w-0 max-w-full items-center gap-2">
					{mode === "direct" ? (
						<DirectDot />
					) : missingDefault ? (
						<AlertTriangle aria-hidden className="size-3.5 shrink-0 text-warning" />
					) : mode === "default" ? (
						<ProxyCheckDot />
					) : (
						<Route aria-hidden className="size-3.5 shrink-0 text-info" />
					)}
					{icon}
					<span className={cn("truncate", mode !== "direct" && "font-medium")}>
						{name}
					</span>
				</span>
				{(note || mode === "other") && (
					<span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs">
						{note && <span className="shrink-0 font-normal text-muted-foreground">{note}</span>}
						{note && mode === "other" && (
							<span aria-hidden className="text-muted-foreground">
								·
							</span>
						)}
						{mode === "other" &&
							(value ? (
								<span className="max-w-[11rem] truncate font-mono text-info sm:max-w-[15rem]" title={shownAddress(value)}>
									{shownAddress(value)}
								</span>
							) : (
								<span className="text-info">{t("proxy.ownAddress")}</span>
							))}
					</span>
				)}
			</button>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<button
						type="button"
						aria-label={t("proxy.modelFor", { name })}
						className="inline-flex min-h-11 w-11 shrink-0 items-center justify-center rounded-r-[var(--radius-control)] text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card sm:min-h-9 sm:w-9 pointer-coarse:min-h-11 pointer-coarse:w-11"
					>
						<MoreHorizontal className="size-3.5" />
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					onCloseAutoFocus={(e) => {
						if (skipCloseFocus.current) {
							skipCloseFocus.current = false;
							e.preventDefault();
							onEditOwn(false);
						}
					}}
				>
					<DropdownMenuItem className="relative min-h-11 pl-8 sm:min-h-9 pointer-coarse:min-h-11" onSelect={() => onChange(undefined)}>
						{mode === "direct" && <Check aria-hidden className="absolute left-2 size-4 text-primary" />}
						{t("proxy.direct")}
					</DropdownMenuItem>
					<DropdownMenuItem className="relative min-h-11 pl-8 sm:min-h-9 pointer-coarse:min-h-11" disabled={!hasDefault} onSelect={() => onChange("default")}>
						{mode === "default" && <Check aria-hidden className="absolute left-2 size-4 text-primary" />}
						{t("proxy.useDefault")}
					</DropdownMenuItem>
					<DropdownMenuItem
						className="relative min-h-11 pl-8 sm:min-h-9 pointer-coarse:min-h-11"
						onSelect={() => {
							skipCloseFocus.current = true;
							onEditOwn(false);
						}}
					>
						{mode === "other" && <Check aria-hidden className="absolute left-2 size-4 text-primary" />}
						{t("proxy.ownAddress")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/**
 * Inline full-width editor shown right beneath a group's chips when configuring an item's own proxy address.
 * Escape, or Done with nothing typed, is `onCancel`: the row goes back to the choice it had.
 */
export function ProxyAddressBar({
	name,
	value,
	hasDefault,
	showError,
	focusTick,
	onChange,
	onDone,
	onCancel,
}: {
	name: string;
	value: string;
	hasDefault: boolean;
	showError: boolean;
	focusTick: number;
	onChange: (value?: string) => void;
	onDone: () => void;
	onCancel: () => void;
}) {
	const { t } = useTranslation("settings");
	const [triedDone, setTriedDone] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		const focus = () => inputRef.current?.focus();
		focus();
		const id = requestAnimationFrame(focus);
		return () => cancelAnimationFrame(id);
	}, [focusTick]);
	const bad = (showError || triedDone) && !isProxyAddress(value);

	const done = () => {
		if (!value.trim()) {
			onCancel();
		} else if (!isProxyAddress(value)) {
			setTriedDone(true);
			inputRef.current?.focus();
		} else {
			onDone();
		}
	};

	return (
		<div className="mt-3 space-y-2 rounded-lg border border-info/40 bg-well p-3">
			<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
				<Route aria-hidden className="size-3.5 shrink-0 text-info" />
				<span className="text-sm font-medium text-foreground">{name}</span>
				<span className="text-xs text-muted-foreground">{t("proxy.ownAddress")}</span>
				<div className="ml-auto flex flex-wrap items-center gap-1">
					{hasDefault && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="min-h-11 px-2.5 text-xs sm:h-8 sm:min-h-8 pointer-coarse:min-h-11"
							onClick={() => {
								onChange("default");
								onDone();
							}}
						>
							{t("proxy.useDefault")}
						</Button>
					)}
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="min-h-11 px-2.5 text-xs sm:h-8 sm:min-h-8 pointer-coarse:min-h-11"
						onClick={() => {
							onChange(undefined);
							onDone();
						}}
					>
						{t("proxy.direct")}
					</Button>
				</div>
			</div>
			<div className="flex flex-wrap gap-2 sm:flex-nowrap">
				<Input
					ref={inputRef}
					value={value}
					aria-label={t("proxy.addressFor", { name })}
					aria-invalid={bad || undefined}
					placeholder={t("proxy.urlPlaceholder")}
					className="font-mono text-xs"
					onChange={(e) => {
						setTriedDone(false);
						onChange(e.target.value);
					}}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							e.preventDefault();
							onCancel();
						}
					}}
				/>
				<Button type="button" variant="outline" size="sm" className="min-h-11 shrink-0 sm:h-10 sm:min-h-10 pointer-coarse:min-h-11" onClick={done}>
					{t("proxy.done")}
				</Button>
			</div>
			{bad && <p className="text-xs text-destructive-foreground">{t("proxy.badAddress")}</p>}
		</div>
	);
}

/** What the server accepts as a proxy address (config.ts). */
export function isProxyAddress(v: string): boolean {
	try {
		return ["http:", "https:", "socks:", "socks5:"].includes(new URL(v).protocol);
	} catch {
		return false;
	}
}
