import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, FolderInput, FolderSearch, RefreshCw, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { AskAbout } from "../components/common/AskAbout";
import { Badge, StateBadge } from "../components/common/Badge";
import { Screen } from "../components/common/Screen";
import { Empty, ErrorState, Loading, Spinner } from "../components/common/States";
import { toast } from "../components/hooks/use-toast";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { ApiError, endpoints, runOp } from "../lib/api";
import type { AdoptRow, RegisterRow, ReviewRow, ReviewScan } from "../lib/types";
import { cn } from "../lib/utils";
import { useShortPath } from "../lib/paths";

/**
 * One review table for things that existed before Reelix (design §5.4): torrents to adopt, or library folders to
 * register in place (docs/library-register.md). Confident rows are ticked; one Approve; uncertain rows get a title
 * here or in chat.
 */
type Flow<R extends ReviewRow> = {
	/** The strings' block in `library` and the query key. */
	key: "adopt" | "register";
	ops: { scan: string; set: string; apply: string };
	show: () => Promise<ReviewScan<R>>;
	/** What the row's "show" button lists: a path, and where it goes when it goes somewhere. */
	items: (row: R) => { path: string; to?: string }[];
	videos: (row: R) => number;
	badges: (row: R) => ReactNode;
	/** A line under the problems, in the colour of an error: a conflict. */
	blocker?: (row: R) => string | undefined;
	/** Queries an approval changes. */
	changes: string[];
	icon: ReactNode;
};

function SetTitle<R extends ReviewRow>({ flow, scan, row }: { flow: Flow<R>; scan: ReviewScan<R>; row: R }) {
	const { t } = useTranslation("library");
	const qc = useQueryClient();
	const [id, setId] = useState("");
	const [busy, setBusy] = useState(false);
	const field = useId();
	return (
		<form
			className="mt-2 space-y-1"
			onSubmit={async (e) => {
				e.preventDefault();
				if (!id.trim()) return;
				setBusy(true);
				try {
					await runOp(flow.ops.set, { id: scan.id, n: row.n, title_id: id.trim() });
					setId("");
					await qc.invalidateQueries({ queryKey: [flow.key] });
				} catch (err) {
					toast({ title: t("review.notSet"), description: err instanceof Error ? err.message : String(err), variant: "destructive" });
				} finally {
					setBusy(false);
				}
			}}
		>
			<label htmlFor={field} className="block text-xs font-medium text-muted-foreground">
				{t("review.titleIdLabel")}
			</label>
			<div className="flex gap-2">
				<Input id={field} value={id} onChange={(e) => setId(e.target.value)} placeholder={t("review.titleIdPlaceholder")} className="h-8 text-xs" />
				<Button type="submit" size="sm" variant="outline" className="h-8" disabled={busy || !id.trim()}>
					{busy && <Spinner />}
					{t("review.setTitle")}
				</Button>
			</div>
		</form>
	);
}

