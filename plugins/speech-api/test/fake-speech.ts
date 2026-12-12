import { formOf, sendJson, startServer } from "../../../packages/core/test/fakes/server.ts";

export type SpeechRequest = { path: string; authorization?: string; model?: string; language?: string; format?: string; audio?: Uint8Array };

/**
 * A stand-in for a transcription server over real HTTP (`POST …/audio/transcriptions`, OpenAI's shape): it records
 * what it was sent and answers `text`. `redirect`: answer every request with a redirect there instead; `delayMs`: answer that much later.
 */
export async function startFakeSpeech(o: { text?: string; key?: string } = {}) {
	const requests: SpeechRequest[] = [];
	const state = { text: o.text ?? "get the new Villeneuve film in 4K", redirect: undefined as string | undefined, delayMs: 0 };
	const server = await startServer(async (req, res) => {
		const form = await formOf(req);
		const file = form.get("file");
		requests.push({
			path: req.url.pathname,
			authorization: req.headers.authorization,
			model: form.get("model")?.toString(),
			language: form.get("language")?.toString(),
			format: form.get("response_format")?.toString(),
			audio: file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : undefined,
		});
		if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
		if (state.redirect) return sendJson(res, 307, {}, { location: state.redirect });
		if (o.key && req.headers.authorization !== `Bearer ${o.key}`) return sendJson(res, 401, { error: { message: "Incorrect API key provided" } });
		if (!req.url.pathname.endsWith("/audio/transcriptions")) return sendJson(res, 404, { error: "not found" });
		return sendJson(res, 200, { text: state.text });
	});
	return { url: `${server.url}/v1`, close: server.close, requests, state };
}
