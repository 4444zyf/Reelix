import type { AuthEvent, AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import { type Operation, type Reelix, ReelixError, type ThinkingLevel, configChange, errorMessage, modelProxy, newId, tr } from "@reelix/core";
import { Type } from "typebox";
import type { BrowserHandoffManager, ExternalCallbackSpec } from "./browser/handoff.ts";
import { LOOPBACK_BYPASS, browserProxy } from "./browser/proxy.ts";
import type { SignInOptions } from "./model-proxy.ts";
import { supportedThinkingLevels } from "./models.ts";

/**
 * Signing in to a model provider from the web page (docs/models.md, "Connecting a provider"): pi's own login,
 * whose questions (a key, a code, a choice) and messages (a link to open, a device code) go to the page and back.
 * The owner never needs a terminal for it.
 */

/** The part of pi's model runtime this uses (tests pass a fake). */
export type LoginRuntime = {
	getProviders(): readonly { id: string; name: string; auth: { apiKey?: { name: string; login?: unknown }; oauth?: { name: string } }; getModels(): readonly unknown[] }[];
	getProviderAuthStatus(providerId: string): { configured: boolean; source?: string; label?: string };
	isUsingOAuth?(providerId: string): boolean;
	getModels?(): readonly ModelRecord[];
	hasConfiguredAuth?(providerId: string): boolean;
	logout(providerId: string): Promise<void>;
};

/** How a signed-in provider is reached: the owner's account, a key, or set up on the machine (models.json, the environment). */
type Via = "account" | "key" | "machine";
export type ProviderView = { id: string; name: string; configured: boolean; source?: string; via?: Via; models: number; methods: { type: "api_key" | "oauth"; name: string }[] };

type ModelRecord = { id: string; name?: string; provider: string; api?: string; contextWindow?: number; input?: readonly string[]; reasoning?: boolean; thinkingLevelMap?: Record<string, unknown>; cost?: { input?: number; output?: number } };
/** A model the owner can use, with what decides a choice (docs/models-page.md). Prices are per million tokens; absent when the provider gives none. */
export type ModelView = { id: string; provider: string; name: string; context?: number; images: boolean; reasoning: boolean; thinkingLevels?: ThinkingLevel[]; price?: { input: number; output: number } };

type Question = { id: string; type: AuthPrompt["type"]; message: string; placeholder?: string; options?: { id: string; label: string; description?: string }[] };
export type LoginView = { id: string; provider: string; type: "api_key" | "oauth"; status: "running" | "asking" | "done" | "failed" | "cancelled"; events: AuthEvent[]; question?: Question; error?: string; syncing?: boolean; handoffId?: string };

type HandoffState = {
	id?: string;
	authUrl?: string;
	instructions?: string;
	deviceCode?: { userCode: string; verificationUri: string };
	infos: string[];
	manualPrompt?: Question;
	providerName: string;
	ephemeralProxy: ReturnType<typeof browserProxy> | null | undefined;
	done: boolean;
};

type Login = LoginView & {
	abort: AbortController;
	answer?: (value: string) => void;
	reject?: (e: Error) => void;
	timer: NodeJS.Timeout;
	handoffState?: HandoffState;
};

/** Strip URLs, query parameters, and tokens from free-form provider progress/error messages. */
export function sanitizeLoginText(text: string): string {
	return text
		.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, "[url]")
		.replace(/([?&](?:code|state|token|access_token|refresh_token|id_token|client_secret|apikey|api_key)=)[^&\s"']+/gi, "$1[redacted]")
		.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");
}

function sanitizeEvent(event: AuthEvent): AuthEvent {
	if (event.type === "progress") return { ...event, message: sanitizeLoginText(event.message) };
	return event;
}

/** A login nobody answers is given up after this long. */
const LOGIN_TTL_MS = 15 * 60_000;

function isTerminalStatus(status: LoginView["status"]): boolean {
	return status === "done" || status === "failed" || status === "cancelled";
}

function buildCallbacks(hs: HandoffState): ExternalCallbackSpec[] {
	const callbacks: ExternalCallbackSpec[] = [];
	if (hs.deviceCode) {
		callbacks.push({
			kind: "device_code",
			userCode: hs.deviceCode.userCode,
			verificationUri: hs.deviceCode.verificationUri,
		});
	}
	if (hs.manualPrompt) {
		const isUrl = /url|redirect/i.test(`${hs.manualPrompt.message} ${hs.manualPrompt.placeholder ?? ""}`);
		callbacks.push({
			kind: "manual_input",
			label: hs.manualPrompt.message,
			...(hs.manualPrompt.placeholder ? { placeholder: hs.manualPrompt.placeholder } : {}),
			secret: true,
			hint: isUrl ? "redirect_url" : "code",
		});
	}
	if (hs.authUrl && !hs.deviceCode) {
		callbacks.push({
			kind: "http_callback",
			callbackId: "loopback",
			callbackUrl: "http://127.0.0.1",
			loopback: true,
		});
	}
	return callbacks;
}

function buildInstructions(hs: HandoffState): string | undefined {
	const parts = [hs.instructions, ...hs.infos].filter((s): s is string => !!s?.trim());
	return parts.length ? parts.join("\n").slice(0, 1000) : undefined;
}

export class ProviderLogins {
	private logins = new Map<string, Login>();
	private runtime: () => LoginRuntime | undefined;
	private signIn: (provider: string, type: LoginView["type"], interaction: AuthInteraction, options?: SignInOptions) => Promise<void>;
	private app?: Reelix;
	private handoffs?: BrowserHandoffManager;

	constructor(
		runtime: () => LoginRuntime | undefined,
		signIn: (provider: string, type: LoginView["type"], interaction: AuthInteraction, options?: SignInOptions) => Promise<void>,
		options?: { app?: Reelix; handoffs?: BrowserHandoffManager },
	) {
		this.signIn = signIn;
		this.runtime = runtime;
		this.app = options?.app;
		this.handoffs = options?.handoffs;
	}

	private rt(): LoginRuntime {
		const r = this.runtime();
		if (!r) throw new ReelixError("unavailable", "The model runtime is not available.");
		return r;
	}

	/** Every provider pi knows. Only those with methods can be signed in to here. */
	providers(): ProviderView[] {
		const rt = this.rt();
		return rt
			.getProviders()
			.map((p) => {
				const methods: ProviderView["methods"] = [];
				if (p.auth.oauth) methods.push({ type: "oauth", name: p.auth.oauth.name });
				if (p.auth.apiKey?.login) methods.push({ type: "api_key", name: p.auth.apiKey.name });
				const status = rt.getProviderAuthStatus(p.id);
				const via: Via | undefined = !status.configured ? undefined : rt.isUsingOAuth?.(p.id) ? "account" : status.source === "stored" || status.source === "runtime" ? "key" : "machine";
				return { id: p.id, name: p.name, configured: status.configured, source: status.source, ...(via ? { via } : {}), models: p.getModels().length, methods };
			})
			.sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name));
	}

	/** The models of the signed-in providers, with their facts. */
	models(): ModelView[] {
		const rt = this.rt();
		return (rt.getModels?.() ?? [])
			.filter((m) => rt.hasConfiguredAuth?.(m.provider) ?? true)
			.map((m) => {
				const price = m.cost && ((m.cost.input ?? 0) > 0 || (m.cost.output ?? 0) > 0) ? { input: m.cost.input ?? 0, output: m.cost.output ?? 0 } : undefined;
				const levels = supportedThinkingLevels(m);
				return {
					id: `${m.provider}/${m.id}`,
					provider: m.provider,
					name: m.name || m.id,
					...(m.contextWindow ? { context: m.contextWindow } : {}),
					images: !!m.input?.includes("image"),
					reasoning: !!m.reasoning,
					...(levels.length > 0 ? { thinkingLevels: levels } : {}),
					...(price ? { price } : {}),
				};
			});
	}

	private syncHandoff(login: Login): void {
		const handoffs = this.handoffs;
		const hs = login.handoffState;
		if (!handoffs || !hs || hs.done || isTerminalStatus(login.status)) return;
		const url = hs.authUrl ?? hs.deviceCode?.verificationUri;
		if (!url) return;
		const instructions = buildInstructions(hs);
		const callbacks = buildCallbacks(hs);
		const recommendedMode = login.provider === "radius" && !hs.deviceCode ? "builtin" : undefined;
		const external = { url, ...(instructions ? { instructions } : {}), callbacks };
		if (!hs.id) {
			try {
				const created = handoffs.startHandoff(
					"system:model-login",
					{
						title: `Sign in to ${hs.providerName}`,
						...(instructions ? { description: instructions } : {}),
						dedupeKey: `model-login:${login.provider}`,
						presentation: "foreground",
						ttlSeconds: Math.floor(LOGIN_TTL_MS / 1000),
						builtin: {
							url,
							ephemeral: true,
							viewport: "auto",
							completion: [{ kind: "signal" }],
							allowManualConfirm: false,
						},
						external,
					},
					{
						signal: login.abort.signal,
						ephemeralProxy: hs.ephemeralProxy,
						recommendedMode,
						onCandidate: (candidate) => {
							if (candidate.input !== undefined && login.question?.type === "manual_code" && login.answer && hs.id) {
								handoffs.markIrreversible(hs.id);
								login.answer(candidate.input);
							} else if (candidate.input !== undefined && hs.id) {
								handoffs.rejectCandidate("system:model-login", hs.id, candidate.attemptGen, "That prompt is no longer waiting for a code.");
							}
						},
						onFinalize: (result) => {
							if (result.status === "cancelled" && !isTerminalStatus(login.status)) {
								hs.done = true;
								this.cancel(login.id);
							}
						},
					},
				);
				hs.id = created.id;
				login.handoffId = created.id;
			} catch {
				// Leave LoginView usable even if handoff creation fails (e.g. invalid URL).
			}
			return;
		}
		try {
			handoffs.updateExternal(hs.id, external);
			if (recommendedMode) handoffs.setRecommendedMode(hs.id, recommendedMode);
			handoffs.updateDescription(hs.id, instructions);
		} catch {
			// Ignore updates after handoff finalization.
		}
	}

	private closeHandoff(login: Login, outcome: { ok: true } | { ok: false; error: string } | "cancel"): void {
		const hs = login.handoffState;
		if (!this.handoffs || !hs?.id || hs.done) return;
		hs.done = true;
		const id = hs.id;
		if (outcome === "cancel") void this.handoffs.cancelByOwner("system:model-login", id).catch(() => undefined);
		else void this.handoffs.resolveSignal(id, outcome).catch(() => undefined);
	}

	start(provider: string, type: LoginView["type"], choice?: { app: Reelix; proxy: string | null }): LoginView {
		const p = this.rt()
			.getProviders()
			.find((x) => x.id === provider);
		if (!p) throw new ReelixError("not_found", `pi knows no provider "${provider}".`);
		if (type === "oauth" ? !p.auth.oauth : !p.auth.apiKey?.login) throw new ReelixError("invalid_input", `${p.name} cannot be signed in to that way.`);
		if (choice) {
			const { app, proxy } = choice;
			if (proxy === "default" && !app.config.proxy.default) throw new ReelixError("bad_value", tr(app, "modelProvider.noDefault"));
			const models = { ...app.config.proxy.models, [provider]: proxy };
			if (proxy === null) delete models[provider];
			const { value } = configChange(app, { path: "proxy.models", value: models });
			if (app.config.proxy.models[provider] !== (proxy ?? undefined)) app.setConfig("proxy.models", value);
		}
		for (const l of this.logins.values()) if (l.provider === provider && (l.status === "running" || l.status === "asking")) this.cancel(l.id);
		const app = choice?.app ?? this.app;
		const proxySnapshot = app ? (modelProxy(app.config, provider) ?? null) : undefined;
		const ephemeralProxy = app ? (browserProxy(app.config, { model: provider, bypass: LOOPBACK_BYPASS }) ?? null) : undefined;
		const id = newId();
		const timer = setTimeout(() => {
			if (login.status === "running" || login.status === "asking") this.cancel(id);
			else this.logins.delete(id);
		}, LOGIN_TTL_MS).unref();
		const login: Login = {
			id,
			provider,
			type,
			status: "running",
			events: [],
			abort: new AbortController(),
			timer,
			handoffState: type === "oauth" && this.handoffs
				? { providerName: p.name, infos: [], ephemeralProxy, done: false }
				: undefined,
		};
		this.logins.set(login.id, login);
		const interaction: AuthInteraction = {
			signal: login.abort.signal,
			notify: (e) => {
				if (isTerminalStatus(login.status)) return;
				login.events.push(sanitizeEvent(e));
				login.timer.refresh();
				if (login.handoffState) {
					if (e.type === "auth_url") {
						login.handoffState.authUrl = e.url;
						login.handoffState.instructions = e.instructions;
						this.syncHandoff(login);
					} else if (e.type === "device_code") {
						login.handoffState.deviceCode = { userCode: e.userCode, verificationUri: e.verificationUri };
						this.syncHandoff(login);
					} else if (e.type === "info") {
						login.handoffState.infos.push(e.message);
						this.syncHandoff(login);
					}
				}
			},
			prompt: (q) =>
				new Promise<string>((resolve, reject) => {
					const question: Question = {
						id: newId(),
						type: q.type,
						message: q.message,
						...("placeholder" in q && q.placeholder ? { placeholder: q.placeholder } : {}),
						...(q.type === "select" ? { options: q.options.map((o) => ({ ...o })) } : {}),
					};
					login.question = question;
					login.status = "asking";
					login.timer.refresh();
					if (login.handoffState && q.type === "manual_code") {
						login.handoffState.manualPrompt = question;
						this.syncHandoff(login);
					}
					const done = () => {
						login.timer.refresh();
						if (login.handoffState && login.handoffState.manualPrompt?.id === question.id) {
							login.handoffState.manualPrompt = undefined;
							this.syncHandoff(login);
						}
						login.question = undefined;
						login.answer = login.reject = undefined;
						if (login.status === "asking") login.status = "running";
					};
					login.answer = (v) => (done(), resolve(v));
					login.reject = (e) => (done(), reject(e));
					// The flow itself may settle the question (a callback that arrived first).
					const withdraw = login.reject;
					q.signal?.addEventListener("abort", () => {
						if (login.reject === withdraw) withdraw(new Error("answered elsewhere"));
					}, { once: true });
				}),
		};
		const signInOptions: SignInOptions = {
			...(proxySnapshot !== undefined ? { proxy: proxySnapshot } : {}),
			onPhase: (phase) => {
				if (phase === "syncing" && !isTerminalStatus(login.status)) {
					login.syncing = true;
					this.closeHandoff(login, { ok: true });
				}
			},
		};
		void this.signIn(provider, type, interaction, signInOptions)
			.then(() => {
				if (login.status !== "cancelled") {
					login.status = "done";
					this.closeHandoff(login, { ok: true });
				}
			})
			.catch((e) => {
				if (login.status === "cancelled") return;
				login.status = "failed";
				login.error = sanitizeLoginText(errorMessage(e));
				this.closeHandoff(login, { ok: false, error: login.error });
			})
			.finally(() => {
				login.question = undefined;
				login.syncing = undefined;
				login.events = [];
				login.timer.refresh();
			});
		return this.view(login);
	}

	state(id: string): LoginView {
		return this.view(this.get(id));
	}

	answer(id: string, question: string, value: string): LoginView {
		const l = this.get(id);
		if (l.question?.id !== question || !l.answer) throw new ReelixError("invalid_input", "That question is no longer open.");
		l.answer(value);
		return this.view(l);
	}

	cancel(id: string): LoginView {
		const l = this.get(id);
		if (l.status === "running" || l.status === "asking") {
			l.status = "cancelled";
			l.syncing = undefined;
			l.events = [];
			l.reject?.(new Error("cancelled"));
			l.abort.abort();
			this.closeHandoff(l, "cancel");
		}
		return this.view(l);
	}

	async logout(provider: string): Promise<void> {
		await this.rt().logout(provider);
	}

	private get(id: string): Login {
		const l = this.logins.get(id);
		if (!l) throw new ReelixError("not_found", "No such sign-in; start it again.");
		return l;
	}

	private view(l: Login): LoginView {
		return {
			id: l.id,
			provider: l.provider,
			type: l.type,
			status: l.status,
			events: l.events,
			...(l.question ? { question: l.question } : {}),
			...(l.error ? { error: l.error } : {}),
			...(l.syncing ? { syncing: true } : {}),
			...(l.handoffId ? { handoffId: l.handoffId } : {}),
		};
	}
}

