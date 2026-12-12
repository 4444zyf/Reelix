import { isOutcome, wavInfo } from "@reelix/plugin";
import { Type } from "typebox";
import type { Reelix } from "./app.ts";
import { tr } from "./i18n.ts";
import { defineOperation } from "./registry.ts";
import { outcomeText } from "./seams.ts";
import { ReelixError } from "./util.ts";

/**
 * Listening (docs/voice.md): the speech seam, a seam of the kind "one of several". The owner picks the active provider
 * (`speech` in the settings, empty until then: no voice); Reelix never switches by itself.
 */
export const SPEECH = "reelix:speech@1";

/** The longest recording Reelix hands to a speech service, in seconds (docs/voice.md §5). */
export const LISTEN_MAX_SECONDS = 60;
/** Room for 60 seconds of 16 kHz mono 16-bit WAV and its header. */
export const LISTEN_MAX_BYTES = 2_500_000;

/** The active speech provider, or undefined while none is chosen or running. */
export const activeSpeech = (app: Reelix) => (app.config.speech && app.plugins ? app.seams.provider(SPEECH, app.config.speech) : undefined);

/**
 * The words in a recording: 16 kHz mono 16-bit WAV, at most 60 seconds. The audio is held only for the call and
 * written nowhere (docs/voice.md §6.1). Throws a ReelixError in the owner's language when it cannot.
 */
export async function listen(app: Reelix, audio: Uint8Array, signal?: AbortSignal): Promise<string> {
	const info = wavInfo(audio);
	if (!info || info.sampleRate !== 16_000 || info.channels !== 1 || info.bits !== 16) throw new ReelixError("bad_audio", "The audio must be 16 kHz mono 16-bit WAV.");
	if (audio.length > LISTEN_MAX_BYTES || info.seconds > LISTEN_MAX_SECONDS + 0.5) throw new ReelixError("too_long", tr(app, "voice.tooLong", { seconds: LISTEN_MAX_SECONDS }));
	const p = activeSpeech(app);
	if (!p) throw new ReelixError("no_speech", tr(app, "voice.noService"));
	const r = await p.call("listen", [audio, { language: app.config.language }], { signal });
	if (isOutcome(r)) throw new ReelixError(r.outcome, outcomeText(p.label, r));
	return r.text.trim();
}

type SpeechChoice = { active: string; running: boolean; providers: { id: string; label: string; plugin: string }[] };

defineOperation({
	name: "voice.providers",
	summary: "The speech services this Reelix can listen with and the active one, which only the owner chooses (config speech; empty: no voice)",
	effect: "read",
	input: Type.Object({}),
	async run(ctx): Promise<SpeechChoice> {
		const providers = ctx.app.seams.providers(SPEECH).map((p) => ({ id: p.id, label: p.label, plugin: p.plugin }));
		return { active: ctx.app.config.speech, running: providers.some((p) => p.id === ctx.app.config.speech), providers };
	},
	toText: (o: SpeechChoice) => `Active: ${o.active || "none (no voice)"}${o.active && !o.running ? " (not running)" : ""}\n${o.providers.map((p) => `${p.id} | ${p.label} | plugin ${p.plugin}`).join("\n") || "No speech service is running."}`,
});
