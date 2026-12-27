import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { toast } from "../components/hooks/use-toast";
import { useEventStream } from "./api";
import i18n from "./i18n";
import type { AppEvent, Download } from "./types";

// ------------------------------------------------------------------ live download progress

type Live = { state: string; progress?: number; at: number };
const LIVE_MAX_ENTRIES = 500;
const live = new Map<string, Live>();
const hashListeners = new Map<string, Set<() => void>>();

function setLive(hash: string, v: Omit<Live, "at">) {
	const prev = live.get(hash);
	if (prev) live.delete(hash);
	live.set(hash, { ...prev, ...v, at: Date.now() });
	while (live.size > LIVE_MAX_ENTRIES) {
		const oldest = live.keys().next().value;
		if (oldest === undefined) break;
		live.delete(oldest);
	}
	const listeners = hashListeners.get(hash);
	if (listeners) for (const l of listeners) l();
}

function subscribeHash(hash: string | undefined, l: () => void) {
	if (!hash) return () => {};
	let set = hashListeners.get(hash);
	if (!set) {
		set = new Set();
		hashListeners.set(hash, set);
	}
	set.add(l);
	return () => {
		set.delete(l);
		if (!set.size) hashListeners.delete(hash);
	};
}

/** The latest state/progress the event stream reported for a download, if any. */
export function useLiveDownload(hash: string | undefined): Live | undefined {
	const subscribe = useCallback((l: () => void) => subscribeHash(hash, l), [hash]);
	return useSyncExternalStore(subscribe, () => (hash ? live.get(hash) : undefined));
}

/** Discard live download overrides older than an authoritative query fetch. */
export function pruneLive(hashes: Iterable<string>, fetchedAt: number): void {
	for (const hash of hashes) {
		const cur = live.get(hash);
		if (!cur || cur.at > fetchedAt) continue;
		live.delete(hash);
		const listeners = hashListeners.get(hash);
		if (listeners) for (const l of listeners) l();
	}
}

/** Merge what the event stream reported over a fetched row, ignoring overrides older than `fetchedAt`. */
export function withLive(d: Download, l: Live | undefined, fetchedAt?: number): Download {
	if (!l || (fetchedAt !== undefined && l.at <= fetchedAt)) return d;
	return { ...d, state: l.state ?? d.state, progress: l.progress ?? d.live?.progress ?? d.progress };
}

/** What shows a title's name or overview, which the server re-reads in the owner's language (docs/i18n.md). */
const TITLE_VIEWS = new Set(["library", "title", "follows", "season", "trending", "suggestions", "find", "downloads", "download", "play", "play-links", "collections", "collection-detail", "removed"]);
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
	const pendingKeys = useRef<Map<string, readonly unknown[]>>(new Map());
	const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const queueInvalidate = useCallback((queryKey: readonly unknown[]) => {
		pendingKeys.current.set(JSON.stringify(queryKey), queryKey);
		if (flushTimer.current !== undefined) return;
		flushTimer.current = setTimeout(() => {
			flushTimer.current = undefined;
			const keys = [...pendingKeys.current.values()];
			pendingKeys.current.clear();
			for (const key of keys) void qc.invalidateQueries({ queryKey: key });
		}, 150);
	}, [qc]);

	useEffect(() => () => {
		if (flushTimer.current !== undefined) clearTimeout(flushTimer.current);
	}, []);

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
						queueInvalidate(["downloads"]);
						queueInvalidate(["download", e.hash]);
						queueInvalidate(["title"]);
						// The phone's More dot counts active and attention transfers from /api/status (docs/ui-rearchitecture.md §5.6).
						queueInvalidate(["status"]);
						if (e.state === "filed") {
							queueInvalidate(["library"]);
							queueInvalidate(["collections"]);
							queueInvalidate(["collection-detail"]);
						}
					}
					break;
				}
				// The invalidation matrix of docs/ui-rearchitecture.md §5.6: the same keys whoever changed it (web, chat, Telegram, jobs).
				case "library":
					for (const key of ["library", "title", "removed", "storage", "play-links", "collection", "collections", "collection-detail", "suggestions"]) queueInvalidate([key]);
					break;
				case "follows":
					queueInvalidate(["follows"]);
					queueInvalidate(["library"]);
					queueInvalidate(["collection"]);
					break;
				case "inbox":
					queueInvalidate(["inbox"]);
					queueInvalidate(["status"]);
					queueInvalidate(["removed"]);
					queueInvalidate(["storage"]);
					break;
				case "action":
					queueInvalidate(["activity"]);
					// Titles re-read in a new language (after the owner changed it): every name and overview shown changes.
					if (e.action?.op === "title.refresh_metadata" && e.action.status === "succeeded") void refreshTitleViews(qc);
					break;
				case "job":
					queueInvalidate(["jobs"]);
					queueInvalidate(["status"]);
					break;
				case "config":
					queueInvalidate(["config"]);
					queueInvalidate(["status"]);
					queueInvalidate(["secrets"]);
					break;
				case "notice":
					toast({ title: e.level === "error" ? i18n.t("chat:notices.problem") : i18n.t("chat:notices.notice"), description: e.text, variant: e.level === "error" ? "destructive" : "default" });
					break;
				case "plugin-screen":
					if (e.change === "badge") qc.invalidateQueries({ queryKey: ["plugins"] });
					else for (const fn of screenListeners.get(e.plugin) ?? []) fn();
					break;
				case "collection":
					queueInvalidate(["collection"]);
					queueInvalidate(["storage"]);
					break;
				case "collections":
					queueInvalidate(["collections"]);
					queueInvalidate(e.id ? ["collection-detail", e.id] : ["collection-detail"]);
					queueInvalidate(["collection"]);
					queueInvalidate(["title"]);
					queueInvalidate(["suggestions"]);
					break;
				case "film_night":
					qc.invalidateQueries({ queryKey: ["film-night", e.id] });
					break;
				case "browser_handoff":
					qc.invalidateQueries({ queryKey: ["browser-handoff", e.id] });
					qc.invalidateQueries({ queryKey: ["browser-handoffs"] });
					qc.invalidateQueries({ queryKey: ["browser-tabs"] });
					qc.invalidateQueries({ queryKey: ["inbox"] });
					break;
				case "thread":
					queueInvalidate(["threads"]);
					onThreadEvent?.(e);
					break;
			}
		},
	});
	return null;
}
