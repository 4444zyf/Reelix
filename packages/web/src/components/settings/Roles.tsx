import { Fragment, useState } from "react";
import { useTranslation } from "react-i18next";
import { failureReason } from "../common/ModelFailure";
import { ModelAvatar } from "../common/ModelAvatar";
import { Badge } from "../common/Badge";
import { intlLocale } from "../../lib/i18n";
import { modelDisplayName, modelLabel, modelProvider, parseModelSpec } from "../../lib/models";
import type { ModelFailure } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Select } from "../ui/select";
import { Sheet } from "../ui/sheet";
import { type ConfigDraft, Searchable, Technical } from "./form";
import { useProviderNames } from "./modelFacts";
import { ModelPicker } from "./ModelPicker";
import { ModelTest } from "./ModelSetup";

export const ROLES = ["chat", "background", "glossary", "translate", "review"] as const;
export type Role = (typeof ROLES)[number];
/** The role each one uses until it is given its own list (docs/models.md, "Roles"). */
const INHERITS = { background: "chat", glossary: "background", translate: "background", review: "translate" } as const;
const DEPTH: Record<Role, number> = { chat: 0, background: 1, glossary: 2, translate: 2, review: 3 };

type RoleState = { own: string[]; uses: string[]; resting: string[] };
type Rest = { model: string; until: string } & ModelFailure;
export type ModelsStatus = { roles: Partial<Record<Role, RoleState>>; rests: Rest[] };

const path = (r: Role) => `models.roles.${r}`;

