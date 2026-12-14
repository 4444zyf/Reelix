import { AbsoluteFill } from "remotion";
import { HOOK as COPY } from "../copy.ts";
import { EASE_IN, lerp, tween, useSeconds } from "../motion.ts";
import { Brackets, Reveal, Wordmark, useSceneFade } from "../parts.tsx";
import { C, F } from "../theme.ts";
import { HOOK as T, SCENES } from "../timeline.ts";

/** Where each tag of the old stack floats, from the centre of the frame. */
const PLACES = [
	{ x: -470, y: -168 },
	{ x: 420, y: -214 },
	{ x: -396, y: 176 },
	{ x: 372, y: 142 },
];

/** Scene 1: the old stack collapses into one viewfinder frame, and the headline rises inside it. */
export const Hook = () => {
	const t = useSeconds();
	const { opacity, blur, leaving } = useSceneFade(t, T.out, SCENES.hook.seconds, 0.01);

	// The frame is born small where the tags meet, then opens around the headline.
	const drawn = tween(t, T.brackets[0], T.brackets[0] + 0.55);
	const open = tween(t, T.brackets[0] + 0.45, T.brackets[1]);
	const width = lerp(220, 1320, open);
	const height = lerp(120, 470, open);

	return (
		<AbsoluteFill style={{ opacity, filter: blur ? `blur(${blur}px)` : undefined, transform: `scale(${tween(t, T.lines[0], SCENES.hook.seconds, 1, 1.028, (n) => n) + leaving * 0.03})` }}>
			{COPY.tags.map((tag, i) => {
				const place = PLACES[i]!;
				const shown = tween(t, T.tags[i]!, T.tags[i]! + 0.7);
				const gone = tween(t, T.collapse[0] + i * 0.06, T.collapse[1], 0, 1, EASE_IN);
				const float = Math.sin(t * 1.3 + i * 1.7) * 6;
				return (
					<div
						key={tag}
						style={{
							position: "absolute",
							left: 960,
							top: 540,
							transform: `translate(-50%, -50%) translate(${place.x * (1 - gone)}px, ${(place.y + float) * (1 - gone) + (1 - shown) * 14}px) scale(${1 - gone * 0.72})`,
							opacity: shown * 0.9 * (1 - gone),
							filter: gone ? `blur(${gone * 16}px)` : undefined,
							padding: "13px 22px",
							borderRadius: 999,
							background: C.card,
							border: `1px solid ${C.line}`,
							font: `400 25px/1 ${F.mono}`,
							color: C.muted,
							whiteSpace: "nowrap",
						}}
					>
						{tag}
					</div>
				);
			})}

			<div style={{ position: "absolute", left: 960 - width / 2, top: 532 - height / 2 }}>
				<Brackets width={width} height={height} p={drawn} arm={lerp(26, 52, open)} stroke={2.5} />
			</div>

			<div style={{ position: "absolute", left: 0, right: 0, top: 388, textAlign: "center", font: `700 106px/1.1 ${F.display}`, letterSpacing: "-0.02em", color: C.fg }}>
				{COPY.lines.map((line, i) => (
					<Reveal key={line} p={tween(t, T.lines[i]!, T.lines[i]! + 0.95)}>
						{line}
						{i === COPY.lines.length - 1 ? <span style={{ color: C.amber }}>.</span> : null}
					</Reveal>
				))}
			</div>

			<div style={{ position: "absolute", left: 0, right: 0, top: 688, textAlign: "center", opacity: tween(t, T.lockup, T.lockup + 0.7), transform: `translateY(${tween(t, T.lockup, T.lockup + 0.7, 12, 0)}px)` }}>
				<Wordmark size={34} />
			</div>
		</AbsoluteFill>
	);
};