function Row<R extends ReviewRow>({ flow, scan, row, checked, onToggle }: { flow: Flow<R>; scan: ReviewScan<R>; row: R; checked: boolean; onToggle: () => void }) {
	const { t } = useTranslation("library");
	const short = useShortPath();
	const [open, setOpen] = useState(false);
	const pending = row.status === "pending";
	const items = flow.items(row);
	const videos = flow.videos(row);
	const blocker = flow.blocker?.(row);
	const box = useId();
	return (
		<div className={cn("rounded-lg border px-3 py-2", row.confident ? "border-line bg-surface" : "border-warning/30 bg-warning/5")}>
			<div className="flex items-start gap-3">
				{/* The box sits in a 44 px target, and the row's name ticks it too. */}
				<label htmlFor={box} className="-m-2.5 flex size-11 shrink-0 cursor-pointer items-center justify-center has-[:disabled]:cursor-default">
					<input id={box} type="checkbox" className="size-5" checked={checked} disabled={!pending || !row.title_id || !items.length || !!blocker} onChange={onToggle} aria-label={t(`${flow.key}.rowAria`, { n: row.n })} />
				</label>
				<div className="min-w-0 flex-1">
					<label htmlFor={box} className="flex cursor-pointer flex-wrap items-center gap-2">
						<span className="font-mono text-xs text-muted-foreground">#{row.n}</span>
						<span className="min-w-0 break-all text-sm font-medium">{row.name}</span>
					</label>
					<div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
						{row.title_id ? (
							<Link to={`/library/${encodeURIComponent(row.title_id)}`} className="text-primary hover:underline">
								{row.title ?? row.title_id}
							</Link>
						) : (
							<span className="text-muted-foreground">{t("review.titleUnknown")}</span>
						)}
						{row.confident ? <Badge tone="success">{t("review.confident")}</Badge> : <Badge tone="warning">{t("review.uncertain")}</Badge>}
						{flow.badges(row)}
						{videos > 0 && <Badge tone="muted">{t("review.videos", { count: videos })}</Badge>}
						{row.status !== "pending" && <StateBadge state={row.status} />}
					</div>
					{row.why && !row.confident && <p className="mt-1 text-xs text-muted-foreground">{row.why}</p>}
					{row.problems.map((p, i) => (
						<p key={i} className="mt-1 flex items-start gap-1 text-xs text-warning">
							<TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" />
							{p}
						</p>
					))}
					{blocker && (
						<p className="mt-1 flex items-start gap-1 text-xs text-destructive-foreground">
							<TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" />
							{blocker}
						</p>
					)}
					{row.error && row.error !== blocker && <p className="mt-1 text-xs text-destructive-foreground">{row.error}</p>}
					<div className="mt-1 flex flex-wrap items-center gap-1">
						{items.length ? (
							<Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setOpen((o) => !o)}>
								{open ? t(`${flow.key}.hidePlan`) : t(`${flow.key}.showPlan`)}
							</Button>
						) : null}
						<AskAbout className="ml-auto h-7" text={t(`${flow.key}.rowPrompt`, { n: row.n, name: row.name, scan: scan.id })} />
					</div>
					{open && (
						<div className="mt-1 space-y-1 text-[11px]">
							{items.map((it, i) => (
								<div key={i} className="rounded bg-well px-2 py-1">
									<p className={cn("break-all", it.to && "text-muted-foreground")}>{short(it.path)}</p>
									{it.to && <p className="break-all">→ {short(it.to)}</p>}
								</div>
							))}
						</div>
					)}
					{pending && !row.confident && <SetTitle flow={flow} scan={scan} row={row} />}
				</div>
			</div>
		</div>
	);
}

