import { lazy } from "react";
import { Navigate, Route, Routes } from "react-router";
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
const ProgrammeScreen = lazy(() => import("../screens/ProgrammeScreen").then((m) => ({ default: m.ProgrammeScreen })));
const AdoptScreen = lazy(() => import("../screens/ScanReviewScreen").then((m) => ({ default: m.AdoptScreen })));
const RegisterScreen = lazy(() => import("../screens/ScanReviewScreen").then((m) => ({ default: m.RegisterScreen })));
const TrendsScreen = lazy(() => import("../screens/SearchScreen").then((m) => ({ default: m.TrendsScreen })));
const SettingsScreen = lazy(() => import("../screens/SettingsScreen").then((m) => ({ default: m.SettingsScreen })));
const TitleScreen = lazy(() => import("../screens/TitleScreen").then((m) => ({ default: m.TitleScreen })));

/** Client-side routes inside the single Astro page. */
export function AppRoutes() {
	return (
		<Routes>
			<Route element={<Layout />}>
				<Route index element={<Navigate to="/chat" replace />} />
				<Route path="chat" element={<ChatScreen />} />
				<Route path="chat/:threadId" element={<ChatScreen />} />
				<Route path="inbox" element={<InboxScreen />} />
				<Route path="library" element={<LibraryScreen />} />
				<Route path="library/adopt" element={<AdoptScreen />} />
				<Route path="library/register" element={<RegisterScreen />} />
				<Route path="library/collections/:id" element={<CollectionDetailScreen />} />
				<Route path="library/:titleId" element={<TitleScreen />} />
				<Route path="programme" element={<ProgrammeScreen />} />
				<Route path="programme/:id" element={<ProgrammeScreen />} />
				<Route path="film-night/:id" element={<FilmNightScreen />} />
				<Route path="following" element={<FollowingScreen />} />
				<Route path="trends" element={<TrendsScreen />} />
				<Route path="search" element={<TrendsScreen />} />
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
