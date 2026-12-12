/*
 * Opening the microphone for one press of the hold-to-talk button (docs/voice.md §5). Both steps wait on the browser
 * (the permission question, loading the recorder), and the press can end meanwhile: the button let go, the finger slid
 * off, the screen left. Whatever opened by then is closed at once, so no microphone stays open with nobody holding.
 */

export type OpenMicrophone = { stream: MediaStream; context: AudioContext };

/** The browser's part, replaced in tests. */
export type MicrophoneApi = { getUserMedia(): Promise<MediaStream>; newContext(): AudioContext };

const browser: MicrophoneApi = {
	getUserMedia: () => navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }),
	newContext: () => new AudioContext(),
};

/**
 * The microphone and an audio context with the recorder loaded, or nothing when the press ended while they opened.
 * `held` is asked after each wait. A failure (permission refused, the recorder not loading) is thrown with everything closed.
 */
export async function openMicrophone(held: () => boolean, api: MicrophoneApi = browser): Promise<OpenMicrophone | undefined> {
	const stream = await api.getUserMedia();
	const release = () => {
		for (const track of stream.getTracks()) track.stop(); // the browser's recording mark goes away
	};
	if (!held()) {
		release();
		return undefined;
	}
	const context = api.newContext();
	try {
		await context.audioWorklet.addModule("/voice-worklet.js");
	} catch (e) {
		release();
		void context.close();
		throw e;
	}
	if (!held()) {
		release();
		void context.close();
		return undefined;
	}
	return { stream, context };
}
