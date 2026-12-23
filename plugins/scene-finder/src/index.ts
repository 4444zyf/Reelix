import { OperationError, type PluginCheck, Type, definePlugin } from "@reelix/plugin";
import type { Static } from "typebox";
import { animeMappingStatus, syncAnimeMappings } from "./anime-map.ts";
import { cacheStats, clearCache } from "./cache.ts";
import { loadBoundedArtifactDataUrl, runIdentify } from "./identify.ts";
import { SceneMemoryManager, effectiveBestOf, sanitizeRecordForView } from "./memory.ts";
import {
	applyProposal,
	editPlaybook,
	getPlaybook,
	listProposals,
	previewProposalApply,
	proposeRule,
	rejectProposal,
	rollbackPlaybook,
} from "./playbook.ts";
import { runPrepare } from "./prepare.ts";
import { resolveAnimeTraceModel } from "./providers/animetrace.ts";
import { checkTraceMoe } from "./providers/trace-moe.ts";
import { SearchCoordinator } from "./search.ts";
import { recoverStore } from "./store.ts";
import {
	CONFIG_SCHEMA,
	type CapturePresetInput,
	type HistoryRecord,
	type NormPoint,
	type ProviderSecrets,
	type SceneFinderConfig,
	type SceneMatchJudgment,
} from "./types.ts";

const PROMPT_CUE =
	"When the user sends a movie, TV or anime screenshot/photo asking what title, episode or timestamp it is, load the scene-finder skill and call scene-finder_memory(action=\"recall\") first for live playbook rules and prior corrections. Skip non-media screenshots.";

const MediaGuessSchema = Type.Union([
	Type.Literal("anime"),
	Type.Literal("live_action"),
	Type.Literal("movie"),
	Type.Literal("tv"),
	Type.Literal("unknown"),
]);

const CaptureKindSchema = Type.Union([
	Type.Literal("screenshot"),
	Type.Literal("photo_of_screen"),
	Type.Literal("collage"),
	Type.Literal("unknown"),
]);

const AspectHintSchema = Type.Union([
	Type.Literal("16:9"),
	Type.Literal("2.39:1"),
	Type.Literal("4:3"),
	Type.Literal("21:9"),
	Type.Literal("unknown"),
]);

const NormPointSchema = Type.Object({ x: Type.Number(), y: Type.Number() });
const ScreenQuadSchema = Type.Array(NormPointSchema, { minItems: 4, maxItems: 4 });
const CropBoxSchema = Type.Object({ x: Type.Number(), y: Type.Number(), w: Type.Number(), h: Type.Number() });

const ConfidenceSchema = Type.Union([Type.Literal("confirmed"), Type.Literal("likely"), Type.Literal("guess")]);
const TimestampSourceSchema = Type.Union([
	Type.Literal("trace_moe"),
	Type.Literal("ui_ocr"),
	Type.Literal("local_subtitle"),
	Type.Literal("online_subtitle"),
	Type.Literal("find_scene"),
	Type.Literal("external_provider"),
]);

const EngineChoiceSchema = Type.Union([
	Type.Literal("auto"),
	Type.Literal("trace_moe"),
	Type.Literal("animetrace"),
	Type.Literal("saucenao"),
	Type.Literal("google_vision"),
	Type.Literal("serpapi_lens"),
	Type.Literal("find_scene"),
	Type.Literal("seam_provider"),
]);

const JudgmentSchema = Type.Object({
	title: Type.String({ minLength: 1, maxLength: 200 }),
	year: Type.Optional(Type.Integer()),
	kind: Type.Union([Type.Literal("movie"), Type.Literal("tv"), Type.Literal("anime")]),
	reelixId: Type.Optional(Type.String()),
	anilistId: Type.Optional(Type.Integer({ minimum: 0 })),
	anilistEpisode: Type.Optional(Type.Integer({ minimum: 0 })),
	episodeRange: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 2, maxItems: 2 })),
	season: Type.Optional(Type.Integer({ minimum: 0 })),
	episode: Type.Optional(Type.Integer({ minimum: 0 })),
	timestampS: Type.Optional(Type.Number({ minimum: 0 })),
	timestampSource: Type.Optional(TimestampSourceSchema),
	confidence: ConfidenceSchema,
	inLibrary: Type.Optional(Type.Boolean()),
	evidence: Type.Optional(Type.Array(Type.String())),
	subtitleNote: Type.Optional(Type.String()),
	url: Type.Optional(Type.String()),
});

const CapturePresetSchema = Type.Object({
	key: Type.String({ minLength: 1, maxLength: 60 }),
	label: Type.Optional(Type.String({ maxLength: 80 })),
	captureKind: Type.Optional(CaptureKindSchema),
	aspectHint: Type.Optional(AspectHintSchema),
	mirrored: Type.Optional(Type.Boolean()),
	denoise: Type.Optional(Type.Boolean()),
	screenQuad: Type.Optional(ScreenQuadSchema),
	cropBox: Type.Optional(CropBoxSchema),
});

type JudgmentInput = Static<typeof JudgmentSchema>;
type CapturePresetSchemaInput = Static<typeof CapturePresetSchema>;

function toScreenQuad(points: readonly NormPoint[]): [NormPoint, NormPoint, NormPoint, NormPoint] {
	if (!Array.isArray(points) || points.length !== 4) {
		throw new OperationError("invalid_input", "screenQuad must contain exactly 4 points.");
	}
	const [p0, p1, p2, p3] = points;
	if (
		!p0 ||
		typeof p0 !== "object" ||
		!p1 ||
		typeof p1 !== "object" ||
		!p2 ||
		typeof p2 !== "object" ||
		!p3 ||
		typeof p3 !== "object"
	) {
		throw new OperationError("invalid_input", "screenQuad must contain 4 points with finite numeric x and y coordinates.");
	}
	for (const [i, point] of [p0, p1, p2, p3].entries()) {
		if (
			typeof point.x !== "number" ||
			!Number.isFinite(point.x) ||
			typeof point.y !== "number" ||
			!Number.isFinite(point.y)
		) {
			throw new OperationError(
				"invalid_input",
				`screenQuad[${i}] must have finite numeric x and y coordinates.`,
			);
		}
	}
	return [
		{ x: p0.x, y: p0.y },
		{ x: p1.x, y: p1.y },
		{ x: p2.x, y: p2.y },
		{ x: p3.x, y: p3.y },
	];
}

