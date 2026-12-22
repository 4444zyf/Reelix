/**
 * Seam contract for `scene-finder:provider@1` (docs/scene-finder.md §7.3).
 * External provider plugins import these types via `reelix-plugin-scene-finder/contract`.
 * The matching JSON Schema union is declared in `package.json` under `reelix.owns.seams`.
 */
import type { Call, PluginSeamProvider } from "@reelix/plugin";

export const SCENE_PROVIDER_SEAM = "scene-finder:provider@1" as const;

export type SceneProviderQuery = {
	/** Bounded JPEG bytes (<= 1 MB). Local file paths are never sent across the seam. */
	imageBytes: Uint8Array;
	mimeType: "image/jpeg";
	mediaType?: "anime" | "live_action" | "unknown";
	subtitles?: string[];
	cues?: string[];
	regionHint?: string;
	aspectHint?: "16:9" | "2.39:1" | "4:3" | "21:9" | "unknown";
};

export type SceneProviderCandidate = {
	title: string;
	provider: string;
	year?: number;
	episode?: number;
	timestampS?: number;
	score?: number;
	excerpt?: string;
	url?: string;
};

export type SceneProviderResult =
	| {
			status: "ok";
			candidates: SceneProviderCandidate[];
			note?: string;
	  }
	| {
			status: "rate_limited" | "needs_verification" | "unavailable";
			message?: string;
			url?: string;
	  };

export type SceneProvider = PluginSeamProvider & {
	search(query: SceneProviderQuery, call: Call): Promise<SceneProviderResult>;
};