/** A model resting after a failure: why, and from when it is tried again. */
function RestingNote({ model, rest }: { model: string; rest?: Rest }) {
	const { t } = useTranslation("settings");
	const { t: tm } = useTranslation("models");
	const providerName = useProviderNames();
	const { id, thinking } = parseModelSpec(model);
	const label = modelDisplayName(id, providerName) + (thinking ? ` (${t(`models.thinkingLevel.${thinking}`)})` : "");
	return (
		<Badge tone="warning" className="whitespace-normal">
			{rest ? t("models.restingWhy", { model: label, reason: failureReason(tm, rest), until: new Date(rest.until).toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit" }) }) : t("models.resting", { models: label })}
		</Badge>
	);
}

/** A role's models as chips joined by "then". */
function Chain({ models, faded }: { models: string[]; faded?: boolean }) {
	const { t } = useTranslation("settings");
	const providerName = useProviderNames();
	return (
		<span className={cn("flex flex-wrap items-center gap-1.5", faded && "opacity-60")}>
			{models.map((m, i) => {
				const { id, thinking } = parseModelSpec(m);
				return (
					<Fragment key={`${m}-${i}`}>
						{i > 0 && <span className="text-xs text-muted-foreground">{t("models.then")}</span>}
						<span title={m} className="inline-flex items-center gap-1.5 rounded-control border border-line bg-surface-hover py-0.5 pl-0.5 pr-2.5 text-sm font-medium">
							<ModelAvatar model={id} className="size-5" />
							{modelLabel(id)}
							<span className="text-xs font-normal text-muted-foreground">{providerName(modelProvider(id))}</span>
							{thinking && <span className="text-xs font-normal text-muted-foreground">· {t(`models.thinkingLevel.${thinking}`)}</span>}
						</span>
					</Fragment>
				);
			})}
		</span>
	);
}

/**
 * "Who does what" (docs/models-page.md, direction A): one row per role, indented under the role it inherits from,
 * with its models in order, or its parent's models faded with "Same as …" while it has none of its own.
 * Edit opens the role's sheet.
 */
export function RoleTable({ draft, status, onEdit }: { draft: ConfigDraft; status?: ModelsStatus; onEdit: (r: Role) => void }) {
	const { t } = useTranslation("settings");
	const providerName = useProviderNames();
	return (
		<div className="surface-card divide-y divide-line rounded-lg">
			{ROLES.map((r) => {
				const own = (draft.get(path(r)) as string[] | undefined) ?? [];
				const state = status?.roles[r];
				const uses = state?.uses ?? [];
				const resting = (state?.resting ?? []).filter((m) => r === "chat" || own.includes(m));
				const inherits = r !== "chat" && !own.length;
				const name = t(`models.role.${r}`);
				return (
					<Searchable key={r} text={[name, t(`models.roleHelp.${r}`), ...own, ...uses.map(modelLabel), ...uses.map((m) => providerName(modelProvider(m))), ...own.map((m) => providerName(modelProvider(m)))]} attention={r === "chat" && !uses.length}>
						<div id={`field-${path(r)}`} className="grid scroll-mt-48 gap-x-6 gap-y-2 px-4 py-3.5 md:grid-cols-[minmax(0,17rem)_minmax(0,1fr)_auto] md:items-center">
							<div className="min-w-0" style={{ paddingInlineStart: `${DEPTH[r] * 1.1}rem` }}>
								<p className="text-sm font-semibold">
									{DEPTH[r] > 0 && (
										<span aria-hidden className="mr-1 text-muted-foreground">
											↳
										</span>
									)}
									{name}
								</p>
								<p className="text-xs text-muted-foreground">{t(`models.roleSummary.${r}`)}</p>
								<Technical>{path(r)}</Technical>
							</div>
							<div className="min-w-0 space-y-1.5">
								{inherits ? (
									<span className="inline-flex max-w-full flex-wrap items-center gap-2 rounded-md border border-dashed border-input px-3 py-1.5 text-sm text-muted-foreground">
										{t("models.sameAs", { role: t(`models.role.${INHERITS[r]}`) })}
										<Chain models={uses} faded />
									</span>
								) : own.length ? (
									<Chain models={own} />
								) : uses.length ? (
									<span className="inline-flex max-w-full flex-wrap items-center gap-2 rounded-md border border-dashed border-input px-3 py-1.5 text-sm text-muted-foreground">
										{t("models.piDefault")}
										<Chain models={uses} faded />
									</span>
								) : (
									<span className="text-sm text-warning">{t("models.chatNone")}</span>
								)}
								{resting.map((m) => (
									<RestingNote key={m} model={m} rest={status?.rests.find((x) => x.model === m || parseModelSpec(x.model).id === parseModelSpec(m).id)} />
								))}
								{draft.errors[path(r)] && <p className="text-xs text-destructive-foreground">{draft.errors[path(r)]}</p>}
							</div>
							<Button type="button" size="sm" variant={inherits ? "ghost" : "outline"} className="justify-self-start md:justify-self-end" aria-label={t(inherits ? "models.chooseOwnFor" : "models.editRole", { role: name })} onClick={() => onEdit(r)}>
								{t(inherits ? "models.chooseOwn" : "models.edit")}
							</Button>
						</div>
					</Searchable>
				);
			})}
		</div>
	);
}

/**
 * One role's models in a side sheet: the ordered picker with each model's facts and the other roles that use it.
 * Save saves the page's form; Cancel puts the role back as it was when the sheet opened.
 */
export function RoleSheet({ role, draft, models, onClose }: { role?: Role; draft: ConfigDraft; models: string[]; onClose: () => void }) {
	const { t } = useTranslation(["settings", "common"]);
	const [before, setBefore] = useState<{ role: Role; value: unknown }>();
	if (role && before?.role !== role) setBefore({ role, value: draft.get(path(role)) });
	const value = role ? ((draft.get(path(role)) as string[] | undefined) ?? []) : [];
	const name = role ? t(`models.role.${role}`) : "";
	const own = (r: Role) => (draft.get(path(r)) as string[] | undefined) ?? [];
	// "Chat #1": where else a model is listed, and its place there.
	const usedBy = (m: string) =>
		ROLES.filter((r) => r !== role && own(r).some((x) => parseModelSpec(x).id === m)).map((r) => {
			const list = own(r);
			const idx = list.findIndex((x) => parseModelSpec(x).id === m);
			return list.length > 1 ? t("models.usedRank", { role: t(`models.role.${r}`), n: idx + 1 }) : t(`models.role.${r}`);
		});
	const cancel = () => {
		if (role && before?.role === role) draft.set(path(role), before.value);
		setBefore(undefined);
		onClose();
	};
	return (
		<Sheet
			open={!!role}
			onOpenChange={(o) => !o && cancel()}
			title={name}
			description={role && `${t(`models.roleHelp.${role}`)} ${t("models.triedInOrder")}`}
			footer={
				<>
					{role && role !== "chat" && value.length > 0 && (
						<Button type="button" variant="ghost" className="mr-auto" onClick={() => draft.set(path(role), undefined)}>
							{t("models.useSame", { role: t(`models.role.${INHERITS[role]}`) })}
						</Button>
					)}
					<Button type="button" variant="ghost" onClick={cancel}>
						{t("form.cancel")}
					</Button>
					<Button
						type="button"
						disabled={draft.busy}
						onClick={async () => {
							if (draft.dirty) await draft.save();
							setBefore(undefined);
							onClose();
						}}
					>
						{t("common:actions.save")}
					</Button>
				</>
			}
		>
			{role && <ModelPicker models={models} value={value} role={name} onChange={(v) => draft.set(path(role), v.length ? v : undefined)} unknownNote={t("models.notAvailable")} usedBy={usedBy} />}
		</Sheet>
	);
}

/** "Test a role": one short question through the role chosen. */
export function TestSheet({ open, onClose, disabled }: { open: boolean; onClose: () => void; disabled: boolean }) {
	const { t } = useTranslation("settings");
	const [role, setRole] = useState<Role>("chat");
	return (
		<Sheet open={open} onOpenChange={(o) => !o && onClose()} title={t("models.testRole")} description={t("models.testRoleHelp")} className="max-w-lg">
			<div className="space-y-3">
				<Select id="test-role" aria-label={t("models.testRole")} value={role} onValueChange={(v) => setRole(v as Role)} className="w-auto max-w-full sm:w-64" options={ROLES.map((r) => ({ value: r, label: t(`models.role.${r}`) }))} />
				<ModelTest key={role} role={role} disabled={disabled} />
			</div>
		</Sheet>
	);
}
