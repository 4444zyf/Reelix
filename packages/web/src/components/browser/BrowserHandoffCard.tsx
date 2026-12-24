import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, endpoints } from "../../lib/api";
import type { HandoffDetail, HandoffState } from "../../lib/types";
import { Badge } from "../common/Badge";
import { Spinner } from "../common/States";
import { BrowserHandoffModal, type HandoffManualInputSpec } from "./BrowserHandoffModal";
import { BrowserHandoffPanel } from "./BrowserHandoffPanel";

function isTerminal(state: HandoffState | string | undefined): boolean {
	return state === "completed" || state === "cancelled" || state === "expired" || state === "failed";
}

type FallbackStateKey = "completing" | "completed" | "cancelled" | "expired" | "failed";

function asFallbackState(state: string | undefined): FallbackStateKey {
	switch (state) {
		case "completing":
		case "completed":
		case "cancelled":
		case "expired":
		case "failed":
			return state;
		default:
			return "expired";
	}
}

export type BrowserHandoffCardProps = {
	handoffId: string;
	fallbackTitle?: string;
	fallbackState?: string;
	statusNote?: string;
	autoOpenBuiltin?: boolean;
	openSignal?: number;
	onStateChange?: (state: HandoffState) => void;
	onModalClose?: () => void;
	className?: string;
};

/**
 * Stateful controller wrapping <BrowserHandoffPanel> and <BrowserHandoffModal>.
 * Keeps in sync via SSE invalidation ("browser_handoff") with a 3s polling fallback while open.
 */
