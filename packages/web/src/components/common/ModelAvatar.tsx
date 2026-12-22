import anthropic from "@lobehub/icons-static-svg/icons/anthropic.svg?raw";
import chatglm from "@lobehub/icons-static-svg/icons/chatglm-color.svg?raw";
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg?raw";
import deepseek from "@lobehub/icons-static-svg/icons/deepseek-color.svg?raw";
import doubao from "@lobehub/icons-static-svg/icons/doubao-color.svg?raw";
import gemini from "@lobehub/icons-static-svg/icons/gemini-color.svg?raw";
import githubcopilot from "@lobehub/icons-static-svg/icons/githubcopilot.svg?raw";
import google from "@lobehub/icons-static-svg/icons/google-color.svg?raw";
import grok from "@lobehub/icons-static-svg/icons/grok.svg?raw";
import groq from "@lobehub/icons-static-svg/icons/groq.svg?raw";
import hunyuan from "@lobehub/icons-static-svg/icons/hunyuan-color.svg?raw";
import kimi from "@lobehub/icons-static-svg/icons/kimi-color.svg?raw";
import longcat from "@lobehub/icons-static-svg/icons/longcat-color.svg?raw";
import meta from "@lobehub/icons-static-svg/icons/meta-color.svg?raw";
import minimax from "@lobehub/icons-static-svg/icons/minimax-color.svg?raw";
import mistral from "@lobehub/icons-static-svg/icons/mistral-color.svg?raw";
import moonshot from "@lobehub/icons-static-svg/icons/moonshot.svg?raw";
import ollama from "@lobehub/icons-static-svg/icons/ollama.svg?raw";
import openai from "@lobehub/icons-static-svg/icons/openai.svg?raw";
import openrouter from "@lobehub/icons-static-svg/icons/openrouter-color.svg?raw";
import qwen from "@lobehub/icons-static-svg/icons/qwen-color.svg?raw";
import stepfun from "@lobehub/icons-static-svg/icons/stepfun-color.svg?raw";
import wenxin from "@lobehub/icons-static-svg/icons/wenxin-color.svg?raw";
import xai from "@lobehub/icons-static-svg/icons/xai.svg?raw";
import mimo from "@lobehub/icons-static-svg/icons/xiaomimimo.svg?raw";
import yi from "@lobehub/icons-static-svg/icons/yi-color.svg?raw";
import zhipu from "@lobehub/icons-static-svg/icons/zhipu-color.svg?raw";
import { Bot } from "lucide-react";
import { modelProvider, parseModelSpec } from "../../lib/models";
import { cn } from "../../lib/utils";

/*
 * The model makers' marks, from LobeHub's icon set (@lobehub/icons-static-svg, MIT), bundled with Reelix: a
 * self-hosted app loads no pictures from the internet. Each is drawn inline, so the parts a mark draws in
 * `currentColor` (all of a one-colour mark, the letter of Kimi's) take the text colour and read on every theme.
 */
type Mark = string;

/** By the start of the model's name (after its provider): its maker. Longest first. */
const BY_MODEL: [RegExp, Mark][] = [
	[/^(qwen|qwq|qvq)/, qwen],
	[/^deepseek/, deepseek],
	[/^chatglm/, chatglm],
	[/^(glm|zhipu)/, zhipu],
	[/^kimi/, kimi],
	[/^moonshot/, moonshot],
	[/^(minimax|abab)/, minimax],
	[/^(gpt|o\d|chatgpt|codex|text-embedding|dall-e|whisper)/, openai],
	[/^claude/, claude],
	[/^(gemini|gemma)/, gemini],
	[/^grok/, grok],
	[/^(mistral|mixtral|codestral|magistral|devstral|ministral|pixtral)/, mistral],
	[/^llama/, meta],
	[/^(doubao|seed)/, doubao],
	[/^hunyuan/, hunyuan],
	[/^ernie/, wenxin],
	[/^yi-/, yi],
	[/^step/, stepfun],
	[/^mimo/, mimo],
	[/^longcat/, longcat],
];

/** By provider id, for a model whose maker is not known from its name. */
const BY_PROVIDER: Record<string, Mark> = {
	anthropic: anthropic,
	openai: openai,
	"openai-codex": openai,
	google: google,
	"google-ai-ultra": gemini,
	meta: meta,
	deepseek: deepseek,
	xai: xai,
	mistral: mistral,
	openrouter: openrouter,
	groq: groq,
	"github-copilot": githubcopilot,
	ollama: ollama,
	moonshot: moonshot,
	minimax: minimax,
	zai: zhipu,
	qwen: qwen,
};

function markOf(model: string): Mark | undefined {
	const { id } = parseModelSpec(model);
	const name = id.slice(id.lastIndexOf("/") + 1).toLowerCase();
	const provider = modelProvider(id);
	return BY_MODEL.find(([re]) => re.test(name))?.[1] ?? BY_PROVIDER[provider] ?? BY_PROVIDER[provider.split("-")[0]!];
}

/** A provider's mark, by its id (`qwen-token-plan`, `anthropic`). */
export function providerMark(provider: string): Mark | undefined {
	return BY_PROVIDER[provider] ?? BY_PROVIDER[provider.split("-")[0]!] ?? BY_MODEL.find(([re]) => re.test(provider))?.[1];
}

function MarkImage({ mark, className }: { mark: Mark | undefined; className?: string }) {
	const box = cn("inline-flex size-5 shrink-0 items-center justify-center [&>svg]:size-full", className);
	if (!mark) return <Bot aria-hidden className={cn(box, "text-muted-foreground")} />;
	// Bundled markup from the icon package, never from a plugin or the network.
	return <span aria-hidden className={box} dangerouslySetInnerHTML={{ __html: mark }} />;
}

/** The mark of the model's maker (decorative: the model's name is always written beside it). */
export function ModelAvatar({ model, className }: { model: string; className?: string }) {
	return <MarkImage mark={markOf(model)} className={className} />;
}

/** The mark of a model provider. */
export function ProviderAvatar({ provider, className }: { provider: string; className?: string }) {
	return <MarkImage mark={providerMark(provider)} className={className} />;
}
