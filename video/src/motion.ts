import { Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";

/** The film's one curve: a crisp start that settles (cubic-bezier(0.22, 1, 0.36, 1)). */
export const EASE = Easing.bezier(0.22, 1, 0.36, 1);
/** For things that leave: slow to start, then gone. */
export const EASE_IN = Easing.bezier(0.64, 0, 0.78, 0);

/** Seconds since the start of the surrounding <Sequence>. */
export const useSeconds = () => useCurrentFrame() / useVideoConfig().fps;

/** `a` before `from`, `b` after `to`, eased between. Times are seconds. */
export const tween = (t: number, from: number, to: number, a = 0, b = 1, easing: (n: number) => number = EASE) =>
	interpolate(t, [from, to], [a, b], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing });

export const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
