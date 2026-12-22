/**
 * How a model is named and pictured in the UI (docs/models.md, "How models are shown"). The id stays what Reelix and
 * pi use (`qwen-token-plan/qwen4-max`); people see "Qwen4 Max" with the maker's mark.
 */

/** Makers' own spelling, by the lower-case start of a word. Longest first, so `chatglm` wins over `glm`. */
const BRANDS: [string, string][] = (
	[
		["chatglm", "ChatGLM"],
		["deepseek", "DeepSeek"],
		["minimax", "MiniMax"],
		["moonshot", "Moonshot"],
		["longcat", "LongCat"],
		["hunyuan", "Hunyuan"],
		["mixtral", "Mixtral"],
		["mistral", "Mistral"],
		["doubao", "Doubao"],
		["gemini", "Gemini"],
		["claude", "Claude"],
		["llama", "Llama"],
		["gemma", "Gemma"],
		["ernie", "ERNIE"],
		["qwen", "Qwen"],
		["kimi", "Kimi"],
		["grok", "Grok"],
		["mimo", "MiMo"],
		["qwq", "QwQ"],
		["qvq", "QVQ"],
		["glm", "GLM"],
		["gpt", "GPT"],
	] as [string, string][]
).sort((a, b) => b[0].length - a[0].length);
/** Words written in capitals. */
const UPPER = new Set(["vl", "ocr", "tts", "asr", "hd", "it"]);

function word(w: string): string {
	const lower = w.toLowerCase();
	const brand = BRANDS.find(([k]) => lower.startsWith(k));
	if (brand) return brand[1] + w.slice(brand[0].length);
	if (UPPER.has(lower)) return w.toUpperCase();
	// OpenAI's o-series is written in lower case: o3, o4.
	if (/^o\d+$/.test(lower)) return lower;
	// Sizes and versions: v4, k2, r1, 235b, a22b, m2.5.
	if (/^[a-z]?\d+(\.\d+)?[a-z]?$/i.test(w) && /[a-z]/i.test(w) && w.length <= 6) return w.toUpperCase();
	return /^[a-z]/.test(w) ? w[0]!.toUpperCase() + w.slice(1) : w;
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
const THINKING_SET = new Set<string>(THINKING_LEVELS);

/** Split a role entry (`provider/model` or `provider/model:level`) into its base model id and optional reasoning effort. */
export function parseModelSpec(spec: string): { id: string; thinking?: ThinkingLevel } {
	const colon = spec.lastIndexOf(":");
	if (colon > 0) {
		const suffix = spec.slice(colon + 1);
		if (THINKING_SET.has(suffix)) {
			const base = spec.slice(0, colon);
			if (base.includes("/")) return { id: base, thinking: suffix as ThinkingLevel };
		}
	}
	return { id: spec };
}

/** Combine a base model id (`provider/model`) and optional reasoning effort into a role entry (`provider/model[:level]`). */
export function formatModelSpec(id: string, thinking?: ThinkingLevel): string {
	const base = parseModelSpec(id).id;
	return thinking ? `${base}:${thinking}` : base;
}

/** A model id as people read it: `qwen-token-plan/qwen4-max` → "Qwen4 Max", `claude-opus-5-5` → "Claude Opus 5.5". */
export function modelLabel(id: string): string {
	const base = parseModelSpec(id).id;
	let name = base.slice(base.lastIndexOf("/") + 1);
	// A version written with a hyphen at the end: claude-opus-5-5, claude-sonnet-4-5.
	name = name.replace(/([a-z])-(\d)-(\d)$/i, "$1-$2.$3");
	const words = name.split(/[-_:\s]+/).filter(Boolean);
	const out: string[] = [];
	for (const [i, w] of words.entries()) {
		const shown = word(w);
		// OpenAI and GLM write the version joined to the name: GPT-5.5, GLM-5.3.
		if (i > 0 && /^\d/.test(w) && /^(GPT|GLM)$/.test(out.at(-1) ?? "")) out[out.length - 1] += `-${shown}`;
		else out.push(shown);
	}
	return out.join(" ") || id;
}

/** The provider part of an id (`qwen-token-plan`), or "". */
export const modelProvider = (id: string) => (id.includes("/") ? id.slice(0, id.indexOf("/")) : "");

export function modelDisplayName(id: string, providerName?: (providerId: string) => string): string {
	const providerId = modelProvider(id);
	return providerId ? `${modelLabel(id)} · ${providerName?.(providerId) || providerId}` : modelLabel(id);
}

/** The providers most owners have an account with come first; the rest follow by name. */
export const POPULAR_PROVIDERS = ["anthropic", "openai", "openai-codex", "google", "google-ai-ultra", "github-copilot", "openrouter", "deepseek", "qwen-token-plan", "moonshotai", "xai", "mistral", "groq"];

const PROVIDER_ALIASES: Record<string, string[]> = {
	anthropic: ["claude"],
	openai: ["chatgpt"],
	"openai-codex": ["chatgpt", "codex"],
	google: ["gemini"],
	"google-ai-ultra": ["gemini", "gemini ultra"],
	"google-vertex": ["gemini", "vertex"],
	xai: ["grok", "supergrok"],
};

/** Familiar product names people search for when a provider is listed under its company or plan name. */
export const providerSearchTerms = (id: string): string[] => PROVIDER_ALIASES[id] ?? [];

/** Full provider identity for hover tooltips: full name, distinct subscription/plan label if any, and provider id. */
export function providerTooltip(p: { id: string; name: string; methods?: { type: "api_key" | "oauth"; name: string }[] }): string {
	const oauth = p.methods?.find((m) => m.type === "oauth")?.name;
	let label = p.name;
	if (oauth && oauth.toLowerCase() !== p.name.toLowerCase()) {
		label = oauth.toLowerCase().startsWith(p.name.toLowerCase()) ? oauth : `${p.name} — ${oauth}`;
	}
	return p.id && p.id.toLowerCase() !== p.name.toLowerCase() ? `${label} (${p.id})` : label;
}
