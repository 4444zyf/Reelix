import { Minus, Plus } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { readNumber } from "../../lib/number";
import { cn } from "../../lib/utils";
import { useFieldHelp } from "./field-help";

/**
 * A number with the theme's own − and + in place of the browser's spinner (#22). Typing stays free (a draft may be
 * empty or half-typed); the arrows and ↑/↓ step by `step`, kept within `min` and `max` at the step's precision.
 * `zeroLabel`: what 0 means for this field ("Unlimited"), shown beside it. `integer`: whole numbers only (the keyboard too).
 * Text that is not a plain number ("6x", "100,000", "Infinity") stays as typed, is marked invalid with a line saying
 * why (`readNumber`), and is handed on as the text, so saving it fails instead of keeping the last number.
 */
export function NumberField({
	id,
	value,
	onChange,
	min,
	max,
	step = 1,
	zeroLabel,
	integer,
	disabled,
	className,
	"aria-label": ariaLabel,
}: {
	id?: string;
	value: number | string | undefined;
	onChange: (v: number | string | undefined) => void;
	integer?: boolean;
	min?: number;
	max?: number;
	step?: number;
	zeroLabel?: string;
	disabled?: boolean;
	className?: string;
	"aria-label"?: string;
}) {
	const { t } = useTranslation("common");
	const help = useFieldHelp();
	const errorId = useId();
	const places = (n: number | undefined) => (String(n ?? "").split(".")[1] ?? "").length;
	const number = typeof value === "number" ? value : undefined;
	const [text, setText] = useState(value === undefined ? "" : String(value));
	const reading = typeof value === "string" ? readNumber(text, integer) : undefined;
	const error = reading && "error" in reading ? reading.error : undefined;
	// A change from outside (a reset, a saved value) shows; what is being typed is not rewritten while it means the same.
	useEffect(() => {
		if (typeof value === "string") return;
		setText((cur) => {
			const r = readNumber(cur, integer);
			return r && "value" in r && r.value === value ? cur : value === undefined ? "" : String(value);
		});
	}, [value]);
	const clamp = (n: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
	const by = (dir: 1 | -1) => {
		// Text the field refused stays as typed for the owner to correct; stepping from 0 would throw it away.
		if (error) return;
		const from = number ?? min ?? 0;
		// At the precision of the step or of the value, whichever is finer: 0.25 + 1 is 1.25, not 1.
		const next = clamp(Number((from + dir * step).toFixed(Math.max(places(step), places(from)))));
		setText(String(next));
		onChange(next);
	};
	const button = "flex w-9 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:bg-surface-hover focus-visible:text-foreground focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4";
	return (
		<div className="min-w-0">
			<div className={cn("flex h-10 w-full max-w-xs overflow-hidden rounded-md border bg-background ring-offset-background transition-shadow focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2", error ? "border-destructive-foreground" : "border-input", disabled && "opacity-50", className)}>
				<button type="button" tabIndex={-1} className={cn(button, "border-r border-input")} disabled={disabled || (min !== undefined && (number ?? min) <= min)} onClick={() => by(-1)} aria-label={t("number.decrease")}>
					<Minus />
				</button>
				<div className="relative flex min-w-0 flex-1 items-center">
					<input
						id={id}
						type="text"
						inputMode={integer ? "numeric" : "decimal"}
						aria-label={ariaLabel}
						aria-invalid={!!error || undefined}
						aria-describedby={[help, error && errorId].filter(Boolean).join(" ") || undefined}
						disabled={disabled}
						value={text}
						onChange={(e) => {
							const raw = e.target.value;
							setText(raw);
							const r = readNumber(raw, integer);
							onChange(!r ? undefined : "value" in r ? r.value : raw);
						}}
						onKeyDown={(e) => {
							if (e.key === "ArrowUp" || e.key === "ArrowDown") {
								e.preventDefault();
								by(e.key === "ArrowUp" ? 1 : -1);
							}
						}}
						className="h-full w-full min-w-0 bg-transparent px-3 text-sm tabular-nums placeholder:text-muted-foreground focus:outline-none disabled:cursor-not-allowed"
					/>
					{zeroLabel && number === 0 && <span className="pointer-events-none absolute right-3 text-xs text-muted-foreground">{zeroLabel}</span>}
				</div>
				<button type="button" tabIndex={-1} className={cn(button, "border-l border-input")} disabled={disabled || (max !== undefined && (number ?? min ?? 0) >= max)} onClick={() => by(1)} aria-label={t("number.increase")}>
					<Plus />
				</button>
			</div>
			{/* Said in words, not only by the red border (WCAG 1.4.1). */}
			{error && (
				<p id={errorId} className="mt-1 text-xs text-destructive-foreground">
					{t(`number.${error}`)}
				</p>
			)}
		</div>
	);
}
