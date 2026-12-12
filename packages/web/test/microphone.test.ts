import assert from "node:assert/strict";
import { test } from "node:test";
import { type MicrophoneApi, openMicrophone } from "../src/lib/microphone.ts";

/** A browser whose two waits end when the test says so, and which counts what is still open. */
function fakeBrowser() {
	const open = { tracks: 0, contexts: 0 };
	let grant!: () => void;
	let refuse!: (e: unknown) => void;
	let loaded!: () => void;
	let unloadable!: (e: unknown) => void;
	const api: MicrophoneApi = {
		getUserMedia: () =>
			new Promise((resolve, reject) => {
				refuse = reject;
				grant = () => {
					open.tracks++;
					resolve({ getTracks: () => [{ stop: () => void open.tracks-- }] } as unknown as MediaStream);
				};
			}),
		newContext: () => {
			open.contexts++;
			return {
				audioWorklet: { addModule: () => new Promise<void>((resolve, reject) => ((loaded = resolve), (unloadable = reject))) },
				close: async () => void open.contexts--,
			} as unknown as AudioContext;
		},
	};
	const turn = () => new Promise((r) => setImmediate(r));
	return { api, open, grant: () => (grant(), turn()), refuse: (e: unknown) => (refuse(e), turn()), loaded: () => (loaded(), turn()), unloadable: (e: unknown) => (unloadable(e), turn()) };
}

test("held all the way: the microphone and the recorder are handed over, open", async () => {
	const b = fakeBrowser();
	const opening = openMicrophone(() => true, b.api);
	await b.grant();
	await b.loaded();
	assert.ok(await opening);
	assert.deepEqual(b.open, { tracks: 1, contexts: 1 });
});

test("the press ends while the permission question is up: the microphone closes the moment it opens", async () => {
	const b = fakeBrowser();
	let held = true;
	const opening = openMicrophone(() => held, b.api);
	held = false; // let go, slid off, or the screen was left
	await b.grant();
	assert.equal(await opening, undefined);
	assert.deepEqual(b.open, { tracks: 0, contexts: 0 }, "nothing stays open, and the recorder was never loaded");
});

test("the press ends while the recorder loads: the microphone and the audio context close at once", async () => {
	const b = fakeBrowser();
	let held = true;
	const opening = openMicrophone(() => held, b.api);
	await b.grant();
	assert.equal(b.open.tracks, 1);
	held = false;
	await b.loaded();
	assert.equal(await opening, undefined);
	assert.deepEqual(b.open, { tracks: 0, contexts: 0 });
});

test("a refusal or a recorder that does not load is thrown with everything closed", async () => {
	const denied = fakeBrowser();
	const first = assert.rejects(openMicrophone(() => true, denied.api), { name: "NotAllowedError" });
	await denied.refuse(Object.assign(new Error("no"), { name: "NotAllowedError" }));
	await first;
	const broken = fakeBrowser();
	const second = assert.rejects(openMicrophone(() => true, broken.api), /worklet/);
	await broken.grant();
	await broken.unloadable(new Error("worklet"));
	await second;
	assert.deepEqual(broken.open, { tracks: 0, contexts: 0 });
});
