import { fork } from "node:child_process";
import { join } from "node:path";
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType, OAuthCredential } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type Reelix, modelProxy, proxiedFetch, tr } from "@reelix/core";

type Streaming = { stream(model: any, context: any, options?: any): any; streamSimple(model: any, context: any, options?: any): any };

/**
 * Send each model request through its provider's proxy (docs/models.md, "Through a proxy"). pi's
 * `complete` and `completeSimple` go through these two, so conversations, jobs and one-shot calls
 * are all covered; the setting is read per request.
 */
export function proxyModelRequests(app: Reelix, runtime: Streaming): void {
	for (const name of ["stream", "streamSimple"] as const) {
		const original = runtime[name].bind(runtime);
		runtime[name] = (model, context, options) => {
			const proxy = options?.fetch ? undefined : modelProxy(app.config, model.provider);
			return original(model, context, proxy ? { ...options, fetch: proxiedFetch(proxy) } : options);
		};
	}
}

export function modelPaths(app: Reelix, piDir: string) {
	return { authPath: join(piDir, "auth.json"), modelsPath: join(piDir, "models.json"), modelsStorePath: join(app.paths.pi, "models-store.json") };
}

type Paths = ReturnType<typeof modelPaths>;
type Job = { kind: "login"; type: AuthType } | { kind: "token"; credential: OAuthCredential } | { kind: "catalogue"; force?: boolean };
export type WorkerInput =
	| { kind: "start"; paths: Paths; provider: string; job: Job }
	| { kind: "answer"; id: number; value: string }
	| { kind: "cancel" };
export type WorkerOutput =
	| { kind: "prompt"; id: number; prompt: AuthPrompt }
	| { kind: "withdraw"; id: number }
	| { kind: "event"; event: AuthEvent }
	| { kind: "token"; credential: OAuthCredential }
	| { kind: "done" | "failed" };

/** How long a cancelled child may take to finish: pi gives a token renewal 15 seconds, and its write and unlock come after. */
const UNWIND_MS = 20_000;

/** Providers whose pi-ai OAuth callback server shares fixed localhost port 1455. */
const SHARED_PORT_1455 = new Set(["openai-chatgpt", "openai-codex"]);
let port1455Tail: Promise<void> = Promise.resolve();

async function withPort1455Lock<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
	signal?.throwIfAborted();
	const prior = port1455Tail;
	let release!: () => void;
	port1455Tail = new Promise<void>((resolve) => { release = resolve; });
	await new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			reject(signal!.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		void prior.then(() => {
			signal?.removeEventListener("abort", onAbort);
			if (signal?.aborted) reject(signal.reason);
			else resolve();
		});
	}).catch((err) => {
		release();
		throw err;
	});
	try {
		return await fn();
	} finally {
		release();
	}
}

