import { Activity, Bell, Calendar, ChartLine, Database, Download, Film, Globe, List, Puzzle, Server, ShieldCheck, Sparkles, Subtitles, Trash2, Tv } from "lucide-react";
import type { ElementType } from "react";

/**
 * The icons a plugin's screen may name in its manifest (`reelix.screen.icon`, docs/plugin-pages.md §1.1), as
 * Reelix draws them. The server refuses any other name at install; without one, the screen keeps the puzzle piece.
 */
const SCREEN_ICONS: Record<string, ElementType> = {
	puzzle: Puzzle,
	"shield-check": ShieldCheck,
	activity: Activity,
	chart: ChartLine,
	download: Download,
	film: Film,
	tv: Tv,
	bell: Bell,
	calendar: Calendar,
	list: List,
	database: Database,
	globe: Globe,
	server: Server,
	sparkles: Sparkles,
	subtitles: Subtitles,
	trash: Trash2,
};

export const screenIcon = (name: string | undefined): ElementType => (name && SCREEN_ICONS[name]) || Puzzle;
