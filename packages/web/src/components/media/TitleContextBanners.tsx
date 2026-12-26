import { useMutation, useQuery } from "@tanstack/react-query";
import { BookmarkCheck, HardDrive, Hourglass, Layers, Link2, MessageCircleQuestion, Rss, Search, ThumbsDown, Trash2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import { discoverHref, runs, useCuratorFindings } from "../../lib/curator";
import { intlLocale } from "../../lib/i18n";
import { fetchAllRestorableRemoved } from "../../lib/library";
import type { Title } from "../../lib/types";
import { formatBytes } from "../../lib/utils";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import { useDismissFinding } from "./FindingCard";
import { useFollows } from "./Follows";
import { RemoveDialog } from "./RemoveDialog";
import { RestoreList } from "./RestoreList";

type Tone = "warning" | "info" | "primary" | "muted";
const longDate = (iso: string) => new Intl.DateTimeFormat(intlLocale(), { weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));

/** One left-ruled banner: the tone says what kind of fact it is, the icon and words say it too (docs/ui-redesign-opus.md §4.7). */
function ContextBanner({ id, tone, icon, title, description, children }: { id: string; tone: Tone; icon: ReactNode; title: ReactNode; description?: ReactNode; children?: ReactNode }) {
	return (
		<section aria-labelledby={id} data-tone={tone} className="context-banner grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg p-3.5">
			<span aria-hidden className="mt-0.5 text-[var(--tone)] [&_svg]:size-4">
				{icon}
			</span>
			<div className="min-w-0">
				<h2 id={id} className="text-sm font-semibold">
					{title}
				</h2>
				{description && <p className="text-[13px] text-muted-foreground">{description}</p>}
			</div>
			{children && <div className="col-start-2 min-w-0">{children}</div>}
		</section>
	);
}

/**
 * What the title page should say before anything else, deadlines first: removed files to restore (expiring trash vs
 * unlinked, no expiry), missing seasons (shows), unplayed space (films). Renders nothing at all when nothing applies,
 * and never blocks the page: no spinner, no error.
 */
export function TitleContextBanners({ title }: { title: Title }) {
	const { t } = useTranslation(["library", "media"]);
	const { askAbout } = useChat();
	const isShow = title.kind === "tv";
	const removed = useQuery({ queryKey: ["removed", { title_id: title.id }], queryFn: () => fetchAllRestorableRemoved({ title_id: title.id }), staleTime: 30_000, retry: false });
	const findings = useCuratorFindings();
	const follows = useFollows();
	const dismiss = useDismissFinding();
	const [remove, setRemove] = useState<string>();
	const check = useMutation({
		mutationFn: (key: string) => endpoints.cullCheck(key),
		onSuccess: (r, key) => (r.ok ? setRemove(key) : toast({ title: t("collection.closed"), description: t(`collection.refused.${r.reason}`) })),
		onError: (e) => toast({ title: t("collection.failed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});

	const entries = (removed.data ?? []).filter((e) => e.restorable !== false);
	const trash = entries.filter((e) => e.kind === "trash");
	const unlinked = entries.filter((e) => e.kind === "unlinked");
	const gaps = isShow ? findings.byKind.seasonGaps.filter((f) => f.title_id === title.id).sort((a, b) => a.facts.season - b.facts.season) : [];
	const cull = !isShow ? findings.byKind.culls.find((f) => f.title_id === title.id) : undefined;
	const followed = (follows.data ?? []).some((f) => f.title_id === title.id && Number(f.active));
	if (!trash.length && !unlinked.length && !gaps.length && !cull) return null;

	const banners: ReactNode[] = [];
	if (trash.length) {
		const first = trash.reduce((a, b) => ((a.expires_at ?? "") <= (b.expires_at ?? "") ? a : b));
		banners.push(
			<ContextBanner key="trash" id="banner-trash" tone="warning" icon={<Hourglass />} title={t("title.banners.trashTitle", { count: trash.length, days: first.days_until_expiry ?? 0 })} description={first.expires_at ? t("title.banners.trashDesc", { date: longDate(first.expires_at) }) : undefined}>
				<RestoreList rows={trash.map((e) => ({ id: e.id, entry: e }))} className="mt-2" />
			</ContextBanner>,
		);
	}
	if (unlinked.length)
		banners.push(
			<ContextBanner key="unlinked" id="banner-unlinked" tone="info" icon={<Link2 />} title={t("title.banners.unlinkedTitle", { count: unlinked.length })} description={t("title.banners.unlinkedDesc")}>
				<RestoreList rows={unlinked.map((e) => ({ id: e.id, entry: e }))} className="mt-2" />
			</ContextBanner>,
		);
	if (gaps.length) {
		const whole = gaps.filter((g) => g.facts.whole);
		const partial = gaps.filter((g) => !g.facts.whole);
		const heading =
			whole.length && !partial.length
				? t("title.banners.seasonsWhole", { count: whole.length, list: runs(whole.map((g) => g.facts.season)) })
				: !whole.length && partial.length === 1
					? t("title.banners.seasonPartial", { season: partial[0]!.facts.season, list: runs(partial[0]!.facts.missing) })
					: t("title.banners.seasonsMixed", { count: gaps.length });
		const followable = gaps.some((g) => g.facts.followable) && !followed;
		banners.push(
			<ContextBanner key="seasons" id="banner-seasons" tone="primary" icon={<Layers />} title={heading} description={followed ? t("title.banners.seasonDescFollowed") : t("title.banners.seasonDesc")}>
				<div className="-ml-1 mt-1.5 flex flex-wrap gap-1.5">
					{gaps.map((g) => (
						<Button key={g.key} asChild size="sm" variant="outline" className="h-8">
							<Link to={discoverHref(title.id, g.facts.season)}>
								<Search />
								{t("title.banners.find", { n: g.facts.season })}
							</Link>
						</Button>
					))}
					{followable && (
						<Button size="sm" variant="outline" className="h-8" onClick={() => askAbout(t("media:following.missingSeasons.followPrompt", { id: title.id, n: gaps[0]!.facts.season }))}>
							<Rss />
							{t("collection.follow")}
						</Button>
					)}
					<Button size="sm" variant="ghost" className="h-8 text-muted-foreground" disabled={dismiss.isPending} onClick={() => dismiss.mutate({ key: gaps[0]!.key, scope: true })}>
						<ThumbsDown />
						{t("collection.notInterested")}
					</Button>
				</div>
			</ContextBanner>,
		);
	}
	if (cull) {
		const c = cull.facts;
		const dataText = c.data.unknown ? t("collection.facts.dataUnknown") : t("collection.facts.data", { size: formatBytes(c.data.bytes) });
		const entryText = c.entry.unknown
			? t("collection.facts.entryUnknown")
			: c.entry.bytes > 0
				? t("collection.facts.entry", { size: formatBytes(c.entry.bytes), count: c.entry.after_days })
				: t("collection.facts.entryNothing");
		const description = c.data.unknown && c.entry.unknown
			? t("title.banners.spaceUnknown")
			: t(c.last_played ? "title.banners.spaceDesc" : "title.banners.spaceDescNever", { date: c.last_played ? longDate(c.last_played) : "", data: dataText, entry: entryText });
		banners.push(
			<ContextBanner key="space" id="banner-space" tone="muted" icon={<HardDrive />} title={t("title.banners.spaceTitle")} description={description}>
				<div className="-ml-1 mt-1.5 flex flex-wrap gap-1.5">
					<Button size="sm" variant="ghost" className="h-8" disabled={dismiss.isPending} onClick={() => dismiss.mutate({ key: cull.key, scope: false, kept: true })}>
						<BookmarkCheck />
						{t("cleanup.keep")}
					</Button>
					<Button size="sm" variant="outline" className="h-8" disabled={check.isPending} onClick={() => check.mutate(cull.key)}>
						{check.isPending ? <Spinner /> : <Trash2 />}
						{t("cleanup.remove")}
					</Button>
					<Button size="sm" variant="ghost" className="h-8" onClick={() => askAbout(t("cleanup.findingPrompt", { key: cull.key }))}>
						<MessageCircleQuestion />
						{t("title.banners.askAi")}
					</Button>
				</div>
				<RemoveDialog title={title} open={remove === cull.key} onOpenChange={(o) => setRemove(o ? cull.key : undefined)} cull={cull.key} />
			</ContextBanner>,
		);
	}
	return (
		<div role="region" aria-label={t("title.banners.label")} className="mb-5 grid gap-2">
			{banners}
		</div>
	);
}