/** pi's auth and catalogue requests use global fetch. Only this child gets the provider's environment. */
function runWorker(app: Reelix, paths: Paths, provider: string, job: Job, signal?: AbortSignal, ui?: AuthInteraction, proxyOverride?: string | null): Promise<OAuthCredential | undefined> {
	return new Promise((resolve, reject) => {
		signal?.throwIfAborted();
		const env = { ...process.env };
		for (const name of Object.keys(env)) if (/^(?:(?:http|https|all|no)_proxy|node_use_env_proxy)$/i.test(name)) delete env[name];
		const proxy = proxyOverride !== undefined ? (proxyOverride ?? undefined) : modelProxy(app.config, provider);
		if (proxy) {
			env.HTTP_PROXY = env.HTTPS_PROXY = proxy;
			// Node fails at startup for SOCKS. The child pins its own fetch for all proxy types.
			if (/^https?:/i.test(proxy)) env.NODE_USE_ENV_PROXY = "1";
		}
		const child = fork(new URL("./model-worker.ts", import.meta.url), {
			env, execArgv: ["--disable-sigusr1", "--max-old-space-size=256"], stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const fail = () => reject(new Error(tr(app, "modelProvider.failed")));
		const send = (message: WorkerInput) => child.send(message, (error) => {
			if (error && !signal?.aborted) fail();
		});
		let prompt: { id: number; controller: AbortController } | undefined;
		let kill: NodeJS.Timeout | undefined;
		const cancel = () => {
			if (child.connected) send({ kind: "cancel" });
			// Let pi unwind callbacks, write a token it has just renewed and release file locks: killed in the middle
			// of a renewal, the child loses the new token and leaves the old one, which the provider no longer takes.
			// A stalled provider cannot keep a child alive.
			kill = setTimeout(() => child.kill("SIGKILL"), UNWIND_MS).unref();
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", cancel, { once: true });
		child.on("error", fail);
		child.once("exit", () => {
			clearTimeout(kill);
			signal?.removeEventListener("abort", cancel);
			prompt?.controller.abort();
			fail(); // No effect if the worker already sent its result.
		});
		child.on("message", (message: WorkerOutput) => {
			if (signal?.aborted) return;
			switch (message.kind) {
				case "event": return ui!.notify(message.event);
				case "withdraw":
					if (prompt?.id === message.id) prompt.controller.abort();
					return;
				case "prompt": {
					const controller = new AbortController();
					prompt = { id: message.id, controller };
					void ui!.prompt({ ...message.prompt, signal: controller.signal }).then((value) => {
						if (!signal?.aborted && child.connected) send({ kind: "answer", id: message.id, value });
					}, () => { /* The page cancelled or the provider withdrew the question. */ });
					return;
				}
				case "token": return resolve(message.credential);
				case "done": return resolve(undefined);
				case "failed": return fail();
			}
		});
		send({ kind: "start", paths, provider, job });
	});
}

export type SignInOptions = {
	/** Snapshot of the provider's proxy captured once when login started (`null` = explicit direct). */
	proxy?: string | null;
	/** Called when authorization ends and post-login credential reload / model catalogue sync starts. */
	onPhase?: (phase: "authorizing" | "syncing") => void;
};

export async function signIn(app: Reelix, paths: Paths, runtime: ModelRuntime, provider: string, type: AuthType, ui: AuthInteraction, options: SignInOptions = {}) {
	const proxyOverride = options.proxy !== undefined ? options.proxy : (modelProxy(app.config, provider) ?? null);
	const executeLogin = () => runWorker(app, paths, provider, { kind: "login", type }, ui.signal, ui, proxyOverride);
	options.onPhase?.("authorizing");
	if (type === "oauth" && SHARED_PORT_1455.has(provider)) await withPort1455Lock(ui.signal, executeLogin);
	else await executeLogin();
	options.onPhase?.("syncing");
	const reload = async () => (await runtime.refresh({ providers: [provider], allowNetwork: false })).errors.size === 0;
	if (!(await reload()) || !runtime.hasConfiguredAuth(provider)) throw new Error(tr(app, "modelProvider.failed"));
	// A provider whose models only its own service lists has none on this machine yet: fetch them through the same
	// connection, so the sign-in ends with models to choose. Signed in is signed in, whether or not that list arrives.
	const signedIn = runtime.getProviders().find((p) => p.id === provider);
	if (!signedIn?.refreshModels || signedIn.getModels().length) return;
	try {
		await runWorker(app, paths, provider, { kind: "catalogue" }, ui.signal, undefined, proxyOverride);
	} catch {
		ui.signal?.throwIfAborted();
		return;
	}
	if (!(await reload())) throw new Error(tr(app, "modelProvider.failed"));
}

/** Keep pi's expiry checks, double-checked credential lock and rotated-token write in the parent. */
export function proxyModelRefresh(app: Reelix, paths: Paths, runtime: ModelRuntime) {
	const getAuth = runtime.getAuth.bind(runtime);
	// pi recomposes providers on a settings reload, so bind the exchange on the current provider.
	runtime.getAuth = (model, options) => {
		const id = typeof model === "string" ? model : model.provider;
		const oauth = runtime.getProvider(id)?.auth.oauth;
		if (oauth) {
			oauth.refresh = async (credential, signal) => {
				const refreshed = await runWorker(app, paths, id, { kind: "token", credential }, signal);
				if (!refreshed) throw new Error(tr(app, "modelProvider.failed"));
				return refreshed;
			};
		}
		// pi overloads getAuth. A model also resolves its configured request headers.
		return typeof model === "string" ? getAuth(id, options) : getAuth(model, options);
	};

	const refresh = runtime.refresh.bind(runtime);
	runtime.refresh = async (options = {}) => {
		if (options.allowNetwork === false || (options.allowNetwork === undefined && process.env.PI_OFFLINE !== undefined)) return refresh(options);
		// Restore the cache first so we only start children for providers with credentials.
		const local = await refresh({ ...options, allowNetwork: false });
		const errors = new Map(local.errors);
		for (const { id, refreshModels } of runtime.getProviders()) {
			if (options.signal?.aborted) return { aborted: true, errors };
			if (!refreshModels || !runtime.hasConfiguredAuth(id) || (options.providers && !options.providers.includes(id))) continue;
			try {
				await runWorker(app, paths, id, { kind: "catalogue", force: options.force }, options.signal);
				const restored = await refresh({ providers: [id], allowNetwork: false });
				for (const [key, error] of restored.errors) errors.set(key, error);
			} catch (error) {
				if (!options.signal?.aborted) errors.set(id, error as Error);
			}
		}
		return { aborted: options.signal?.aborted ?? false, errors };
	};
}
