import { AbsoluteFill, Html5Audio, Sequence, staticFile } from "remotion";
import { useFonts } from "./fonts.tsx";
import { Canvas, Grain } from "./parts.tsx";
import { Agent } from "./scenes/Agent.tsx";
import { Around } from "./scenes/Around.tsx";
import { Finale } from "./scenes/Finale.tsx";
import { Hook } from "./scenes/Hook.tsx";
import { Loop } from "./scenes/Loop.tsx";
import { FPS, SCENES } from "./timeline.ts";

const SCENE = { hook: Hook, loop: Loop, agent: Agent, around: Around, finale: Finale };

/** The whole film: five scenes on one canvas, grain over all of it, and the sound (scripts/audio.ts). */
export const Intro = () => {
	const ready = useFonts();
	return (
		<AbsoluteFill>
			<Canvas />
			{ready
				? (Object.keys(SCENES) as (keyof typeof SCENES)[]).map((name) => {
						const Scene = SCENE[name];
						return (
							<Sequence key={name} name={name} from={SCENES[name].from * FPS} durationInFrames={SCENES[name].seconds * FPS}>
								<Scene />
							</Sequence>
						);
					})
				: null}
			<Grain />
			<Html5Audio src={staticFile("audio.wav")} />
		</AbsoluteFill>
	);
};
