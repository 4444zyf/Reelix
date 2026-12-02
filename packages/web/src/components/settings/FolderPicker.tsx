import { useQuery } from "@tanstack/react-query";
import { ChevronRight, CornerLeftUp, Folder } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { op } from "../../lib/api";
import { ErrorState, Spinner } from "../common/States";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

type Listing = { root: string; path: string; parent: string | null; folders: { name: string; path: string }[]; truncated: boolean };

/** The media folder, then each folder below it down to the one shown: each a step back up. */
function trail(here: Listing): { name: string; path: string }[] {
	const root = here.root.replace(/\/+$/, "") || "/";
	const steps = [{ name: root, path: root }];
	if (root !== "/" && here.path !== root && !here.path.startsWith(`${root}/`)) return [{ name: here.path, path: here.path }];
	let at = root;
	for (const part of here.path.slice(root.length).split("/").filter(Boolean)) {
		at = at === "/" ? `/${part}` : `${at}/${part}`;
		steps.push({ name: part, path: at });
	}
	return steps;
}

/**
 * Browse the folders inside the media folder (operation media.folders) and choose one. `rootAllowed`: the media folder
 * itself may be chosen (a path map's side); a download or library folder is always one inside it.
 */
export function FolderPicker({ open, onOpenChange, start, onChoose, level, rootAllowed }: { open: boolean; onOpenChange: (open: boolean) => void; start?: string; onChoose: (path: string) => void; level: "downloads" | "library"; rootAllowed?: boolean }) {
	const { t } = useTranslation(["settings", "common"]);
	const [path, setPath] = useState<string | undefined>(start || undefined);
	// A starting folder that could not be opened: said, not silently replaced by the media folder.
	const [lost, setLost] = useState<string>();
	useEffect(() => {
		if (open) {
			setPath(start || undefined);
			setLost(undefined);
		}
	}, [open, start]);
	const listing = useQuery({
		queryKey: ["media.folders", path ?? ""],
		queryFn: () => op<Listing>("media.folders", path ? { path } : {}),
		enabled: open,
		retry: false,
	});
	// A starting folder that no longer exists (or lies outside the media folder): start at the top instead, and say why.
	useEffect(() => {
		if (listing.error && path && path === start) {
			setLost(start);
			setPath(undefined);
		}
	}, [listing.error, path, start]);
	const here = listing.data;
	// The media folder itself is never a download or library folder: it holds them.
	const atRoot = !rootAllowed && !!here && !here.parent;
	// A title's own folder ([tmdbid-N]) or a season folder is never a download or library folder.
	const tooDeep = !!here && /\[tmdbid-\d+\]|^(Season \d+|extras)$/i.test(here.path.split("/").pop() ?? "");

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="surface-card max-w-lg rounded-xl">
				<DialogHeader>
					<DialogTitle>{t("folderPicker.title")}</DialogTitle>
					<DialogDescription>{t("folderPicker.description", { root: here?.root ?? "/media" })}</DialogDescription>
				</DialogHeader>
				<p className="text-sm">{t(`folderPicker.level.${level}`)}</p>
				{lost && <p className="break-words text-sm text-warning">{t("folderPicker.startOutside", { path: lost })}</p>}
				{/* Outside the scrolling list, so going up stays in reach however far the list is scrolled. */}
				<div className="flex items-start gap-2">
					<Button type="button" variant="outline" size="sm" className="shrink-0" disabled={!here?.parent} onClick={() => here?.parent && setPath(here.parent)}>
						<CornerLeftUp className="size-4" />
						{t("folderPicker.up")}
					</Button>
					<nav aria-label={t("folderPicker.trail")} className="min-w-0 flex-1 rounded-md bg-well px-3 py-1.5 font-mono text-xs">
						{here ? (
							<ol className="flex flex-wrap items-center gap-x-1 break-all">
								{trail(here).map((c, i, all) => (
									<li key={c.path} className="flex items-center gap-x-1">
										{i > 0 && <span className="text-muted-foreground">/</span>}
										{i === all.length - 1 ? (
											<span aria-current="location">{c.name}</span>
										) : (
											<button type="button" onClick={() => setPath(c.path)} className="rounded-sm underline decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-ring">
												{c.name}
											</button>
										)}
									</li>
								))}
							</ol>
						) : (
							(path ?? "…")
						)}
					</nav>
				</div>
				<div className="max-h-80 min-h-40 overflow-y-auto rounded-md border border-border">
					{listing.isLoading ? (
						<div className="flex justify-center p-6">
							<Spinner />
						</div>
					) : listing.error ? (
						<ErrorState error={listing.error} onRetry={() => listing.refetch()} />
					) : (
						<ul className="divide-y divide-border text-sm">
							{here?.folders.map((f) => (
								<li key={f.path}>
									<button type="button" onClick={() => setPath(f.path)} className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent">
										<Folder className="size-4 shrink-0 text-muted-foreground" />
										<span className="min-w-0 flex-1 truncate">{f.name}</span>
										<ChevronRight className="size-4 shrink-0 text-muted-foreground" />
									</button>
								</li>
							))}
							{here && !here.folders.length && <li className="px-3 py-4 text-muted-foreground">{t("folderPicker.empty")}</li>}
							{here?.truncated && <li className="px-3 py-2 text-xs text-muted-foreground">{t("folderPicker.truncated")}</li>}
						</ul>
					)}
				</div>
				{tooDeep && <p className="text-sm text-destructive-foreground">{t("folderPicker.tooDeep")}</p>}
				{atRoot && <p className="text-sm text-muted-foreground">{t("folderPicker.openOne")}</p>}
				<DialogFooter className="gap-2">
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						{t("common:actions.cancel")}
					</Button>
					<Button
						disabled={!here || tooDeep || atRoot}
						onClick={() => {
							onChoose(here!.path);
							onOpenChange(false);
						}}
					>
						{t("folderPicker.choose")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
