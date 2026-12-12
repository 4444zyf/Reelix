import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useRef, useSyncExternalStore } from "react";
import { toast } from "../components/hooks/use-toast";
import { useEventStream } from "./api";
import i18n from "./i18n";
import type { AppEvent, Download } from "./types";

// ------------------------------------------------------------------ live download progress

type Live = { state: string; progress?: number; at: number };
const live = new Map<string, Live>();
const listeners = new Set<() => void>();
let version = 0;

function setLive(hash: string, v: Omit<Live, "at">) {
	live.set(hash, { ...live.get(hash), ...v, at: Date.now() });
	version++;
	for (const l of listeners) l();
}

function subscribe(l: () => void) {
	listeners.add(l);
	return () => listeners.delete(l);
}

/** The latest state/progress the event stream reported for a download, if any. */
export function useLiveDownload(hash: string | undefined): Live | undefined {
	useSyncExternalStore(subscribe, () => version);
	return hash ? live.get(hash) : undefined;
}

/** Merge what the event stream reported over a fetched row. */
export function withLive(d: Download, l: Live | undefined): Download {
	if (!l) return d;
	return { ...d, state: l.state ?? d.state, progress: l.progress ?? d.live?.progress ?? d.progress };
}

/** What shows a title's name or overview, which the server re-reads in the owner's language (docs/i18n.md). */
const TITLE_VIEWS = new Set(["library", "title", "follows", "season", "trending", "suggestions", "find", "downloads", "download", "play", "play-links"]);
export const refreshTitleViews = (qc: QueryClient) => qc.invalidateQueries({ predicate: (q) => TITLE_VIEWS.has(String(q.queryKey[0])) });

/** Asked again on a language switch: everything but the session and what runs searches or checks (indexers, sites, Doctor). */
const NOT_ON_SWITCH = new Set(["session", "releases", "subtitles", "doctor-quick", "folder-checks"]);
export const refreshForLanguage = (qc: QueryClient) => qc.invalidateQueries({ predicate: (q) => !NOT_ON_SWITCH.has(String(q.queryKey[0])) });

// ------------------------------------------------------------------ plugin screens told that their data changed

const screenListeners = new Map<string, Set<() => void>>();

/** Called when the plugin says its screen's data changed (`ctx.screen.changed()`, docs/plugin-pages.md §1.6). */
export function onPluginScreenChanged(plugin: string, fn: () => void): () => void {
	const set = screenListeners.get(plugin) ?? new Set();
	screenListeners.set(plugin, set);
	set.add(fn);
	return () => {
		set.delete(fn);
		if (!set.size) screenListeners.delete(plugin);
	};
}

// ------------------------------------------------------------------ the app-wide stream

/** Listens to `GET /api/events` and keeps TanStack Query caches fresh. Mounted once. */
export function AppEvents({ onThreadEvent }: { onThreadEvent?: (e: Extract<AppEvent, { type: "thread" }>) => void }) {
	const qc = useQueryClient();
	const connected = useRef(false);
	useEventStream({
		url: () => "/api/events",
		event: "app",
		onOpen: () => {
			// After a reconnect anything may have changed, a re-read of the titles too (a language switch reconnects).
			qc.invalidateQueries({ queryKey: ["status"] });
			void refreshTitleViews(qc);
			if (connected.current) {
				qc.invalidateQueries({ queryKey: ["plugins"] });
				for (const listeners of screenListeners.values()) for (const fn of listeners) fn();
			}
			connected.current = true;
		},
		onMessage: (e: AppEvent) => {
			switch (e.type) {
				case "download": {
					const prev = live.get(e.hash);
					setLive(e.hash, { state: e.state, progress: e.progress });
					if (!prev || prev.state !== e.state) {
						qc.invalidateQueries({ queryKey: ["downloads"] });
						qc.invalidateQueries({ queryKey: ["download", e.hash] });
						qc.invalidateQueries({ queryKey: ["title"] });
						if (e.state === "filed") qc.invalidateQueries({ queryKey: ["library"] });
					}
					break;
				}
				case "inbox":
					qc.invalidateQueries({ queryKey: ["inbox"] });
					qc.invalidateQueries({ queryKey: ["status"] });
					break;
				case "action":
					qc.invalidateQueries({ queryKey: ["activity"] });
					// Titles re-read in a new language (after the owner changed it): every name and overview shown changes.
					if (e.action?.op === "title.refresh_metadata" && e.action.status === "succeeded") void refreshTitleViews(qc);
					break;
				case "job":
					qc.invalidateQueries({ queryKey: ["jobs"] });
					qc.invalidateQueries({ queryKey: ["status"] });
					break;
				case "config":
					qc.invalidateQueries({ queryKey: ["config"] });
					qc.invalidateQueries({ queryKey: ["status"] });
					qc.invalidateQueries({ queryKey: ["secrets"] });
					break;
				case "notice":
					toast({ title: e.level === "error" ? i18n.t("chat:notices.problem") : i18n.t("chat:notices.notice"), description: e.text, variant: e.level === "error" ? "destructive" : "default" });
					break;
				case "plugin-screen":
					if (e.change === "badge") qc.invalidateQueries({ queryKey: ["plugins"] });
					else for (const fn of screenListeners.get(e.plugin) ?? []) fn();
					break;
				case "programme":
					qc.invalidateQueries({ queryKey: ["programme"] });
					qc.invalidateQueries({ queryKey: ["programmes"] });
					break;
				case "collection":
					qc.invalidateQueries({ queryKey: ["collection"] });
					break;
				case "film_night":
					qc.invalidateQueries({ queryKey: ["film-night", e.id] });
					break;
				case "thread":
					qc.invalidateQueries({ queryKey: ["threads"] });
					onThreadEvent?.(e);
					break;
			}
		},
	});
	return null;
}