function ScanReview<R extends ReviewRow>({ flow }: { flow: Flow<R> }) {
	const { t } = useTranslation("library");
	const qc = useQueryClient();
	const scan = useQuery({ queryKey: [flow.key], queryFn: flow.show, retry: false });
	const [picked, setPicked] = useState<Set<number>>(new Set());
	const [busy, setBusy] = useState<string>();
	// Only a 404 means there is no scan yet; any other error is shown as one.
	const noScan = scan.error instanceof ApiError && scan.error.status === 404;

	useEffect(() => {
		if (scan.data) setPicked(new Set(scan.data.rows.filter((r) => r.confident && r.status === "pending" && flow.items(r).length && !flow.blocker?.(r)).map((r) => r.n)));
	}, [scan.data?.id, scan.data?.rows.length]);

	useEffect(() => {
		if (!scan.data) return;
		const eligible = new Set(scan.data.rows.filter((r) => r.status === "pending" && !!r.title_id && flow.items(r).length > 0 && !flow.blocker?.(r)).map((r) => r.n));
		setPicked((prev) => {
			let changed = false;
			const next = new Set<number>();
			for (const n of prev) {
				if (eligible.has(n)) next.add(n);
				else changed = true;
			}
			return changed ? next : prev;
		});
	}, [scan.data?.rows, flow]);

	const runScan = async () => {
		setBusy("scan");
		try {
			const r = await runOp<ReviewScan<R>>(flow.ops.scan, { notify: false });
			qc.setQueryData([flow.key], r.output);
		} catch (e) {
			toast({ title: t("review.scanFailed"), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(undefined);
		}
	};

	const approve = async () => {
		if (!scan.data || !picked.size) return;
		setBusy("apply");
		try {
			const applied = [...picked].sort((a, b) => a - b);
			const r = await runOp(flow.ops.apply, { id: scan.data.id, rows: applied });
			const appliedSet = new Set(applied);
			setPicked((prev) => new Set([...prev].filter((n) => !appliedSet.has(n))));
			toast({ title: t(`${flow.key}.done`), description: r.text.slice(0, 400) });
			await qc.invalidateQueries({ queryKey: [flow.key] });
			for (const key of flow.changes) qc.invalidateQueries({ queryKey: [key] });
		} catch (e) {
			toast({ title: t(`${flow.key}.notDone`), description: e instanceof Error ? e.message : String(e), variant: "destructive" });
		} finally {
			setBusy(undefined);
		}
	};

	const rows = scan.data?.rows ?? [];
	// The empty page has its own Scan button, so the header offers one only beside results or an error.
	const empty = noScan || (!scan.error && !rows.length);
	return (
		<Screen
			title={t(`${flow.key}.title`)}
			subtitle={t(`${flow.key}.subtitle`)}
			back={
				<Button asChild variant="ghost" size="icon" className="shrink-0">
					<Link to="/library" aria-label={t("title.backToLibrary")}>
						<ArrowLeft />
					</Link>
				</Button>
			}
			actions={(scrolled) => (
				<>
					{!scan.isLoading && !empty && (
						<Button variant="outline" size={scrolled ? "sm" : "default"} disabled={!!busy} onClick={runScan}>
							{busy === "scan" ? <Spinner /> : <RefreshCw />}
							<span className="sr-only sm:not-sr-only">{scan.data ? t("review.scanAgain") : t("review.scan")}</span>
						</Button>
					)}
					{rows.length > 0 && (
						<Button size={scrolled ? "sm" : "default"} disabled={!!busy || !picked.size} onClick={approve}>
							{busy === "apply" ? <Spinner /> : <Check />}
							{t("review.approve", { n: picked.size })}
						</Button>
					)}
				</>
			)}
		>
			<div className="space-y-2">
				{scan.isLoading ? (
					<Loading />
				) : empty ? (
					<Empty icon={flow.icon} title={scan.data ? t(`${flow.key}.nothing`) : t("review.noScan")}>
						<p>{t(`${flow.key}.scanHint`)}</p>
						<Button className="mt-3" disabled={!!busy} onClick={runScan}>
							{busy === "scan" ? <Spinner /> : <RefreshCw />}
							{t("review.scanNow")}
						</Button>
					</Empty>
				) : scan.error ? (
					<ErrorState error={scan.error} onRetry={() => scan.refetch()} />
				) : (
					<>
						<p className="text-xs text-muted-foreground">
							{t("review.summary", { confident: rows.filter((r) => r.confident).length, uncertain: rows.filter((r) => !r.confident).length, applied: rows.filter((r) => r.status === "applied").length })}
						</p>
						{scan.data?.note && <p className="text-xs text-warning">{scan.data.note}</p>}
						{rows.map((r) => (
							<Row
								key={r.n}
								flow={flow}
								scan={scan.data!}
								row={r}
								checked={picked.has(r.n)}
								onToggle={() =>
									setPicked((s) => {
										const n = new Set(s);
										if (n.has(r.n)) n.delete(r.n);
										else n.add(r.n);
										return n;
									})
								}
							/>
						))}
					</>
				)}
			</div>
		</Screen>
	);
}

const isVideo = (kind?: string) => kind === "video" || kind === "disc";

function AdoptBadges({ row }: { row: AdoptRow }) {
	const { t } = useTranslation("library");
	return !row.complete ? <Badge tone="muted">{t("adopt.incomplete")}</Badge> : null;
}

const ADOPT: Flow<AdoptRow> = {
	key: "adopt",
	ops: { scan: "adopt.scan", set: "adopt.set", apply: "adopt.apply" },
	show: endpoints.adoptShow,
	items: (row) => (row.plan?.items ?? []).map((i) => ({ path: i.source, to: i.dest })),
	videos: (row) => row.plan?.items.filter((i) => isVideo(i.kind)).length ?? 0,
	badges: (row) => <AdoptBadges row={row} />,
	changes: ["library", "downloads"],
	icon: <FolderInput />,
};

function RegisterBadges({ row }: { row: RegisterRow }) {
	const { t } = useTranslation("library");
	return (
		<>
			{row.how && row.title_id && <Badge tone="muted">{t(`register.how.${row.how}`)}</Badge>}
			{row.conflict && <Badge tone="danger">{t("register.conflict")}</Badge>}
		</>
	);
}

const REGISTER: Flow<RegisterRow> = {
	key: "register",
	ops: { scan: "library.register.scan", set: "library.register.set", apply: "library.register.apply" },
	show: endpoints.registerShow,
	items: (row) => row.files.map((f) => ({ path: f.path })),
	videos: (row) => row.files.length,
	badges: (row) => <RegisterBadges row={row} />,
	blocker: (row) => row.conflict,
	changes: ["library"],
	icon: <FolderSearch />,
};

/** Torrents that were in the downloader before Reelix, matched and planned. */
export function AdoptScreen() {
	return <ScanReview flow={ADOPT} />;
}

/** Library folders Reelix does not track, matched to titles and registered where they are. */
export function RegisterScreen() {
	return <ScanReview flow={REGISTER} />;
}
