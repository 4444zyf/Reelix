import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export default function MarkdownBody({ text, className }: { text: string; className: string }) {
	return (
		<div className={className}>
			<ReactMarkdown
				remarkPlugins={[remarkGfm]}
				components={{
					a: ({ node: _n, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
				}}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
}
