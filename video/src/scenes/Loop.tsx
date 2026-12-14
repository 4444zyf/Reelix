import type { ReactNode } from "react";
import { AbsoluteFill } from "remotion";
import { FILM, LOOP as COPY } from "../copy.ts";
import { tween, useSeconds } from "../motion.ts";
import { Check, Reveal, Wordmark, useSceneFade } from "../parts.tsx";
import { C, F, alpha } from "../theme.ts";
import { LOOP as T, SCENES } from "../timeline.ts";

const WINDOW = { x: 370, y: 60, w: 1180, h: 632 };
const RAIL = { y: 770, from: 470, to: 1450 };

/** The film's poster, drawn here as the demo draws its own: a gradient, a sun and the title. */
const Poster = ({ width }: { width: number }) => {
	const p = FILM.poster;
	return (
		<div style={{ width, height: width * 1.44, flex: "none", position: "relative", overflow: "hidden", borderRadius: 7, background: `linear-gradient(168deg, ${p.from} 0%, ${p.to} 64%, #17100a 100%)`, boxShadow: `inset 0 0 0 1px ${C.line}` }}>
			<div style={{ position: "absolute", left: "50%", top: "46%", width: width * 0.36, height: width * 0.36, borderRadius: "50%", transform: "translate(-50%, -50%)", background: alpha(p.ink, 0.82) }} />
			<svg viewBox="0 0 100 144" width={width} height={width * 1.44} style={{ position: "absolute", inset: 0 }} aria-hidden>
				<path d="M0 104 Q28 80 52 98 T100 88 V144 H0 Z" fill="#1c120a" opacity={0.86} />
				<path d="M0 122 Q36 100 64 116 T100 110 V144 H0 Z" fill="#100a06" />
			</svg>
			<div style={{ position: "absolute", left: 0, right: 0, top: width * 0.14, textAlign: "center", font: `700 ${width * 0.2}px/1 ${F.display}`, letterSpacing: "0.08em", color: p.ink }}>{p.word}</div>
		</div>
	);
};

const Tag = ({ children, tone = C.muted }: { children: ReactNode; tone?: string }) => (
	<span style={{ padding: "4px 9px", borderRadius: 6, background: alpha(tone === C.muted ? C.fg : tone, 0.1), font: `500 14px/1 ${F.mono}`, color: tone === C.muted ? C.fg : tone, whiteSpace: "nowrap" }}>{children}</span>
);

/** One finished step in the conversation: a tick, what was done, and the evidence beside it. */
const Step = ({ t, at, label, height, children }: { t: number; at: number; label: string; height: number; children: ReactNode }) => {
	const p = tween(t, at, at + 0.6);
	return (
		<div style={{ height, display: "flex", alignItems: "center", opacity: p, transform: `translateY(${(1 - p) * 14}px)` }}>
			<div style={{ width: 338, flex: "none", display: "flex", alignItems: "center", gap: 12, font: `500 20px/1 ${F.ui}`, color: C.fg }}>
				<Check p={tween(t, at + 0.12, at + 0.55)} size={22} />
				{label}
			</div>
			<div style={{ flex: 1, minWidth: 0, opacity: tween(t, at + 0.15, at + 0.7) }}>{children}</div>
		</div>
	);
};

/** Five bars that move as someone speaks. */
const Wave = ({ t, live }: { t: number; live: number }) => (
	<div style={{ display: "flex", alignItems: "center", gap: 4, height: 28 }}>
		{[0, 1, 2, 3, 4].map((i) => {
			const level = 0.22 + live * 0.78 * Math.abs(Math.sin(t * (7.3 + i * 1.9) + i * 2.1)) * (0.55 + 0.45 * Math.sin(t * 2.3 + i));
			return <span key={i} style={{ width: 3.5, height: Math.max(5, 26 * level), borderRadius: 2, background: live > 0.05 ? C.amber : C.muted, opacity: 0.55 + live * 0.45 }} />;
		})}
	</div>
);

