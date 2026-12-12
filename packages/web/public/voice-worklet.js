/*
 * The microphone's samples, handed to the page as they come (docs/voice.md §5). The page makes the 16 kHz mono WAV
 * itself, so no browser's own recording format is involved.
 */
class ReelixRecorder extends AudioWorkletProcessor {
	process(inputs) {
		const channel = inputs[0]?.[0];
		if (channel?.length) this.port.postMessage(channel.slice(0));
		return true;
	}
}
registerProcessor("reelix-recorder", ReelixRecorder);
