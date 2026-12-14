/**
 * Every time in the video, in seconds. The picture (src/scenes) and the sound (scripts/audio.ts) both read this
 * file, so moving a time here moves both. Scene-local times count from the scene's own start.
 */
export const FPS = 60;
export const WIDTH = 1920;
export const HEIGHT = 1080;

/** Scenes follow each other with no gap; each one fades itself in and out on the shared canvas. */
export const SCENES = {
	hook: { from: 0, seconds: 6 },
	loop: { from: 6, seconds: 14 },
	agent: { from: 20, seconds: 12 },
	around: { from: 32, seconds: 12 },
	finale: { from: 44, seconds: 8 },
} as const;
export const DURATION = SCENES.finale.from + SCENES.finale.seconds;
/** The frame the website shows before the film is played: the headline, complete. */
export const POSTER = 4.8;

/** Scene 1: the old stack collapses into a viewfinder; the headline follows. */
export const HOOK = {
	tags: [0.35, 0.6, 0.85, 1.1],
	collapse: [1.9, 2.8],
	brackets: [2.3, 3.5],
	lines: [3.0, 3.22],
	lockup: 4.3,
	out: 5.5,
} as const;

/** Scene 2: one prompt, then the five steps of the loop. */
export const LOOP = {
	windowIn: 0.1,
	type: [0.9, 3.6],
	send: 3.9,
	steps: [4.8, 6.3, 7.9, 9.4, 10.6],
	caption: 11.7,
	out: 13.5,
} as const;

/** Scene 3: three beats over real screens. */
export const AGENT = {
	beat: 4,
	second: 1.5,
	focus: 1.3,
	out: 3.62,
} as const;

/** Scene 4: two pages of cards. */
export const AROUND = {
	pages: [0.2, 6.1],
	stagger: 0.13,
	pageOut: 5.6,
	out: 11.5,
} as const;

/** Scene 5: the mark, the name, stillness. */
export const FINALE = {
	icon: 0.35,
	brackets: [0.7, 1.9],
	name: 1.2,
	subtitle: 1.95,
	bar: 2.7,
} as const;
