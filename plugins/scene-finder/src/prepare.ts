import { OperationError, type PluginContext } from "@reelix/plugin";
import type { SceneMemoryManager } from "./memory.ts";
import { remainingTimeoutMs } from "./providers/common.ts";
import type { AspectHint, CropBox, NormPoint, PreparedFrame } from "./types.ts";

export const MAX_PREPARES_PER_RUN = 3;
export const MAX_IMAGES_PER_PREPARE = 4;

export type PrepareInput = {
	runId?: string;
	attachmentIds?: string[];
	artifactIds?: string[];
	mirrored?: boolean;
	screenQuad?: [NormPoint, NormPoint, NormPoint, NormPoint];
	cropBox?: CropBox;
	aspectHint?: AspectHint;
	denoise?: boolean;
};

export type PrepareResult = {
	runId: string;
	prepareCount: number;
	remainingPrepares: number;
	frames: string[];
	items: PreparedFrame[];
	stagedSourceAttachments: { attachmentId: string; sha256: string; dhash: string; lowEntropy: boolean }[];
	stagedThumbBytes?: Uint8Array;
};

/**
 * Prepares 1..4 images on the canonical upright canvas via host-managed `ctx.media`.
 * Enforces a hard limit of 3 prepares per `runId` (1 initial + 2 adjustments).
 */
