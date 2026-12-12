import { Mic as MicIcon } from "lucide-react";
import type { KeyboardEvent, PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { useStatus } from "../../app/Sidebar";
import { isIos } from "../../lib/push";
import { cn } from "../../lib/utils";
import { MAX_SECONDS, type VoiceProblem, canRecord, useHoldToTalk } from "../../lib/voice";
import { Spinner } from "../common/States";
import { toast } from "../hooks/use-toast";
import { Button } from "../ui/button";

/** Said once a page: an installed iPhone app may ask for the microphone again after each launch (docs/voice.md §5). */
let primedSaid = false;

/** What the server answered when it could not hear, by its code. */
const VOICE_ERRORS: Record<string, "voice.answerFirst" | "voice.noService" | "voice.nothingHeard" | "voice.tooLong" | "voice.busy" | "voice.badAudio" | "voice.needsAuth" | "voice.rateLimited"> = {
	question_waiting: "voice.answerFirst",
	no_speech: "voice.noService",
	nothing_heard: "voice.nothingHeard",
	too_long: "voice.tooLong",
	busy: "voice.busy",
	bad_audio: "voice.badAudio",
	needs_auth: "voice.needsAuth",
	rate_limited: "voice.rateLimited",
};

/** Where to allow the microphone on this system, in words. */
function permissionHelp(): "ios" | "android" | "safari" | "other" {
	const ua = navigator.userAgent;
	if (isIos()) return "ios";
	if (/Android/.test(ua)) return "android";
	if (/Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) return "safari";
	return "other";
}

/**
 * The microphone for a text field (docs/voice.md §5, §6.1): present only with a speech service and HTTPS. The words
 * heard go to `onText`; nothing is sent.
 */
export function useMic(threadId: string | null | undefined, onText: (text: string) => void) {
	const { t } = useTranslation("chat");
	const { data: status } = useStatus();
	const onProblem = (p: VoiceProblem) => {
		if (p.kind === "primed") {
			if (primedSaid) return;
			primedSaid = true;
			toast({ title: t("voice.primed") });
		} else if (p.kind === "short") toast({ title: t("voice.short") });
		else if (p.kind === "denied") toast({ title: t("voice.denied"), description: t(`voice.allow.${permissionHelp()}`), variant: "destructive" });
		else {
			// Said by code, in the app's language; only the speech service's own words (already the owner's language) and the browser's are shown as they came.
			const known = p.code ? VOICE_ERRORS[p.code] : undefined;
			toast({ title: known ? t(known, { seconds: MAX_SECONDS }) : t("voice.failed"), description: known || (p.code && p.code !== "unavailable") ? undefined : p.message, variant: "destructive" });
		}
	};
	const hold = useHoldToTalk({ threadId, onText, onProblem });
	return { ...hold, available: !!status?.voice && canRecord(), active: hold.state !== "idle" };
}

export type MicControl = ReturnType<typeof useMic>;

/** The button: hold to talk, let go to hear, slide off to cancel. `blocked`: why it cannot be used now. */
export function MicButton({ mic, blocked, className }: { mic: MicControl; blocked?: string; className?: string }) {
	const { t } = useTranslation("chat");
	const label = blocked ?? t("voice.hold");
	const holding = mic.state === "asking" || mic.state === "recording";
	return (
		<Button
			type="button"
			size="icon"
			variant={holding ? "destructive" : "default"}
			className={cn("shrink-0 touch-none select-none [-webkit-touch-callout:none]", className)}
			title={label}
			aria-label={label}
			aria-pressed={holding}
			disabled={!!blocked || mic.state === "hearing"}
			onPointerDown={(e: PointerEvent<HTMLButtonElement>) => {
				if (e.button !== 0) return;
				e.preventDefault();
				// A touch is held by the button it started on; let go of it, so sliding off is seen.
				if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
				mic.start();
			}}
			onPointerUp={() => mic.active && mic.release()}
			onPointerLeave={() => holding && mic.cancel()}
			onPointerCancel={() => holding && mic.cancel()}
			onContextMenu={(e) => e.preventDefault()}
			onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
				if ((e.key === " " || e.key === "Enter") && !e.repeat) {
					e.preventDefault();
					mic.start();
				}
			}}
			onKeyUp={(e: KeyboardEvent<HTMLButtonElement>) => {
				if (e.key === " " || e.key === "Enter") mic.release();
			}}
		>
			{mic.state === "hearing" ? <Spinner /> : <MicIcon />}
		</Button>
	);
}

/** In place of the text field while the button is held: a level meter and the time, the last ten seconds counted down. */
export function RecordingBar({ mic }: { mic: MicControl }) {
	const { t } = useTranslation("chat");
	const left = Math.max(0, Math.ceil(MAX_SECONDS - mic.seconds));
	const ending = left <= 10;
	const bars = 12;
	return (
		<div className="flex min-h-9 flex-1 items-center gap-3 px-1" role="status" aria-live="polite">
			<span className="flex h-6 items-center gap-0.5" aria-hidden>
				{Array.from({ length: bars }, (_, i) => (
					<span key={i} className={cn("w-1 rounded-full transition-[height] duration-100", i / bars < mic.level ? "bg-primary" : "bg-muted-foreground/30")} style={{ height: `${30 + 70 * Math.min(1, mic.level * (1 + ((i * 7) % 5) / 5))}%` }} />
				))}
			</span>
			<span className={cn("font-mono text-sm tabular-nums", ending ? "text-warning" : "text-muted-foreground")}>
				{mic.state === "hearing" ? t("voice.hearing") : ending ? t("voice.left", { seconds: left }) : `0:${String(Math.floor(mic.seconds)).padStart(2, "0")}`}
			</span>
			{mic.state !== "hearing" && <span className="ml-auto truncate text-xs text-muted-foreground">{t("voice.slideOff")}</span>}
		</div>
	);
}
