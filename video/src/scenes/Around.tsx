import type { ReactNode } from "react";
import { AbsoluteFill, Easing } from "remotion";
import { AROUND as COPY } from "../copy.ts";
import { lerp, tween, useSeconds } from "../motion.ts";
import { type Crop, Eyebrow, Shot } from "../parts.tsx";
import { C, F, alpha } from "../theme.ts";
import { AROUND as T, SCENES } from "../timeline.ts";

const GRID = { x: 96, y: 176, w: 1728, h: 808 };
const HEAD = 96;

type Box = { x: number; y: number; w: number; h: number };

/** One card of the grid. It slides in when its page opens (`order` staggers it) and out when the page closes. */
const Card = ({ t, page, order, box, label, text, children }: { t: number; page: 0 | 1; order: number; box: Box; label: string; text: string; children: ReactNode }) => {
	const at = T.pages[page] + order * T.stagger;
	const enter = tween(t, at, at + 0.9);
	const end = page === 0 ? T.pageOut : T.out;
	const leave = tween(t, end + order * 0.05, end + 0.42 + order * 0.05, 0, 1, (n) => n * n);
	return (
		<div
			style={{
				position: "absolute",
				left: GRID.x + box.x,
				top: GRID.y + box.y,
				width: box.w,
				height: box.h,
				borderRadius: 22,
				overflow: "hidden",
				background: C.card,
				border: `1px solid ${C.line}`,
				boxShadow: "0 24px 70px rgba(0, 0, 0, 0.5)",
				opacity: enter * (1 - leave),
				transform: `translate(${(1 - enter) * 110 - leave * 70}px, ${(1 - enter) * 16}px)`,
				display: "flex",
				flexDirection: "column",
			}}
		>
			<div style={{ height: HEAD, flex: "none", padding: "0 28px", display: "flex", flexDirection: "column", justifyContent: "center", gap: 11 }}>
				<div style={{ font: `500 14.5px/1 ${F.mono}`, letterSpacing: "0.14em", textTransform: "uppercase", color: C.amber }}>{label}</div>
				<div style={{ font: `400 21px/1.2 ${F.ui}`, color: C.fg, whiteSpace: "nowrap" }}>{text}</div>
			</div>
			<div style={{ flex: 1, minHeight: 0, position: "relative", borderTop: `1px solid ${C.line}` }}>{children}</div>
		</div>
	);
};

/** A real screen filling a card's body, with a slow pan from one crop to another. */
const Screen = ({ t, page, name, box, from, to }: { t: number; page: 0 | 1; name: string; box: Box; from: Crop; to: Crop }) => {
	// Held still while the card arrives and is read, then moved.
	const p = tween(t, T.pages[page] + 1.5, T.pages[page] + 5.3, 0, 1, Easing.inOut(Easing.cubic));
	return (
		<>
			<Shot name={name} width={box.w - 2} height={box.h - HEAD - 2} radius={0} shadow={false} crop={{ x: lerp(from.x, to.x, p), y: lerp(from.y, to.y, p), w: lerp(from.w, to.w, p) }} />
			{/* The screen goes on below the card: let it fade, not stop. */}
			<div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 64, background: `linear-gradient(180deg, ${alpha(C.bg, 0)}, ${C.bg})` }} />
		</>
	);
};

const FACE_ICONS: Record<string, ReactNode> = {
	Voice: <path d="M12 4v10M8 8v4M16 8v4M4 10.5v1M20 10.5v1" />,
	Web: (
		<>
			<rect x="3.5" y="5" width="17" height="14" rx="2.5" />
			<path d="M3.5 9.5h17" />
		</>
	),
	Telegram: <path d="M20 5L4 11.5l5 2 2 5.5 3-4 4 3z" />,
	CLI: <path d="M5 8l4 4-4 4M12 16h7" />,
};

/** A small body for a card that is words and one drawing, not a screen. */
const Tile = ({ children }: { children: ReactNode }) => <div style={{ position: "absolute", inset: 0, padding: "0 28px", display: "flex", alignItems: "center" }}>{children}</div>;

const PROGRAMME: Box = { x: 0, y: 0, w: 860, h: 808 };
const COLLECTION: Box = { x: 880, y: 0, w: 848, h: 366 };
const FACES: Box = { x: 880, y: 386, w: 848, h: 422 };
const SUBTITLES: Box = { x: 0, y: 0, w: 848, h: 256 };
const FILM_NIGHT: Box = { x: 0, y: 276, w: 848, h: 256 };
const MCP: Box = { x: 0, y: 552, w: 848, h: 256 };
const TRACKERS: Box = { x: 868, y: 0, w: 860, h: 448 };
const PLUGINS: Box = { x: 868, y: 468, w: 860, h: 340 };

