import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import i18n from "../../lib/i18n";
import { cn } from "../../lib/utils";

/**
 * A panel that slides in from the right and covers the page on a phone (docs/models-page.md): for work that needs
 * room beside the page, such as editing a role or adding a provider. A dialog underneath: focus stays inside,
 * Escape and the overlay close it.
 */
export function Sheet({
	open,
	onOpenChange,
	title,
	description,
	footer,
	children,
	className,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode;
	description?: ReactNode;
	footer?: ReactNode;
	children: ReactNode;
	className?: string;
}) {
	return (
		<DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
				<DialogPrimitive.Content
					className={cn(
						"fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l border-border bg-popover text-popover-foreground shadow-2xl data-[state=open]:animate-in data-[state=open]:slide-in-from-right data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right",
						className,
					)}
					{...(description ? {} : { "aria-describedby": undefined })}
				>
					<div className="flex items-start gap-3 border-b border-line px-5 pb-4 pt-[calc(1rem+env(safe-area-inset-top,0px))]">
						<div className="min-w-0 flex-1">
							<DialogPrimitive.Title className="display text-xl">{title}</DialogPrimitive.Title>
							{description && <DialogPrimitive.Description className="mt-1 text-sm text-muted-foreground">{description}</DialogPrimitive.Description>}
						</div>
						<DialogPrimitive.Close className="-mr-2 grid size-10 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground pointer-coarse:size-11">
							<X className="size-4" />
							<span className="sr-only">{i18n.t("common:actions.close")}</span>
						</DialogPrimitive.Close>
					</div>
					<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
					{footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] pt-3">{footer}</div>}
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