/** Scene 2: one prompt in the chat, and the loop's five steps lighting up under it. */
export const Loop = () => {
	const t = useSeconds();
	const { opacity, blur, leaving } = useSceneFade(t, T.out, SCENES.loop.seconds);
	const [s1, s2, s3, s4, s5] = T.steps;

	const enter = tween(t, T.windowIn, T.windowIn + 0.9);
	const typed = FILM.prompt.slice(0, Math.round(tween(t, T.type[0], T.type[1], 0, FILM.prompt.length, (n) => n)));
	const sent = t >= T.send;
	const speaking = tween(t, T.type[0] - 0.3, T.type[0]) * (1 - tween(t, T.type[1], T.type[1] + 0.3));
	const bubble = tween(t, T.send, T.send + 0.6);
	const loaded = tween(t, s3 + 0.25, s3 + 1.35, 0, 1, (n) => 1 - (1 - n) ** 2);

	return (
		<AbsoluteFill style={{ opacity, filter: blur ? `blur(${blur}px)` : undefined, transform: `scale(${tween(t, 0, SCENES.loop.seconds, 1, 1.022, (n) => n) + leaving * 0.02})` }}>
			<div
				style={{
					position: "absolute",
					left: WINDOW.x,
					top: WINDOW.y,
					width: WINDOW.w,
					height: WINDOW.h,
					borderRadius: 22,
					background: `linear-gradient(180deg, ${C.raised}, ${C.card})`,
					border: `1px solid ${C.lineStrong}`,
					boxShadow: "0 50px 130px rgba(0, 0, 0, 0.66), 0 10px 30px rgba(0, 0, 0, 0.4)",
					opacity: enter,
					transform: `perspective(2400px) translateY(${(1 - enter) * 46}px) rotateX(${(1 - enter) * 5}deg) scale(${0.97 + enter * 0.03})`,
					display: "flex",
					flexDirection: "column",
				}}
			>
				<div style={{ height: 52, flex: "none", padding: "0 26px", display: "flex", alignItems: "center", justifyContent: "space-between", borderBottom: `1px solid ${C.line}` }}>
					<Wordmark size={22} />
					<div style={{ display: "flex", gap: 16, font: `500 12.5px/1 ${F.mono}`, letterSpacing: "0.14em", textTransform: "uppercase", color: C.muted }}>
						{COPY.faces.map((face, i) => (
							<span key={face} style={{ display: "flex", gap: 16 }}>
								{i ? <span style={{ opacity: 0.4 }}>·</span> : null}
								<span style={{ color: face === "Voice" && speaking > 0.5 ? C.amber : C.muted }}>{face}</span>
							</span>
						))}
					</div>
				</div>

				<div style={{ flex: 1, padding: "26px 36px 0", display: "flex", flexDirection: "column", minHeight: 0 }}>
					<div style={{ alignSelf: "flex-end", marginBottom: 20, padding: "13px 21px", borderRadius: "18px 18px 5px 18px", background: C.bubble, font: `400 21px/1.2 ${F.ui}`, color: C.fg, whiteSpace: "nowrap", opacity: bubble, transform: `translateY(${(1 - bubble) * 34}px) scale(${0.96 + bubble * 0.04})`, transformOrigin: "100% 100%" }}>
						{FILM.prompt}
					</div>

					<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						<Step t={t} at={s1} label={COPY.steps[0].done} height={84}>
							<div style={{ display: "flex", alignItems: "center", gap: 18 }}>
								<Poster width={54} />
								<div>
									<div style={{ font: `700 28px/1.1 ${F.display}`, letterSpacing: "-0.01em", color: C.fg }}>{FILM.title}</div>
									<div style={{ marginTop: 8, font: `400 15px/1 ${F.mono}`, color: C.muted }}>{FILM.meta}</div>
								</div>
							</div>
						</Step>

						<Step t={t} at={s2} label={COPY.steps[1].done} height={94}>
							<div style={{ padding: "14px 18px", borderRadius: 14, background: alpha(C.fg, 0.035), border: `1px solid ${alpha(C.amber, 0.42)}` }}>
								<div style={{ font: `500 16.5px/1 ${F.mono}`, color: C.fg, whiteSpace: "nowrap" }}>{FILM.release}</div>
								<div style={{ marginTop: 11, display: "flex", alignItems: "center", gap: 8, font: `400 14.5px/1 ${F.mono}`, color: C.muted }}>
									{FILM.tags.map((tag) => (
										<Tag key={tag}>{tag}</Tag>
									))}
									<span style={{ marginLeft: 8 }}>{FILM.size}</span>
									<span style={{ marginLeft: 8 }}>↑ {FILM.seeders}</span>
									<span style={{ marginLeft: "auto", padding: "5px 11px", borderRadius: 999, background: C.amber, font: `600 13.5px/1 ${F.ui}`, color: C.amberInk }}>{COPY.picked}</span>
								</div>
							</div>
						</Step>

						<Step t={t} at={s3} label={COPY.steps[2].done} height={46}>
							<div style={{ display: "flex", alignItems: "center", gap: 16 }}>
								<div style={{ flex: 1, height: 6, borderRadius: 3, background: alpha(C.fg, 0.08), overflow: "hidden" }}>
									<div style={{ width: `${loaded * 100}%`, height: "100%", borderRadius: 3, background: loaded >= 1 ? C.success : C.amber }} />
								</div>
								<span style={{ width: 52, textAlign: "right", font: `500 15px/1 ${F.mono}`, color: C.fg }}>{Math.round(loaded * 100)}%</span>
								<span style={{ opacity: loaded >= 1 ? 1 : 0.25 }}>
									<Tag tone={C.success}>{COPY.seeding}</Tag>
								</span>
							</div>
						</Step>

						<Step t={t} at={s4} label={COPY.steps[3].done} height={46}>
							<div style={{ display: "flex", alignItems: "center", gap: 14 }}>
								<span style={{ font: `400 15.5px/1 ${F.mono}`, color: C.fg, whiteSpace: "nowrap" }}>{FILM.file}</span>
								<Tag tone={C.info}>{COPY.hardLink}</Tag>
							</div>
						</Step>

						<Step t={t} at={s5} label={COPY.steps[4].done} height={46}>
							<div style={{ display: "flex", alignItems: "center", gap: 14 }}>
								<span style={{ font: `400 15.5px/1 ${F.mono}`, color: C.fg, whiteSpace: "nowrap" }}>{FILM.subtitle}</span>
								<Tag tone={C.success}>{COPY.inSync}</Tag>
							</div>
						</Step>
					</div>
				</div>

				<div style={{ flex: "none", margin: "0 36px 26px", height: 60, padding: "0 10px 0 24px", display: "flex", alignItems: "center", gap: 18, borderRadius: 999, background: alpha(C.bg, 0.7), border: `1.5px solid ${sent ? C.lineStrong : C.amber}`, boxShadow: sent ? undefined : `0 0 26px ${alpha(C.amber, 0.14)}` }}>
					<Wave t={t} live={speaking} />
					<div style={{ flex: 1, font: `400 20px/1 ${F.ui}`, color: sent || !typed ? C.muted : C.fg, whiteSpace: "nowrap", display: "flex", alignItems: "center" }}>
						{sent || (!typed && t < T.type[0]) ? COPY.placeholder : typed}
						{!sent && t >= T.type[0] - 0.4 ? <span style={{ width: 2, height: 24, marginLeft: 3, background: C.amber, opacity: t > T.type[1] && Math.floor(t * 2.4) % 2 ? 0 : 1 }} /> : null}
					</div>
					<div style={{ width: 42, height: 42, borderRadius: "50%", background: typed && !sent ? C.amber : alpha(C.fg, 0.08), display: "flex", alignItems: "center", justifyContent: "center", transform: `scale(${1 - 0.14 * tween(t, T.send - 0.12, T.send) * (1 - tween(t, T.send, T.send + 0.25))})` }}>
						<svg width={20} height={20} viewBox="0 0 24 24" aria-hidden>
							<path d="M4 12l15-7-5 15-3-6-7-2z" fill="none" stroke={typed && !sent ? C.amberInk : C.muted} strokeWidth={2} strokeLinejoin="round" />
						</svg>
					</div>
				</div>
			</div>

			{/* The rail: the same five steps, lighting up as the chat finishes each. */}
			<div style={{ position: "absolute", left: 0, top: 0, opacity: tween(t, 0.7, 1.5) }}>
				<div style={{ position: "absolute", left: RAIL.from, top: RAIL.y, width: RAIL.to - RAIL.from, height: 1.5, background: C.lineStrong }} />
				<div
					style={{
						position: "absolute",
						left: RAIL.from,
						top: RAIL.y - 0.25,
						height: 2,
						borderRadius: 1,
						background: C.amber,
						width: (RAIL.to - RAIL.from) * T.steps.reduce((sum, at, i) => sum + (i ? tween(t, at - 0.9, at) / (T.steps.length - 1) : 0), 0),
					}}
				/>
				{COPY.steps.map((step, i) => {
					const at = T.steps[i]!;
					const x = RAIL.from + ((RAIL.to - RAIL.from) * i) / (COPY.steps.length - 1);
					const working = tween(t, (i ? T.steps[i - 1]! : T.send) + 0.1, (i ? T.steps[i - 1]! : T.send) + 0.5);
					const done = tween(t, at, at + 0.45);
					const pulse = working * (1 - done) * (0.5 + 0.5 * Math.sin(t * 7));
					return (
						<div key={step.rail} style={{ position: "absolute", left: x, top: RAIL.y }}>
							<div style={{ position: "absolute", left: -22, top: -22, width: 44, height: 44, borderRadius: "50%", border: `1.5px solid ${C.amber}`, opacity: pulse * 0.55, transform: `scale(${0.7 + pulse * 0.3})` }} />
							<div style={{ position: "absolute", left: -13, top: -13, width: 26, height: 26, borderRadius: "50%", background: done > 0 ? "#18231a" : C.card, border: `1.5px solid ${done > 0 ? C.success : working > 0 ? C.amber : C.lineStrong}`, display: "flex", alignItems: "center", justifyContent: "center", transform: `scale(${1 + 0.22 * done * (1 - tween(t, at + 0.2, at + 0.6))})` }}>
								<Check p={done} size={15} stroke={3} />
							</div>
							<div style={{ position: "absolute", left: -120, top: 30, width: 240, textAlign: "center", font: `500 18px/1 ${F.mono}`, whiteSpace: "nowrap", color: C.fg, opacity: 0.42 + 0.58 * Math.max(working, done) }}>
								<span style={{ color: done > 0 || working > 0 ? C.amber : C.muted, marginRight: 10 }}>{String(i + 1).padStart(2, "0")}</span>
								{step.rail}
							</div>
						</div>
					);
				})}
			</div>

			<div style={{ position: "absolute", left: 0, right: 0, top: 886, display: "flex", justifyContent: "center", gap: 18, font: `700 46px/1.1 ${F.display}`, letterSpacing: "-0.02em" }}>
				{COPY.caption.map((part, i) => (
					<Reveal key={part} p={tween(t, T.caption + i * 0.28, T.caption + i * 0.28 + 0.9)}>
						<span style={{ color: i ? C.muted : C.fg }}>{part}</span>
					</Reveal>
				))}
			</div>
		</AbsoluteFill>
	);
};
