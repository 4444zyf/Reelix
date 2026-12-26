import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Captions, Check, CheckCircle2, History as HistoryIcon, Layers, Map as MapIcon, Plus, Rss, Download as DownloadIcon, FileVideo, NotebookPen, Search, Star, Trash2, TriangleAlert, Wrench } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams } from "react-router";
import { AskAbout, Why } from "../components/common/AskAbout";
import { Badge, StateBadge } from "../components/common/Badge";
import { LedgerEntry } from "../components/common/LedgerEntry";
import { Poster } from "../components/common/Poster";
import { Screen } from "../components/common/Screen";
import { ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Select } from "../components/ui/select";
import { Input } from "../components/ui/input";
import { Progress } from "../components/ui/progress";
import { ApiError, endpoints, runOp } from "../lib/api";
import { useChat } from "../lib/chat";
import { FollowsPanel } from "../components/media/Follows";
import { SeasonsAndEpisodes } from "../components/media/Seasons";
import { RemoveDialog } from "../components/media/RemoveDialog";
import { TitleContextBanners } from "../components/media/TitleContextBanners";
import { SubtitlesPanel } from "../components/media/Subtitles";
import type { PlayTarget, Title, TitleShow } from "../lib/types";
import { episodeLabel, percent, timeAgo, titleLabel, formatNumber } from "../lib/utils";
import { PlayButton } from "../components/media/PlayButton";
import { WatchButton } from "../components/watch/WatchPanel";
import { useShortPath } from "../lib/paths";

