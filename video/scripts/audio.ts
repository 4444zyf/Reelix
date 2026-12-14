/**
 * Makes the film's sound, video/public/audio.wav, from nothing but arithmetic: a warm low bed, soft chords under
 * each scene, and small tactile sounds exactly where the picture moves (the times come from src/timeline.ts).
 * No samples and no music library, so there is nothing to license. Run: npm run assets
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FILM } from "../src/copy.ts";
import { AGENT, AROUND, DURATION, FINALE, HOOK, LOOP, SCENES } from "../src/timeline.ts";

const RATE = 48000;
const TAU = Math.PI * 2;
const length = DURATION * RATE;
/** What is heard directly, and what is sent to the reverb; left and right. */
const dry = [new Float32Array(length), new Float32Array(length)] as const;
const send = [new Float32Array(length), new Float32Array(length)] as const;

let seed = 20261214;
const noise = () => {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return seed / 0x80000000 - 1;
};

/** One sound: `sample(t)` for `seconds` from `at`, placed left (-1) to right (1), with a share sent to the reverb. */
function voice(at: number, seconds: number, gain: number, pan: number, reverb: number, sample: (t: number) => number): void {
	const start = Math.round(at * RATE);
	const left = gain * Math.cos(((pan + 1) * Math.PI) / 4);
	const right = gain * Math.sin(((pan + 1) * Math.PI) / 4);
	for (let i = 0; i < Math.round(seconds * RATE); i++) {
		const k = start + i;
		if (k < 0 || k >= length) continue;
		const v = sample(i / RATE);
		dry[0][k]! += v * left;
		dry[1][k]! += v * right;
		send[0][k]! += v * left * reverb;
		send[1][k]! += v * right * reverb;
	}
}

/** A small bell: a step finishing. */
const ping = (at: number, freq: number, gain: number, pan = 0) =>
	voice(at, 1.8, gain, pan, 0.55, (t) => Math.min(1, t / 0.004) * Math.exp(-t * 5.2) * (Math.sin(TAU * freq * t) + 0.26 * Math.sin(TAU * freq * 2 * t) * Math.exp(-t * 9) + 0.1 * Math.sin(TAU * freq * 3.01 * t) * Math.exp(-t * 15)));

/** A tactile click: a key, a card landing. */
const tick = (at: number, gain: number, pan = 0) => {
	let low = 0;
	voice(at, 0.06, gain, pan, 0.12, (t) => {
		const n = noise();
		low += 0.3 * (n - low);
		return (n - low) * Math.exp(-t * 420) * 0.8 + Math.sin(TAU * 205 * t) * Math.exp(-t * 150) * 0.7;
	});
};

/** A soft low knock: something settling into place. */
const thud = (at: number, gain: number) => {
	let phase = 0;
	voice(at, 1, gain, 0, 0.12, (t) => {
		phase += (TAU * (46 + 40 * Math.exp(-t * 20))) / RATE;
		return Math.sin(phase) * Math.min(1, t / 0.006) * Math.exp(-t * 5.5);
	});
};

/** Air moving: filtered noise that opens (`rising`) or closes. */
const whoosh = (from: number, to: number, gain: number, rising: boolean, pan = 0) => {
	let a = 0;
	let b = 0;
	const d = to - from;
	voice(from, d, gain, pan, 0.3, (t) => {
		const p = t / d;
		const open = rising ? p : 1 - p;
		const cut = 0.01 + 0.16 * open * open;
		a += cut * (noise() - a);
		b += cut * (a - b);
		return b * Math.sin(Math.PI * p) ** 2 * 4;
	});
};

/** A held chord of soft sines, each note doubled a little out of tune so it breathes. */
const pad = (from: number, to: number, freqs: number[], gain: number, attack = 1.2, release = 1.6) => {
	const d = to - from;
	freqs.forEach((f, i) =>
		voice(from, d, gain / Math.sqrt(freqs.length), (i % 2 ? 1 : -1) * 0.4, 0.5, (t) => {
			const env = Math.min(1, t / attack) ** 2 * Math.min(1, Math.max(0, d - t) / release) ** 1.5;
			return (env * (1 + 0.08 * Math.sin(TAU * (0.11 + i * 0.03) * t + i)) * (Math.sin(TAU * f * t) + 0.7 * Math.sin(TAU * f * 1.003 * t + 1) + 0.16 * Math.sin(TAU * f * 2 * t + i))) / 1.86;
		}),
	);
};

