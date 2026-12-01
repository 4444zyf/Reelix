import * as React from "react";
import { cn } from "../../lib/utils";

/**
 * A segmented filter: one of a few views of the same list (Active / Paused / All). Every screen uses it to filter
 * what is below, never to switch panels, so it is a group of pressed buttons rather than ARIA tabs, which would
 * point at panels that do not exist.
 */
const Selected = React.createContext<{ value: string; set: (v: string) => void }>({ value: "", set: () => {} });

function Tabs({ value, onValueChange, children, className }: { value: string; onValueChange: (v: string) => void; children: React.ReactNode; className?: string }) {
	return (
		<Selected.Provider value={{ value, set: onValueChange }}>
			<div className={className}>{children}</div>
		</Selected.Provider>
	);
}

function TabsList({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
	return <div role="group" className={cn("inline-flex h-10 items-center justify-center rounded-md bg-muted p-1 text-muted-foreground", className)} {...props} />;
}

function TabsTrigger({ value, className, ...props }: Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "value"> & { value: string }) {
	const s = React.useContext(Selected);
	const on = s.value === value;
	return (
		<button
			type="button"
			aria-pressed={on}
			data-state={on ? "active" : "inactive"}
			onClick={() => s.set(value)}
			className={cn(
				"inline-flex items-center justify-center whitespace-nowrap rounded-sm px-3 py-1.5 text-sm font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm",
				className,
			)}
			{...props}
		/>
	);
}

export { Tabs, TabsList, TabsTrigger };
