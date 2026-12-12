import { useTranslation } from "react-i18next";
import { useParams } from "react-router";
import { FilmNightBody, FilmNightStateBadge, useFilmNight, useFilmNightHeading } from "../components/filmnight/FilmNight";
import { Screen } from "../components/common/Screen";
import { ErrorState, Loading } from "../components/common/States";
import { useChat } from "../lib/chat";

/** /film-night/<id>: the card's facts, larger, with the ballots and the plan's record (docs/film-night.md §7). No navigation entry. */
export function FilmNightScreen() {
	const { t } = useTranslation("filmnight");
	const { id = "" } = useParams();
	const night = useFilmNight(id);
	const heading = useFilmNightHeading();
	const { askAbout } = useChat();
	if (night.isLoading || !night.data)
		return <Screen title={t("title")}>{night.isLoading ? <Loading /> : <ErrorState error={night.error} onRetry={() => night.refetch()} />}</Screen>;
	const n = night.data;
	return (
		<Screen title={heading(n)} subtitle={<span className="inline-flex flex-wrap items-center gap-2"><FilmNightStateBadge state={n.plan.state} /> {t("people", { count: n.plan.guests })}</span>}>
			<div className="max-w-3xl">
				<FilmNightBody night={n} full onSwap={(f) => askAbout(t("swapPrompt", { name: f.name, id: n.plan.id }))} />
			</div>
		</Screen>
	);
}