export async function runPrepare(
	ctx: PluginContext,
	memory: SceneMemoryManager,
	input: PrepareInput,
	options: { deadlineAt?: number; signal?: AbortSignal; publish?: boolean } = {},
): Promise<PrepareResult> {
	const timeoutOpt = () => {
		const timeoutMs = remainingTimeoutMs(options.deadlineAt, options.signal);
		return timeoutMs !== undefined ? { timeoutMs } : {};
	};
	const attachments = input.attachmentIds ?? [];
	const artifacts = input.artifactIds ?? [];
	if (attachments.length === 0 && artifacts.length === 0) {
		throw new OperationError("invalid_input", "Provide at least one attachmentId or artifactId.");
	}
	if (attachments.length + artifacts.length > MAX_IMAGES_PER_PREPARE) {
		throw new OperationError("invalid_input", `At most ${MAX_IMAGES_PER_PREPARE} images can be prepared together.`);
	}

	const run = memory.getOrCreateRun(input.runId);
	if (run.prepareCount >= MAX_PREPARES_PER_RUN) {
		throw new OperationError(
			"prepare_limit",
			`Run "${run.runId}" already used all ${MAX_PREPARES_PER_RUN} prepare attempts.`,
		);
	}

	// Reserve atomically before the first await so concurrent prepare calls cannot bypass the cap.
	const reservedAttempt = run.prepareCount + 1;
	run.prepareCount = reservedAttempt;
	memory.touchRun(run);

	const items: PreparedFrame[] = [];
	const stagedSourceAttachments: { attachmentId: string; sha256: string; dhash: string; lowEntropy: boolean }[] = [];
	const sources: { kind: "attachment" | "artifact"; id: string }[] = [
		...attachments.map((id) => ({ kind: "attachment" as const, id })),
		...artifacts.map((id) => ({ kind: "artifact" as const, id })),
	];

	let ffmpegStarted = false;
	try {
		for (const source of sources) {
			const existingFrame =
				source.kind === "artifact"
					? run.preparedFrames.find((f) => f.artifactId === source.id || f.originalArtifactId === source.id)
					: undefined;
			const origRef = source.kind === "attachment" ? { attachmentId: source.id } : { artifactId: source.id };
			const originalHash = await ctx.media.dhash({ ...origRef, ...timeoutOpt() });
			ffmpegStarted = true;
			const transformed = await ctx.media.transformImage({
				runId: run.runId,
				...origRef,
				...(input.mirrored !== undefined ? { mirrored: input.mirrored } : {}),
				...(input.screenQuad ? { screenQuad: input.screenQuad } : {}),
				...(input.cropBox ? { cropBox: input.cropBox } : {}),
				...(input.aspectHint ? { aspectHint: input.aspectHint } : {}),
				...(input.denoise !== undefined ? { denoise: input.denoise } : {}),
				...timeoutOpt(),
			});
			const processedHash = await ctx.media.dhash({ artifactId: transformed.artifactId, ...timeoutOpt() });

			let sourceAttachmentId: string | undefined;
			let originalArtifactId: string;
			if (source.kind === "attachment") {
				sourceAttachmentId = source.id;
				if (transformed.applied.some((a) => a !== "fallback_raw")) {
					const uprightOriginal = await ctx.media.transformImage({
						runId: run.runId,
						attachmentId: source.id,
						aspectHint: "unknown",
						...timeoutOpt(),
					});
					originalArtifactId = uprightOriginal.artifactId;
				} else {
					originalArtifactId = transformed.artifactId;
				}
			} else {
				sourceAttachmentId = existingFrame?.sourceAttachmentId;
				originalArtifactId = existingFrame?.originalArtifactId ?? transformed.artifactId;
			}

			items.push({
				sourceId: source.id,
				sourceKind: source.kind,
				...(sourceAttachmentId ? { sourceAttachmentId } : {}),
				originalArtifactId,
				artifactId: transformed.artifactId,
				path: transformed.path,
				reviewPath: transformed.reviewPath,
				width: transformed.width,
				height: transformed.height,
				applied: transformed.applied,
				...(transformed.warning ? { warning: transformed.warning } : {}),
				originalSha256: originalHash.sha256,
				originalDhash: originalHash.dhash,
				originalLowEntropy: originalHash.lowEntropy,
				processedSha256: processedHash.sha256,
				processedDhash: processedHash.dhash,
				processedLowEntropy: processedHash.lowEntropy,
				aspectHint: input.aspectHint ?? "unknown",
				mirrored: input.mirrored === true,
				denoise: input.denoise === true,
				...(input.screenQuad ? { screenQuad: input.screenQuad } : {}),
				...(input.cropBox ? { cropBox: input.cropBox } : {}),
			});

			if (source.kind === "attachment") {
				if (!stagedSourceAttachments.some((a) => a.attachmentId === source.id)) {
					stagedSourceAttachments.push({
						attachmentId: source.id,
						sha256: originalHash.sha256,
						dhash: originalHash.dhash,
						lowEntropy: originalHash.lowEntropy,
					});
				}
			}
		}

		let stagedThumbBytes: Uint8Array | undefined;
		if (items[0]) {
			try {
				const thumb = await ctx.media.makeThumb({ artifactId: items[0].artifactId, ...timeoutOpt() });
				options.signal?.throwIfAborted();
				ctx.signal.throwIfAborted();
				stagedThumbBytes = thumb.bytes;
			} catch (err) {
				if (options.signal?.aborted) throw options.signal.reason;
				if (ctx.signal.aborted) throw ctx.signal.reason;
				if (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) {
					throw err;
				}
				stagedThumbBytes = undefined;
			}
		}

		options.signal?.throwIfAborted();
		ctx.signal.throwIfAborted();

		if (options.publish !== false) {
			for (const att of stagedSourceAttachments) {
				if (!run.sourceAttachments.some((a) => a.attachmentId === att.attachmentId)) {
					run.sourceAttachments.push(att);
				}
			}
			run.preparedFrames = items;
			run.thumbBytes = stagedThumbBytes;
			run.lastSearchedFrames = undefined;
			run.lastSearchedThumbBytes = undefined;
			run.enginesRun = [];
			run.previewArtifactIds = [];
			run.evidenceFrameKey = undefined;
			run.identifyCompleted = undefined;
			run.stateRevision++;
			memory.touchRun(run);
		}

		return {
			runId: run.runId,
			prepareCount: reservedAttempt,
			remainingPrepares: Math.max(0, MAX_PREPARES_PER_RUN - run.prepareCount),
			frames: items.map((item) => item.reviewPath).slice(0, 4),
			items,
			stagedSourceAttachments,
			...(stagedThumbBytes ? { stagedThumbBytes } : {}),
		};
	} catch (err) {
		if (!ffmpegStarted) {
			run.prepareCount = Math.max(0, run.prepareCount - 1);
			memory.touchRun(run);
		}
		throw err;
	}
}
