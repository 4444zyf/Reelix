# The Reelix introduction film

A 52-second film (1920 × 1080, 60 frames a second, H.264 with sound) that introduces Reelix. It is made in code with [Remotion](https://www.remotion.dev): React components drawn frame by frame in a headless browser.

This folder is on its own. It has its own `package.json` and `node_modules`, is not one of the repository's workspaces, and nothing in the app, its build or its tests depends on it.

It uses the product's real things and keeps no copy of them: `npm run assets` copies the Marquee screenshots and the mark from `website/assets`, and the fonts from the fontsource packages of the web UI, into `public/` (not in git). The colours are the Marquee theme's (`src/theme.ts`, from `themes/marquee/theme.css`).

## Make it

```sh
npm install                # at the repository root, once: the fonts come from there
cd video && npm install    # Remotion; the first render also downloads a headless Chrome (about 100 MB)

npm run stills             # one frame from each scene, into out/stills, to look at first
npm run stills -- 3 12.5   # or the frames at the seconds you name
npm run render             # the film: out/reelix-intro.mp4 (about seven minutes on six cores)
npm run probe              # codec, size, frame rate and duration of the result
npm run studio             # Remotion's editor in the browser, to scrub and adjust
npm run site               # copy the film and its poster into website/assets/video
```

`npm run site` only changes files. The website shows them once the change is committed and pushed, as for any other change to the site (`website/README.md`).

## Change it

| To change | Edit |
| --- | --- |
| A word or sentence | `src/copy.ts`: every word on screen is there. |
| When something happens, a scene's length | `src/timeline.ts`: every time, in seconds. The sound reads the same file, so it follows. |
| A colour or a font | `src/theme.ts`, after the theme itself. |
| Which part of a screenshot is shown | The `Crop` values in `src/scenes/Agent.tsx` and `src/scenes/Around.tsx`, in the screenshot's own 1440 × 900 points. |
| The sound | `scripts/audio.ts`. It prints how loud each scene came out. |
| Quality and file size | `remotion.config.ts` (`setCrf`: lower is better and larger). The website's check refuses a film over 24 MB. |

When the screenshots are retaken (`website/shots.ts`), render again: the film shows the new ones.

## The scenes

| Seconds | Scene | File |
| --- | --- | --- |
| 0 – 6 | The old stack collapses into a viewfinder; "Your media library, now with judgement." | `src/scenes/Hook.tsx` |
| 6 – 20 | One prompt in the chat, and the loop's five steps lighting up under it. | `src/scenes/Loop.tsx` |
| 20 – 32 | Three beats over real screens: the library and a show, a follow, the Inbox. | `src/scenes/Agent.tsx` |
| 32 – 44 | Two pages of cards: what comes with the core. | `src/scenes/Around.tsx` |
| 44 – 52 | The mark, the name, what it is. | `src/scenes/Finale.tsx` |

The chat in scene 2 is drawn for the film, in the theme's colours, as the conversation in the website's hero is. Every other screen is a real screenshot.

## The sound

`scripts/audio.ts` computes the whole track: a low bed, a soft chord under each scene, and small clicks and bells at the moments the picture moves. There are no samples and no music library, so there is nothing to license. The film is made to be complete with the sound off.

## Licence of the tool

Remotion is free for individuals and for companies of up to three people; a larger company needs its company licence (remotion.dev/license). The film it produces, and the code in this folder, are the project's own.