/** Run one operation for this title and show what it said. */
function OpButton({ op, input, icon, label }: { op: string; input: object; icon: React.ReactNode; label: string }) {
	const { t: tr } = useTranslation("library");
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	return (
		<Button
			variant="ghost"
			size="sm"
			className="h-8 justify-start px-2 text-muted-foreground"
			disabled={busy}
			onClick={async () => {
				setBusy(true);
				try {
					const r = await runOp(op, input);
					toast({ title: label, description: r.text.slice(0, 400) });
					qc.invalidateQueries({ queryKey: ["title"] });
				} catch (e) {
					toast({ title: tr("title.opFailed", { label }), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
				} finally {
					setBusy(false);
				}
			}}
		>
			{busy ? <Spinner /> : icon}
			{label}
		</Button>
	);
}

/** Where the title will be filed, when its media type has several library folders (docs/library-folders.md). */
function LibraryFolderChoice({ id, library }: { id: string; library: TitleShow["library"] }) {
	const { t: tr } = useTranslation("library");
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	const d = library.decided;
	const choose = async (folder: string) => {
		setBusy(true);
		try {
			await runOp("title.library_folder.set", { id, folder });
			await qc.invalidateQueries({ queryKey: ["title", id] });
		} catch (e) {
			toast({ title: tr("title.libraryFolderFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(false);
		}
	};
	const why = !d ? tr("title.libraryFolderUndecided") : d.how === "rule" ? tr("title.libraryFolderRule", { rule: Object.entries(d.rule ?? {}).map(([k, v]) => `${k} ${v.join("/")}`).join(", ") }) : tr(`title.libraryFolderHow.${d.how}`);
	return (
		<div className="mb-3 grid gap-1">
			<label htmlFor="library-folder" className="text-xs font-medium">
				{tr("title.libraryFolder")}
			</label>
			<Select
				id="library-folder"
				disabled={busy}
				value={library.choice ?? ""}
				onValueChange={(v) => void choose(v)}
				options={[
					{ value: "", label: d && d.how !== "chosen" ? tr("title.libraryFolderAutoIs", { name: library.folders.find((f) => f.path === d.path)?.name ?? d.path }) : tr("title.libraryFolderAuto") },
					...library.folders.map((f) => ({ value: f.path, label: f.name })),
				]}
			/>
			<p className="text-xs text-muted-foreground">{why}</p>
		</div>
	);
}

function Section({ title, icon, children, actions }: { title: string; icon: React.ReactNode; children: React.ReactNode; actions?: React.ReactNode }) {
	return (
		<section className="surface-card rounded-xl p-4">
			<div className="mb-3 flex items-center gap-2">
				<span className="text-primary [&_svg]:h-4 [&_svg]:w-4">{icon}</span>
				<h2 className="text-sm font-semibold">{title}</h2>
				<div className="ml-auto">{actions}</div>
			</div>
			{children}
		</section>
	);
}

/** The files behind the title, folded: for troubleshooting, with a warning on the fold when one is missing or unplaced (docs/title-page.md). */
function FilesOnDisk({ data, play }: { data: TitleShow; play?: PlayTarget }) {
	const { t: tr } = useTranslation("library");
	const short = useShortPath();
	const tv = data.title.kind === "tv";
	const problems = data.files.filter((f) => !f.exists || (tv && f.kind === "video" && f.episodes.length === 0)).length;
	return (
		<details className="surface-card rounded-xl p-4">
			<summary className="text-sm font-semibold">
				<FileVideo className="size-4 text-primary" aria-hidden />
				{tr("title.filesOnDisk", { n: data.files.length })}
				{problems > 0 && (
					<Badge tone="warning" className="ml-1">
						<TriangleAlert className="size-3" /> {tr("title.fileProblems", { count: problems })}
					</Badge>
				)}
			</summary>
			<div className="mt-3">
				{data.have.folder && <p className="mb-2 break-all text-xs text-muted-foreground">{tr("title.folder", { folder: short(data.have.folder) })}</p>}
				{data.files.length === 0 ? (
					<p className="text-sm text-muted-foreground">{tr("title.noFiles")}</p>
				) : (
					<div className="space-y-1">
						{data.files.map((f) => {
							const e = f.kind === "video" && f.episodes[0] ? play?.episodes?.find((x) => x.season === f.episodes[0]!.season && x.episode === f.episodes[0]!.episode) : undefined;
							return (
								<div key={f.id} className="flex items-start gap-2 rounded-md bg-surface px-2.5 py-1.5 text-xs">
									{f.exists ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" /> : <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />}
									<span className="min-w-0 flex-1 break-all">{short(f.dest, data.have.folder)}</span>
									<span className="flex shrink-0 gap-1">
										{e && play ? <PlayButton target={{ ...play, season: e.season, episode: e.episode, links: e.links }} compact /> : null}
										{f.episodes.length > 0 && <Badge tone="info">{episodeLabel(f.episodes)}</Badge>}
										<Badge tone="muted">{f.kind}</Badge>
										{!f.exists && <Badge tone="warning">{tr("title.missing")}</Badge>}
									</span>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</details>
	);
}

function NoteEditor({ t }: { t: Title }) {
	const { t: tr } = useTranslation("library");
	const film = t.kind !== "tv";
	const qc = useQueryClient();
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(false);
	return (
		<div className="space-y-2">
			{t.notes ? <p className="whitespace-pre-wrap rounded-md bg-surface p-2 text-sm">{t.notes}</p> : <p className="text-sm text-muted-foreground">{film ? tr("title.noNotesFilm") : tr("title.noNotes")}</p>}
			<form
				className="flex gap-2"
				onSubmit={async (e) => {
					e.preventDefault();
					if (!note.trim()) return;
					setBusy(true);
					try {
						await runOp("title.note", { id: t.id, note: note.trim() });
						setNote("");
						await qc.invalidateQueries({ queryKey: ["title", t.id] });
					} catch (err) {
						toast({ title: tr("title.noteFailed"), description: err instanceof Error ? err.message : String(err), variant: "destructive" });
					} finally {
						setBusy(false);
					}
				}}
			>
				<Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={tr("title.addNote")} aria-label={tr("title.addNote")} className="h-9" />
				<Button type="submit" size="sm" className="h-9" disabled={busy || !note.trim()}>
					{busy && <Spinner />}
					{tr("title.add")}
				</Button>
			</form>
		</div>
	);
}

function TitleCollections({ t }: { t: Title }) {
	const { t: tr } = useTranslation("library");
	const qc = useQueryClient();
	const [open, setOpen] = useState(false);
	const [newName, setNewName] = useState("");
	const memberOf = useQuery({ queryKey: ["collections", { title_id: t.id }], queryFn: () => endpoints.collections({ title_id: t.id }) });
	const allCols = useQuery({ queryKey: ["collections"], queryFn: () => endpoints.collections(), enabled: open });
	const memberIds = new Set((memberOf.data?.collections ?? []).map((c) => c.id));
	const refresh = () => {
		void qc.invalidateQueries({ queryKey: ["collections"] });
		void qc.invalidateQueries({ queryKey: ["collection-detail"] });
		void qc.invalidateQueries({ queryKey: ["collection"] });
		void qc.invalidateQueries({ queryKey: ["suggestions"] });
	};
	const toggle = useMutation({
		mutationFn: async ({ id, included }: { id: string; included: boolean }) =>
			included ? endpoints.removeCollectionItems(id, [t.id]) : endpoints.addCollectionItems(id, [{ title_id: t.id }]),
		onSuccess: refresh,
		onError: (e) => toast({ title: tr("collections.saveFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	const create = useMutation({
		mutationFn: () => endpoints.createCollection({ name: newName.trim(), items: [{ title_id: t.id }] }),
		onSuccess: () => {
			setNewName("");
			refresh();
		},
		onError: (e) => toast({ title: tr("collections.createFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
	});
	const cols = memberOf.data?.collections ?? [];
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-1.5">
				{memberOf.isLoading ? (
					<Spinner />
				) : memberOf.error ? (
					<ErrorState error={memberOf.error} onRetry={() => memberOf.refetch()} />
				) : cols.length === 0 ? (
					<p className="text-sm text-muted-foreground">{tr("title.noCollections")}</p>
				) : (
					cols.map((c) => (
						<Link key={c.id} to={`/library/collections/${encodeURIComponent(c.id)}`} className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium hover:bg-surface-hover">
							<Layers className="h-3.5 w-3.5 text-primary" />
							{c.name}
						</Link>
					))
				)}
				<Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => setOpen(true)}>
					<Plus className="h-3.5 w-3.5" />
					{tr("title.addToCollection")}
				</Button>
			</div>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="surface-card max-h-[80vh] max-w-md overflow-y-auto rounded-xl">
					<DialogHeader>
						<DialogTitle>{tr("title.addToCollection")}</DialogTitle>
					</DialogHeader>
					<div className="space-y-3">
						<form
							className="flex gap-2"
							onSubmit={(e) => {
								e.preventDefault();
								if (newName.trim()) create.mutate();
							}}
						>
							<Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={tr("collections.namePlaceholder")} maxLength={120} className="h-9" />
							<Button type="submit" size="sm" className="h-9 shrink-0" disabled={!newName.trim() || create.isPending}>
								{create.isPending ? <Spinner /> : <Plus className="h-4 w-4" />}
								{tr("collections.create")}
							</Button>
						</form>
						{allCols.isLoading ? (
							<Spinner />
						) : allCols.error ? (
							<ErrorState error={allCols.error} onRetry={() => allCols.refetch()} />
						) : (
							<ul className="space-y-1.5">
								{(allCols.data?.collections ?? []).map((c) => {
									const included = memberIds.has(c.id);
									return (
										<li key={c.id}>
											<button
												type="button"
												disabled={toggle.isPending}
												onClick={() => toggle.mutate({ id: c.id, included })}
												className="flex w-full items-center gap-2 rounded-lg border border-border px-3 py-2 text-left text-sm hover:bg-surface-hover"
											>
												<span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${included ? "border-primary bg-primary text-primary-foreground" : "border-input"}`}>
													{included && <Check className="h-3 w-3" />}
												</span>
												<span className="min-w-0 flex-1 truncate">{c.name}</span>
												<span className="text-xs text-muted-foreground">{tr("collections.progress", { owned: c.owned_count, total: c.item_count })}</span>
											</button>
										</li>
									);
								})}
							</ul>
						)}
					</div>
				</DialogContent>
			</Dialog>
		</div>
	);
}

function MediaClassPicker({ t }: { t: Title }) {
	const { t: tr } = useTranslation("library");
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	return (
		<Select
			value={t.media_class ?? ""}
			disabled={busy}
			className="w-36"
			options={(["movie", "show", "anime"] as const).map((k) => ({ value: k, label: tr(`kinds.${k}`) }))}
			onValueChange={async (v) => {
				setBusy(true);
				try {
					await runOp("title.set", { id: t.id, media_class: v });
					await qc.invalidateQueries({ queryKey: ["title", t.id] });
					qc.invalidateQueries({ queryKey: ["library"] });
				} catch (err) {
					toast({ title: tr("title.notChanged"), description: err instanceof Error ? err.message : String(err), variant: "destructive" });
				} finally {
					setBusy(false);
				}
			}}
			aria-label={tr("title.mediaClass")}
		/>
	);
}

/** A title: for a show its seasons and episodes first (docs/title-page.md); files folded; downloads with "why?", notes, follows, history and remove at three levels. */
export function TitleScreen() {
	const { t: tr } = useTranslation("library");
	const { titleId = "" } = useParams();
	const id = decodeURIComponent(titleId);
	const { askAbout } = useChat();
	const navigate = useNavigate();
	const { data, isLoading, error, refetch } = useQuery({ queryKey: ["title", id], queryFn: () => endpoints.titleShow(id) });
	const play = useQuery({ queryKey: ["play", id], queryFn: () => endpoints.titlePlay(id), staleTime: 60_000 });
	const history = useQuery({ queryKey: ["activity", { title_id: id }], queryFn: () => endpoints.activity({ title_id: id, limit: 20 }) });
	// A plugin's operation is offered only while its plugin runs.
	const plugins = useQuery({ queryKey: ["plugins"], queryFn: endpoints.plugins, staleTime: 60_000 });
	const has = (operation: string) => !!plugins.data?.some((p) => p.state === "active" && p.operations.includes(operation));
	const [remove, setRemove] = useState(false);
	const back = (
		<Button asChild variant="ghost" size="icon" className="shrink-0">
			<Link to="/library" aria-label={tr("title.backToLibrary")}>
				<ArrowLeft />
			</Link>
		</Button>
	);
	if (isLoading)
		return (
			<Screen title={tr("title.fallbackTitle")} back={back}>
				<Loading />
			</Screen>
		);
	if (error || !data)
		return (
			<Screen title={tr("title.fallbackTitle")} back={back}>
				{error instanceof ApiError && error.code === "unknown_title" ? (
					<ErrorState error={tr("title.unknown")} />
				) : (
					<ErrorState error={error ?? tr("title.notFound")} onRetry={() => refetch()} />
				)}
			</Screen>
		);
	const t = data.title;
	const desc = `${titleLabel(t)} [${t.id}]`;
	// Remove works on the title's files; without any there is nothing for it to do (docs/title-page.md).
	const removable = data.files.some((f) => f.exists || f.kind === "disc");
	return (
		<Screen
			title={t.name}
			subtitle={[t.original_name !== t.name ? t.original_name : null, t.year].filter(Boolean).join(" · ")}
			back={back}
			actions={(scrolled) => (
				<>
					{play.data?.in_library && <PlayButton target={play.data} size={scrolled ? "sm" : "default"} />}
					<Button asChild size={scrolled ? "sm" : "default"} variant="outline" className="hidden sm:inline-flex">
						<Link to={`/discover?title=${encodeURIComponent(t.id)}`}>
							<Search /> {tr("title.findReleases")}
						</Link>
					</Button>
					{removable && (
						<Button size={scrolled ? "sm" : "default"} variant="destructive" onClick={() => setRemove(true)}>
							<Trash2 />
							<span className="sr-only sm:not-sr-only">{tr("title.remove")}</span>
						</Button>
					)}
				</>
			)}
		>
			{/* Zero height when nothing applies (docs/ui-redesign-opus.md §4.7): removed files, missing seasons, unplayed space. */}
			<TitleContextBanners title={t} />
			<div className="grid gap-4 lg:grid-cols-[240px_1fr]">
				<div className="min-w-0 space-y-3">
					<Poster path={t.poster_path} alt={t.name} size="w500" className="mx-auto w-40 sm:w-52 lg:w-full" />
					<div className="flex flex-wrap gap-1">
						<Badge tone="muted">{t.id}</Badge>
						{t.rating ? (
							<Badge tone="warning">
								<Star className="h-3 w-3" /> {formatNumber(Number(t.rating), { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
							</Badge>
						) : null}
						{Object.entries(t.ratings ?? {}).map(([id, r]) => (
							<Badge key={id} tone="success">
								{r.label} {r.value}
							</Badge>
						))}
						{t.runtime_min ? <Badge tone="muted">{tr("title.runtime", { min: t.runtime_min })}</Badge> : null}
						{t.imdb_id && <Badge tone="muted">{t.imdb_id}</Badge>}
					</div>
					<div className="flex items-center gap-2 text-xs text-muted-foreground">
						{tr("title.kind")} <MediaClassPicker t={t} />
					</div>
					<div className="flex flex-col gap-1">
						<Button asChild variant="outline" size="sm" className="sm:hidden">
							<Link to={`/discover?title=${encodeURIComponent(t.id)}`}>
								<Search /> {tr("title.findReleases")}
							</Link>
						</Button>
						<AskAbout text={tr("title.aboutPrompt", { desc })} className="justify-start" />
						{play.data?.in_library && <WatchButton title={t} season={play.data.season} episode={play.data.episode} />}
						<Button variant="ghost" size="sm" className="h-8 justify-start px-2 text-muted-foreground" onClick={() => askAbout(tr("title.fixMatchPrompt", { desc }))}>
							<Wrench /> {tr("title.fixMatch")}
						</Button>
						<Button variant="ghost" size="sm" className="h-8 justify-start px-2 text-muted-foreground" onClick={() => askAbout(tr("title.refilePrompt", { desc }))}>
							<FileVideo /> {tr("title.refile")}
						</Button>
						{has("douban.rating") && <OpButton op="douban.rating" input={{ title_id: t.id }} icon={<Star />} label={tr("title.refreshDouban")} />}
						{t.media_class === "anime" && <OpButton op="anime.map" input={{ title_id: t.id }} icon={<MapIcon />} label={tr("title.mapBangumi")} />}
					</div>
				</div>

				<div className="min-w-0 space-y-4">
					{t.overview && <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">{t.overview}</p>}
					{t.kind === "tv" && <SeasonsAndEpisodes data={data} play={play.data} />}
					{!data.have.folder && data.library.folders.length > 1 && <LibraryFolderChoice id={t.id} library={data.library} />}
					<FilesOnDisk data={data} play={play.data} />

					<Section title={tr("title.downloads", { n: data.downloads.length })} icon={<DownloadIcon />} actions={<Link to={`/downloads?title=${encodeURIComponent(t.id)}`} className="text-xs text-primary hover:underline">{tr("title.allDownloads")}</Link>}>
						{data.downloads.length === 0 ? (
							<p className="text-sm text-muted-foreground">{tr("title.noDownloads")}</p>
						) : (
							<div className="space-y-2">
								{data.downloads.map((d) => (
									<div key={d.hash} className="rounded-md bg-surface px-2.5 py-2 text-xs">
										<div className="flex items-start justify-between gap-2">
											<p className="min-w-0 break-all font-medium">{d.name}</p>
											<StateBadge state={d.state} />
										</div>
										{d.state === "downloading" && <Progress value={percent(d.progress)} className="mt-1.5 h-1" />}
										<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
											<span>{tr("title.addedAgo", { ago: timeAgo(d.added_at) })}</span>
											<span className="font-mono">{d.hash.slice(0, 10)}</span>
											<Why reason={d.reason} />
										</div>
									</div>
								))}
							</div>
						)}
					</Section>

					<Section title={tr("title.subtitles")} icon={<Captions />}>
						<SubtitlesPanel title={t} />
					</Section>

					{t.kind === "tv" && (
						<Section title={tr("title.following")} icon={<Rss />}>
							<FollowsPanel title={t} />
						</Section>
					)}

					<Section title={tr("title.collections")} icon={<Layers />}>
						<TitleCollections t={t} />
					</Section>

					<Section title={tr("title.notes")} icon={<NotebookPen />}>
						<NoteEditor t={t} />
					</Section>

					<Section title={tr("title.history")} icon={<HistoryIcon />} actions={<Link to={`/activity?title=${encodeURIComponent(t.id)}`} className="text-xs text-primary hover:underline">{tr("title.activity")}</Link>}>
						{history.isLoading ? (
							<Spinner />
						) : !history.data?.length ? (
							<p className="text-sm text-muted-foreground">{tr("title.noHistory")}</p>
						) : (
							<div className="space-y-1.5">
								{history.data.map((a) => (
									<LedgerEntry key={a.id} a={a} showTitle={false} />
								))}
							</div>
						)}
					</Section>
				</div>
			</div>
			<RemoveDialog title={data.title} open={remove} onOpenChange={setRemove} onRemoved={(level, whole) => whole && level !== "entry" && navigate("/library")} />
		</Screen>
	);
}
