import { useCallback, useEffect, useRef, useState } from "react";
import { endpoints } from "./api";
import { type OpenMicrophone, openMicrophone } from "./microphone";

/*
 * Hold-to-talk (docs/voice.md §5): the microphone is asked for on the first press, open only while the button is
 * held, at most 60 seconds, and released when recording ends. The page makes a 16 kHz mono WAV itself.
 */

export const MAX_SECONDS = 60;
/** Shorter than this is a slip, and dropped. */
const MIN_SECONDS = 1;
const RATE = 16_000;

/** Whether this page can record at all: the microphone needs HTTPS (or localhost). */
export const canRecord = () => typeof window !== "undefined" && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia && typeof AudioWorkletNode !== "undefined";

/** Mono samples at the context's rate, as 16 kHz 16-bit PCM in a WAV file. */
function toWav(chunks: Float32Array[], rate: number): Uint8Array {
	const total = chunks.reduce((n, c) => n + c.length, 0);
	const all = new Float32Array(total);
	let at = 0;
	for (const c of chunks) {
		all.set(c, at);
		at += c.length;
	}
	// Each output sample is the mean of the input samples it covers: enough for speech.
	const step = rate / RATE;
	const n = Math.floor(total / step);
	const out = new Uint8Array(44 + n * 2);
	const v = new DataView(out.buffer);
	const put = (o: number, s: string) => [...s].forEach((ch, i) => (out[o + i] = ch.charCodeAt(0)));
	put(0, "RIFF");
	v.setUint32(4, 36 + n * 2, true);
	put(8, "WAVEfmt ");
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, RATE, true);
	v.setUint32(28, RATE * 2, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	put(36, "data");
	v.setUint32(40, n * 2, true);
	for (let i = 0; i < n; i++) {
		const from = Math.floor(i * step);
		const to = Math.max(from + 1, Math.floor((i + 1) * step));
		let sum = 0;
		for (let j = from; j < to; j++) sum += all[j] ?? 0;
		const x = Math.max(-1, Math.min(1, sum / (to - from)));
		v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
	}
	return out;
}

export type VoiceState = "idle" | "asking" | "recording" | "hearing";
/**
 * Why nothing was recorded or heard: `denied` the microphone; `primed` the press only answered the permission question;
 * `short` a tap, not a hold; `failed` the words could not be heard (`code` from the server).
 */
export type VoiceProblem = { kind: "denied" | "primed" | "short" | "failed"; message?: string; code?: string };

/**
 * One hold of the microphone button. `threadId`: the conversation the words are for (the server refuses while it has a
 * question waiting). `onText` gets the words heard; nothing is sent anywhere else.
 */
export function useHoldToTalk({ threadId, onText, onProblem }: { threadId?: string | null; onText: (text: string) => void; onProblem: (p: VoiceProblem) => void }) {
	const [state, setState] = useState<VoiceState>("idle");
	const [seconds, setSeconds] = useState(0);
	const [level, setLevel] = useState(0);
	const live = useRef<{ stream: MediaStream; context: AudioContext; chunks: Float32Array[]; started: number; timer: number } | undefined>(undefined);
	/**
	 * The press whose microphone is still opening. `held`: the finger is still down; false once it lifted or slid off.
	 * `gone`: the screen was left, and nothing is said about it. One press at a time: another waits until this one settled.
	 */
	const press = useRef<{ held: boolean; gone: boolean } | undefined>(undefined);
	const latest = useRef({ threadId, onText, onProblem });
	latest.current = { threadId, onText, onProblem };

	const close = useCallback(() => {
		const l = live.current;
		live.current = undefined;
		if (!l) return undefined;
		window.clearInterval(l.timer);
		for (const track of l.stream.getTracks()) track.stop(); // the browser's recording mark goes away
		void l.context.close();
		setLevel(0);
		return l;
	}, []);

	const finish = useCallback(
		async (keep: boolean) => {
			if (press.current) press.current.held = false;
			const l = close();
			if (!l) return;
			const length = (performance.now() - l.started) / 1000;
			if (!keep || length < MIN_SECONDS) {
				setState("idle");
				if (keep) latest.current.onProblem({ kind: "short" });
				return;
			}
			setState("hearing");
			try {
				const { text } = await endpoints.voiceListen(toWav(l.chunks, l.context.sampleRate), latest.current.threadId ?? undefined);
				if (text) latest.current.onText(text);
				else latest.current.onProblem({ kind: "failed", code: "nothing_heard" });
			} catch (e) {
				latest.current.onProblem({ kind: "failed", message: e instanceof Error ? e.message : String(e), code: (e as { code?: string }).code });
			} finally {
				setState("idle");
			}
		},
		[close],
	);

	const start = useCallback(async () => {
		if (live.current || press.current || !canRecord()) return;
		const p = { held: true, gone: false };
		press.current = p;
		setState("asking");
		// Whether the system will ask first: a press that ends during the question recorded nothing, and is told so.
		const asks = await navigator.permissions
			?.query({ name: "microphone" as PermissionName })
			.then((q) => q.state === "prompt")
			.catch(() => false);
		let opened: OpenMicrophone | undefined;
		try {
			// A press that ended meanwhile (let go, slid off, the screen left) gets no open microphone: it is closed at once.
			opened = await openMicrophone(() => p.held);
		} catch (e) {
			press.current = undefined;
			if (p.gone) return;
			setState("idle");
			latest.current.onProblem({ kind: (e as DOMException)?.name === "NotAllowedError" ? "denied" : "failed", message: e instanceof Error ? e.message : String(e) });
			return;
		}
		press.current = undefined;
		if (!opened) {
			if (p.gone) return;
			// The press ended before the microphone opened: after a question, it only answered it; else it was a slip.
			setState("idle");
			latest.current.onProblem({ kind: asks === false ? "short" : "primed" });
			return;
		}
		const { stream, context } = opened;
		const node = new AudioWorkletNode(context, "reelix-recorder");
		const chunks: Float32Array[] = [];
		node.port.onmessage = (m: MessageEvent<Float32Array>) => {
			chunks.push(m.data);
			let sum = 0;
			for (const x of m.data) sum += x * x;
			setLevel(Math.min(1, Math.sqrt(sum / m.data.length) * 4));
		};
		context.createMediaStreamSource(stream).connect(node);
		const started = performance.now();
		const timer = window.setInterval(() => {
			const s = (performance.now() - started) / 1000;
			setSeconds(s);
			if (s >= MAX_SECONDS) void finish(true); // at the limit, recording ends and is heard
		}, 200);
		live.current = { stream, context, chunks, started, timer };
		setSeconds(0);
		setState("recording");
	}, [finish]);

	// Leaving the screen closes the microphone, and one still opening is closed the moment it opens.
	useEffect(
		() => () => {
			if (press.current) Object.assign(press.current, { held: false, gone: true });
			close();
		},
		[close],
	);

	return {
		state,
		seconds,
		level,
		/** Pointer down on the button. */
		start: () => void start(),
		/** Let go on the button: what was said is heard. */
		release: () => void finish(true),
		/** Slid off, or the system took the touch: nothing is heard. */
		cancel: () => void finish(false),
	};
}