/** Scene 4: what comes with the core, as two pages of cards. */
export const Around = () => {
	const t = useSeconds();
	const page = t < T.pages[1] ? 0 : 1;
	const local = t - T.pages[page];
	const face = Math.floor(Math.max(0, t - 1.4) / 0.85) % COPY.faces.names.length;
	const tool = Math.floor(Math.max(0, t - T.pages[1] - 1.2) / 0.8) % COPY.mcp.tools.length;
	const votes = tween(t, T.pages[1] + 1.1, T.pages[1] + 2.3);
	const translated = tween(t, T.pages[1] + 0.9, T.pages[1] + 1.7);

	return (
		<AbsoluteFill style={{ transform: `translateX(${lerp(7, -7, local / 6)}px) scale(${1 - 0.05 * tween(t, T.out, SCENES.around.seconds, 0, 1, (n) => n * n)})` }}>
			<Eyebrow text={COPY.eyebrow} index={page + 1} of={2} p={tween(t, 0.1, 0.8) * (1 - tween(t, T.out, T.out + 0.4))} />

			<Card t={t} page={0} order={0} box={PROGRAMME} label={COPY.programme.label} text={COPY.programme.text}>
				<Screen t={t} page={0} name="programme" box={PROGRAMME} from={{ x: 496, y: 98, w: 704 }} to={{ x: 496, y: 286, w: 704 }} />
			</Card>
			<Card t={t} page={0} order={1} box={COLLECTION} label={COPY.collection.label} text={COPY.collection.text}>
				<Screen t={t} page={0} name="collection" box={COLLECTION} from={{ x: 444, y: 276, w: 808 }} to={{ x: 450, y: 280, w: 796 }} />
			</Card>
			<Card t={t} page={0} order={2} box={FACES} label={COPY.faces.label} text={COPY.faces.text}>
				<Tile>
					<div style={{ width: "100%", display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 14 }}>
						{COPY.faces.names.map((name, i) => {
							const on = i === face && t > 1.4;
							return (
								<div key={name} style={{ height: 186, borderRadius: 16, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 20, background: on ? alpha(C.amber, 0.09) : alpha(C.fg, 0.03), border: `1px solid ${on ? alpha(C.amber, 0.6) : C.line}` }}>
									<svg width={38} height={38} viewBox="0 0 24 24" fill="none" stroke={on ? C.amber : C.muted} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
										{FACE_ICONS[name]}
									</svg>
									<span style={{ font: `500 18px/1 ${F.mono}`, color: on ? C.fg : C.muted }}>{name}</span>
								</div>
							);
						})}
					</div>
				</Tile>
			</Card>

			<Card t={t} page={1} order={0} box={SUBTITLES} label={COPY.subtitles.label} text={COPY.subtitles.text}>
				<Tile>
					<div style={{ display: "flex", alignItems: "center", gap: 20, font: `400 19px/1 ${F.mono}`, whiteSpace: "nowrap" }}>
						<span style={{ padding: "15px 20px", borderRadius: 12, background: alpha(C.fg, 0.04), border: `1px solid ${C.line}`, color: C.muted }}>{COPY.subtitles.from}</span>
						<svg width={54} height={14} viewBox="0 0 54 14" fill="none" stroke={C.amber} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
							<path d="M1 7h51M46 1.5L52 7l-6 5.5" pathLength={1} strokeDasharray={1} strokeDashoffset={1 - translated} />
						</svg>
						<span style={{ padding: "15px 20px", borderRadius: 12, background: alpha(C.success, 0.07), border: `1px solid ${alpha(C.success, 0.4)}`, color: C.fg, opacity: 0.25 + 0.75 * tween(t, T.pages[1] + 1.4, T.pages[1] + 2) }}>{COPY.subtitles.to}</span>
					</div>
				</Tile>
			</Card>
			<Card t={t} page={1} order={1} box={FILM_NIGHT} label={COPY.filmNight.label} text={COPY.filmNight.text}>
				<Tile>
					<div style={{ width: "100%", display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 16 }}>
						{COPY.filmNight.votes.map((count, i) => {
							const most = Math.max(...COPY.filmNight.votes);
							const wins = count === most && votes >= 1;
							return (
								<div key={i} style={{ height: 76, padding: "0 20px", borderRadius: 14, display: "flex", alignItems: "center", gap: 16, background: wins ? alpha(C.amber, 0.09) : alpha(C.fg, 0.03), border: `1px solid ${wins ? alpha(C.amber, 0.6) : C.line}` }}>
									<span style={{ font: `700 26px/1 ${F.display}`, color: wins ? C.amber : C.muted }}>{String.fromCharCode(65 + i)}</span>
									<div style={{ flex: 1, height: 5, borderRadius: 3, background: alpha(C.fg, 0.08) }}>
										<div style={{ width: `${(count / most) * votes * 100}%`, height: "100%", borderRadius: 3, background: wins ? C.amber : C.muted }} />
									</div>
									<span style={{ width: 14, font: `500 18px/1 ${F.mono}`, color: C.fg }}>{Math.round(count * votes)}</span>
								</div>
							);
						})}
					</div>
				</Tile>
			</Card>
			<Card t={t} page={1} order={2} box={MCP} label={COPY.mcp.label} text={COPY.mcp.text}>
				<Tile>
					<div style={{ display: "flex", gap: 12, font: `400 17px/1 ${F.mono}`, whiteSpace: "nowrap" }}>
						{COPY.mcp.tools.map((name, i) => {
							const on = i === tool && t > T.pages[1] + 1.2;
							return (
								<span key={name} style={{ padding: "15px 16px", borderRadius: 12, display: "flex", alignItems: "center", gap: 10, background: on ? alpha(C.info, 0.08) : alpha(C.fg, 0.03), border: `1px solid ${on ? alpha(C.info, 0.5) : C.line}`, color: on ? C.fg : C.muted }}>
									<span style={{ width: 7, height: 7, borderRadius: "50%", background: on ? C.info : alpha(C.fg, 0.22) }} />
									{name}
								</span>
							);
						})}
					</div>
				</Tile>
			</Card>
			<Card t={t} page={1} order={1} box={TRACKERS} label={COPY.trackers.label} text={COPY.trackers.text}>
				<Screen t={t} page={1} name="trackers" box={TRACKERS} from={{ x: 262, y: 472, w: 892 }} to={{ x: 268, y: 482, w: 878 }} />
			</Card>
			<Card t={t} page={1} order={3} box={PLUGINS} label={COPY.plugins.label} text={COPY.plugins.text}>
				<Screen t={t} page={1} name="plugins" box={PLUGINS} from={{ x: 292, y: 392, w: 1000 }} to={{ x: 296, y: 398, w: 992 }} />
			</Card>
		</AbsoluteFill>
	);
};
