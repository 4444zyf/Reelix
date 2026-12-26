import { Rss, Star } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { isNewlyFiled } from "../../lib/library";
import type { LibraryList, PlayTarget } from "../../lib/types";
import { cn, formatNumber } from "../../lib/utils";
import { Poster } from "../common/Poster";
import { PlayButton } from "./PlayButton";

type LibraryTitle = LibraryList["titles"][number];
/** A poster on the wall: a title in the library, a followed one, or a wishlist item in a collection. */
export type MediaCardItem = Pick<LibraryTitle, "id" | "name" | "year" | "poster_path" | "file_count"> &
	Partial<Pick<LibraryTitle, "rating" | "media_class" | "original_name" | "names" | "last_filed_at" | "recent_episodes">>;

/** As many poster columns as fit (#6): two on a phone, more on a wider pane, never oversized posters. */
export const MEDIA_GRID = "grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-4";

export function MediaCard({
	t,
	followed,
	play,
	dimmed,
	to,
	badge,
	footer,
	hideKind,
	showNew,
	className,
}: {
	t: MediaCardItem;
	followed?: boolean;
	play?: PlayTarget;
	dimmed?: boolean;
	to?: string;
	badge?: ReactNode;
	footer?: ReactNode;
	/** The Shelf's pill already says Shows or Anime: the kind tag would repeat it. */
	hideKind?: boolean;
	/** The 7-day "New" (Library → Shelf): driven by `last_filed_at` only. */
	showNew?: boolean;
	className?: string;
}) {
	const { t: tr } = useTranslation("library");
	const kinds: Record<string, string> = { movie: tr("kinds.movie"), show: tr("kinds.show"), anime: tr("kinds.anime") };
	const href = to ?? `/library/${encodeURIComponent(t.id)}`;
	const isNew = !!showNew && isNewlyFiled(t.last_filed_at);
	const newEpisodes = isNew ? (t.recent_episodes?.length ?? 0) : 0;
	const label = [t.name, t.year, followed ? tr("wall.followed") : null, isNew ? tr("wall.newBadgeSr") : null].filter(Boolean).join(", ");
	return (
		<div className={cn("group relative flex flex-col", className)}>
			<Link to={href} aria-label={label} className={cn("group block focus-visible:outline-none", dimmed && "opacity-60 transition-opacity hover:opacity-100")}>
				<div className="relative overflow-hidden rounded-xl shadow-[0_12px_30px_rgb(0_0_0/0.3)] transition-all group-hover:-translate-y-1 group-hover:shadow-[0_20px_40px_rgb(0_0_0/0.4)] group-hover:ring-2 group-hover:ring-primary/50 group-focus-visible:ring-2 group-focus-visible:ring-primary">
					<Poster path={t.poster_path} alt={t.name} className="rounded-none" />
					<div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/50 to-transparent p-2 pt-8">
						<p className="display line-clamp-2 text-base leading-tight text-white">{t.name}</p>
						<div className="mt-0.5 flex items-center gap-2 text-[11px] text-gray-300">
							<span>{t.year ?? "—"}</span>
							{t.rating ? (
								<span className="inline-flex items-center gap-0.5">
									<Star className="h-3 w-3 text-rating" />
									{formatNumber(Number(t.rating), { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
								</span>
							) : null}
							{newEpisodes > 0 ? <span className="ml-auto font-semibold text-white">{tr("wall.newEpisodes", { count: newEpisodes })}</span> : <span className="ml-auto">{tr("wall.files", { count: t.file_count })}</span>}
						</div>
					</div>
					{/* One badge slot, top-left (docs/ui-redesign-opus.md §4.3): the follow glyph and "New" share a capsule, never two chips. */}
					{(followed || isNew) && (
						<span aria-hidden className="poster-slot absolute left-2 top-2 inline-flex h-[22px] items-center overflow-hidden rounded-md bg-black/60 text-[10px] font-bold uppercase tracking-[0.06em] text-white backdrop-blur-sm">
							{followed && (
								<span className="poster-follow grid size-[22px] place-items-center text-primary">
									<Rss className="size-[13px]" />
								</span>
							)}
							{isNew && <span className={cn("flex h-full items-center bg-primary px-[7px] text-primary-foreground", followed && "border-l border-black/25")}>{tr("wall.newBadge")}</span>}
						</span>
					)}
					{badge ?? (t.media_class && t.media_class !== "movie" && !hideKind ? <span className="absolute right-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">{kinds[t.media_class] ?? t.media_class}</span> : null)}
				</div>
			</Link>
			{play && <PlayButton target={play} compact className="absolute left-1/2 top-[38%] -translate-x-1/2 -translate-y-1/2 opacity-100 transition-opacity md:opacity-0 md:focus-within:opacity-100 md:group-hover:opacity-100" />}
			{footer}
		</div>
	);
}
