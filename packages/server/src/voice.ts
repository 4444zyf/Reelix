import { spawn } from "node:child_process";
import { LISTEN_MAX_BYTES, LISTEN_MAX_SECONDS, ReelixError, findBinary } from "@reelix/core";

/** How long ffmpeg may take over one voice message. */
const CONVERT_TIMEOUT_MS = 30_000;

/**
 * A chat app's voice message as 16 kHz mono WAV (docs/voice.md §7), through pipes: nothing is written to a file. At
 * most the first 60 seconds are converted, and ffmpeg is stopped once its output passes the size of 60 seconds or it
 * takes longer than 30 seconds.
 */
export function toWav(audio: Uint8Array): Promise<Uint8Array> {
	const ffmpeg = findBinary("ffmpeg");
	if (!ffmpeg) return Promise.reject(new ReelixError("missing_tool", "ffmpeg is not installed, so voice messages cannot be read."));
	return new Promise((resolve, reject) => {
		const p = spawn(ffmpeg, ["-v", "error", "-i", "pipe:0", "-t", String(LISTEN_MAX_SECONDS), "-map_metadata", "-1", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
		const out: Buffer[] = [];
		let size = 0;
		let error = "";
		let failed: ReelixError | undefined;
		const stop = (e: ReelixError) => {
			failed ??= e;
			p.kill("SIGKILL");
		};
		const timer = setTimeout(() => stop(new ReelixError("too_slow", `ffmpeg took longer than ${CONVERT_TIMEOUT_MS / 1000} seconds`)), CONVERT_TIMEOUT_MS);
		p.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > LISTEN_MAX_BYTES) stop(new ReelixError("too_long", `more than ${LISTEN_MAX_BYTES} bytes of audio`));
			else out.push(chunk);
		});
		p.stderr.on("data", (chunk: Buffer) => (error = (error + chunk.toString()).slice(-500)));
		p.stdin.on("error", () => undefined); // ffmpeg may stop reading early; its exit says why
		p.on("error", (e) => stop(new ReelixError("missing_tool", e.message)));
		p.on("close", (code) => {
			clearTimeout(timer);
			if (failed) reject(failed);
			else if (code !== 0) reject(new ReelixError("bad_audio", error.trim() || `ffmpeg ended with ${code}`));
			else resolve(new Uint8Array(Buffer.concat(out)));
		});
		p.stdin.end(audio);
	});
}
