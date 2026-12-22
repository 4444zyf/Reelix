import assert from "node:assert/strict";
import { test } from "node:test";
import { POPULAR_PROVIDERS, formatModelSpec, modelLabel, parseModelSpec, providerSearchTerms, providerTooltip } from "../src/lib/models.ts";

test("model labels for Google AI Ultra and GPT-6.3 Astra", () => {
	assert.equal(modelLabel("google-ai-ultra/gemini-4-hydrogen"), "Gemini 4 Hydrogen");
	assert.equal(modelLabel("google-ai-ultra/gemini-4-neon"), "Gemini 4 Neon");
	assert.equal(modelLabel("google-ai-ultra/gemini-4-carbon"), "Gemini 4 Carbon");
	assert.equal(modelLabel("google-ai-ultra/gemini-3.5-flash-lite"), "Gemini 3.5 Flash Lite");
	assert.equal(modelLabel("openai/gpt-6.3-astra"), "GPT-6.3 Astra");
	assert.equal(modelLabel("qwen-token-plan-cn/deepseek-v4-flash-0731:medium"), "DeepSeek V4 Flash 0731");
});

test("parseModelSpec and formatModelSpec handle optional reasoning suffixes and model colons", () => {
	assert.deepEqual(parseModelSpec("ollama/llama3.2:latest"), { id: "ollama/llama3.2:latest" });
	assert.deepEqual(parseModelSpec("ollama/llama3.2:latest:medium"), { id: "ollama/llama3.2:latest", thinking: "medium" });
	assert.equal(formatModelSpec("qwen-token-plan-cn/deepseek-v4-flash-0731", "medium"), "qwen-token-plan-cn/deepseek-v4-flash-0731:medium");
	assert.equal(formatModelSpec("qwen-token-plan-cn/deepseek-v4-flash-0731:high", undefined), "qwen-token-plan-cn/deepseek-v4-flash-0731");
});

test("Google AI Ultra is popular and searchable by Gemini product names", () => {
	assert.ok(POPULAR_PROVIDERS.includes("google-ai-ultra"));
	assert.ok(providerSearchTerms("google-ai-ultra").includes("gemini"));
	assert.ok(providerSearchTerms("google-ai-ultra").includes("gemini ultra"));
});

test("providerTooltip shows full name, distinct plan label, and provider id", () => {
	assert.equal(providerTooltip({ id: "anthropic", name: "Anthropic", methods: [{ type: "oauth", name: "Anthropic (Claude Pro/Max)" }] }), "Anthropic (Claude Pro/Max)");
	assert.equal(providerTooltip({ id: "openai", name: "OpenAI", methods: [{ type: "oauth", name: "OpenAI (ChatGPT)" }] }), "OpenAI (ChatGPT)");
	assert.equal(providerTooltip({ id: "openai-codex", name: "OpenAI Codex", methods: [{ type: "oauth", name: "OpenAI Codex" }] }), "OpenAI Codex (openai-codex)");
	assert.equal(providerTooltip({ id: "google", name: "Google" }), "Google");
	assert.equal(providerTooltip({ id: "google-ai-ultra", name: "Google AI Ultra plan", methods: [{ type: "oauth", name: "Google AI Ultra plan" }] }), "Google AI Ultra plan (google-ai-ultra)");
	assert.equal(providerTooltip({ id: "qwen-token-plan-cn", name: "Qwen Token Plan Team CN" }), "Qwen Token Plan Team CN (qwen-token-plan-cn)");
	assert.equal(providerTooltip({ id: "magpie", name: "magpie" }), "magpie");
});
