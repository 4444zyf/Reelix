import { InMemoryCredentialStore, type AuthInteraction } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { proxiedFetch } from "@reelix/core/http.ts";
import type { WorkerInput, WorkerOutput } from "./model-proxy.ts";

// One pi operation per process. Neither answers nor credentials go through argv or stdio.
const abort = new AbortController();
let question = 0;
let answer: ((value: string) => void) | undefined;
function send(message: WorkerOutput) {
	process.send!(message);
}

const interaction: AuthInteraction = {
	signal: abort.signal,
	notify: (event) => send({ kind: "event", event }),
	prompt: ({ signal, ...prompt }) => new Promise((resolve, reject) => {
		const id = ++question;
		const withdraw = () => {
			answer = undefined;
			send({ kind: "withdraw", id });
			reject(signal!.reason);
		};
		if (signal?.aborted) return reject(signal.reason);
		signal?.addEventListener("abort", withdraw, { once: true });
		answer = (value) => {
			signal?.removeEventListener("abort", withdraw);
			answer = undefined;
			resolve(value);
		};
		send({ kind: "prompt", id, prompt });
	}),
};

async function run({ paths, provider, job }: Extract<WorkerInput, { kind: "start" }>): Promise<WorkerOutput> {
	// Pin fetch in this process too. A library installing a dispatcher can bypass Node's proxy, and SOCKS needs undici.
	const proxy = process.env.HTTPS_PROXY;
	if (proxy) globalThis.fetch = proxiedFetch(proxy);
	// A renewal is already under the parent's auth.json lock. Only exchange the token here.
	const runtime = await ModelRuntime.create({ ...paths, refreshOnCreate: false, credentials: job.kind === "token" ? new InMemoryCredentialStore() : undefined });
	const signal = abort.signal;
	signal.throwIfAborted();
	if (job.kind === "token") {
		const oauth = runtime.getProvider(provider)?.auth.oauth;
		if (!oauth) return { kind: "failed" };
		return { kind: "token", credential: await oauth.refresh(job.credential, signal) };
	}
	if (job.kind === "login") {
		await runtime.login(provider, job.type, interaction);
	} else {
		try {
			const result = await runtime.refresh({ providers: [provider], allowNetwork: true, force: job.force, signal });
			if (result.aborted || result.errors.size) return { kind: "failed" };
		} finally {
			await runtime.settleCredentialWrites();
		}
	}
	return { kind: "done" };
}

process.on("disconnect", () => process.exit());
process.on("message", (message: WorkerInput) => {
	if (message.kind === "answer") {
		if (question === message.id) answer?.(message.value);
	} else if (message.kind === "cancel") {
		abort.abort();
	} else {
		// Provider exceptions can include raw response bodies, tokens and URLs.
		void run(message).catch(() => ({ kind: "failed" } as const)).then((result) => process.send!(result, () => process.exit()));
	}
});