export function BrowserHandoffCard({
	handoffId,
	fallbackTitle,
	fallbackState,
	statusNote,
	autoOpenBuiltin = false,
	openSignal,
	onStateChange,
	onModalClose,
	className,
}: BrowserHandoffCardProps) {
	const { t } = useTranslation("activity");
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string>();
	const [modalOpen, setModalOpen] = useState(false);
	const [modalTabId, setModalTabId] = useState<string>();
	const autoStarted = useRef<string | undefined>(undefined);
	const lastReportedState = useRef<HandoffState | undefined>(undefined);

	const query = useQuery({
		queryKey: ["browser-handoff", handoffId],
		queryFn: () => endpoints.browserHandoff(handoffId),
		retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
		refetchInterval: (q) => (q.state.error instanceof ApiError && q.state.error.status === 404) || isTerminal(q.state.data?.state) ? false : 3000,
	});

	const view = query.data;
	const state = view?.state;

	useEffect(() => {
		if (!state || state === lastReportedState.current) return;
		lastReportedState.current = state;
		onStateChange?.(state);
	}, [state, onStateChange]);

	useEffect(() => {
		if (!view) return;
		if (view.tabId && view.state === "active_builtin") setModalTabId(view.tabId);
		if (isTerminal(view.state) || view.state === "active_external") {
			setModalOpen(false);
			setModalTabId(undefined);
		}
	}, [view?.state, view?.tabId]);

	const setView = (next: HandoffDetail) => {
		qc.setQueryData(["browser-handoff", handoffId], next);
		void qc.invalidateQueries({ queryKey: ["inbox"] });
		void qc.invalidateQueries({ queryKey: ["browser-tabs"] });
	};

	const startBuiltin = async () => {
		setBusy(true);
		setActionError(undefined);
		try {
			const res = await endpoints.browserHandoffStartBuiltin(handoffId);
			setView(res.view);
			setModalTabId(res.tabId);
			setModalOpen(true);
		} catch (e) {
			setActionError(e instanceof Error ? e.message : String(e));
			void query.refetch();
		} finally {
			setBusy(false);
		}
	};

	const startExternal = async () => {
		setBusy(true);
		setActionError(undefined);
		setModalOpen(false);
		setModalTabId(undefined);
		try {
			const res = await endpoints.browserHandoffStartExternal(handoffId);
			setView(res.view);
		} catch (e) {
			setActionError(e instanceof Error ? e.message : String(e));
			void query.refetch();
		} finally {
			setBusy(false);
		}
	};

	const submit = async (value: string) => {
		setBusy(true);
		setActionError(undefined);
		try {
			const next = await endpoints.browserHandoffSubmit(handoffId, { value });
			setView(next);
		} catch (e) {
			setActionError(e instanceof Error ? e.message : String(e));
			throw e;
		} finally {
			setBusy(false);
		}
	};

	const confirm = async () => {
		setBusy(true);
		setActionError(undefined);
		try {
			const next = await endpoints.browserHandoffSubmit(handoffId, { confirm: true });
			setView(next);
		} catch (e) {
			setActionError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const complete = async () => {
		setBusy(true);
		setActionError(undefined);
		try {
			const next = await endpoints.browserHandoffComplete(handoffId);
			setView(next);
		} catch (e) {
			setActionError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const cancel = async () => {
		setBusy(true);
		setActionError(undefined);
		setModalOpen(false);
		setModalTabId(undefined);
		try {
			const next = await endpoints.browserHandoffCancel(handoffId);
			setView(next);
		} catch (e) {
			setActionError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	useEffect(() => {
		if (!autoOpenBuiltin || !view) return;
		const key = `${handoffId}:${openSignal ?? 0}`;
		if (autoStarted.current === key) return;
		if (isTerminal(view.state) || !view.modes.includes("builtin") || view.builtinDisabledReason) return;
		autoStarted.current = key;
		if (view.state === "active_builtin" && view.tabId) {
			setModalTabId(view.tabId);
			setModalOpen(true);
		} else if (view.state === "pending") {
			void startBuiltin();
		}
	}, [autoOpenBuiltin, handoffId, openSignal, view?.state, view?.tabId, view?.builtinDisabledReason]);

	if (query.isLoading) {
		return (
			<div className="flex items-center gap-2 rounded-lg border border-line bg-well p-3 text-sm text-muted-foreground">
				<Spinner className="size-4" /> {t("handoff.startingBuiltin")}
			</div>
		);
	}

	if (query.error || !view) {
		const missing = query.error instanceof ApiError && query.error.status === 404;
		if (missing) {
			const terminalState = asFallbackState(fallbackState);
			const tone = terminalState === "completed" ? "success" : terminalState === "failed" ? "danger" : terminalState === "expired" ? "warning" : "muted";
			return (
				<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-well p-3">
					<span className="font-medium">{fallbackTitle ?? t("handoff.state.expired")}</span>
					<Badge tone={tone}>{t(`handoff.state.${terminalState}`)}</Badge>
				</div>
			);
		}
		return (
			<div role="alert" className="rounded-lg border border-line bg-destructive/10 p-3 text-sm text-destructive-foreground">
				{query.error instanceof Error ? query.error.message : String(query.error)}
			</div>
		);
	}

	const manualCb = view.external?.callbacks.find((cb): cb is Extract<typeof cb, { kind: "manual_input" }> => cb.kind === "manual_input");
	const manualInput: HandoffManualInputSpec | undefined = manualCb
		? { label: manualCb.label, placeholder: manualCb.placeholder, secret: manualCb.secret, hint: manualCb.hint }
		: undefined;
	const errorText = actionError ?? view.error;

	return (
		<>
			<BrowserHandoffPanel
				title={view.title}
				description={view.description}
				state={view.state}
				modes={view.modes}
				recommendedMode={view.recommendedMode}
				builtinDisabledReason={view.builtinDisabledReason}
				external={view.external}
				error={errorText}
				busy={busy}
				statusNote={statusNote}
				onStartBuiltin={view.modes.includes("builtin") ? startBuiltin : undefined}
				onStartExternal={view.modes.includes("external") ? startExternal : undefined}
				onSubmit={submit}
				onConfirm={confirm}
				onCancel={cancel}
				className={className}
			/>
			<BrowserHandoffModal
				open={modalOpen && !isTerminal(view.state)}
				title={view.title}
				description={view.description}
				tabId={modalTabId ?? view.tabId}
				handoffId={view.id}
				ephemeral={view.builtin?.ephemeral === true}
				allowManualConfirm={view.builtin?.allowManualConfirm === true}
				canSwitchExternal={view.modes.includes("external")}
				manualInput={manualInput}
				busy={busy}
				error={errorText}
				onClose={() => {
					setModalOpen(false);
					onModalClose?.();
				}}
				onComplete={complete}
				onCancel={cancel}
				onSwitchExternal={startExternal}
				onSubmitManual={submit}
			/>
		</>
	);
}
