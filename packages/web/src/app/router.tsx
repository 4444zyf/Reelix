import { Navigate, Route, Routes } from "react-router";
import { ActivityScreen } from "../screens/ActivityScreen";
import { BrowserScreen } from "../screens/BrowserScreen";
import { ChatScreen } from "../screens/ChatScreen";
import { DownloadsScreen } from "../screens/DownloadsScreen";
import { FilmNightScreen } from "../screens/FilmNightScreen";
import { FollowingScreen } from "../screens/FollowingScreen";
import { InboxScreen } from "../screens/InboxScreen";
import { LibraryScreen } from "../screens/LibraryScreen";
import { PluginScreen } from "../screens/PluginScreen";
import { ProgrammeScreen } from "../screens/ProgrammeScreen";
import { AdoptScreen, RegisterScreen } from "../screens/ScanReviewScreen";
import { TrendsScreen } from "../screens/SearchScreen";
import { SettingsScreen } from "../screens/SettingsScreen";
import { TitleScreen } from "../screens/TitleScreen";
import { Layout } from "./Layout";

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
