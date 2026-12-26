import { Layers } from "lucide-react";
import { useState } from "react";
import { cn, posterUrl } from "../../lib/utils";
import { Poster } from "../common/Poster";

function CoverTile({ path, alt, size, className }: { path: string; alt: string; size: string; className?: string }) {
	const [failed, setFailed] = useState(false);
	const src = posterUrl(path, size);
	if (!src || failed) {
		return (
			<div className={cn("flex h-full w-full items-center justify-center bg-muted text-muted-foreground", className)}>
				<Layers className="h-1/3 w-1/3 opacity-40" />
			</div>
		);
	}
	return <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} className={cn("h-full w-full object-cover", className)} />;
}

/**
 * Collection cover art: pinned `coverPosterPath` when set, otherwise an automatic collage of up to 4 member posters
 * (0 = placeholder icon, 1 = full poster, 2 = vertical split, 3 = 1 large + 2 stacked, 4 = 2x2 grid).
 */
export function CollectionCover({
	name,
	coverPosterPath,
	posters,
	size = "w342",
	className,
}: {
	name: string;
	coverPosterPath?: string | null;
	posters: string[];
	size?: string;
	className?: string;
}) {
	if (coverPosterPath) {
		return <Poster path={coverPosterPath} alt={name} size={size} className={className} />;
	}
	const list = posters.filter(Boolean).slice(0, 4);
	if (!list.length) {
		return (
			<div className={cn("flex aspect-[2/3] items-center justify-center rounded-lg bg-muted text-muted-foreground", className)}>
				<Layers className="h-1/4 w-1/4 opacity-50" />
			</div>
		);
	}
	if (list.length === 1) {
		return <Poster path={list[0]} alt={name} size={size} className={className} />;
	}
	if (list.length === 2) {
		return (
			<div className={cn("grid aspect-[2/3] grid-cols-2 gap-0.5 overflow-hidden rounded-lg bg-muted", className)}>
				{list.map((p, i) => (
					<CoverTile key={`${p}-${i}`} path={p} alt={i === 0 ? name : ""} size={size} />
				))}
			</div>
		);
	}
	if (list.length === 3) {
		return (
			<div className={cn("grid aspect-[2/3] grid-cols-2 grid-rows-2 gap-0.5 overflow-hidden rounded-lg bg-muted", className)}>
				<CoverTile path={list[0]!} alt={name} size={size} className="row-span-2" />
				<CoverTile path={list[1]!} alt="" size={size} />
				<CoverTile path={list[2]!} alt="" size={size} />
			</div>
		);
	}
	return (
		<div className={cn("grid aspect-[2/3] grid-cols-2 grid-rows-2 gap-0.5 overflow-hidden rounded-lg bg-muted", className)}>
			{list.map((p, i) => (
				<CoverTile key={`${p}-${i}`} path={p} alt={i === 0 ? name : ""} size={size} />
			))}
		</div>
	);
}
