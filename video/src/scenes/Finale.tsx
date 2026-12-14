import { AbsoluteFill, Img, staticFile } from "remotion";
import { FINALE as COPY } from "../copy.ts";
import { tween, useSeconds } from "../motion.ts";
import { Brackets, Reveal, Wordmark } from "../parts.tsx";
import { C, F, alpha } from "../theme.ts";
import { FINALE as T } from "../timeline.ts";

const FRAME = { w: 1240, h: 640, y: 150 };

/** Scene 5: the mark, the name and what it is; then nothing moves. */
export const Finale = () => {
	const t = useSeconds();
	const icon = tween(t, T.icon, T.icon + 1);
	const subtitle = tween(t, T.subtitle, T.subtitle + 0.9);
	const bar = tween(t, T.bar, T.bar + 0.9);

	return (
		<AbsoluteFill style={{ transform: `scale(${tween(t, 0, 3.4, 1.035, 1)})` }}>
			<AbsoluteFill style={{ background: `radial-gradient(ellipse 42% 40% at 50% 44%, ${alpha(C.amber, 0.06 * tween(t, 0.2, 2.6))}, transparent 72%)` }} />

			<Brackets width={FRAME.w} height={FRAME.h} p={tween(t, T.brackets[0], T.brackets[1])} arm={58} stroke={1.5} color={alpha(C.amber, 0.85)} style={{ position: "absolute", left: 960 - FRAME.w / 2, top: FRAME.y }} />

			<div style={{ position: "absolute", left: 960 - 78, top: 236, width: 156, height: 156, borderRadius: 36, overflow: "hidden", opacity: icon, transform: `scale(${0.9 + icon * 0.1})`, boxShadow: `0 0 0 1px ${C.lineStrong}, 0 30px 80px rgba(0, 0, 0, 0.6)` }}>
				<Img src={staticFile("reelix-icon.png")} style={{ width: "100%", height: "100%" }} />
			</div>

			<div style={{ position: "absolute", left: 0, right: 0, top: 436, textAlign: "center" }}>
				<Reveal p={tween(t, T.name, T.name + 1)}>
					<Wordmark size={150} name={COPY.name} />
				</Reveal>
			</div>

			<div style={{ position: "absolute", left: 0, right: 0, top: 644, textAlign: "center", font: `400 30px/1.3 ${F.ui}`, color: C.muted, opacity: subtitle, transform: `translateY(${(1 - subtitle) * 12}px)` }}>{COPY.subtitle}</div>

			<div style={{ position: "absolute", left: 0, right: 0, top: 946, display: "flex", justifyContent: "center", alignItems: "center", gap: 20, font: `500 18px/1 ${F.mono}`, letterSpacing: "0.1em", color: C.muted, opacity: bar, transform: `translateY(${(1 - bar) * 10}px)` }}>
				{COPY.bar.map((part, i) => (
					<span key={part} style={{ display: "flex", alignItems: "center", gap: 20 }}>
						{i ? <span style={{ width: 4, height: 4, borderRadius: "50%", background: C.amber, opacity: 0.8 }} /> : null}
						{part}
					</span>
				))}
			</div>
		</AbsoluteFill>
	);
};
