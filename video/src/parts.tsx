import type { CSSProperties, ReactNode } from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { tween } from "./motion.ts";
import { C, F, alpha } from "./theme.ts";

/** The canvas every scene sits on: warm obsidian, a slow warm wash, a vignette. */
export const Canvas = () => {
	const t = useCurrentFrame() / useVideoConfig().fps;
	const breath = 0.8 + 0.2 * Math.sin((t / 9) * Math.PI * 2);
	const drift = 4 * Math.sin((t / 23) * Math.PI * 2);
	return (
		<AbsoluteFill style={{ background: C.bg }}>
			<AbsoluteFill
				style={{
					background: [
						`radial-gradient(ellipse 58% 52% at ${62 + drift}% -8%, ${alpha(C.amber, 0.085 * breath)}, transparent 72%)`,
						`radial-gradient(ellipse 46% 44% at ${10 - drift}% 108%, rgba(190, 110, 50, ${0.05 * breath}), transparent 70%)`,
					].join(", "),
				}}
			/>
			<AbsoluteFill style={{ background: "radial-gradient(ellipse 80% 80% at 50% 50%, transparent 55%, rgba(0, 0, 0, 0.42) 100%)" }} />
		</AbsoluteFill>
	);
};

/**
 * Film grain over everything, at 2.8 %. It does not move: grain that changes every few frames is noise the encoder
 * must spend a third of the file on, and the website takes no film over 24 MB.
 */
export const Grain = () => <AbsoluteFill style={{ backgroundImage: `url(${staticFile("grain.png")})`, opacity: 0.028, pointerEvents: "none" }} />;

/** A line of text that rises out of a mask. `p` is 0 (hidden) to 1 (in place). */
export const Reveal = ({ p, children, style }: { p: number; children: ReactNode; style?: CSSProperties }) => (
	<div style={{ overflow: "hidden", paddingBottom: "0.2em", marginBottom: "-0.2em", ...style }}>
		<div style={{ transform: `translateY(${(1 - p) * 112}%)`, opacity: p > 0 ? 1 : 0 }}>{children}</div>
	</div>
);

/** Viewfinder corners around a box of `width` × `height`, drawn from each corner outwards as `p` goes 0 to 1. */
export const Brackets = ({
	width,
	height,
	p,
	arm = 44,
	stroke = 2,
	color = C.amber,
	corners = ["tl", "tr", "br", "bl"],
	style,
}: {
	width: number;
	height: number;
	p: number;
	arm?: number;
	stroke?: number;
	color?: string;
	corners?: readonly ("tl" | "tr" | "br" | "bl")[];
	style?: CSSProperties;
}) => {
	const r = Math.min(6, arm / 4);
	const paths = {
		tl: `M0 ${arm} V${r} Q0 0 ${r} 0 H${arm}`,
		tr: `M${width - arm} 0 H${width - r} Q${width} 0 ${width} ${r} V${arm}`,
		br: `M${width} ${height - arm} V${height - r} Q${width} ${height} ${width - r} ${height} H${width - arm}`,
		bl: `M${arm} ${height} H${r} Q0 ${height} 0 ${height - r} V${height - arm}`,
	};
	return (
		<svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ overflow: "visible", ...style }} aria-hidden>
			{corners.map((c) => (
				<path key={c} d={paths[c]} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round" pathLength={1} strokeDasharray={1} strokeDashoffset={1 - p} opacity={p > 0 ? 1 : 0} />
			))}
		</svg>
	);
};

/** A tick that draws itself. */
export const Check = ({ p, size = 20, color = C.success, stroke = 2.4 }: { p: number; size?: number; color?: string; stroke?: number }) => (
	<svg width={size} height={size} viewBox="0 0 24 24" aria-hidden style={{ flex: "none" }}>
		<path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" pathLength={1} strokeDasharray={1} strokeDashoffset={1 - p} opacity={p > 0 ? 1 : 0} />
	</svg>
);

/** The wordmark: the name with its amber dot. */
export const Wordmark = ({ size, name = "Reelix" }: { size: number; name?: string }) => (
	<span style={{ font: `700 ${size}px/1 ${F.display}`, letterSpacing: "-0.02em", color: C.fg }}>
		{name}
		<span style={{ color: C.amber }}>.</span>
	</span>
);

/** The small amber line at the top of a scene, with where we are in it. */
export const Eyebrow = ({ text, index, of, p }: { text: string; index: number; of: number; p: number }) => (
	<div style={{ position: "absolute", left: 96, top: 88, display: "flex", alignItems: "center", gap: 18, font: `500 16px/1 ${F.mono}`, letterSpacing: "0.16em", textTransform: "uppercase", opacity: p, transform: `translateY(${(1 - p) * 10}px)` }}>
		<span style={{ color: C.amber }}>{text}</span>
		<span style={{ width: 44, height: 1, background: C.lineStrong }} />
		<span style={{ color: C.muted }}>
			{String(index).padStart(2, "0")} / {String(of).padStart(2, "0")}
		</span>
	</div>
);

/** A part of a real screenshot. Positions are in the screenshot's own 1440 × 900 points. */
export type Crop = { x: number; y: number; w: number };

/** A real screen in a frame of `width` × `height`, showing `crop` (the camera). */
export const Shot = ({ name, width, height, crop, radius = 18, shadow = true, style }: { name: string; width: number; height: number; crop: Crop; radius?: number; shadow?: boolean; style?: CSSProperties }) => {
	const scale = width / crop.w;
	return (
		<div style={{ width, height, position: "relative", overflow: "hidden", borderRadius: radius, background: C.bg, boxShadow: shadow ? "0 40px 110px rgba(0, 0, 0, 0.62), 0 8px 24px rgba(0, 0, 0, 0.4)" : undefined, ...style }}>
			<Img src={staticFile(`shots/${name}.webp`)} style={{ position: "absolute", left: 0, top: 0, width: 1440, height: 900, maxWidth: "none", transformOrigin: "0 0", transform: `translate(${-crop.x * scale}px, ${-crop.y * scale}px) scale(${scale})` }} />
			<div style={{ position: "absolute", inset: 0, borderRadius: radius, boxShadow: `inset 0 0 0 1px ${C.lineStrong}` }} />
		</div>
	);
};

/** A scene's own fade: in over its first moments, out from `out` to its end. Returns opacity and an outgoing blur. */
export const useSceneFade = (t: number, out: number, end: number, inFor = 0.4) => {
	const leaving = tween(t, out, end, 0, 1, (n) => n * n);
	return { opacity: tween(t, 0, inFor) * (1 - leaving), blur: leaving * 10, leaving };
};