// Sign-in links, one-time codes, prompts and provider responses stay out of the action ledger.
const recordLogin = ({ id, provider, type, status }: LoginView) => ({ id, provider, type, status });
const ID = Type.Object({ id: Type.String() });

/** The operations of the web page's sign-in (owner only: `admin`, no `agentMay`). */
export function providerOperations(logins: ProviderLogins): Operation<any, any>[] {
	// So a repeated request answers with the sign-in as it is now, from memory; one given up since says so ("No such sign-in").
	const replay = async (_ctx: unknown, kept: unknown) => logins.state((kept as { id: string }).id);
	return [
		{
			name: "model.providers",
			summary: "The model providers pi knows, which are signed in, and how one can be signed in to (a key, or the provider's own sign-in)",
			effect: "read",
			input: Type.Object({}),
			async run() {
				return logins.providers();
			},
			toText: (o: ProviderView[]) => o.map((p) => `${p.configured ? "●" : "○"} ${p.id} (${p.name}): ${p.models} models${p.configured ? `, signed in (${p.source})` : p.methods.length ? `; sign in with ${p.methods.map((m) => m.name).join(" or ")}` : ""}`).join("\n"),
		},
		{
			name: "model.list",
			summary: "The models of the signed-in providers, each with its context size, whether it reads images and reasons, and its price per million tokens",
			effect: "read",
			input: Type.Object({}),
			async run() {
				return logins.models();
			},
			toText: (o: ModelView[]) => o.map((m) => `${m.id} | ${m.context ? `${Math.round(m.context / 1000)}k` : "?"}${m.images ? " | images" : ""}${m.reasoning ? " | reasons" : ""}${m.price ? ` | $${m.price.input}/$${m.price.output}` : ""}`).join("\n") || "No model is available.",
		},
		{
			name: "model.login",
			recordOutput: recordLogin,
			replay,
			summary: "Start signing in to a model provider; its questions are answered with model.login_answer",
			effect: "admin",
			input: Type.Object({ provider: Type.String(), type: Type.Union([Type.Literal("api_key"), Type.Literal("oauth")]), proxy: Type.Optional(Type.Union([Type.String(), Type.Null()])) }),
			positional: ["provider", "type"],
			recordInput: ({ provider, type }: Pick<LoginView, "provider" | "type">) => ({ provider, type }),
			async run(ctx, i: { provider: string; type: "api_key" | "oauth"; proxy?: string | null }) {
				return logins.start(i.provider, i.type, i.proxy === undefined ? undefined : { app: ctx.app, proxy: i.proxy });
			},
		},
		{
			name: "model.login_state",
			recordOutput: recordLogin,
			replay,
			summary: "Where a sign-in is: what it says, what it asks",
			effect: "admin",
			input: ID,
			positional: ["id"],
			async run(_ctx, i: { id: string }) {
				return logins.state(i.id);
			},
		},
		{
			name: "model.login_answer",
			recordOutput: recordLogin,
			replay,
			summary: "Answer the open question of a sign-in (a key, a code, a choice)",
			effect: "admin",
			input: Type.Object({ id: Type.String(), question: Type.String(), value: Type.String() }),
			// A key or a code is never kept in the ledger.
			recordInput: (i: { id: string; question: string }) => ({ id: i.id, question: i.question, value: "[secret]" }),
			async run(_ctx, i: { id: string; question: string; value: string }) {
				return logins.answer(i.id, i.question, i.value);
			},
		},
		{
			name: "model.login_cancel",
			recordOutput: recordLogin,
			replay,
			summary: "Stop a sign-in",
			effect: "admin",
			input: ID,
			positional: ["id"],
			async run(_ctx, i: { id: string }) {
				return logins.cancel(i.id);
			},
		},
		{
			name: "model.logout",
			summary: "Remove the stored sign-in of a model provider",
			effect: "admin",
			input: Type.Object({ provider: Type.String() }),
			positional: ["provider"],
			async run(_ctx, i: { provider: string }) {
				await logins.logout(i.provider);
				return { provider: i.provider, signed_out: true };
			},
		},
	];
}
