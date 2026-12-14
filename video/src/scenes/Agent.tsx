import { AbsoluteFill } from "remotion";
import { AGENT as COPY } from "../copy.ts";
import { lerp, tween, useSeconds } from "../motion.ts";
import { Brackets, type Crop, Eyebrow, Reveal, Shot } from "../parts.tsx";
import { C, F } from "../theme.ts";
import { AGENT as T, SCENES } from "../timeline.ts";

const FRAME = { w: 1108, h: 692, y: 178 };
/** The screen without its navigation, and the same a little closer: the camera moves from one to the other. */
const WIDE: Crop = { x: 256, y: 0, w: 1184 };
const NEAR: Crop = { x: 268, y: 8, w: 1160 };
const mix = (a: Crop, b: Crop, p: number): Crop => ({ x: lerp(a.x, b.x, p), y: lerp(a.y, b.y, p), w: lerp(a.w, b.w, p) });

/** A detail lifted out of the screen: its place in the screenshot (1440 × 900 points) and where it lands in the frame. */
type Focus = { from: { x: number; y: number; w: number; h: number }; to: { x: number; y: number; w: number } };

type Beat = {
	/** Which side the screen sits on; the words take the other. */
	side: "left" | "right";
	shots: { name: string; from: Crop; to: Crop }[];
	focus?: Focus;
};

const BEATS: Beat[] = [
	{
		side: "right",
		shots: [
			{ name: "library", from: WIDE, to: NEAR },
			{ name: "title", from: WIDE, to: NEAR },
		],
	},
	{
		side: "left",
		shots: [{ name: "following", from: WIDE, to: NEAR }],
		focus: { from: { x: 364, y: 450, w: 566, h: 138 }, to: { x: 912, y: 742, w: 760 } },
	},
	{
		side: "right",
		shots: [{ name: "inbox", from: WIDE, to: NEAR }],
		focus: { from: { x: 734, y: 236, w: 590, h: 196 }, to: { x: 250, y: 706, w: 740 } },
	},
];

const BeatView = ({ beat, index, t }: { beat: Beat; index: number; t: number }) => {
	const copy = COPY.beats[index]!;
	const right = beat.side === "right";
	const dir = right ? 1 : -1;
	const enter = tween(t, 0.05, 0.95);
	const leave = tween(t, T.out, T.beat, 0, 1, (n) => n * n);
	const camera = tween(t, 0.2, T.beat, 0, 1, (n) => 1 - (1 - n) ** 2);
	const frameX = right ? 1920 - 96 - FRAME.w : 96;
	const textX = right ? 96 : 1296;
	const stacked = beat.shots.length > 1 ? tween(t, T.second, T.second + 0.8) : 0;
	const crop = mix(beat.shots[0]!.from, beat.shots[0]!.to, camera);
	const lift = tween(t, T.focus, T.focus + 0.75);

	return (
		<AbsoluteFill style={{ opacity: 1 - leave, filter: leave ? `blur(${leave * 8}px)` : undefined }}>
			<div style={{ position: "absolute", left: frameX, top: FRAME.y, opacity: enter, transform: `perspective(2600px) translateX(${dir * ((1 - enter) * 90 - leave * 40)}px) rotateY(${-dir * lerp(8, 2.2, enter)}deg) rotateX(${lerp(3, 0.8, enter)}deg)`, transformOrigin: right ? "100% 50%" : "0% 50%" }}>
				{beat.shots.map((shot, i) => {
					// With two screens, the first steps back and the second arrives over it.
					const second = i === 1;
					const back = !second && beat.shots.length > 1 ? stacked : 0;
					return (
						<div
							key={shot.name}
							style={{
								position: second ? "absolute" : "relative",
								left: 0,
								top: 0,
								opacity: second ? stacked : 1,
								transform: second ? `translate(${(1 - stacked) * 150}px, ${(1 - stacked) * 44}px)` : `translate(${-back * 58}px, ${-back * 50}px) scale(${1 - back * 0.05})`,
								transformOrigin: "0 0",
								filter: back ? `brightness(${1 - back * 0.42})` : undefined,
							}}
						>
							<Shot name={shot.name} width={FRAME.w} height={FRAME.h} crop={second ? mix(shot.from, shot.to, tween(t, T.second, T.beat, 0, 1, (n) => 1 - (1 - n) ** 2)) : mix(shot.from, shot.to, camera)} />
						</div>
					);
				})}
			</div>

			{beat.focus
				? (() => {
						const f = beat.focus;
						const scale = FRAME.w / crop.w;
						// From where the detail is on the screen to where it lands, larger.
						const from = { x: frameX + (f.from.x - crop.x) * scale, y: FRAME.y + (f.from.y - crop.y) * scale, w: f.from.w * scale };
						const w = lerp(from.w, f.to.w, lift);
						const h = (w * f.from.h) / f.from.w;
						return (
							<div style={{ position: "absolute", left: lerp(from.x, f.to.x, lift), top: lerp(from.y, f.to.y, lift), opacity: tween(t, T.focus, T.focus + 0.25) }}>
								<Shot name={beat.shots[0]!.name} width={w} height={h} radius={14} crop={{ x: f.from.x, y: f.from.y, w: f.from.w }} style={{ boxShadow: "0 36px 90px rgba(0, 0, 0, 0.72), 0 6px 20px rgba(0, 0, 0, 0.5)" }} />
								<Brackets width={w + 28} height={h + 28} p={tween(t, T.focus + 0.35, T.focus + 1.05)} arm={30} corners={["tl", "br"]} style={{ position: "absolute", left: -14, top: -14 }} />
							</div>
						);
					})()
				: null}

			<div style={{ position: "absolute", left: textX, top: 286, width: 560 }}>
				<div style={{ font: `700 70px/1.06 ${F.display}`, letterSpacing: "-0.02em", color: C.fg }}>
					{copy.title.map((line, i) => (
						<Reveal key={line} p={tween(t, 0.2 + i * 0.12, 1.1 + i * 0.12)}>
							{line}
						</Reveal>
					))}
				</div>
				<div style={{ marginTop: 34, font: `400 28px/1.5 ${F.ui}`, color: C.muted }}>
					{copy.lines.map((line, i) => {
						const p = tween(t, 0.75 + i * 0.16, 1.45 + i * 0.16);
						return (
							<div key={line} style={{ display: "flex", alignItems: "center", gap: 16, opacity: p, transform: `translateY(${(1 - p) * 12}px)` }}>
								<span style={{ width: 16, height: 2, borderRadius: 1, background: C.amber, opacity: 0.85 }} />
								{line}
							</div>
						);
					})}
				</div>
			</div>
		</AbsoluteFill>
	);
};

/** Scene 3: three beats over real screens: the library and a show, a follow, the Inbox. */
export const Agent = () => {
	const t = useSeconds();
	const index = Math.min(BEATS.length - 1, Math.floor(t / T.beat));
	return (
		<AbsoluteFill>
			<Eyebrow text={COPY.eyebrow} index={index + 1} of={BEATS.length} p={tween(t, 0.1, 0.8) * (1 - tween(t, SCENES.agent.seconds - 0.4, SCENES.agent.seconds))} />
			<BeatView beat={BEATS[index]!} index={index} t={t - index * T.beat} />
		</AbsoluteFill>
	);
};
