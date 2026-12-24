import { Suspense, lazy, memo } from "react";
import { cn } from "../../lib/utils";

const MarkdownBody = lazy(() => import("./MarkdownBody"));

/** The agent's markdown. Raw HTML is not rendered. Lazy-loaded to keep remark/micromark off the initial bundle. */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
	const classes = cn("md text-sm", className);
	return (
		<Suspense fallback={<div className={cn(classes, "whitespace-pre-wrap")}>{text}</div>}>
			<MarkdownBody text={text} className={classes} />
		</Suspense>
	);
});
