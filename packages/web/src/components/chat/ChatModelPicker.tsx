import { useQuery } from "@tanstack/react-query";
import { Check, ChevronLeft, ChevronRight, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { endpoints } from "../../lib/api";
import { useChat } from "../../lib/chat";
import { THINKING_LEVELS, formatModelSpec, modelDisplayName, modelLabel, modelProvider, parseModelSpec, type ThinkingLevel } from "../../lib/models";
import { ModelAvatar } from "../common/ModelAvatar";
import { useModelFacts, useProviderNames } from "../settings/modelFacts";

function clampThinking(supported: readonly ThinkingLevel[], requested: ThinkingLevel): ThinkingLevel {
	if (supported.includes(requested)) return requested;
	const index = THINKING_LEVELS.indexOf(requested);
	const isSupported = (level: ThinkingLevel) => supported.includes(level);
	return THINKING_LEVELS.slice(index + 1).find(isSupported)
		?? THINKING_LEVELS.slice(0, index).findLast(isSupported)
		?? supported[0]!;
}

export function useChatModelState() {
	const { t } = useTranslation("chat");
	const { t: tSettings } = useTranslation("settings");
	const { activeId, thread, modelSpec, setModelSpec, sending, updatingModel } = useChat();
	const { data: status } = useQuery({ queryKey: ["status"], queryFn: endpoints.status, staleTime: 30_000 });
	const providerName = useProviderNames();
	const facts = useModelFacts();
	const capabilities = (id: string): { known: boolean; levels: readonly ThinkingLevel[] | undefined } => {
		const info = facts(id);
		if (info) return { known: true, levels: info.thinkingLevels };
		const fromStatus = status?.model.thinkingLevels;
		if (fromStatus && id in fromStatus) {
			const levels = fromStatus[id];
			return { known: true, levels: levels && levels.length > 0 ? levels : undefined };
		}
		return { known: false, levels: undefined };
	};
	const raw = status?.model.roles.chat?.own?.length ? status.model.roles.chat.own : (status?.model.roles.chat?.uses ?? []);
	const candidates = new Map<string, { id: string; defaultThinking?: ThinkingLevel }>();
	for (const spec of raw) {
		const { id, thinking } = parseModelSpec(spec);
		if (status?.models.includes(id) && !candidates.has(id)) candidates.set(id, { id, defaultThinking: thinking });
	}
	const first = candidates.values().next().value;
	if (!first) return null;

	const saved = modelSpec ? parseModelSpec(modelSpec) : undefined;
	const fromSaved = Boolean(saved && candidates.has(saved.id));
	const selectedId = fromSaved ? saved!.id : first.id;
	const rawThinking = fromSaved ? saved!.thinking : first.defaultThinking;
	const restingIds = new Set([...(status?.model.roles.chat?.resting ?? []), ...(status?.model.rests.map((r) => r.model) ?? [])].map((m) => parseModelSpec(m).id));
	const isResting = restingIds.has(selectedId);
	const fallback = isResting ? Array.from(candidates.values()).find((c) => !restingIds.has(c.id)) : undefined;
	const restingNote = isResting
		? (fallback ? t("composer.modelRestingFallback", { fallback: modelDisplayName(fallback.id, providerName) }) : t("composer.modelResting"))
		: undefined;

	const supported = capabilities(selectedId).levels;
	const showThinking = Boolean(supported && supported.length > 1);
	let selectedThinking: ThinkingLevel | undefined;
	if (showThinking && rawThinking !== undefined) {
		if (supported!.includes(rawThinking)) selectedThinking = rawThinking;
		else if (!fromSaved) selectedThinking = clampThinking(supported!, rawThinking);
	}
	const stops: { value: ThinkingLevel | undefined; label: string }[] = showThinking ? [
		{ value: undefined, label: tSettings("models.thinkingLevel.default") },
		...supported!.map((value) => ({ value, label: tSettings(`models.thinkingLevel.${value}`) })),
	] : [];
	const blocked = Boolean(thread?.running || sending || (!!activeId && thread?.row?.kind !== "chat"));

	return { activeId, blocked, updatingModel, modelSpec, setModelSpec, providerName, capabilities, candidates, first, fromSaved, selectedId, selectedThinking, restingIds, restingNote, showThinking, stops };
}

type View = "effort" | "models";

const iconButton = "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const modelRow = "flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const thumbRadius = 18;

export function ChatModelPicker({ state }: { state: NonNullable<ReturnType<typeof useChatModelState>> }) {
	const { t } = useTranslation("chat");
	const { activeId, blocked, updatingModel, modelSpec, setModelSpec, providerName, capabilities, candidates, first, fromSaved, selectedId, selectedThinking, restingIds, restingNote, showThinking, stops } = state;
	const [view, setView] = useState<View | null>(null);
	const [position, setPosition] = useState<CSSProperties>();
	const [dragIndex, setDragIndex] = useState<number | null>(null);
	const drag = useRef<number | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popoverRef = useRef<HTMLDivElement>(null);
	const firstControlRef = useRef<HTMLElement | null>(null);
	// Restore the effort view after a write from this picker finishes.
	const ownUpdate = useRef(false);
	const restoreFocus = useRef(false);
	const disabled = blocked || updatingModel;
	const open = view !== null && !disabled;
	const panelView = view === "effort" && showThinking ? "effort" : "models";
	const selectedIndex = Math.max(0, stops.findIndex((stop) => stop.value === selectedThinking));
	const lastIndex = stops.length - 1;
	const displayIndex = Math.min(dragIndex ?? selectedIndex, lastIndex);
	const pct = lastIndex > 0 ? displayIndex / lastIndex : 0;
	const fullName = modelDisplayName(selectedId, providerName);
	const triggerLabel = showThinking ? `${fullName} · ${stops[selectedIndex]?.label}` : fullName;
	const providersByLabel = new Map<string, string>();
	const hasDuplicateLabels = Array.from(candidates.keys()).some((id) => {
		const label = modelLabel(id);
		const provider = modelProvider(id);
		const previous = providersByLabel.get(label);
		providersByLabel.set(label, provider);
		return previous !== undefined && previous !== provider;
	});

	const close = useCallback((focusTrigger = false) => {
		drag.current = null;
		setDragIndex(null);
		setView(null);
		if (focusTrigger) {
			if (triggerRef.current?.disabled) restoreFocus.current = true;
			else triggerRef.current?.focus({ preventScroll: true });
		}
	}, []);

	useLayoutEffect(() => {
		if (disabled) {
			if (blocked || !ownUpdate.current) close();
			return;
		}
		ownUpdate.current = false;
		if (restoreFocus.current) {
			restoreFocus.current = false;
			if (document.activeElement === document.body) triggerRef.current?.focus({ preventScroll: true });
		}
	}, [blocked, close, disabled]);

	useLayoutEffect(() => {
		if (!open) return;
		const updatePosition = () => {
			const rect = triggerRef.current?.getBoundingClientRect();
			const popover = popoverRef.current;
			if (!rect || !popover) return;
			const padding = 12;
			const gap = 8;
			const width = document.documentElement.clientWidth;
			const height = window.innerHeight;
			const above = Math.min(rect.top - gap, height - padding);
			const below = Math.max(rect.bottom + gap, padding);
			const placeBelow = above - padding < 160 && height - padding - below > above - padding;
			setPosition({
				left: Math.max(padding, Math.min(rect.left, width - popover.offsetWidth - padding)),
				...(placeBelow ? { top: below, maxHeight: height - padding - below } : { bottom: height - above, maxHeight: Math.max(0, above - padding) }),
			});
		};
		updatePosition();
		window.addEventListener("resize", updatePosition);
		window.addEventListener("scroll", updatePosition, true);
		return () => {
			window.removeEventListener("resize", updatePosition);
			window.removeEventListener("scroll", updatePosition, true);
		};
	}, [open, restingNote]);

	useLayoutEffect(() => {
		if (open) firstControlRef.current?.focus({ preventScroll: true });
	}, [open, panelView]);

	useEffect(() => {
		if (view === null) return;
		const onOutsidePointer = (e: globalThis.PointerEvent) => {
			if (e.target instanceof Node && !triggerRef.current?.contains(e.target) && !popoverRef.current?.contains(e.target)) close();
		};
		const onEscape = (e: globalThis.KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.stopPropagation();
			e.preventDefault();
			close(true);
		};
		document.addEventListener("pointerdown", onOutsidePointer, true);
		document.addEventListener("keydown", onEscape, true);
		return () => {
			document.removeEventListener("pointerdown", onOutsidePointer, true);
			document.removeEventListener("keydown", onEscape, true);
		};
	}, [close, view]);

	const changeSpec = (spec: string | null, nextView: View | null) => {
		ownUpdate.current = Boolean(activeId) && nextView !== null;
		if (nextView === null) {
			restoreFocus.current = Boolean(activeId);
			close(true);
		} else {
			setView(nextView);
		}
		void setModelSpec(spec);
	};
	const commitEffort = (index: number) => {
		const stop = stops[index];
		if (stop && stop.value !== selectedThinking) changeSpec(formatModelSpec(selectedId, stop.value), "effort");
	};
	const pointerIndex = (e: PointerEvent<HTMLDivElement>) => {
		const rect = e.currentTarget.getBoundingClientRect();
		const fraction = (e.clientX - rect.left - thumbRadius) / Math.max(1, rect.width - 2 * thumbRadius);
		return Math.min(lastIndex, Math.max(0, Math.round(fraction * lastIndex)));
	};
	const cancelDrag = (e: PointerEvent<HTMLDivElement>) => {
		if (drag.current !== e.pointerId) return;
		drag.current = null;
		setDragIndex(null);
		if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
	};
	const endDrag = (e: PointerEvent<HTMLDivElement>) => {
		if (drag.current !== e.pointerId) return;
		const index = pointerIndex(e);
		cancelDrag(e);
		commitEffort(index);
	};

	return (
		<>
			<button
				type="button"
				ref={triggerRef}
				disabled={disabled}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-label={triggerLabel}
				title={triggerLabel}
				className="inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/70 bg-surface-hover/80 px-3 text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
				onClick={() => open ? close() : setView(showThinking ? "effort" : "models")}
			>
				<ModelAvatar model={selectedId} className="size-3.5 shrink-0" />
				<span className="truncate font-medium text-foreground">{hasDuplicateLabels ? fullName : modelLabel(selectedId)}</span>
				{showThinking && <span className="shrink-0 text-muted-foreground">{stops[selectedIndex]?.label}</span>}
				{restingNote && <span className="size-1.5 shrink-0 rounded-full bg-warning" />}
			</button>
			{open && createPortal(
				<div
					ref={popoverRef}
					role="dialog"
					aria-label={panelView === "effort" ? t("composer.thinking") : t("composer.selectModel")}
					className="fixed z-50 w-72 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-2xl border border-border bg-popover p-3 text-popover-foreground shadow-xl"
					style={position}
				>
					{panelView === "effort" ? (
						<>
							<div className="grid grid-cols-[1.75rem_minmax(0,1fr)_1.75rem] items-start gap-1">
								<SlidersHorizontal className="mt-1 size-4 text-muted-foreground" aria-hidden />
								<div className="flex min-w-0 flex-col items-center text-center">
									<span className="text-base font-semibold leading-tight text-primary">{stops[displayIndex]?.label}</span>
									<button type="button" aria-label={t("composer.model")} className="inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setView("models")}>
										<ModelAvatar model={selectedId} className="size-3.5 shrink-0" />
										<span className="truncate">{modelLabel(selectedId)}</span>
										<ChevronRight className="size-3.5 shrink-0" />
									</button>
									<span className="max-w-full truncate text-[11px] text-muted-foreground/80">{providerName(modelProvider(selectedId))}</span>
								</div>
								<button type="button" className={iconButton} aria-label={t("composer.resetModel")} title={t("composer.resetModel")} disabled={!modelSpec} onClick={() => changeSpec(null, null)}>
									<RotateCcw className="size-4" />
								</button>
							</div>
							{restingNote && <div className="mt-2 rounded-lg bg-warning/10 px-2.5 py-1.5 text-center text-[11px] text-warning wrap-anywhere">{restingNote}</div>}
							<div
								ref={(el) => { firstControlRef.current = el; }}
								role="slider"
								tabIndex={0}
								aria-label={t("composer.thinking")}
								aria-valuemin={0}
								aria-valuemax={lastIndex}
								aria-valuenow={displayIndex}
								aria-valuetext={stops[displayIndex]?.label}
								className="relative mt-3 h-9 w-full cursor-pointer touch-none select-none rounded-full border border-border/60 bg-well focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
								onPointerDown={(e) => {
									if (e.button !== 0 || drag.current !== null || lastIndex < 1) return;
									e.stopPropagation();
									e.currentTarget.focus({ preventScroll: true });
									e.currentTarget.setPointerCapture(e.pointerId);
									drag.current = e.pointerId;
									setDragIndex(pointerIndex(e));
								}}
								onPointerMove={(e) => {
									if (drag.current !== e.pointerId) return;
									setDragIndex(pointerIndex(e));
								}}
								onPointerUp={endDrag}
								onPointerCancel={cancelDrag}
								onLostPointerCapture={cancelDrag}
								onKeyDown={(e) => {
									let index;
									switch (e.key) {
										case "ArrowLeft":
										case "ArrowDown": index = Math.max(0, selectedIndex - 1); break;
										case "ArrowRight":
										case "ArrowUp": index = Math.min(lastIndex, selectedIndex + 1); break;
										case "Home": index = 0; break;
										case "End": index = lastIndex; break;
										default: return;
									}
									e.preventDefault();
									if (drag.current === null) commitEffort(index);
								}}
							>
								<span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 rounded-full bg-primary" style={{ width: `calc(36px + (100% - 36px) * ${pct})` }} />
								{stops.map((stop, i) => i !== displayIndex && (
									<span key={stop.value ?? "default"} aria-hidden className={`pointer-events-none absolute top-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${i < displayIndex ? "bg-primary-foreground/60" : "bg-muted-foreground/45"}`} style={{ left: `calc(18px + (100% - 36px) * ${lastIndex > 0 ? i / lastIndex : 0})` }} />
								))}
								<span aria-hidden className="pointer-events-none absolute top-1/2 size-8 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-md ring-1 ring-black/15" style={{ left: `calc(18px + (100% - 36px) * ${pct})` }} />
							</div>
						</>
					) : (
						<>
							<div className="mb-1.5 flex items-center gap-1">
								{showThinking && <button type="button" className={iconButton} aria-label={t("composer.back")} onClick={() => setView("effort")}><ChevronLeft className="size-4" /></button>}
								<h2 className="px-1 text-xs font-medium text-muted-foreground">{t("composer.selectModel")}</h2>
							</div>
							<div className="max-h-64 space-y-0.5 overflow-y-auto overscroll-contain">
								<button type="button" ref={(el) => { firstControlRef.current = el; }} className={modelRow} onClick={() => changeSpec(null, null)}>
									<span className="min-w-0 flex-1">
										<span className="block truncate text-sm font-medium">{t("composer.modelDefault")}</span>
										<span className="block truncate text-[11px] text-muted-foreground">{t("composer.modelDefaultHint", { model: modelDisplayName(first.id, providerName) })}</span>
									</span>
									{!modelSpec && <Check className="size-4 shrink-0 text-primary" />}
								</button>
								<div className="my-1 h-px bg-border/60" />
								{Array.from(candidates.values(), (c) => (
									<button key={c.id} type="button" className={modelRow} onClick={() => {
										const cap = capabilities(c.id);
										const nextShowThinking = Boolean(cap.levels && cap.levels.length > 1);
										if (fromSaved && selectedId === c.id) {
											if (nextShowThinking) setView("effort");
											else close(true);
											return;
										}
										const nextThinking = c.defaultThinking && (!cap.known || Boolean(cap.levels?.includes(c.defaultThinking)))
											? c.defaultThinking
											: undefined;
										changeSpec(formatModelSpec(c.id, nextThinking), nextShowThinking ? "effort" : null);
									}}>
										<ModelAvatar model={c.id} className="size-4 shrink-0" />
										<span className="min-w-0 flex-1">
											<span className="block truncate text-sm font-medium">{modelLabel(c.id)}</span>
											<span className="block truncate text-[11px] text-muted-foreground">
												{providerName(modelProvider(c.id))}
												{restingIds.has(c.id) && <span className="text-warning"> · {t("composer.modelResting")}</span>}
											</span>
										</span>
										{fromSaved && selectedId === c.id && <Check className="size-4 shrink-0 text-primary" />}
									</button>
								))}
							</div>
						</>
					)}
				</div>,
				document.body,
			)}
		</>
	);
}
