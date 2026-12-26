import { useQuery } from "@tanstack/react-query";
import { Layers, Lock, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import type { CollectionCardSnapshot } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Badge } from "../common/Badge";
import { Poster } from "../common/Poster";
import { CollectionCover } from "../media/CollectionCover";
import { Button } from "../ui/button";

/** Chat card for `show(kind="collection")`: renders bounded snapshot and refreshes live when mounted. */
export function CollectionCard({
	collection,
	readOnly,
	canReply,
}: {
	collection: CollectionCardSnapshot;
	readOnly?: boolean;
	canReply?: boolean;
}) {
	const { t } = useTranslation(["chat", "common"]);
	const { askAbout } = useChat();
	const { data: live } = useQuery({
		queryKey: ["collection-detail", collection.id, "card"],
		queryFn: () => endpoints.collectionDetail(collection.id, { limit: 12, offset: 0 }),
		retry: false,
		staleTime: 30_000,
	});

	const name = live?.name ?? collection.name;
	const notes = live?.notes ?? collection.notes;
	const locked = live?.locked ?? collection.locked;
	const coverPosterPath = live ? live.cover_poster_path : collection.cover_poster_path;
	const coverPosters = live?.cover_posters ?? collection.cover_posters;
	const ownedCount = live?.owned_count ?? collection.owned_count;
	const totalItems = live?.total_items ?? collection.total_items;
	const missingCount = live?.missing_count ?? collection.missing_count;
	const previewItems = live
		? live.items.slice(0, 12).map((i) => ({ title_id: i.title_id, name: i.name, poster_path: i.poster_path, in_library: i.in_library }))
		: collection.preview_items;

	return (
		<div className="feature flex gap-4 p-3 md:gap-5 md:p-4">
			<CollectionCover name={name} coverPosterPath={coverPosterPath} posters={coverPosters} className="w-24 shrink-0 shadow-[0_16px_40px_rgb(0_0_0/0.35)] md:w-28" />
			<div className="min-w-0 flex-1 space-y-2">
				<div>
					<p className="display text-xl leading-tight md:text-2xl">{name}</p>
					<div className="mt-1 flex flex-wrap items-center gap-1.5">
						<Badge tone={missingCount === 0 && totalItems > 0 ? "success" : "muted"}>
							{t("cards.collection.ownedOf", { owned: ownedCount, total: totalItems })}
						</Badge>
						{locked && (
							<Badge tone="warning">
								<Lock className="h-3 w-3" />
								{t("cards.collection.locked")}
							</Badge>
						)}
					</div>
				</div>
				{notes && <p className="line-clamp-2 text-xs text-muted-foreground">{notes}</p>}
				{previewItems.length > 0 && (
					<div className="flex gap-1.5 overflow-x-auto pb-1">
						{previewItems.map((it) => (
							<Link
								key={it.title_id}
								to={it.in_library ? `/library/${encodeURIComponent(it.title_id)}` : `/trends?title=${encodeURIComponent(it.title_id)}`}
								className={cn("w-11 shrink-0", !it.in_library && "opacity-50 transition-opacity hover:opacity-100")}
								title={it.in_library ? it.name : `${it.name} (${t("cards.collection.missing")})`}
							>
								<Poster path={it.poster_path} alt={it.name} size="w154" className="rounded" />
							</Link>
						))}
					</div>
				)}
				<div className="flex flex-wrap gap-1.5 pt-0.5">
					<Button asChild variant="outline" size="sm" className="h-8">
						<Link to={`/library/collections/${encodeURIComponent(collection.id)}`}>
							<Layers />
							{t("cards.collection.open")}
						</Link>
					</Button>
					{missingCount > 0 && !readOnly && canReply && (
						<Button size="sm" variant="ghost" className="h-8" onClick={() => askAbout(t("cards.collection.fillMissingPrompt", { name, id: collection.id }))}>
							<Search />
							{t("cards.collection.fillMissing")}
						</Button>
					)}
				</div>
			</div>
		</div>
	);
}
