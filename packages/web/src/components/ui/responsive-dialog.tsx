import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import i18n from "../../lib/i18n";
import { cn } from "../../lib/utils";

/**
 * A dialog that becomes a bottom sheet below 768px (docs/ui-redesign-opus.md §4.10–4.11): centred and scaled in on a
 * desk, sliding up with a grab handle on a phone. Focus stays inside; Escape and the overlay close it; focus returns
 * to the opener.
 */
export function ResponsiveDialog({ open, onOpenChange, title, description, footer, children, className }: { open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; description?: ReactNode; footer?: ReactNode; children: ReactNode; className?: string }) {
	return (
		<DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
				<DialogPrimitive.Content
					className={cn(
						"responsive-dialog fixed z-50 flex flex-col border border-border bg-popover text-popover-foreground shadow-2xl duration-200",
						// Phone: a sheet from the bottom.
						"inset-x-0 bottom-0 max-h-[90dvh] rounded-t-[20px] border-x-0 border-b-0 data-[state=open]:animate-in data-[state=open]:slide-in-from-bottom data-[state=closed]:animate-out data-[state=closed]:slide-out-to-bottom",
						// Desk: a centred dialog.
						"md:inset-x-auto md:bottom-auto md:left-1/2 md:top-1/2 md:max-h-[min(86dvh,52rem)] md:w-[calc(100%-2rem)] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl md:border-x md:border-b md:data-[state=open]:slide-in-from-bottom-0 md:data-[state=open]:zoom-in-[.98] md:data-[state=closed]:slide-out-to-bottom-0 md:data-[state=closed]:zoom-out-[.98]",
						className,
					)}
					{...(description ? {} : { "aria-describedby": undefined })}
				>
					<div aria-hidden className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-border md:hidden" />
					<div className="flex items-start gap-3 px-4 pb-2.5 pt-3 md:px-[22px] md:pb-3.5 md:pt-5">
						<div className="min-w-0 flex-1">
							<DialogPrimitive.Title className="display text-[22px] leading-tight">{title}</DialogPrimitive.Title>
							{description && <DialogPrimitive.Description className="mt-1 text-sm text-muted-foreground">{description}</DialogPrimitive.Description>}
						</div>
						<DialogPrimitive.Close className="-mr-2 grid size-10 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground">
							<X className="size-4" />
							<span className="sr-only">{i18n.t("common:actions.close")}</span>
						</DialogPrimitive.Close>
					</div>
					<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 [scrollbar-width:thin] md:px-[22px] md:pb-[18px]">{children}</div>
					{footer && <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] pt-3 md:px-[22px] md:py-3.5">{footer}</div>}
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
