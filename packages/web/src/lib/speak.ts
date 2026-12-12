/**
 * Read a text aloud with the device's own voice (docs/voice.md §6.2): only voices that run on the device, so the text
 * goes nowhere. The voice's language follows the text: Chinese characters, Cyrillic, else the app's language when it is
 * English or French, else English. Tapping while it speaks stops it. Returns the language when no voice for it is on
 * this device.
 */
export function speak(text: string, appLanguage: string): { missing?: string } {
	const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
	if (!synth) return { missing: appLanguage };
	if (synth.speaking) {
		synth.cancel();
		return {};
	}
	const lang = /\p{Script=Han}/u.test(text) ? "zh" : /\p{Script=Cyrillic}/u.test(text) ? "ru" : appLanguage === "fr" ? "fr" : "en";
	const voice = synth.getVoices().find((v) => v.localService && v.lang.toLowerCase().startsWith(lang));
	if (!voice) return { missing: lang };
	const u = new SpeechSynthesisUtterance(text);
	u.voice = voice;
	u.lang = voice.lang;
	synth.speak(u);
	return {};
}

/** The most that is read of an answer. */
const SPOKEN_MAX = 300;

/**
 * What is read of an answer: its first paragraph without markup, at most 300 characters, cut at a sentence or word
 * end. Cards, lists and everything after the first paragraph are never read.
 */
export function spokenPart(markdown: string): string {
	const first = markdown.trim().split(/\n\s*\n/)[0] ?? "";
	if (/^\s*([-*+]|\d+\.|```|\|)/.test(first)) return ""; // a list, code or a table is not said
	const plain = first
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/^#+\s*|^>\s*/gm, "")
		.replace(/(\*\*|__|\*|_|~~)(\S(?:.*?\S)?)\1/g, "$2")
		.replace(/\s+/g, " ")
		.trim();
	if (plain.length <= SPOKEN_MAX) return plain;
	const cut = plain.slice(0, SPOKEN_MAX);
	const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("。"), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
	if (sentence > SPOKEN_MAX / 2) return cut.slice(0, sentence + 1);
	const word = cut.lastIndexOf(" ");
	return word > SPOKEN_MAX / 2 ? `${cut.slice(0, word)}…` : `${cut}…`;
}

const READ_ALOUD = "reelix.voice.readAloud";

/** This device reads answers to spoken questions aloud (Settings → Notifications → Voice); on unless switched off. */
export function readsAloud(): boolean {
	try {
		return localStorage.getItem(READ_ALOUD) !== "off";
	} catch {
		return true;
	}
}

export function setReadsAloud(on: boolean): void {
	try {
		localStorage.setItem(READ_ALOUD, on ? "on" : "off");
	} catch {
		/* private mode: stays on for this visit */
	}
}

/** iPhone lets a page speak only after a touch: the tap on Send is that touch, so the voice is woken there. */
export function wakeSpeech(): void {
	const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
	if (!synth || synth.speaking) return;
	const u = new SpeechSynthesisUtterance("");
	u.volume = 0;
	synth.speak(u);
}
