import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";
import { useSyncExternalStore, type ReactNode } from "react";
import { cn } from "../../lib/utils";
import { useFieldHelp } from "./field-help";

export type SelectOption = { value: string; label: ReactNode; disabled?: boolean };

/** Radix gives no item the value "", which several settings use for "not set"; it stands in for it inside. */
const UNSET = "\u0000unset";
const toItem = (v: string) => (v === "" ? UNSET : v);
const fromItem = (v: string) => (v === UNSET ? "" : v);

const COARSE = "(pointer: coarse)";
const subscribe = (on: () => void) => {
	const m = window.matchMedia(COARSE);
	m.addEventListener("change", on);
	return () => m.removeEventListener("change", on);
};
const coarse = () => window.matchMedia(COARSE).matches;

const TRIGGER =
	"relative flex h-10 w-full min-w-0 items-center gap-2 rounded-md border border-input bg-background pl-3 pr-9 text-left text-sm text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/**
 * A choice from a list that follows the theme (#11): with a mouse, the open list is drawn in the theme's colours (Radix
 * Select: keyboard, type-ahead and Escape included); on touch, the phone's own picker, which is the better one there.
 * The chevron sits inside the field on both.
 */
export function Select({
	value,
	onValueChange,
	options,
	placeholder,
	disabled,
	id,
	className,
	"aria-label": ariaLabel,
}: {
	value: string;
	onValueChange: (v: string) => void;
	options: SelectOption[];
	placeholder?: string;
	disabled?: boolean;
	id?: string;
	className?: string;
	"aria-label"?: string;
}) {
	const touch = useSyncExternalStore(subscribe, coarse, () => false);
	const help = useFieldHelp();
	const chevron = <ChevronDown aria-hidden className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />;
	if (touch)
		return (
			<span className={cn("relative flex min-w-0", className)}>
				<select id={id} value={value} disabled={disabled} aria-label={ariaLabel} aria-describedby={help} onChange={(e) => onValueChange(e.target.value)} className={cn(TRIGGER, "appearance-none")}>
					{placeholder !== undefined && !options.some((o) => o.value === value) && <option value={value}>{placeholder}</option>}
					{options.map((o) => (
						<option key={o.value} value={o.value} disabled={o.disabled}>
							{typeof o.label === "string" ? o.label : o.value}
						</option>
					))}
				</select>
				{chevron}
			</span>
		);
	return (
		<SelectPrimitive.Root value={options.some((o) => o.value === value) ? toItem(value) : ""} onValueChange={(v) => onValueChange(fromItem(v))} disabled={disabled}>
			<SelectPrimitive.Trigger id={id} aria-label={ariaLabel} aria-describedby={help} className={cn(TRIGGER, "data-[placeholder]:text-muted-foreground", className)}>
				<span className="min-w-0 flex-1 truncate">
					<SelectPrimitive.Value placeholder={placeholder} />
				</span>
				{chevron}
			</SelectPrimitive.Trigger>
			<SelectPrimitive.Portal>
				<SelectPrimitive.Content
					position="popper"
					sideOffset={4}
					collisionPadding={8}
					className="z-50 max-h-[min(24rem,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] max-w-[min(32rem,calc(100vw-1rem))] overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
				>
					<SelectPrimitive.Viewport className="p-1">
						{options.map((o) => (
							<SelectPrimitive.Item
								key={o.value}
								value={toItem(o.value)}
								disabled={o.disabled}
								className="relative flex min-h-9 cursor-pointer select-none items-center rounded-sm py-1.5 pl-8 pr-3 text-sm outline-none data-[disabled]:cursor-not-allowed data-[highlighted]:bg-accent data-[state=checked]:font-medium data-[highlighted]:text-accent-foreground data-[disabled]:opacity-50"
							>
								<SelectPrimitive.ItemIndicator className="absolute left-2 inline-flex">
									<Check className="size-4 text-primary" />
								</SelectPrimitive.ItemIndicator>
								<SelectPrimitive.ItemText>{o.label}</SelectPrimitive.ItemText>
							</SelectPrimitive.Item>
						))}
					</SelectPrimitive.Viewport>
				</SelectPrimitive.Content>
			</SelectPrimitive.Portal>
		</SelectPrimitive.Root>
	);
}
