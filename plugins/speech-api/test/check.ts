import type { PluginCheck } from "@reelix/plugin-testing";

/**
 * The answer OpenAI's transcription API gives (`response_format: json`: only `text`), for `reelix plugin check` and
 * this plugin's tests. The words are the ones docs/voice.md opens with.
 */
export const SPEECH = "https://api.speech.test/v1";
export const HEARD = "get the new Villeneuve film in 4K";

export default {
	settings: { url: SPEECH, listen_model: "whisper-1" },
	secrets: { api_key: "sk-test-0123456789abcdef" },
	http: [{ url: `${SPEECH}/audio/transcriptions`, method: "POST", body: JSON.stringify({ text: HEARD }) }],
	seams: {
		"reelix:speech@1": { provider: "speech-api", expectText: HEARD },
	},
} satisfies PluginCheck;
