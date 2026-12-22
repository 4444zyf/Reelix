import { type AuthEvent, type AuthInteraction, type AuthPrompt, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { type Operation, type Reelix, ReelixError, type ThinkingLevel, configChange, errorMessage, newId, tr } from "@reelix/core";
import { Type } from "typebox";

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

type ModelRecord = { id: string; name?: string; provider: string; contextWindow?: number; input?: readonly string[]; reasoning?: boolean; thinkingLevelMap?: Record<string, unknown>; cost?: { input?: number; output?: number } };
/** A model the owner can use, with what decides a choice (docs/models-page.md). Prices are per million tokens; absent when the provider gives none. */
export type ModelView = { id: string; provider: string; name: string; context?: number; images: boolean; reasoning: boolean; thinkingLevels?: ThinkingLevel[]; price?: { input: number; output: number } };

type Question = { id: string; type: AuthPrompt["type"]; message: string; placeholder?: string; options?: { id: string; label: string; description?: string }[] };
export type LoginView = { id: string; provider: string; type: "api_key" | "oauth"; status: "running" | "asking" | "done" | "failed" | "cancelled"; events: AuthEvent[]; question?: Question; error?: string };

type Login = LoginView & { abort: AbortController; answer?: (value: string) => void; reject?: (e: Error) => void; timer: NodeJS.Timeout };

/** A login nobody answers is given up after this long. */
const LOGIN_TTL_MS = 15 * 60_000;

export class ProviderLogins {
	private logins = new Map<string, Login>();
	private runtime: () => LoginRuntime | undefined;
	private signIn: (provider: string, type: LoginView["type"], interaction: AuthInteraction) => Promise<void>;

	constructor(runtime: () => LoginRuntime | undefined, signIn: ProviderLogins["signIn"]) {
		this.signIn = signIn;
		this.runtime = runtime;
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
				const levels = m.reasoning ? (getSupportedThinkingLevels(m as any) as ThinkingLevel[]) : [];
				return {
					id: `${m.provider}/${m.id}`,
					provider: m.provider,
					name: m.name || m.id,
					...(m.contextWindow ? { context: m.contextWindow } : {}),
					images: !!m.input?.includes("image"),
					reasoning: !!m.reasoning,
					...(levels.length > 1 ? { thinkingLevels: levels } : {}),
					...(price ? { price } : {}),
				};
			});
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
		const id = newId();
		const timer = setTimeout(() => {
			if (login.status === "running" || login.status === "asking") this.cancel(id);
			else this.logins.delete(id);
		}, LOGIN_TTL_MS).unref();
		const login: Login = { id, provider, type, status: "running", events: [], abort: new AbortController(), timer };
		this.logins.set(login.id, login);
		const interaction: AuthInteraction = {
			signal: login.abort.signal,
			notify: (e) => {
				login.events.push(e);
				login.timer.refresh();
			},
			prompt: (q) =>
				new Promise<string>((resolve, reject) => {
					login.question = { id: newId(), type: q.type, message: q.message, ...("placeholder" in q && q.placeholder ? { placeholder: q.placeholder } : {}), ...(q.type === "select" ? { options: q.options.map((o) => ({ ...o })) } : {}) };
					login.status = "asking";
					login.timer.refresh();
					const done = () => {
						login.timer.refresh();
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
		void this.signIn(provider, type, interaction)
			.then(() => {
				if (login.status !== "cancelled") login.status = "done";
			})
			.catch((e) => {
				if (login.status === "cancelled") return;
				login.status = "failed";
				login.error = errorMessage(e);
			})
			.finally(() => {
				login.question = undefined;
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
			l.reject?.(new Error("cancelled"));
			l.abort.abort();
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
		return { id: l.id, provider: l.provider, type: l.type, status: l.status, events: l.events, ...(l.question ? { question: l.question } : {}), ...(l.error ? { error: l.error } : {}) };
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
