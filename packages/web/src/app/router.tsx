import { lazy } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router";
import { ChatScreen } from "../screens/ChatScreen";
import { Layout } from "./Layout";

const ActivityScreen = lazy(() => import("../screens/ActivityScreen").then((m) => ({ default: m.ActivityScreen })));
const BrowserScreen = lazy(() => import("../screens/BrowserScreen").then((m) => ({ default: m.BrowserScreen })));
const DownloadsScreen = lazy(() => import("../screens/DownloadsScreen").then((m) => ({ default: m.DownloadsScreen })));
const FilmNightScreen = lazy(() => import("../screens/FilmNightScreen").then((m) => ({ default: m.FilmNightScreen })));
const FollowingScreen = lazy(() => import("../screens/FollowingScreen").then((m) => ({ default: m.FollowingScreen })));
const InboxScreen = lazy(() => import("../screens/InboxScreen").then((m) => ({ default: m.InboxScreen })));
const LibraryScreen = lazy(() => import("../screens/LibraryScreen").then((m) => ({ default: m.LibraryScreen })));
const CollectionDetailScreen = lazy(() => import("../screens/CollectionDetailScreen").then((m) => ({ default: m.CollectionDetailScreen })));
const PluginScreen = lazy(() => import("../screens/PluginScreen").then((m) => ({ default: m.PluginScreen })));
const AdoptScreen = lazy(() => import("../screens/ScanReviewScreen").then((m) => ({ default: m.AdoptScreen })));
const RegisterScreen = lazy(() => import("../screens/ScanReviewScreen").then((m) => ({ default: m.RegisterScreen })));
const DiscoverScreen = lazy(() => import("../screens/SearchScreen").then((m) => ({ default: m.DiscoverScreen })));
const SettingsScreen = lazy(() => import("../screens/SettingsScreen").then((m) => ({ default: m.SettingsScreen })));
const TitleScreen = lazy(() => import("../screens/TitleScreen").then((m) => ({ default: m.TitleScreen })));

/** A moved page: the same query and hash at its new address, replacing the old entry (docs/ui-rearchitecture.md §3.3). */
function Moved({ to }: { to: string }) {
	const { search, hash } = useLocation();
	return <Navigate to={{ pathname: to, search, hash }} replace />;
}

const SHELF_TYPES = new Set(["all", "movie", "show", "anime"]);

/** The Library, after normalizing the old `?tab=` addresses (bookmarks, push taps) to `view` and `type`. */
function LibraryEntry() {
	const { search, hash } = useLocation();
	const params = new URLSearchParams(search);
	const tab = params.get("tab");
	if (tab === null) return <LibraryScreen />;
	if (tab === "following") return <Navigate to="/following" replace />;
	// The Curator tab is gone: its gaps live in Discover, which explains where the rest went (docs/ui-redesign-opus.md §5.2).
	if (tab === "collection" || tab === "curator") return <Navigate to="/discover#complete&from=curator" replace />;
	params.delete("tab");
	if (tab === "collections") params.set("view", "collections");
	else if (SHELF_TYPES.has(tab)) {
		params.set("view", "shelf");
		params.set("type", tab);
	}
	const rest = params.toString();
	return <Navigate to={{ pathname: "/library", search: rest ? `?${rest}` : "", hash }} replace />;
}

/** Client-side routes inside the single Astro page. */
export function AppRoutes() {
	return (
		<Routes>
			<Route element={<Layout />}>
				<Route index element={<Navigate to="/chat" replace />} />
				<Route path="chat" element={<ChatScreen />} />
				<Route path="chat/:threadId" element={<ChatScreen />} />
				<Route path="inbox" element={<InboxScreen />} />
				<Route path="library" element={<LibraryEntry />} />
				<Route path="library/adopt" element={<AdoptScreen />} />
				<Route path="library/register" element={<RegisterScreen />} />
				<Route path="library/collections/:id" element={<CollectionDetailScreen />} />
				<Route path="library/:titleId" element={<TitleScreen />} />
				{/* The weekly programme was retired: old bookmarks and push taps land on the Library, never a 404. */}
				<Route path="programme" element={<Navigate to="/library" replace />} />
				<Route path="programme/:id" element={<Navigate to="/library" replace />} />
				<Route path="film-night/:id" element={<FilmNightScreen />} />
				<Route path="following" element={<FollowingScreen />} />
				<Route path="discover" element={<DiscoverScreen />} />
				<Route path="trends" element={<Moved to="/discover" />} />
				<Route path="search" element={<Moved to="/discover" />} />
				<Route path="downloads" element={<DownloadsScreen />} />
				<Route path="activity" element={<ActivityScreen />} />
				<Route path="browser" element={<BrowserScreen />} />
				<Route path="settings" element={<SettingsScreen />} />
				<Route path="settings/:group" element={<SettingsScreen />} />
				<Route path="plugins/:id/*" element={<PluginScreen />} />
				<Route path="*" element={<Navigate to="/chat" replace />} />
			</Route>
		</Routes>
	);
}