function toEpisodeRange(range: readonly number[]): [number, number] {
	if (!Array.isArray(range) || range.length !== 2) {
		throw new OperationError("invalid_input", "episodeRange must contain exactly 2 non-negative safe integers.");
	}
	const [start, end] = range;
	if (
		typeof start !== "number" ||
		!Number.isSafeInteger(start) ||
		start < 0 ||
		typeof end !== "number" ||
		!Number.isSafeInteger(end) ||
		end < 0
	) {
		throw new OperationError("invalid_input", "episodeRange elements must be non-negative safe integers.");
	}
	return [start, end];
}

function toCutBorders(value: number): 1 | 2 {
	if (value === 1 || value === 2) return value;
	throw new OperationError("invalid_input", "cutBorders must be 1 or 2.");
}

function toJudgment(input: JudgmentInput): SceneMatchJudgment {
	const { episodeRange, ...rest } = input;
	return {
		...rest,
		...(episodeRange !== undefined ? { episodeRange: toEpisodeRange(episodeRange) } : {}),
	};
}

function toPreset(input: CapturePresetSchemaInput): CapturePresetInput {
	const { screenQuad, ...rest } = input;
	return {
		...rest,
		...(screenQuad !== undefined ? { screenQuad: toScreenQuad(screenQuad) } : {}),
	};
}

async function readSecrets(ctx: { secret: { get(name: string): Promise<string | undefined> } }): Promise<ProviderSecrets> {
	const [traceMoeKey, saucenaoKey, googleVisionKey, serpapiKey, findSceneKey] = await Promise.all([
		ctx.secret.get("trace_moe_key"),
		ctx.secret.get("saucenao_key"),
		ctx.secret.get("google_vision_key"),
		ctx.secret.get("serpapi_key"),
		ctx.secret.get("find_scene_key"),
	]);
	return { traceMoeKey, saucenaoKey, googleVisionKey, serpapiKey, findSceneKey };
}

function redactMemoryInput(input: Record<string, unknown>) {
	return {
		action: input.action,
		...(typeof input.runId === "string" ? { runId: input.runId } : {}),
		...(typeof input.historyId === "string" ? { historyId: input.historyId } : {}),
		...(typeof input.feedback === "string" ? { feedback: input.feedback } : {}),
		...(typeof input.mediaType === "string" ? { mediaType: input.mediaType } : {}),
		...(typeof input.captureKind === "string" ? { captureKind: input.captureKind } : {}),
		...(typeof input.op === "string" ? { op: input.op } : {}),
		...(typeof input.title === "string" ? { title: "[redacted]" } : {}),
		...(input.subtitles ? { subtitleCount: Array.isArray(input.subtitles) ? input.subtitles.length : 0 } : {}),
		...(input.notes ? { hasNotes: true } : {}),
		...(input.reason ? { hasReason: true } : {}),
		...(input.ruleText ? { hasRuleText: true } : {}),
		...(input.rationale ? { hasRationale: true } : {}),
		...(input.cues ? { cueCount: Array.isArray(input.cues) ? input.cues.length : 0 } : {}),
	};
}

function redactMemoryOutput(output: unknown) {
	if (!output || typeof output !== "object") return { ok: true };
	const o = output as Record<string, unknown>;
	return {
		...(typeof o.action === "string" ? { action: o.action } : {}),
		...(typeof o.historyId === "string" ? { historyId: o.historyId } : {}),
		...(typeof o.repeated === "boolean" ? { repeated: o.repeated } : {}),
		...(typeof o.ephemeral === "boolean" ? { ephemeral: o.ephemeral } : {}),
		...(typeof o.suggestProposal === "boolean" ? { suggestProposal: o.suggestProposal } : {}),
		...(typeof o.repeatCount === "number" ? { repeatCount: o.repeatCount } : {}),
		...(o.proposal && typeof o.proposal === "object" ? { proposalId: (o.proposal as { id?: string }).id } : {}),
		...(o.playbook && typeof o.playbook === "object"
			? { playbookVersion: (o.playbook as { version?: number }).version }
			: {}),
		...(Array.isArray(o.exactMatches) ? { exactMatches: o.exactMatches.length } : {}),
		...(Array.isArray(o.nearMatches) ? { nearMatches: o.nearMatches.length } : {}),
	};
}

function buildStatus(rootDir: string, settings: SceneFinderConfig, secrets: ProviderSecrets) {
	const playbook = getPlaybook(rootDir);
	const proposals = listProposals(rootDir, "open");
	return {
		external_search: settings.external_search,
		engines: {
			trace_moe: { enabled: settings.enable_trace_moe, hasKey: Boolean(secrets.traceMoeKey), url: settings.trace_moe_url },
			animetrace: { enabled: settings.enable_animetrace, hasKey: false, url: settings.animetrace_url },
			saucenao: { enabled: settings.enable_saucenao, hasKey: Boolean(secrets.saucenaoKey), url: settings.saucenao_url },
			google_vision: { enabled: settings.enable_google_vision, hasKey: Boolean(secrets.googleVisionKey), url: settings.google_vision_url },
			serpapi_lens: { enabled: settings.enable_serpapi_lens, hasKey: Boolean(secrets.serpapiKey), url: settings.serpapi_url },
			find_scene: { enabled: settings.enable_find_scene, hasKey: Boolean(secrets.findSceneKey), url: settings.find_scene_url },
		},
		online_subtitle_lookup: settings.online_subtitle_lookup,
		online_subtitle_max_packs: settings.online_subtitle_max_packs,
		history_limit: settings.history_limit,
		cache_hours: settings.cache_hours,
		cache: cacheStats(rootDir),
		playbookVersion: playbook.version,
		playbookRules: playbook.rulesCount,
		openProposals: proposals.openCount,
		animeMappings: animeMappingStatus(rootDir),
	};
}