const NOTE = { A1: 55, D2: 73.42, E2: 82.41, Fs2: 92.5, A2: 110, B2: 123.47, Cs3: 138.59, D3: 146.83, E3: 164.81, Fs3: 185, Gs3: 207.65, A3: 220, B3: 246.94, Cs4: 277.18, E4: 329.63, Fs4: 369.99, A4: 440, B4: 493.88, Cs5: 554.37, E5: 659.25, A5: 880, E6: 1318.51 };

// The bed: one low note under the whole film.
pad(0, DURATION, [NOTE.A1, NOTE.A2], 0.085, 3, 3);

// Scene 1: the tags arrive, fall into the frame, and the headline opens a chord.
HOOK.tags.forEach((at, i) => tick(at + 0.05, 0.035, i % 2 ? 0.5 : -0.5));
whoosh(HOOK.collapse[0], HOOK.collapse[1] + 0.2, 0.2, false);
thud(HOOK.brackets[0] + 0.5, 0.26);
pad(HOOK.lines[0] - 0.1, SCENES.hook.seconds + 0.8, [NOTE.A2, NOTE.E3, NOTE.A3, NOTE.Cs4], 0.15, 0.9, 1.8);
ping(HOOK.lockup + 0.1, NOTE.E5, 0.05);

// Scene 2: keys, a send, and five steps that climb.
const loop = SCENES.loop.from;
whoosh(loop, loop + 0.9, 0.09, true);
pad(loop + 0.3, loop + LOOP.caption + 0.4, [NOTE.Fs2, NOTE.Cs3, NOTE.A3], 0.085, 2, 2);
for (let i = 0; i < FILM.prompt.length; i += 2) {
	if (FILM.prompt[i] === " ") continue;
	tick(loop + LOOP.type[0] + ((LOOP.type[1] - LOOP.type[0]) * i) / FILM.prompt.length, 0.016 + 0.008 * Math.abs(noise()), noise() * 0.3);
}
ping(loop + LOOP.send, NOTE.E4, 0.06);
ping(loop + LOOP.send + 0.07, NOTE.A4, 0.06);
[NOTE.A4, NOTE.B4, NOTE.Cs5, NOTE.E5, NOTE.A5].forEach((freq, i) => {
	const at = loop + LOOP.steps[i]!;
	tick(at, 0.05);
	ping(at + 0.01, freq, 0.11, -0.4 + i * 0.2);
});
ping(loop + LOOP.steps[4] + 0.02, NOTE.E6, 0.03, 0.4);
pad(loop + LOOP.caption - 0.2, SCENES.loop.from + SCENES.loop.seconds + 0.6, [NOTE.D2, NOTE.D3, NOTE.A3, NOTE.Fs4], 0.15, 0.8, 1.6);

// Scene 3: each beat slides in on its own chord; the lifted detail gets a small bell.
const agent = SCENES.agent.from;
[
	[NOTE.A2, NOTE.E3, NOTE.Cs4],
	[NOTE.Fs2, NOTE.Cs3, NOTE.A3, NOTE.E4],
	[NOTE.D2, NOTE.D3, NOTE.A3, NOTE.Fs4],
].forEach((chord, i) => {
	const at = agent + i * AGENT.beat;
	whoosh(at - 0.1, at + 0.75, 0.1, true, i % 2 ? -0.5 : 0.5);
	thud(at + 0.3, 0.16);
	pad(at, at + AGENT.beat + 0.9, chord, 0.13, 0.7, 1.5);
	if (i === 0) whoosh(at + AGENT.second - 0.1, at + AGENT.second + 0.6, 0.06, true, 0.5);
	else {
		tick(at + AGENT.focus + 0.05, 0.04);
		ping(at + AGENT.focus + 0.45, NOTE.E5, 0.05, i % 2 ? 0.4 : -0.4);
	}
});

// Scene 4: cards landing, two pages.
const around = SCENES.around.from;
AROUND.pages.forEach((page, p) => {
	whoosh(around + page - 0.15, around + page + 0.7, 0.08, true);
	for (let i = 0; i < (p ? 5 : 3); i++) tick(around + page + 0.3 + i * AROUND.stagger, 0.04, -0.6 + i * 0.3);
	pad(around + page, around + page + 6.6, p ? [NOTE.D2, NOTE.A2, NOTE.Fs3, NOTE.E4] : [NOTE.E2, NOTE.B2, NOTE.Gs3, NOTE.E4], 0.13, 0.9, 1.6);
});
whoosh(around + AROUND.pageOut - 0.1, around + AROUND.pageOut + 0.6, 0.06, false);

