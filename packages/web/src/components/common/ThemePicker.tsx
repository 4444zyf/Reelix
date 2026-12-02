import { Check, Languages, MonitorSmartphone, Palette } from "lucide-react";
import { useTranslation } from "react-i18next";
import { LANGUAGES } from "../../lib/i18n";
import { type ThemeManifest, findTheme, localized, resolve, themeAttrs, useTheme } from "../../lib/theme";
import { cn } from "../../lib/utils";
import { Searchable, Section } from "../settings/form";
import { Badge } from "./Badge";
import { useChangeLanguage } from "./LanguageMenu";

/** A miniature of a theme drawn with its own tokens (the theme attributes scope them). */
function Miniature({ id }: { id: string }) {
	return (
		<span aria-hidden {...themeAttrs(id)} className="ambient pointer-events-none flex h-28 overflow-hidden rounded-md border border-line text-foreground">
			<span className="flex w-8 flex-col items-center gap-1.5 border-r border-line pt-2">
				<span className="display text-[11px] leading-none text-primary">R</span>
				<span className="h-3 w-4 rounded-sm bg-nav-active" />
				<span className="h-1 w-3 rounded bg-muted-foreground/40" />
				<span className="h-1 w-3 rounded bg-muted-foreground/40" />
			</span>
			<span className="flex flex-1 flex-col gap-1.5 p-2">
				<span className="user-msg ml-auto px-2 py-0.5 text-[8px] leading-tight">
					<span className="user-text">Sintel 2010</span>
				</span>
				<span className="feature flex gap-2 p-1.5">
					<span className="h-10 w-7 shrink-0 rounded-sm bg-gradient-to-b from-info/70 to-background" />
					<span className="block min-w-0">
						<span className="display block text-[13px] leading-none">Sintel</span>
						<span className="mt-1 block text-[7px] text-muted-foreground">2010 · 15 min</span>
						<span className="mt-1 block h-1 w-16 overflow-hidden rounded bg-muted">
							<span className="block h-full w-2/3 bg-primary" />
						</span>
					</span>
				</span>
				<span className="raised mt-auto block h-3.5 rounded-[min(var(--radius-control),0.5rem)]" />
			</span>
		</span>
	);
}

/** One theme as a native radio button (arrow keys move between themes; one Tab stop for the group), drawn as a card. */
function ThemeCard({ id, name, description, on, onPick, installed, footnote }: { id: string; name: string; description: string; on: boolean; onPick: () => void; installed?: boolean; footnote?: string }) {
	const { t } = useTranslation("appearance");
	return (
		<label className={cn("cursor-pointer rounded-lg border p-2 text-left transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background", on ? "border-primary ring-1 ring-primary" : "border-border hover:border-muted-foreground")}>
			<input type="radio" name="theme" value={id} checked={on} onChange={onPick} className="sr-only focus-visible:outline-none" />
			<Miniature id={id} />
			<span className="mt-2 flex items-center gap-1.5 px-0.5">
				{footnote && <MonitorSmartphone className="h-3.5 w-3.5 text-muted-foreground" />}
				<span className="text-sm font-semibold">{name}</span>
				{installed && <Badge tone="muted">{t("installed")}</Badge>}
				{on && <Check className="ml-auto h-4 w-4 text-primary" />}
			</span>
			<span className="block px-0.5 text-xs text-muted-foreground">{footnote ?? description}</span>
		</label>
	);
}

function ThemePicker() {
	const { t } = useTranslation("appearance");
	const { choice, themes, setTheme } = useTheme();
	const name = (m?: ThemeManifest) => localized(m?.name) || m?.id || "";
	return (
		<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
			{themes.map((m) => (
				<ThemeCard key={m.id} id={m.id} name={name(m)} description={[localized(m.description), m.installed && m.author ? `— ${m.author}` : ""].filter(Boolean).join(" ")} on={choice === m.id} installed={m.installed} onPick={() => setTheme(m.id)} />
			))}
			<ThemeCard id={resolve("auto")} name={t("matchDevice")} description="" footnote={t("matchDeviceDescription", { dark: name(findTheme("marquee")), light: name(findTheme("paper")) })} on={choice === "auto"} onPick={() => setTheme("auto")} />
		</div>
	);
}

/** The four languages as native radio buttons, drawn as pills. */
function LanguagePicker() {
	const { i18n } = useTranslation("appearance");
	const pick = useChangeLanguage();
	return (
		<div className="flex flex-wrap gap-2">
			{LANGUAGES.map((l) => {
				const on = i18n.language === l.id;
				return (
					<label key={l.id} lang={l.html} className={cn("cursor-pointer rounded-control border px-4 py-2 text-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background", on ? "border-primary bg-primary/10 font-semibold text-foreground" : "border-border text-muted-foreground hover:text-foreground")}>
						<input type="radio" name="language" value={l.id} checked={on} onChange={() => void pick(l.id)} className="sr-only focus-visible:outline-none" />
						{l.native}
					</label>
				);
			})}
		</div>
	);
}

/**
 * Settings → Appearance: language and theme, each a group of radio buttons under its legend (one Tab stop, arrow
 * keys between the choices), its help under the legend as in every other row.
 */
export function AppearanceSection() {
	const { t } = useTranslation("appearance");
	return (
		<Section id="appearance" icon={<Palette />} title={t("title")} description={t("description")}>
			<Searchable text={[t("language"), t("languageHint")]}>
				<fieldset className="space-y-2" aria-describedby="language-hint">
					<legend className="flex items-center gap-2 text-sm font-medium">
						<Languages className="h-4 w-4 text-primary" />
						{t("language")}
					</legend>
					<p id="language-hint" className="text-xs text-muted-foreground">
						{t("languageHint")}
					</p>
					<LanguagePicker />
				</fieldset>
			</Searchable>
			<Searchable text={[t("theme"), t("makeYourOwn")]}>
				<fieldset className="space-y-2" aria-describedby="theme-hint">
					<legend className="flex items-center gap-2 text-sm font-medium">
						<Palette className="h-4 w-4 text-primary" />
						{t("theme")}
					</legend>
					<p id="theme-hint" className="text-xs text-muted-foreground">
						{t("makeYourOwn")}
					</p>
					<ThemePicker />
				</fieldset>
			</Searchable>
		</Section>
	);
}
