import { Clapperboard, FileText, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useChat } from "../../lib/chat";
import type { Candidate, Card, CollectionCardSnapshot, Download, IndexerOutcome, PlanItem, PlayTarget, PluginCardData, Release, SubtitleSearch, Title, WatchAnswer } from "../../lib/types";
import { BrowserHandoffCard } from "../browser/BrowserHandoffCard";
import { PlayCard } from "../media/PlayButton";
import { Markdown } from "../common/Markdown";
import { SubtitleResults } from "../media/Subtitles";
import { Captions } from "lucide-react";
import { CandidatesCard } from "./CandidatesCard";
import { CardShell } from "./CardShell";
import { DownloadsCard } from "./DownloadsCard";
import { FilmNightCard } from "../filmnight/FilmNight";
import { ImageCard, VerificationCard } from "./ImageCard";
import { PlanCard } from "./PlanCard";
import { PluginCard } from "./PluginCard";
import { ProgressCard } from "./ProgressCard";
import { ReleasesCard } from "./ReleasesCard";
import { StandingDraft } from "../settings/StandingApprovals";
import { CollectionCard } from "./CollectionCard";
import { TitleCard } from "./TitleCard";
import { WatchAnswerView } from "../watch/WatchPanel";

/**
 * A card in a conversation. Buttons either answer the agent or run the operation directly and
 * then leave a short note in the thread so the agent knows what the owner did (design §7.2).
 */
export function ChatCard({ card, threadId, readOnly }: { card: Card; threadId?: string; readOnly?: boolean }) {
	const { t } = useTranslation("chat");
	const { note, askAbout } = useChat();
	const [openHandoff, setOpenHandoff] = useState<{ id: string; signal: number }>();
	const canReply = !!threadId && !readOnly;
	const tell = (text: string) => {
		if (canReply) void note(threadId, text);
	};
	const c = card as Record<string, any>;
	switch (card.kind) {
		case "play":
			return c.play ? <PlayCard target={c.play as PlayTarget} /> : null;
		case "title":
			return c.title ? <TitleCard title={c.title as Title} /> : null;
		case "collection":
			return c.collection ? <CollectionCard collection={c.collection as CollectionCardSnapshot} readOnly={readOnly} canReply={canReply} /> : null;
		case "candidates":
			return <CandidatesCard candidates={(c.candidates ?? []) as Candidate[]} onPick={canReply ? (x) => tell(x.year ? t("cards.agent.candidateYear", { name: x.name, year: x.year, id: x.id }) : t("cards.agent.candidate", { name: x.name, id: x.id })) : undefined} />;
		case "releases":
			return (
				<ReleasesCard
					releases={(c.releases ?? []) as Release[]}
					pick={c.pick as string | undefined}
					reason={c.reason as string | undefined}
					total={c.total as number | undefined}
					indexers={c.indexers as IndexerOutcome[] | undefined}
					folded={c.folded === true}
					readOnly={readOnly}
					onDownloaded={(r, out) => tell(t(out.adopted ? "cards.agent.downloadedAdopted" : "cards.agent.downloaded", { handle: r.handle, title: r.title, hash: out.hash.slice(0, 10) }))}
				/>
			);
		case "plan":
			return (
				<PlanCard
					readOnly={readOnly}
					items={(c.items ?? []) as PlanItem[]}
					problems={c.problems as string[] | undefined}
					results={c.results}
					mode={c.mode as string | undefined}
					reason={c.reason as string | undefined}
					onApplied={(_o, text) => tell(t("cards.agent.planApplied", { text: text.slice(0, 1500) }))}
					onEdit={() => askAbout(t("cards.agent.planEdit"))}
				/>
			);
		case "progress":
			return <ProgressCard readOnly={readOnly} hash={String(c.hash ?? "")} name={c.name as string | undefined} />;
		case "downloads":
			return <DownloadsCard readOnly={readOnly} downloads={(c.downloads ?? []) as Download[]} title={c.title as { id: string; name: string } | undefined} one={!!c.one} />;
		case "image":
			return <ImageCard image={String(c.image)} text={c.text as string | undefined} />;
		case "verification": {
			const handoffId = typeof c.handoffId === "string" ? c.handoffId : undefined;
			return (
				<div className="space-y-2">
					<VerificationCard
						image={typeof c.image === "string" ? c.image : undefined}
						text={c.text as string | undefined}
						handoffId={handoffId}
						onOpenHandoff={handoffId && !readOnly ? (id) => setOpenHandoff((cur) => ({ id, signal: (cur?.signal ?? 0) + 1 })) : undefined}
						onCode={canReply && !handoffId ? (code) => tell(code) : undefined}
						threadId={threadId}
					/>
					{handoffId && openHandoff?.id === handoffId && (
						<BrowserHandoffCard
							handoffId={handoffId}
							fallbackTitle={c.text ? String(c.text).slice(0, 80) : undefined}
							autoOpenBuiltin
							openSignal={openHandoff.signal}
						/>
					)}
				</div>
			);
		}
		case "subtitles":
			return (
				<CardShell icon={<Captions />} title={c.title ? t("cards.subtitles.titleFor", { title: String(c.title) }) : t("cards.subtitles.title")}>
					<SubtitleResults data={{ have: [], candidates: [], errors: [], ...(c as object) } as SubtitleSearch} fetchLabel={t("cards.subtitles.use")} onFetch={canReply ? async (s) => tell(s.title ? t("cards.agent.subtitleTitled", { ref: s.ref, title: s.title }) : t("cards.agent.subtitle", { ref: s.ref })) : undefined} />
				</CardShell>
			);
		case "text":
			return (
				<CardShell icon={<FileText />}>
					<Markdown text={String(c.text ?? "")} />
				</CardShell>
			);
		case "standing":
			return (
				<CardShell icon={<ShieldCheck />} title={t("cards.standing.title")}>
					<StandingDraft readOnly={readOnly} id={String(c.id)} onDecided={(approved, r) => tell(t(approved ? "cards.agent.standingApproved" : "cards.agent.standingDeclined", { id: r.id }))} />
				</CardShell>
			);
		case "watch":
			return c.answer ? (
				<CardShell icon={<Clapperboard />} title={(c.answer as WatchAnswer).name}>
					<WatchAnswerView answer={c.answer as WatchAnswer} readOnly={readOnly} />
				</CardShell>
			) : null;
		case "film_night":
			return c.id ? <FilmNightCard id={String(c.id)} readOnly={readOnly} onSwap={canReply ? (f) => tell(t("cards.agent.filmNightSwap", { position: f.position, name: f.name, id: String(c.id) })) : undefined} /> : null;
		case "plugin":
			return <PluginCard readOnly={readOnly} card={card as PluginCardData} onPressed={(label, text) => tell(t("cards.agent.pressed", { label, plugin: c.plugin, text: text.slice(0, 1500) }))} />;
		default:
			return null;
	}
}
