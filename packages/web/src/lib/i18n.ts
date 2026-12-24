import i18n from "i18next";
import { initReactI18next } from "react-i18next";

/**
 * The languages Reelix speaks. Strings live in src/locales/<lang>/<namespace>.json; English is the
 * reference (keys are type-checked against it, scripts/check-locales.mjs checks the others match).
 */
export const LANGUAGES = [
	{ id: "en", native: "English", html: "en", intl: "en" },
	{ id: "zh", native: "简体中文", html: "zh-CN", intl: "zh-CN" },
	{ id: "fr", native: "Français", html: "fr", intl: "fr" },
	{ id: "ru", native: "Русский", html: "ru", intl: "ru" },
] as const;

export type Lang = (typeof LANGUAGES)[number]["id"];
export const NAMESPACES = ["common", "nav", "appearance", "chat", "media", "library", "settings", "activity", "doctor", "models", "filmnight", "trackers"] as const;

const KEY = "reelix.lang";
const ids = LANGUAGES.map((l) => l.id) as string[];
export const isLang = (v: unknown): v is Lang => typeof v === "string" && ids.includes(v);

/** zh-TW, zh-Hans… → zh; fr-CA → fr; anything else → undefined. */
export function matchLang(tag: string | null | undefined): Lang | undefined {
	const base = tag?.toLowerCase().split(/[-_]/)[0];
	return isLang(base) ? base : undefined;
}

function initial(): Lang {
	try {
		const saved = localStorage.getItem(KEY);
		if (isLang(saved)) return saved;
	} catch {
		/* no storage */
	}
	for (const tag of navigator.languages ?? [navigator.language]) {
		const l = matchLang(tag);
		if (l) return l;
	}
	return "en";
}

const enFiles = import.meta.glob("../locales/en/*.json", { eager: true, import: "default" }) as Record<string, Record<string, unknown>>;
const lazyFiles = import.meta.glob(["../locales/*/*.json", "!../locales/en/*.json"], { import: "default" }) as Record<string, () => Promise<Record<string, unknown>>>;
const loadedLangs = new Set<Lang>(["en"]);
const loadingLangs = new Map<Lang, Promise<void>>();
const resources: { en: Record<string, Record<string, unknown>> } = { en: {} };
for (const [path, data] of Object.entries(enFiles)) {
	const m = /locales\/en\/([^/]+)\.json$/.exec(path);
	if (m) resources.en[m[1]!] = data;
}

export async function ensureLanguage(l: Lang): Promise<void> {
	if (loadedLangs.has(l)) return;
	const pending = loadingLangs.get(l);
	if (pending) return pending;
	const task = (async () => {
		const prefix = `/locales/${l}/`;
		const entries = Object.entries(lazyFiles).filter(([path]) => path.includes(prefix));
		await Promise.all(
			entries.map(async ([path, load]) => {
				const m = /locales\/[^/]+\/([^/]+)\.json$/.exec(path);
				if (!m) return;
				const data = await load();
				i18n.addResourceBundle(l, m[1]!, data, true, true);
			}),
		);
		loadedLangs.add(l);
		loadingLangs.delete(l);
	})();
	loadingLangs.set(l, task);
	return task;
}

export const langInfo = (l: string) => LANGUAGES.find((x) => x.id === l) ?? LANGUAGES[0];

function reflect(l: string) {
	document.documentElement.lang = langInfo(l).html;
}

const initialLang = initial();
void i18n.use(initReactI18next).init({
	resources,
	lng: "en",
	fallbackLng: "en",
	supportedLngs: ids,
	ns: [...NAMESPACES],
	defaultNS: "common",
	interpolation: { escapeValue: false },
	returnNull: false,
	react: { useSuspense: false },
});
reflect(i18n.language);
i18n.on("languageChanged", reflect);
if (initialLang !== "en") {
	void ensureLanguage(initialLang).then(() => i18n.changeLanguage(initialLang));
}

/** Switch this browser's language (the server-side setting is saved by the caller). */
export function setLanguage(l: Lang) {
	try {
		localStorage.setItem(KEY, l);
	} catch {
		/* private mode */
	}
	void ensureLanguage(l).then(() => i18n.changeLanguage(l));
}

/** The Intl locale for dates and numbers. */
export const intlLocale = () => langInfo(i18n.language).intl;

export default i18n;