// Scene 5: everything draws back, and the name arrives on the home chord, held until the end.
const finale = SCENES.finale.from;
whoosh(around + AROUND.out - 0.1, finale + 0.7, 0.16, false);
thud(finale + FINALE.icon + 0.25, 0.24);
pad(finale + 0.2, DURATION, [NOTE.A1, NOTE.A2], 0.1, 1.6, 3.2);
pad(finale + FINALE.name - 0.2, DURATION, [NOTE.A2, NOTE.E3, NOTE.A3, NOTE.Cs4, NOTE.E4, NOTE.B4], 0.18, 1.3, 3.4);
ping(finale + FINALE.brackets[1] - 0.1, NOTE.A5, 0.04, -0.3);
ping(finale + FINALE.brackets[1] - 0.04, NOTE.E6, 0.022, 0.3);
tick(finale + FINALE.bar + 0.1, 0.03);

/** A small room: four damped echoes, then two diffusers (a Schroeder reverb), per channel. */
function reverb(input: Float32Array, spread: number): Float32Array {
	const out = new Float32Array(input.length);
	for (const ms of [29.7, 37.1, 41.1, 43.7]) {
		const delay = Math.round((ms / 1000) * RATE) + spread;
		const line = new Float32Array(delay);
		let damp = 0;
		for (let i = 0; i < input.length; i++) {
			const echo = line[i % delay]!;
			damp += 0.4 * (echo - damp);
			line[i % delay] = input[i]! + damp * 0.82;
			out[i]! += echo * 0.25;
		}
	}
	for (const ms of [5, 1.7]) {
		const delay = Math.round((ms / 1000) * RATE) + spread;
		const line = new Float32Array(delay);
		for (let i = 0; i < out.length; i++) {
			const held = line[i % delay]!;
			const x = out[i]! + held * 0.7;
			line[i % delay] = x;
			out[i] = held - x * 0.7;
		}
	}
	return out;
}

const mixed = [0, 1].map((c) => {
	const room = reverb(send[c as 0 | 1], c * 23);
	return dry[c as 0 | 1].map((v, i) => v + room[i]! * 0.55);
});
const peak = Math.max(...mixed.map((ch) => ch.reduce((m, v) => Math.max(m, Math.abs(v)), 0)));
/** Peaks land at -3 dBFS; the last half second fades to silence. */
const level = 10 ** (-3 / 20) / peak;
const fade = (i: number) => Math.min(1, i / (0.03 * RATE), (length - 1 - i) / (0.5 * RATE));

const data = Buffer.alloc(length * 4);
for (let i = 0; i < length; i++) for (const c of [0, 1]) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, mixed[c]![i]! * level * fade(i))) * 32767), i * 4 + c * 2);
const header = Buffer.alloc(44);
header.write("RIFF", 0, "latin1");
header.writeUInt32LE(36 + data.length, 4);
header.write("WAVEfmt ", 8, "latin1");
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20);
header.writeUInt16LE(2, 22);
header.writeUInt32LE(RATE, 24);
header.writeUInt32LE(RATE * 4, 28);
header.writeUInt16LE(4, 32);
header.writeUInt16LE(16, 34);
header.write("data", 36, "latin1");
header.writeUInt32LE(data.length, 40);
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "audio.wav"), Buffer.concat([header, data]));

/** How loud each scene came out, so a change to the sound can be checked without ears. */
const db = (v: number) => (20 * Math.log10(Math.max(v, 1e-9))).toFixed(1);
const loudness = Object.entries(SCENES).map(([name, s]) => {
	let sum = 0;
	for (let i = s.from * RATE; i < (s.from + s.seconds) * RATE; i++) sum += (mixed[0]![i]! * level) ** 2 + (mixed[1]![i]! * level) ** 2;
	return `${name} ${db(Math.sqrt(sum / (2 * s.seconds * RATE)))}`;
});
console.log(`video/public/audio.wav: ${DURATION} s, peak -3.0 dBFS; RMS by scene (dBFS): ${loudness.join(", ")}`);
