import { useEffect, useState } from "react";
import { continueRender, delayRender, staticFile } from "remotion";

type Face = { family: string; file: string; weight: string; unicodeRange?: string };

/** Loads the product's own faces (copied by scripts/assets.ts) and holds each frame back until they are ready. */
export function useFonts(): boolean {
	const [handle] = useState(() => delayRender("The fonts"));
	const [ready, setReady] = useState(false);
	useEffect(() => {
		fetch(staticFile("fonts/faces.json"))
			.then((r) => r.json() as Promise<Face[]>)
			.then((faces) =>
				Promise.all(
					faces.map(async (f) => {
						const face = new FontFace(f.family, `url(${staticFile(`fonts/${f.file}`)}) format("woff2")`, { weight: f.weight, ...(f.unicodeRange ? { unicodeRange: f.unicodeRange } : {}) });
						document.fonts.add(await face.load());
					}),
				),
			)
			.then(() => {
				setReady(true);
				continueRender(handle);
			});
	}, [handle]);
	return ready;
}