export default definePlugin({
	config: CONFIG_SCHEMA,
	async activate(ctx, settings) {
		const rootDir = await ctx.folder();
		await recoverStore(rootDir);
		const memory = new SceneMemoryManager(rootDir);
		const searchCoordinator = new SearchCoordinator();
		const notifyChanged = () => {
			void ctx.screen.changed().catch(() => undefined);
		};

		await ctx.hook("agent.prompt@1", ({ session }) => {
			if (session.kind === "job") return undefined;
			return { title: "Scene finder", text: PROMPT_CUE };
		});

		await ctx.card("result", {
			layout: "text",
			title: ctx.t("card.title"),
			text: "summary",
			buttons: [{ label: ctx.t("card.status"), operation: "status" }],
		});

		// ---------------------------------------------------------------- typed tools (3 max)

		await ctx.operation({
			name: "prepare",
			summary: "Normalise 1-4 screenshots or photos of screens (perspective, crop, mirror, denoise), compute dHash, and return review frames",
			effect: "read",
			tool: true,
			input: Type.Object({
				runId: Type.Optional(Type.String()),
				attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 4 })),
				artifactIds: Type.Optional(Type.Array(Type.String(), { maxItems: 4 })),
				mirrored: Type.Optional(Type.Boolean()),
				screenQuad: Type.Optional(ScreenQuadSchema),
				cropBox: Type.Optional(CropBoxSchema),
				aspectHint: Type.Optional(AspectHintSchema),
				denoise: Type.Optional(Type.Boolean()),
			}),
			run: async (input, call) => {
				const { screenQuad, ...rest } = input;
				const {
					stagedSourceAttachments: _stagedSourceAttachments,
					stagedThumbBytes: _stagedThumbBytes,
					...publicResult
				} = await runPrepare(
					ctx,
					memory,
					{
						...rest,
						...(screenQuad !== undefined ? { screenQuad: toScreenQuad(screenQuad) } : {}),
					},
					{ signal: call.signal },
				);
				return publicResult;
			},
			toText: (o: { runId: string; prepareCount: number; remainingPrepares: number; items: { artifactId: string; width: number; height: number; applied: string[]; warning?: string }[] }) => {
				const upright = ctx.t("ops.prepare_upright");
				return [
					ctx.t("ops.prepare_header", {
						total: o.items.length,
						runId: o.runId,
						attempt: o.prepareCount,
						remaining: o.remainingPrepares,
					}),
					...o.items.map((i) => `- ${i.artifactId} ${i.width}x${i.height} [${i.applied.join(", ") || upright}]${i.warning ? ` ! ${i.warning}` : ""}`),
				].join("\n");
			},
		});

		await ctx.operation({
			name: "search",
			summary: "Search external scene recognition engines and seam providers for a prepared runId, downloading preview frames when available",
			effect: "read",
			tool: true,
			input: Type.Object({
				runId: Type.Optional(Type.String()),
				attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 4 })),
				artifactIds: Type.Optional(Type.Array(Type.String(), { maxItems: 4 })),
				engines: Type.Optional(Type.Array(EngineChoiceSchema)),
				mediaType: Type.Optional(MediaGuessSchema),
				captureKind: Type.Optional(CaptureKindSchema),
				aspectHint: Type.Optional(AspectHintSchema),
				subtitles: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				cues: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				regionHint: Type.Optional(Type.String({ maxLength: 40 })),
				cutBorders: Type.Optional(Type.Number({ minimum: 1, maximum: 2, multipleOf: 1 })),
			}),
			async run(input, call) {
				const secrets = await readSecrets(ctx);
				const { cutBorders, ...rest } = input;
				const { stagedSnapshot: _stagedSnapshot, ...publicResult } = await searchCoordinator.search(
					ctx,
					memory,
					settings,
					secrets,
					{
						...rest,
						...(cutBorders !== undefined ? { cutBorders: toCutBorders(cutBorders) } : {}),
					},
					call.signal,
				);
				return publicResult;
			},
			toText: (o: { runId: string; externalSearchDisabled: boolean; enginesRun: { engineId: string; status: string; hitCount: number; cached: boolean; message?: string }[]; hits: { engineId: string; title: string; anilistId?: number; episode?: number; episodeRange?: [number, number]; timestampS?: number; score?: number; previewExpired?: boolean }[]; warnings: string[] }) => {
				if (o.externalSearchDisabled) {
					return ctx.t("search.disabled_summary", { runId: o.runId });
				}
				const cachedTag = ctx.t("search.cached_tag");
				const expiredTag = ctx.t("search.preview_expired_tag");
				const engines = o.enginesRun
					.map((e) => `  ${e.engineId}: ${e.status}${e.cached ? ` (${cachedTag})` : ""} (${ctx.t("search.hits_count", { count: e.hitCount })})${e.message ? ` — ${e.message}` : ""}`)
					.join("\n");
				const hits = o.hits
					.slice(0, 10)
					.map((h) => {
						const epPart = h.episodeRange ? ` ep ${h.episodeRange[0]}-${h.episodeRange[1]}` : h.episode !== undefined ? ` ep ${h.episode}` : "";
						return `  [${h.engineId}] ${h.title}${h.anilistId ? ` (anilist:${h.anilistId})` : ""}${epPart}${h.timestampS !== undefined ? ` @ ${h.timestampS}s` : ""}${h.score !== undefined ? ` sim=${Math.round(h.score * 100)}%` : ""}${h.previewExpired ? ` [${expiredTag}]` : ""}`;
					})
					.join("\n");
				const none = `  ${ctx.t("search.none")}`;
				return `runId=${o.runId}\n${ctx.t("search.engines_heading")}\n${engines || none}\n${ctx.t("search.hits_heading")}\n${hits || none}${o.warnings.length ? `\n${ctx.t("search.warnings_heading")}\n- ${o.warnings.join("\n- ")}` : ""}`;
			},
		});

		await ctx.operation({
			name: "memory",
			summary: "Recall live playbook and prior matches/corrections, record a runId outcome, log owner feedback, propose L3 playbook rules, or view stats",
			effect: "write",
			tool: true,
			input: Type.Object({
				action: Type.Union([
					Type.Literal("recall"),
					Type.Literal("record"),
					Type.Literal("feedback"),
					Type.Literal("propose_rule"),
					Type.Literal("stats"),
				]),
				runId: Type.Optional(Type.String()),
				attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 4 })),
				mediaType: Type.Optional(MediaGuessSchema),
				captureKind: Type.Optional(CaptureKindSchema),
				cues: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				suspectTitles: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				best: Type.Optional(JudgmentSchema),
				candidates: Type.Optional(Type.Array(JudgmentSchema, { maxItems: 10 })),
				presetKey: Type.Optional(Type.String({ maxLength: 60 })),
				subtitles: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				notes: Type.Optional(Type.String({ maxLength: 300 })),
				historyId: Type.Optional(Type.String()),
				feedback: Type.Optional(Type.Union([Type.Literal("confirmed"), Type.Literal("corrected"), Type.Literal("wrong")])),
				correctedTo: Type.Optional(
					Type.Object({
						reelixId: Type.Optional(Type.String()),
						title: Type.String({ minLength: 1, maxLength: 120 }),
						season: Type.Optional(Type.Integer({ minimum: 0 })),
						episode: Type.Optional(Type.Integer({ minimum: 0 })),
					}),
				),
				confusedFrom: Type.Optional(Type.String({ maxLength: 120 })),
				preset: Type.Optional(CapturePresetSchema),
				visualCues: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				reason: Type.Optional(Type.String({ maxLength: 200 })),
				pinned: Type.Optional(Type.Boolean()),
				title: Type.Optional(Type.String({ maxLength: 100 })),
				op: Type.Optional(Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("remove")])),
				targetRuleId: Type.Optional(Type.String({ maxLength: 20 })),
				ruleText: Type.Optional(Type.String({ maxLength: 240 })),
				rationale: Type.Optional(Type.String({ maxLength: 300 })),
				evidenceIds: Type.Optional(Type.Array(Type.String(), { maxItems: 20 })),
			}),
			recordInput: (input) => redactMemoryInput(input as Record<string, unknown>),
			recordOutput: (output) => redactMemoryOutput(output),
			async run(input, call) {
				if (input.action === "recall") {
					call.signal?.throwIfAborted();
					const hashes: { sha256: string; dhash: string; lowEntropy: boolean }[] = [];
					for (const attachmentId of input.attachmentIds ?? []) {
						call.signal?.throwIfAborted();
						const h = await ctx.media.dhash({ attachmentId });
						hashes.push({ sha256: h.sha256, dhash: h.dhash, lowEntropy: h.lowEntropy });
					}
					return {
						action: "recall",
						...memory.recall({
							hashes,
							runId: input.runId,
							mediaType: input.mediaType,
							captureKind: input.captureKind,
							cues: input.cues,
							suspectTitles: input.suspectTitles,
						}),
					};
				}

				if (input.action === "record") {
					if (!input.runId) throw new OperationError("invalid_input", "record requires runId.");
					if (!input.mediaType || !input.captureKind) {
						throw new OperationError("invalid_input", "record requires mediaType and captureKind.");
					}
					const out = await memory.recordHistory(
						{
							runId: input.runId,
							...(input.best !== undefined ? { best: toJudgment(input.best) } : {}),
							candidates: (input.candidates ?? []).map(toJudgment),
							mediaType: input.mediaType,
							captureKind: input.captureKind,
							presetKey: input.presetKey,
							subtitles: input.subtitles,
							notes: input.notes,
						},
						{ historyLimit: settings.history_limit, signal: call.signal },
					);
					for (const orphanRunId of out.evictedOrphanRunIds) {
						await ctx.media.deleteArtifacts({ runId: orphanRunId }).catch(() => undefined);
					}
					notifyChanged();
					return { action: "record", ...out };
				}

				if (input.action === "feedback") {
					if (!input.feedback) throw new OperationError("invalid_input", "feedback requires feedback state.");
					const out = await memory.recordFeedback(
						{
							historyId: input.historyId,
							feedback: input.feedback,
							mediaType: input.mediaType,
							correctedTo: input.correctedTo,
							confusedFrom: input.confusedFrom,
							...(input.preset !== undefined ? { preset: toPreset(input.preset) } : {}),
							visualCues: input.visualCues,
							reason: input.reason,
							pinned: input.pinned,
						},
						{
							historyLimit: settings.history_limit,
							autoPropose: settings.memory_auto_propose,
							minRepeats: settings.evolution_min_repeats,
							signal: call.signal,
						},
					);
					notifyChanged();
					return { action: "feedback", ...out };
				}

				if (input.action === "propose_rule") {
					if (!input.title || !input.op || !input.rationale) {
						throw new OperationError("invalid_input", "propose_rule requires title, op and rationale.");
					}
					const out = await proposeRule(
						rootDir,
						{
							title: input.title,
							op: input.op,
							targetRuleId: input.targetRuleId,
							ruleText: input.ruleText ?? "",
							rationale: input.rationale,
							evidenceIds: input.evidenceIds ?? [],
						},
						call.signal,
					);
					notifyChanged();
					return { action: "propose_rule", ...out };
				}

				return { action: "stats", ...memory.getStats() };
			},
			toText: (o: Record<string, unknown>) => {
				if (o.action === "recall") {
					const pb = o.playbook as { version: number; rulesCount: number; content: string };
					const exact = o.exactMatches as (HistoryRecord & { effectiveBest?: SceneMatchJudgment })[];
					const near = o.nearMatches as { record: HistoryRecord & { effectiveBest?: SceneMatchJudgment }; distance: number }[];
					const reusableExact = exact.filter((m) => m.feedback !== "wrong");
					const rejectedExact = exact.filter((m) => m.feedback === "wrong");
					const corrections = (Array.isArray(o.corrections) ? o.corrections : []).slice(0, 10);
					const capturePresets = (Array.isArray(o.capturePresets) ? o.capturePresets : []).slice(0, 5);
					const engineStats = (Array.isArray(o.engineStats) ? o.engineStats : []).slice(0, 10);
					const bounded = (val: unknown, max = 1600) => {
						const raw = JSON.stringify(val);
						return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
					};
					const formatExact = (m: HistoryRecord & { effectiveBest?: SceneMatchJudgment }) => {
						const title = m.effectiveBest?.title ?? effectiveBestOf(m)?.title ?? "?";
						const tag =
							m.feedback === "corrected"
								? ` [${ctx.t("ops.recall_tag_corrected")}]`
								: m.feedback === "confirmed"
									? ` [${ctx.t("ops.recall_tag_confirmed")}]`
									: "";
						return `${m.id}:${title}${tag}`;
					};
					const rejectedLabel = ctx.t("ops.recall_rejected_label");
					const formatNear = (m: { record: HistoryRecord & { effectiveBest?: SceneMatchJudgment }; distance: number }) => {
						const label =
							m.record.feedback === "wrong"
								? rejectedLabel
								: (m.record.effectiveBest?.title ?? effectiveBestOf(m.record)?.title ?? "?");
						return `${m.record.id}:${label} (d=${m.distance})`;
					};
					return [
						ctx.t("ops.recall_playbook_header", { version: pb.version, rules: pb.rulesCount }),
						pb.content ? `<data name="playbook">\n${pb.content}\n</data>` : ctx.t("ops.recall_playbook_empty"),
						ctx.t("ops.recall_exact", {
							total: reusableExact.length,
							items: reusableExact.length ? ` (${reusableExact.map(formatExact).join(", ")})` : "",
						}),
						...(rejectedExact.length > 0
							? [
									ctx.t("ops.recall_rejected", {
										total: rejectedExact.length,
										items: ` (${rejectedExact.map((m) => m.id).join(", ")})`,
									}),
								]
							: []),
						ctx.t("ops.recall_near", {
							total: near.length,
							items: near.length ? ` (${near.map(formatNear).join(", ")})` : "",
						}),
						...(corrections.length > 0 ? [`<data name="corrections">\n${bounded(corrections)}\n</data>`] : []),
						...(capturePresets.length > 0 ? [`<data name="capture_presets">\n${bounded(capturePresets)}\n</data>`] : []),
						...(engineStats.length > 0 ? [`<data name="engine_stats">\n${bounded(engineStats)}\n</data>`] : []),
					].join("\n");
				}
				if (o.action === "record") {
					return ctx.t("ops.memory_recorded", {
						id: String(o.historyId),
						ephemeral: o.ephemeral ? ctx.t("ops.tag_ephemeral_limit") : "",
						repeated: o.repeated ? ctx.t("ops.tag_repeated") : "",
					});
				}
				if (o.action === "feedback") {
					return ctx.t("ops.memory_feedback_saved", {
						repeated: o.repeated ? ctx.t("ops.tag_repeated") : "",
						suggest: o.suggestProposal ? ctx.t("ops.memory_feedback_suggest") : "",
					});
				}
				if (o.action === "propose_rule") {
					const prop = o.proposal as { id: string; title: string };
					return ctx.t("ops.memory_proposed_rule", {
						id: prop.id,
						title: prop.title,
						merged: o.repeated ? ctx.t("ops.tag_merged_proposal") : "",
					});
				}
				return JSON.stringify(o, null, 2);
			},
		});

		// ---------------------------------------------------------------- workbench identify (Phase 2)

		await ctx.operation({
			name: "identify",
			summary: "Run the Scene Finder workbench orchestrator (at most 2 vision model calls, 60s budget) and record the result",
			effect: "write",
			card: "result",
			input: Type.Object({
				runId: Type.Optional(Type.String()),
				attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 4 })),
				artifactIds: Type.Optional(Type.Array(Type.String(), { maxItems: 4 })),
				notes: Type.Optional(Type.String({ maxLength: 500 })),
				subtitles: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				mediaType: Type.Optional(MediaGuessSchema),
				captureKind: Type.Optional(CaptureKindSchema),
				engines: Type.Optional(Type.Array(EngineChoiceSchema)),
				forceRerun: Type.Optional(Type.Boolean()),
				skipDiagnosis: Type.Optional(Type.Boolean()),
				overrideGeometry: Type.Optional(
					Type.Object({
						mirrored: Type.Optional(Type.Boolean()),
						screenQuad: Type.Optional(ScreenQuadSchema),
						cropBox: Type.Optional(CropBoxSchema),
						aspectHint: Type.Optional(AspectHintSchema),
						denoise: Type.Optional(Type.Boolean()),
					}),
				),
			}),
			recordInput: (input) => ({
				...(input.runId ? { runId: input.runId } : {}),
				attachmentCount: input.attachmentIds?.length ?? 0,
				artifactCount: input.artifactIds?.length ?? 0,
				mediaType: input.mediaType ?? "unknown",
				forceRerun: Boolean(input.forceRerun),
				skipDiagnosis: Boolean(input.skipDiagnosis),
				hasOverrideGeometry: Boolean(input.overrideGeometry),
				subtitleCount: input.subtitles?.length ?? 0,
				hasNotes: Boolean(input.notes),
			}),
			recordOutput: (output: Record<string, unknown>) => ({
				runId: output.runId,
				historyId: output.historyId,
				ephemeral: output.ephemeral,
				visionCalls: output.visionCalls,
				externalSearchDisabled: output.externalSearchDisabled,
				repeated: output.repeated,
			}),
			async run(input, call) {
				const secrets = await readSecrets(ctx);
				const { overrideGeometry, ...rest } = input;
				let narrowedOverrideGeometry:
					| {
							mirrored?: boolean;
							screenQuad?: [NormPoint, NormPoint, NormPoint, NormPoint];
							cropBox?: Static<typeof CropBoxSchema>;
							aspectHint?: Static<typeof AspectHintSchema>;
							denoise?: boolean;
					  }
					| undefined;
				if (overrideGeometry !== undefined) {
					const { screenQuad, ...geometryRest } = overrideGeometry;
					narrowedOverrideGeometry = {
						...geometryRest,
						...(screenQuad !== undefined ? { screenQuad: toScreenQuad(screenQuad) } : {}),
					};
				}
				const out = await runIdentify(
					ctx,
					memory,
					searchCoordinator,
					settings,
					secrets,
					{
						...rest,
						...(narrowedOverrideGeometry !== undefined ? { overrideGeometry: narrowedOverrideGeometry } : {}),
					},
					call.signal,
				);
				notifyChanged();
				return out;
			},
			toText: (o: { summary?: string }) => o.summary ?? ctx.t("summary.done"),
		});

		// ---------------------------------------------------------------- history ops

		await ctx.operation({
			name: "history",
			summary: "List Scene Finder recognition history with inline <=20 KB JPEG thumbnails",
			effect: "read",
			input: Type.Object({
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
				offset: Type.Optional(Type.Integer({ minimum: 0 })),
				pinnedOnly: Type.Optional(Type.Boolean()),
			}),
			run: (input) =>
				Promise.resolve(
					memory.listHistory({
						limit: input.limit,
						offset: input.offset,
						pinnedOnly: input.pinnedOnly,
						historyLimit: settings.history_limit,
					}),
				),
			toText: (o: { items: { id: string; effectiveBest?: { title: string }; best?: { title: string }; feedback: string }[]; total: number }) => {
				const unmatched = ctx.t("screen.identify.unmatched");
				return [
					ctx.t("ops.history_header", { total: o.total }),
					...o.items.map((r) =>
						ctx.t("ops.history_item", {
							id: r.id,
							title: r.effectiveBest?.title ?? (r.feedback === "wrong" ? unmatched : (r.best?.title ?? unmatched)),
							feedback: ctx.t(`screen.feedback.${r.feedback}`),
						}),
					),
				].join("\n");
			},
		});

		await ctx.operation({
			name: "history_get",
			summary: "Fetch one Scene Finder history record (including ephemeral records when history_limit=0) with bounded preview images",
			effect: "read",
			input: Type.Object({ id: Type.String() }),
			async run({ id }) {
				const found = memory.getHistory(id);
				if (!found) throw new OperationError("not_found", `History record "${id}" was not found or expired.`);
				const primary = found.record.images[0];
				const preparedId = primary?.artifactId;
				const originalId = primary?.originalArtifactId;
				const preparedArtifact = preparedId
					? { artifactId: preparedId, ...(await loadBoundedArtifactDataUrl(ctx, found.record.runId, preparedId)) }
					: undefined;
				const originalArtifact = originalId
					? originalId === preparedId && preparedArtifact
						? preparedArtifact
						: { artifactId: originalId, ...(await loadBoundedArtifactDataUrl(ctx, found.record.runId, originalId)) }
					: undefined;
				const previewArtifacts: { artifactId: string; dataUrl?: string; mimeType?: string; truncated: boolean }[] = [];
				for (const previewId of found.record.previewArtifactIds.slice(0, 2)) {
					const loaded = await loadBoundedArtifactDataUrl(ctx, found.record.runId, previewId);
					if (loaded.dataUrl) previewArtifacts.push({ artifactId: previewId, ...loaded });
				}
				const record = sanitizeRecordForView(found.record);
				const effectiveBest = effectiveBestOf(record);
				return {
					...record,
					...(effectiveBest ? { effectiveBest } : {}),
					...(found.thumbDataUrl ? { thumbDataUrl: found.thumbDataUrl } : {}),
					ephemeral: found.ephemeral,
					...(originalArtifact ? { originalArtifact } : {}),
					...(preparedArtifact ? { preparedArtifact } : {}),
					previewArtifacts,
					originalExpired: !originalId || !originalArtifact?.dataUrl,
					artifactExpired: !preparedId || !preparedArtifact?.dataUrl,
				};
			},
			toText: (o: { id: string; effectiveBest?: { title: string }; best?: { title: string }; feedback: string; ephemeral: boolean }) => {
				const unmatched = ctx.t("screen.identify.unmatched");
				return ctx.t("ops.history_get", {
					id: o.id,
					title: o.effectiveBest?.title ?? (o.feedback === "wrong" ? unmatched : (o.best?.title ?? unmatched)),
					feedback: ctx.t(`screen.feedback.${o.feedback}`),
					ephemeral: o.ephemeral ? ctx.t("ops.tag_ephemeral") : "",
				});
			},
		});

		await ctx.operation({
			name: "history_delete",
			summary: "Delete one Scene Finder history record and its thumbnail, marking proposal evidence references as deleted",
			effect: "write",
			input: Type.Object({ id: Type.String() }),
			async run({ id }, call) {
				const out = await memory.deleteHistory(id, call.signal);
				if (out.orphanRunId) {
					await ctx.media.deleteArtifacts({ runId: out.orphanRunId });
				}
				notifyChanged();
				return { deleted: out.deleted, evidenceMarked: out.evidenceMarked };
			},
			toText: (o: { deleted: boolean; evidenceMarked: number }) =>
				o.deleted ? ctx.t("ops.history_deleted", { marked: o.evidenceMarked }) : ctx.t("ops.not_found"),
		});

		// ---------------------------------------------------------------- L2 memory ops

		await ctx.operation({
			name: "memory_list",
			summary: "List L2 corrections, capture presets and engine statistics",
			effect: "read",
			input: Type.Object({}),
			run: () => Promise.resolve(memory.listMemory()),
			toText: (o: { corrections: unknown[]; capturePresets: unknown[]; engineStats: unknown[] }) =>
				ctx.t("ops.memory_list", {
					corrections: o.corrections.length,
					presets: o.capturePresets.length,
					buckets: o.engineStats.length,
				}),
		});

		await ctx.operation({
			name: "memory_upsert",
			summary: "Create or update an L2 correction or capture preset (or pin/unpin a history item)",
			effect: "write",
			input: Type.Object({
				kind: Type.Union([Type.Literal("correction"), Type.Literal("preset"), Type.Literal("pin")]),
				id: Type.Optional(Type.String()),
				mediaType: Type.Optional(MediaGuessSchema),
				confusedFrom: Type.Optional(Type.String({ maxLength: 120 })),
				actualTitle: Type.Optional(Type.String({ maxLength: 120 })),
				actualReelixId: Type.Optional(Type.String({ maxLength: 50 })),
				season: Type.Optional(Type.Integer({ minimum: 0 })),
				episode: Type.Optional(Type.Integer({ minimum: 0 })),
				visualCues: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				reason: Type.Optional(Type.String({ maxLength: 200 })),
				preset: Type.Optional(CapturePresetSchema),
				pinned: Type.Optional(Type.Boolean()),
			}),
			recordInput: (input) => ({
				kind: input.kind,
				...(input.id ? { id: input.id } : {}),
				...(input.mediaType ? { mediaType: input.mediaType } : {}),
				...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
			}),
			recordOutput: (output: unknown) => {
				if (!output || typeof output !== "object") return { ok: true };
				const o = output as { id?: string; pinned?: boolean; confusedFrom?: string; key?: string };
				const kind =
					typeof o.confusedFrom === "string"
						? "correction"
						: typeof o.key === "string"
							? "preset"
							: "pin";
				return {
					kind,
					...(typeof o.id === "string" ? { id: o.id } : {}),
					...(kind === "pin" && typeof o.pinned === "boolean" ? { pinned: o.pinned } : {}),
				};
			},
			async run(input, call) {
				if (input.kind === "pin") {
					if (!input.id || input.pinned === undefined) {
						throw new OperationError("invalid_input", "pin requires id and pinned.");
					}
					const out = await memory.setPinned(input.id, input.pinned, settings.history_limit, call.signal);
					notifyChanged();
					return out;
				}
				if (input.kind === "preset") {
					if (!input.preset) throw new OperationError("invalid_input", "preset requires preset object.");
					const out = await memory.upsertMemory({ kind: "preset", preset: toPreset(input.preset) }, call.signal);
					notifyChanged();
					return out;
				}
				if (!input.actualTitle) throw new OperationError("invalid_input", "correction requires actualTitle.");
				const out = await memory.upsertMemory(
					{
						kind: "correction",
						id: input.id,
						mediaType: input.mediaType ?? "unknown",
						confusedFrom: input.confusedFrom ?? "",
						actualTitle: input.actualTitle,
						actualReelixId: input.actualReelixId,
						season: input.season,
						episode: input.episode,
						visualCues: input.visualCues,
						reason: input.reason,
					},
					call.signal,
				);
				notifyChanged();
				return out;
			},
			toText: () => ctx.t("ops.memory_saved"),
		});

		await ctx.operation({
			name: "memory_delete",
			summary: "Delete one L2 correction or capture preset by ID",
			effect: "write",
			input: Type.Object({
				kind: Type.Union([Type.Literal("correction"), Type.Literal("preset")]),
				id: Type.String(),
			}),
			async run({ kind, id }, call) {
				const out = await memory.deleteMemory(kind, id, call.signal);
				notifyChanged();
				return out;
			},
			toText: (o: { deleted: boolean }) => (o.deleted ? ctx.t("ops.memory_deleted") : ctx.t("ops.not_found")),
		});

		// ---------------------------------------------------------------- L3 playbook ops

		await ctx.operation({
			name: "proposals_list",
			summary: "List L3 playbook evolution proposals",
			effect: "read",
			input: Type.Object({
				status: Type.Optional(
					Type.Union([Type.Literal("open"), Type.Literal("approved"), Type.Literal("rejected"), Type.Literal("all")]),
				),
			}),
			run: (input) => Promise.resolve(listProposals(rootDir, input.status ?? "open")),
			toText: (o: { proposals: { id: string; title: string; status: string }[]; openCount: number }) =>
				`${o.openCount} open proposal(s):\n` + o.proposals.map((p) => `- ${p.id} [${p.status}] ${p.title}`).join("\n"),
		});

		await ctx.operation({
			name: "playbook_get",
			summary: "Read the current L3 playbook.md and up to 20 rollback snapshots",
			effect: "read",
			input: Type.Object({}),
			run: () => Promise.resolve(getPlaybook(rootDir)),
			toText: (o: { version: number; rulesCount: number; bytes: number; content: string }) =>
				`Playbook v${o.version} (${o.rulesCount} rules, ${o.bytes} bytes)\n${o.content || "(empty)"}`,
		});

		await ctx.operation({
			name: "playbook_apply",
			summary: "Apply an approved L3 playbook proposal after owner confirmation (diff and content hash bound)",
			effect: "destructive",
			input: Type.Object({
				proposalId: Type.String(),
				baseVersion: Type.Optional(Type.Integer()),
				proposedContentHash: Type.Optional(Type.String()),
			}),
			preview: ({ proposalId }) => previewProposalApply(rootDir, proposalId),
			async run(input, call) {
				const out = await applyProposal(rootDir, input, call.signal);
				notifyChanged();
				return out;
			},
			toText: (o: { version: number; repeated: boolean; proposal: { id: string; title: string } }) =>
				o.repeated
					? ctx.t("ops.playbook_applied_repeated", { id: o.proposal.id, title: o.proposal.title, version: o.version })
					: ctx.t("ops.playbook_applied", { id: o.proposal.id, title: o.proposal.title, version: o.version }),
		});

		// Admin-only L3 ops (NO agentMay: neither Agent nor plugin iframe may invoke these).
		await ctx.operation({
			name: "playbook_approve",
			summary: "Approve an L3 playbook proposal (owner only)",
			effect: "admin",
			input: Type.Object({
				proposalId: Type.String(),
				baseVersion: Type.Optional(Type.Integer()),
				proposedContentHash: Type.Optional(Type.String()),
				content: Type.Optional(Type.String()),
			}),
			async run(input, call) {
				const out = await applyProposal(rootDir, input, call.signal);
				notifyChanged();
				return out;
			},
			toText: (o: { version: number; proposal: { id: string } }) =>
				ctx.t("ops.playbook_approved", { id: o.proposal.id, version: o.version }),
		});

		await ctx.operation({
			name: "playbook_reject",
			summary: "Reject an L3 playbook proposal (owner only)",
			effect: "admin",
			input: Type.Object({
				proposalId: Type.String(),
				reason: Type.Optional(Type.String({ maxLength: 200 })),
			}),
			async run({ proposalId, reason }, call) {
				const out = await rejectProposal(rootDir, proposalId, reason, call.signal);
				notifyChanged();
				return out;
			},
			toText: (o: { proposal: { id: string } }) => ctx.t("ops.playbook_rejected", { id: o.proposal.id }),
		});

		await ctx.operation({
			name: "playbook_edit",
			summary: "Directly edit L3 playbook.md with version check and snapshot backup (owner only)",
			effect: "admin",
			input: Type.Object({
				content: Type.String(),
				baseVersion: Type.Optional(Type.Integer()),
			}),
			async run({ content, baseVersion }, call) {
				const out = await editPlaybook(rootDir, content, baseVersion, call.signal);
				notifyChanged();
				return out;
			},
			toText: (o: { version: number; rulesCount: number; bytes: number }) =>
				ctx.t("ops.playbook_saved", { version: o.version, rules: o.rulesCount, bytes: o.bytes }),
		});

		await ctx.operation({
			name: "playbook_rollback",
			summary: "Roll back L3 playbook.md to a previous snapshot version (owner only)",
			effect: "admin",
			input: Type.Object({
				version: Type.Integer({ minimum: 0 }),
				baseVersion: Type.Optional(Type.Integer()),
			}),
			async run({ version, baseVersion }, call) {
				const out = await rollbackPlaybook(rootDir, version, baseVersion, call.signal);
				notifyChanged();
				return out;
			},
			toText: (o: { version: number; rulesCount: number }) =>
				ctx.t("ops.playbook_rolled_back", { version: o.version, rules: o.rulesCount }),
		});

		// ---------------------------------------------------------------- maintenance & status ops

		await ctx.operation({
			name: "cache_clear",
			summary: "Clear the Scene Finder response cache",
			effect: "write",
			input: Type.Object({}),
			async run(_input, call) {
				const out = await clearCache(rootDir, call.signal);
				const artifacts = await ctx.media.deleteArtifacts();
				memory.clearArtifactReferences();
				notifyChanged();
				return { clearedEntries: out.clearedEntries, deletedArtifacts: artifacts.deleted };
			},
			toText: (o: { clearedEntries: number; deletedArtifacts?: number }) =>
				ctx.t("ops.cache_cleared", { entries: o.clearedEntries, artifacts: o.deletedArtifacts ?? 0 }),
		});

		await ctx.operation({
			name: "stats_reset",
			summary: "Reset Scene Finder engine win-rate and latency statistics",
			effect: "write",
			input: Type.Object({}),
			async run(_input, call) {
				const out = await memory.resetStats(call.signal);
				notifyChanged();
				return out;
			},
			toText: (o: { clearedBuckets: number }) => ctx.t("ops.stats_reset", { buckets: o.clearedBuckets }),
		});

		await ctx.operation({
			name: "status",
			summary: "Show Scene Finder configuration, privacy gate, cache usage and memory counts (zero outbound requests)",
			effect: "read",
			input: Type.Object({}),
			async run() {
				const secrets = await readSecrets(ctx);
				return buildStatus(rootDir, settings, secrets);
			},
			toText: (o: ReturnType<typeof buildStatus>) => {
				const flag = (enabled: boolean) => (enabled ? ctx.t("ops.status_on") : ctx.t("ops.status_off"));
				return [
					o.external_search ? ctx.t("ops.status_external_on") : ctx.t("ops.status_external_off"),
					ctx.t("ops.status_engines", {
						traceMoe: flag(o.engines.trace_moe.enabled),
						animeTrace: flag(o.engines.animetrace.enabled),
						sauceNao: flag(o.engines.saucenao.enabled),
						googleVision: flag(o.engines.google_vision.enabled),
						serpApi: flag(o.engines.serpapi_lens.enabled),
						findScene: flag(o.engines.find_scene.enabled),
					}),
					ctx.t("ops.status_cache", {
						entries: o.cache.entries,
						maxEntries: o.cache.maxEntries,
						bytes: o.cache.bytes,
					}),
					ctx.t("ops.status_playbook", {
						version: o.playbookVersion,
						rules: o.playbookRules,
						proposals: o.openProposals,
					}),
					ctx.t("ops.status_mappings", { mappings: o.animeMappings.count }),
				].join("\n");
			},
		});

		await ctx.operation({
			name: "test",
			summary: "Check Scene Finder engine availability and optionally refresh offline AniList-to-TMDB mappings (obeys external_search)",
			effect: "write",
			input: Type.Object({
				syncMappings: Type.Optional(Type.Boolean()),
			}),
			async run(input, call) {
				if (!settings.external_search) {
					return {
						external_search: false,
						outboundRequests: 0,
						message: ctx.t("warnings.external_search_off"),
					};
				}
				const secrets = await readSecrets(ctx);
				const trace = settings.enable_trace_moe
					? await checkTraceMoe(ctx, settings.trace_moe_url, secrets.traceMoeKey, call.signal)
					: { skipped: true };
				const animetrace = settings.enable_animetrace
					? await resolveAnimeTraceModel(ctx, settings.animetrace_url, call.signal)
					: { skipped: true };
				const mappings = input.syncMappings ? await syncAnimeMappings(ctx, rootDir, settings, call.signal) : undefined;
				return {
					external_search: true,
					trace_moe: trace,
					animetrace,
					...(mappings ? { animeMappings: mappings } : {}),
				};
			},
			toText: (o: Record<string, unknown>) => {
				if (o.external_search === false) return String(o.message);
				const linesOut: string[] = [];
				const trace = o.trace_moe as { skipped?: boolean; ok?: boolean; quotaUsed?: number; quota?: number; status?: number; message?: string } | undefined;
				if (trace?.skipped) {
					linesOut.push(ctx.t("ops.test_engine_skipped", { engine: "trace.moe" }));
				} else if (trace?.ok) {
					linesOut.push(ctx.t("ops.test_tracemoe_ok", { used: trace.quotaUsed ?? "?", quota: trace.quota ?? "?" }));
				} else if (trace) {
					linesOut.push(ctx.t("ops.test_engine_failed", { engine: "trace.moe", detail: trace.message ?? `HTTP ${trace.status ?? "?"}` }));
				}
				const at = o.animetrace as { skipped?: boolean; status?: string; model?: string; message?: string } | undefined;
				if (at?.skipped) {
					linesOut.push(ctx.t("ops.test_engine_skipped", { engine: "AnimeTrace" }));
				} else if (at?.status === "ok") {
					linesOut.push(ctx.t("ops.test_animetrace_ok", { model: at.model ?? "?" }));
				} else if (at) {
					linesOut.push(ctx.t("ops.test_engine_failed", { engine: "AnimeTrace", detail: at.message ?? at.status ?? "?" }));
				}
				const mappings = o.animeMappings as { synced?: boolean; count?: number; message?: string } | undefined;
				if (mappings?.synced) {
					linesOut.push(ctx.t("ops.test_mappings_ok", { count: mappings.count ?? 0 }));
				} else if (mappings) {
					linesOut.push(ctx.t("ops.test_mappings_failed", { detail: mappings.message ?? "?" }));
				}
				return linesOut.join("\n");
			},
		});

		// ---------------------------------------------------------------- doctor check

		await ctx.check("scene-finder", async ({ quick }): Promise<PluginCheck | undefined> => {
			if (!settings.external_search) {
				return {
					state: "passed",
					cause: { key: "checks.local_only" },
					raw: "external_search=false (zero outbound requests)",
				};
			}
			if (quick) return undefined;
			if (!settings.enable_trace_moe) {
				return { state: "passed", cause: { key: "checks.ready_no_tracemoe" } };
			}
			const secrets = await readSecrets(ctx);
			const res = await checkTraceMoe(ctx, settings.trace_moe_url, secrets.traceMoeKey);
			if (res.ok) {
				return {
					state: "passed",
					cause: { key: "checks.ok" },
					raw: `trace.moe quota ${res.quotaUsed ?? "?"}/${res.quota ?? "?"}`,
				};
			}
			return {
				state: "degraded",
				cause: { key: "checks.tracemoe_unreachable" },
				impact: { key: "checks.tracemoe_unreachable_impact" },
				action: { label: { key: "checks.check_url" }, setting: "trace_moe_url" },
				raw: res.message ?? `HTTP ${res.status}`,
			};
		});
	},
});
