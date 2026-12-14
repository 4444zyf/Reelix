import { Composition } from "remotion";
import { Intro } from "./Intro.tsx";
import { DURATION, FPS, HEIGHT, WIDTH } from "./timeline.ts";

export const Root = () => <Composition id="ReelixIntro" component={Intro} durationInFrames={DURATION * FPS} fps={FPS} width={WIDTH} height={HEIGHT} />;
