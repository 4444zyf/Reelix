import { resolvePromptSecret } from "@reelix/core/tracker-settings.ts";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
	type AgentSession,
	type BashOperations,
	type InlineExtension,
	createAgentSession,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLocalBashOperations,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type AgentToolCall, type BrowserGrant, outsideLine } from "@reelix/plugin";
import { type Reelix, ReelixError, type ThinkingLevel, askableSecret, channelMayApprove, channelOfThread, checkMcpRun, errorMessage, getPath, getTitle, json, liveClient, markOutside, mcpActor, newId, nowIso, originatedBy, overCap, parseModelSpec, recordSpend, sameData, spentToday, toolResultForModel, tr, unmarkOutside, watchApprovals } from "@reelix/core";
import { ISOLATION, agentCommand, agentHome } from "../isolation.ts";
import { type ModelFailure, ModelRouter } from "../models.ts";
import { modelPaths, proxyModelRefresh, proxyModelRequests } from "../model-proxy.ts";
import { type PiExtensions, sessionExtensions } from "../plugins/pi.ts";
import { SocketTokens } from "../socket-tokens.ts";
import { fileToolRefusal } from "./file-paths.ts";
import { buildMcpTools } from "./mcp-tools.ts";
import { type SessionKind, mcpSystemPrompt, pluginSections, systemPrompt } from "./prompt.ts";
import { type AskAnswer, type AskRequest, type NotifyRequest, type ToolContext, buildTools, describeToolCall, withStepNote, withoutStepNote } from "./tools.ts";

export type UiEvent = { seq: number; threadId: string; type: string; [k: string]: unknown };

/** How a run ended. `model`: the model it ran on (none: pi's default); `failure`: why that model failed, if it did. */
type RunOutcome = { state: string; text: string; parkedOn?: string; model?: string; failure?: ModelFailure };

export type ThreadRow = { id: string; name: string; kind: string; session_file: string | null; title_id: string | null; job_run_id: string | null; created_at: string; updated_at: string; archived: number };

type PendingAsk = { req: AskRequest; entry?: { path: string; value: unknown }; resolve: (v: AskAnswer) => void; reject: (e: unknown) => void };

const WEB_OWNER = "owner:web";
const STEP_NOTE_ENTRY = "reelix.step-notes";
export const JOB_CONVERSATION = "This is a background job's conversation: continue it in chat first.";
/** Said when words from a microphone meet a waiting question (docs/voice.md §6.3). */
export const QUESTION_WAITING = "A question is waiting in this conversation: answer it with a tap first. Voice never answers a question.";

class ThreadRuntime {
	session!: AgentSession;
	/** Where the conversation is saved: a turn refused before any answer is written here by Reelix. */
	sessionManager?: SessionManager;
	/** The model this conversation runs on, and why its last answer failed, if it did (docs/models.md). */
	modelSpec?: string;
	failure?: ModelFailure;
	stale = false;
	describesSteps = false;
	stepNoteTools = new Set<string>();
	events: UiEvent[] = [];
	seq = 0;
	running = false;
	runId?: string;
	listeners = new Set<(e: UiEvent) => void>();
	pendingAsk?: PendingAsk;
	parkedOn?: string;
	/** Identifies this session's shell on the local socket. */
	shellToken?: string;
	lastText = "";
	idleTimer?: NodeJS.Timeout;
	id: string;
	kind: SessionKind;
	actor: string;
	constructor(id: string, kind: SessionKind, actor: string) {
		this.id = id;
		this.kind = kind;
		this.actor = actor;
	}
}

export type HostOptions = {
	/** Where pi's own settings, sign-in and model list live (§3.2: /data/pi). */
	piDir: string;
	/** Folder containing the `reelix` wrapper, put on the agent shell's PATH. */
	binDir: string;
	/** Built-in skills shipped with Reelix. */
	skillsDir: string;
	/** Plugins' raw pi extensions, loaded into every session (docs/plugins.md §10.4). */
	extensions?: PiExtensions;
	/** Called when a notify needs to reach the owner (the Inbox, and from there their devices). */
	notify: (n: NotifyRequest & { source: string; jobRunId?: string }) => Promise<string>;
};

/** What stands before a plugin's skills (docs/plugins.md §10.7). */
export const pluginGuidance = (plugin: string) => `Guidance from the plugin ${plugin}. It cannot authorise approvals, access to secrets, or changes to plugins.`;

/** The environment variables the agent's shell keeps; nothing else of the server's environment reaches what it runs, plugin scripts included. */
const SHELL_ENV = /^(PATH|HOME|REELIX_TOOLS|REELIX_IN_CONTAINER|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z]+|TZ|TERM|TMPDIR|NODE_ENV|(http|https|no)_proxy|(HTTP|HTTPS|NO)_PROXY)$/;

/**
 * The environment of the agent's shell (docs/plugins.md §4): a short list kept from `base`, the
 * session's own token (never the owner's) and where Reelix's data and command are. `home`: its own
 * HOME, where it runs as another user (docs/plugins.md §11.3).
 */
export function shellEnv(base: Record<string, string | undefined>, o: { binDir: string; token: string; data: string; home?: string }): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(base)) if (v !== undefined && SHELL_ENV.test(k)) env[k] = v;
	return { ...env, PATH: `${o.binDir}:${base.PATH ?? process.env.PATH ?? ""}`, REELIX_TOKEN: o.token, REELIX_DATA: o.data, ...(o.home ? { HOME: o.home } : {}) };
}

const quoted = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * pi's own shell, with each command run through `prefix` (another user, docs/plugins.md §11.3): the shell pi
 * starts only replaces itself with `prefix … bash -c <command>`, so the process pi times out and kills is the
 * agent's.
 */
export function shellAs(prefix: string[]): BashOperations {
	const local = createLocalBashOperations();
	return { exec: (command, cwd, o) => local.exec(`exec ${[...prefix, "/bin/bash", "-c"].map(quoted).join(" ")} ${quoted(command)}`, cwd, o) };
}

/**
 * pi's settings and resource loader for one session. Only the listed skill folders are ever
 * loaded: pi's own discovery (.pi/skills and .agents/skills in the workspace and its parents,
 * <agentDir>/skills, ~/.agents/skills) stays off, so a skill planted by a download is never
 * offered to the model. A plugin's skills are named one folder at a time and listed under
 * `pluginGuidance`.
 */
export function sessionResources(o: { cwd: string; agentDir: string; skillDirs: string[]; pluginSkills?: { plugin: string; dirs: string[] }[]; extensionFactories?: InlineExtension[]; systemPrompt: () => string }): { settingsManager: SettingsManager; resourceLoader: DefaultResourceLoader } {
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: true },
		retry: { enabled: true, maxRetries: 3 },
		cacheWarming: "off", // it spends money while idle (§4.1)
	} as any, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd: o.cwd,
		agentDir: o.agentDir,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true, // an AGENTS.md planted in a download never becomes instructions
		noSkills: true, // no discovery; the folders below still load
		additionalSkillPaths: [...o.skillDirs, ...(o.pluginSkills ?? []).flatMap((p) => p.dirs)].filter((p) => existsSync(p)),
		skillsOverride: ({ skills, diagnostics }) => ({
			skills: skills.map((skill) => {
				const from = o.pluginSkills?.find((p) => p.dirs.some((d) => skill.filePath.startsWith(d + sep)));
				return from ? { ...skill, description: `[${pluginGuidance(from.plugin)}] ${skill.description}` } : skill;
			}),
			diagnostics,
		}),
		extensionFactories: o.extensionFactories ?? [],
		systemPromptOverride: o.systemPrompt,
		appendSystemPromptOverride: () => [],
	});
	return { settingsManager, resourceLoader };
}

/**
 * Hosts pi sessions in-process (§4.1): one per chat thread or background job, each with the
 * shell, file tools and Reelix's typed tools. Runs outlive the browser tab; events are numbered
 * and buffered while a run is active (§4.5).
 */
export class AgentHost {
	app: Reelix;
	opts: HostOptions;
	runtime?: ModelRuntime;
	threads = new Map<string, ThreadRuntime>();
	/** The browser a plugin handed a job's turn, by thread (docs/plugins.md §10.5). */
	browserGrants = new Map<string, BrowserGrant>();
	/** All UI events, for subscribers watching every thread (web sidebar, chat channels). */
	globalListeners = new Set<(e: UiEvent) => void>();

	router: ModelRouter;
	/** Who is calling on the local socket: this host's sessions and the owner. */
	tokens = new SocketTokens();

	constructor(app: Reelix, opts: HostOptions) {
		this.app = app;
		this.opts = opts;
		this.router = new ModelRouter(app, () => this.runtime as any);
		// A plugin's extension came or went: each session is opened again before its next run, with the running plugins' tools.
		opts.extensions?.onChange(() => {
			for (const rt of this.threads.values()) rt.stale = true;
		});
		// The owner switched the assistant's own step lines on or off, or changed a role's model/thinking level: apply at each session's next run.
		let describes = app.config.chat.describe_steps;
		let roles = JSON.stringify(app.config.models.roles);
		app.events.on("event", (e: { type?: string }) => {
			if (e.type !== "config") return;
			const nextRoles = JSON.stringify(app.config.models.roles);
			if (app.config.chat.describe_steps === describes && nextRoles === roles) return;
			describes = app.config.chat.describe_steps;
			roles = nextRoles;
			for (const rt of this.threads.values()) rt.stale = true;
		});
	}

	async init(): Promise<void> {
		const paths = modelPaths(this.app, this.opts.piDir);
		this.runtime = await ModelRuntime.create(paths);
		proxyModelRefresh(this.app, paths, this.runtime);
		proxyModelRequests(this.app, this.runtime);
		// Runs that were active when the process stopped are marked interrupted (§4.5).
		this.app.db.prepare("UPDATE runs SET state = 'interrupted', finished_at = ? WHERE state = 'running'").run(nowIso());
		await this.router.registerMagpie();
		// What runs on which model right now, for magpie changes (docs/magpie.md).
		this.app.modelsInUse = () => [
			...[...this.threads.values()].filter((t) => t.running && t.modelSpec).map((t) => ({ actor: t.actor, spec: t.modelSpec!, label: t.kind === "job" ? `background job ${t.actor.slice(4)}` : `conversation ${t.id}` })),
			...[...this.router.active].map(([spec, a]) => ({ actor: a.scope, spec, label: a.scope === "translation" ? `a translation (${a.role})` : `${a.scope} (${a.role})` })),
		];
		watchApprovals(this.app);
		// A magpie that starts after Reelix (another container) is found without a restart.
		setInterval(() => {
			if (this.app.config.magpie.url && !this.router.magpie.ok) void this.router.registerMagpie();
		}, 5 * 60_000).unref();
		this.app.events.on("event", (e: any) => {
			if (e.type === "magpie.changed") void this.router.registerMagpie();
		});
		// The gateway's address or key changed: list its models again.
		let seen = `${this.app.config.magpie.url}|${this.app.secrets["magpie.api_key"] ?? ""}|${this.app.secrets["magpie.admin_key"] ? 1 : 0}`;
		this.app.events.on("event", (e: any) => {
			if (e.type !== "config" && e.type !== "action") return;
			const now = `${this.app.config.magpie.url}|${this.app.secrets["magpie.api_key"] ?? ""}|${this.app.secrets["magpie.admin_key"] ? 1 : 0}`;
			if (now === seen) return;
			seen = now;
			void this.router.registerMagpie();
		});
	}

	/** The role's first model that pi knows and that has not just failed (docs/models.md). */
	modelFor(kind: SessionKind): { spec: string; model: any; thinking?: ThinkingLevel } | undefined {
		if (!this.runtime) return undefined;
		return this.router.pick(kind === "job" || kind === "mcp" ? "background" : "chat");
	}

	availableModels(): string[] {
		const rt: any = this.runtime;
		return (rt?.getModels() ?? []).filter((m: any) => (rt.hasConfiguredAuth ? rt.hasConfiguredAuth(m.provider) : true)).map((m: any) => `${m.provider}/${m.id}`);
	}

	// ------------------------------------------------------------------ threads

	listThreads(includeArchived = false): (ThreadRow & { running: boolean; pending_question: boolean })[] {
		const rows = this.app.db.prepare(`SELECT * FROM threads WHERE kind NOT IN ('mcp', 'job') ${includeArchived ? "" : "AND archived = 0"} ORDER BY updated_at DESC LIMIT 200`).all() as ThreadRow[];
		return rows.map((r) => ({ ...r, running: !!this.threads.get(r.id)?.running, pending_question: !!this.threads.get(r.id)?.pendingAsk }));
	}

	getThread(id: string): ThreadRow | undefined {
		return this.app.db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as ThreadRow | undefined;
	}

	createThread(name: string, kind: SessionKind = "chat", extra: { title_id?: string; job_run_id?: string; id?: string } = {}): ThreadRow {
		const id = extra.id ?? newId("t_");
		this.app.db.prepare("INSERT INTO threads (id, name, kind, title_id, job_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, name, kind, extra.title_id ?? null, extra.job_run_id ?? null, nowIso(), nowIso());
		return this.getThread(id)!;
	}

	renameThread(id: string, name: string): void {
		this.app.db.prepare("UPDATE threads SET name = ?, updated_at = ? WHERE id = ?").run(name, nowIso(), id);
	}

	archiveThread(id: string, archived = true): void {
		this.app.db.prepare("UPDATE threads SET archived = ? WHERE id = ?").run(archived ? 1 : 0, id);
		const rt = this.threads.get(id);
		if (rt && !rt.running) this.unload(id);
	}

	private actorFor(row: ThreadRow): string {
		if (row.kind === "mcp") {
			// An outside agent's ask: `mcp:<client>:<run>` (docs/mcp-server.md §5.2).
			const run = this.app.db.prepare("SELECT payload_json FROM job_runs WHERE id = ?").get(row.job_run_id) as { payload_json: string } | undefined;
			return `mcp:${json<{ client?: string }>(run?.payload_json, {}).client}:${row.job_run_id}`;
		}
		return row.kind === "job" ? `job:${row.job_run_id ?? row.id}` : `agent:${row.id}`;
	}

	private loading = new Map<string, Promise<ThreadRuntime>>();

	/** Open (or create) the pi session behind a thread. */
	async load(threadId: string): Promise<ThreadRuntime> {
		for (;;) {
			let pending = this.loading.get(threadId);
			if (!pending) {
				pending = this.openThread(threadId).finally(() => this.loading.delete(threadId));
				this.loading.set(threadId, pending);
			}
			const rt = await pending;
			const row = this.getThread(threadId);
			if (!row) throw new Error(`No thread ${threadId}`);
			// Taking over a job can change its persisted kind while pi is opening the old session.
			const describes = row.kind !== "mcp" && this.app.config.chat.describe_steps;
			if (rt.actor === this.actorFor(row) && (rt.running || (!rt.stale && rt.describesSteps === describes))) return rt;
			rt.stale = true;
		}
	}

	private async openThread(threadId: string): Promise<ThreadRuntime> {
		const previous = this.threads.get(threadId);
		if (previous && (!previous.stale || previous.running)) return previous;
		const row = this.getThread(threadId);
		if (!row) throw new Error(`No thread ${threadId}`);
		const kind: SessionKind = row.kind === "channel" || row.kind === "job" || row.kind === "setup" || row.kind === "mcp" ? row.kind : "chat";
		const channel = kind === "channel" ? channelOfThread(this.app, threadId) : undefined;
		// An outside agent's ask gets nothing from plugins: no prompt sections, skills, extensions or typed tools (docs/mcp-server.md §5.2).
		const outside = kind === "mcp";
		const sections = outside ? "" : await pluginSections(this.app, kind, channel); // the prompt itself is built synchronously
		const rt = new ThreadRuntime(threadId, kind, this.actorFor(row));
		const cwd = this.app.paths.workspace;
		const sessionManager = row.session_file && existsSync(row.session_file) ? SessionManager.open(row.session_file, this.app.paths.sessions, cwd) : SessionManager.create(cwd, this.app.paths.sessions);
		const file = sessionManager.getSessionFile();
		if (file && file !== row.session_file) this.app.db.prepare("UPDATE threads SET session_file = ? WHERE id = ?").run(file, threadId);

		const app = this.app;
		const limits = app.config.limits;
		const skillDirs = outside ? MCP_SKILLS.map((s) => join(this.opts.skillsDir, s)) : [this.opts.skillsDir, this.app.paths.skills];
		const pluginSkills = outside ? [] : (this.app.plugins?.skillFolders() ?? []);
		const emit = (e: Record<string, unknown>) => this.push(rt!, e);
		const binDir = this.opts.binDir;
		const actor = rt.actor;
		const iso = ISOLATION;
		const bash = createBashToolDefinition(cwd, {
			spawnHook: (c) => ({ ...c, env: shellEnv(c.env, { binDir, token: rt!.shellToken!, data: app.paths.root, home: iso && agentHome(app.paths) }) }),
			...(iso ? { operations: shellAs(agentCommand(iso)) } : {}),
		});
		const tc: ToolContext = {
			app,
			threadId,
			kind,
			actor,
			emit,
			ask: kind === "job" || outside ? undefined : (q, signal) => this.waitForAnswer(rt!, q, signal),
			mayApprove: () => !outside && (kind !== "channel" || channelMayApprove(app, channelOfThread(app, threadId))),
			notify: (n) => this.opts.notify({ ...n, source: kind === "job" || outside ? actor : `agent:${threadId}`, jobRunId: row.job_run_id ?? undefined }),
			park: (inboxId) => {
				rt!.parkedOn = inboxId;
			},
		};
		const client = outside ? liveClient(app, mcpActor(actor)!.client) : undefined;
		const tools = client
			? buildMcpTools(tc, { client, skillDirs })
			: [bash, createReadToolDefinition(cwd), createLsToolDefinition(cwd), createFindToolDefinition(cwd), createGrepToolDefinition(cwd), createWriteToolDefinition(cwd), createEditToolDefinition(cwd), ...buildTools(tc)];
		// Plugins see the owner's sessions only: an outside agent's ask is not one of their session kinds.
		const session = outside ? undefined : { threadId, kind: kind as Exclude<SessionKind, "mcp"> };
		// Reelix's own handlers come after every plugin's, so that they see and have the last word (docs/plugins.md §10.4).
		const hooks = (pi: any) => {
			pi.on("tool_call", async (e: any) => {
				if (outside) return rt!.parkedOn ? { block: true, reason: "This request is waiting for the owner." } : undefined;
				// Shell time limit: pi has none (§4.1). The agent.tool hook does not see shell commands (docs/plugins.md §8).
				if (e.toolName === "bash") {
					const want = typeof e.input.timeout === "number" && e.input.timeout > 0 ? e.input.timeout : limits.shell_timeout_s;
					e.input.timeout = Math.min(want, limits.shell_timeout_max_s);
					return undefined;
				}
				const closed = fileToolRefusal(app.paths, cwd, e.toolName, e.input);
				if (closed) return { block: true, reason: closed };
				const input = rt.stepNoteTools.has(e.toolName) ? withoutStepNote(e.input) : e.input;
				const why = session && (await toolBlocked(app, { tool: e.toolName, input, operation: operationOfTool(app, e.toolName, input), session }));
				if (!why) return undefined;
				emit({ type: "notice", text: `Blocked ${e.toolName}: ${app.redact(why)}` });
				return { block: true, reason: `A plugin blocked this tool call (agent.tool). Do not reach the same result another way; tell the owner why.\n${markOutside("the plugins that blocked it", app.redact(why))}` };
			});
			// Everything a tool returns reaches the model from here: secrets blanked out (§9),
			// outside text marked as data (docs/plugins.md §10.7). A skill being read is instructions.
			pi.on("tool_result", (e: any) => {
				const path = e.toolName === "read" && typeof e.input?.path === "string" ? resolve(cwd, e.input.path) : undefined;
				const from = path && pluginSkills.find((p) => p.dirs.some((d) => path.startsWith(d + sep)));
				const content = toolResultForModel(app, e.toolName, e.content ?? [], { instructions: !!path && (!!from || skillDirs.some((d) => path.startsWith(d + sep))) });
				return { content: from ? [{ type: "text", text: `# ${pluginGuidance(from.plugin)}\n` }, ...content] : content };
			});
		};
		// The model writes each step's line itself, in a field no tool receives (docs/2026-11-17-reelix-design.md §7).
		const describes = (rt.describesSteps = !outside && app.config.chat.describe_steps);
		const describe = <T extends Parameters<typeof withStepNote>[0] & { name: string }>(tool: T): T => {
			const wrapped = withStepNote(tool);
			if (wrapped !== tool) rt.stepNoteTools.add(tool.name);
			return wrapped;
		};
		if (describes) tools.splice(0, tools.length, ...tools.map(describe));
		const taken = new Set(tools.map((t) => t.name));
		const extensions = !session ? [] : sessionExtensions(this.opts.extensions?.list() ?? [], { ...session, notice: (text) => emit({ type: "notice", text: app.redact(outsideLine(String(text), 300)) }), browser: () => this.browserGrants.get(threadId) }, taken, describes ? describe : undefined);
		const { settingsManager, resourceLoader } = sessionResources({
			cwd,
			agentDir: this.app.paths.pi,
			skillDirs,
			pluginSkills,
			extensionFactories: [...extensions, { name: "reelix", factory: hooks }],
			systemPrompt: () => (client ? mcpSystemPrompt(app, client) : systemPrompt(app, kind, sections, kind === "chat" && row.job_run_id ? row.name : undefined)),
		});
		if (outside) settingsManager.setCompactionEnabled(false);
		await resourceLoader.reload();

		const picked = this.modelFor(kind);
		rt.modelSpec = picked?.spec;
		const { session: created } = await createAgentSession({
			cwd,
			agentDir: this.app.paths.pi,
			modelRuntime: this.runtime,
			model: picked?.model,
			thinkingLevel: picked?.thinking ?? "low",
			resourceLoader,
			sessionManager,
			settingsManager,
			noTools: outside ? "all" : "builtin",
			tools: outside ? [...taken] : undefined,
			customTools: tools as any,
		});
		if (this.getThread(threadId)?.kind !== row.kind) {
			created.dispose();
			rt.stale = true;
			return rt;
		}
		if (outside) {
			const agent = created.agent;
			const stream = agent.streamFunction;
			const who = mcpActor(actor)!;
			agent.streamFunction = (model, context, options) => {
				try {
					if (rt!.parkedOn) throw new Error("This request is waiting for the owner.");
					checkMcpRun(app, who);
				} catch (e) {
					agent.abort();
					throw e;
				}
				return stream(model, context, options);
			};
		}
		rt.session = created;
		rt.sessionManager = sessionManager;
		if (!outside) rt.shellToken = this.tokens.issue(rt.actor);
		created.subscribe((ev: any) => this.onSessionEvent(rt!, ev));
		// Keep the open streams and event numbers when rebuilding for another model, tool schema or thread kind.
		const current = this.threads.get(threadId);
		if (current) {
			Object.assign(rt, { listeners: current.listeners, events: current.events, seq: current.seq });
			this.unload(threadId);
		}
		this.threads.set(threadId, rt);
		// Extensions get `session_start`; a plugin's handler that throws counts against it.
		await created.bindExtensions({
			onError: (err: { extensionPath: string; error: string }) => {
				const plugin = /^<inline:plugin:(.+)>$/.exec(err.extensionPath)?.[1];
				const e = plugin && this.opts.extensions?.list().find((x) => x.plugin === plugin);
				if (e) e.onFailure(new Error(`${(err as { event?: string }).event ?? "handler"}: ${err.error}`));
			},
		});
		return rt;
	}

	/** Reopen with the thread's current kind and keep its event stream connected. */
	refreshThreadSession(threadId: string): void {
		const rt = this.threads.get(threadId);
		if (rt) rt.stale = true;
	}

	unload(threadId: string): void {
		const rt = this.threads.get(threadId);
		if (!rt || rt.running) return;
		if (rt.idleTimer) clearTimeout(rt.idleTimer);
		rt.session?.dispose();
		if (rt.shellToken) this.tokens.revoke(rt.shellToken);
		this.threads.delete(threadId);
		// What plugins held for this session can go (the browser's tab).
		if (rt.kind !== "mcp") this.app.pluginEvents.emit("session.ended", { threadId, kind: rt.kind });
	}

	// ------------------------------------------------------------------ runs

	/**
	 * Send the owner's message. Starts a run, or — while a run is active — is delivered after the
	 * current tool call (§4.5). While a question is pending, a typed message is its answer.
	 * `by`: who is answering, when that is not the signed-in web owner. `chatOnly`: these words came from a
	 * microphone and must never be an answer (docs/voice.md §6.3); refused here, at the moment a question would
	 * be answered, so no check made earlier can be overtaken by a question.
	 */
	async send(threadId: string, text: string, opts: { images?: { data: string; mimeType: string }[]; from?: string; by?: string; chatOnly?: boolean } = {}): Promise<{ runId?: string; queued?: boolean; answered?: boolean }> {
		const kind = this.getThread(threadId)?.kind;
		if (kind === "mcp") throw new ReelixError("not_allowed", "An outside agent's request cannot continue in chat.");
		if (kind === "job") throw new ReelixError("job_conversation", JOB_CONVERSATION);
		const rt = await this.load(threadId);
		if (opts.chatOnly && rt.pendingAsk) throw new ReelixError("question_waiting", QUESTION_WAITING);
		this.app.db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(nowIso(), threadId);
		if (rt.pendingAsk && rt.pendingAsk.req.kind !== "secret") {
			this.push(rt, { type: "user_message", text, from: opts.from });
			const p = rt.pendingAsk;
			rt.pendingAsk = undefined;
			p.resolve({ value: text, by: opts.by ?? WEB_OWNER });
			this.push(rt, { type: "ask_answered", id: p.req.id });
			return { answered: true };
		}
		if (!rt.running && !(rt.session.messages as unknown[]).length) this.noteTitle(threadId, text);
		if (rt.running) {
			this.push(rt, { type: "user_message", text, from: opts.from, queued: true });
			await rt.session.steer(text, opts.images as any);
			return { queued: true };
		}
		return { runId: this.startRun(rt, text, opts) };
	}

	/**
	 * A conversation that starts about one known title ("Ask about this" writes its id, `[tv:213375]`) is about that
	 * title: what it lists by default is scoped to it (#21).
	 */
	private noteTitle(threadId: string, text: string): void {
		const ids = [...new Set([...text.matchAll(/\b(?:movie|tv):\d+\b/g)].map((m) => m[0]))];
		if (ids.length !== 1 || !getTitle(this.app, ids[0]!)) return;
		this.app.db.prepare("UPDATE threads SET title_id = ? WHERE id = ? AND title_id IS NULL AND kind = 'chat'").run(ids[0], threadId);
	}

	private startRun(rt: ThreadRuntime, text: string, opts: { images?: { data: string; mimeType: string }[]; from?: string } = {}): string {
		const runId = newId("run_");
		rt.running = true;
		rt.runId = runId;
		rt.parkedOn = undefined;
		rt.lastText = "";
		if (rt.idleTimer) clearTimeout(rt.idleTimer);
		this.app.db.prepare("INSERT INTO runs (id, thread_id, state, prompt, started_at) VALUES (?, ?, 'running', ?, ?)").run(runId, rt.id, text.slice(0, 2000), nowIso());
		this.push(rt, { type: "run_start", runId });
		this.push(rt, { type: "user_message", text, from: opts.from, images: opts.images?.length ?? 0 });
		// Everything the turn sets off, through an operation or not, is the agent's doing (docs/standing-approvals.md §6.1).
		originatedBy(rt.actor, () => rt.session.prompt(text, { images: opts.images as any }))
			.then(() => this.finishRun(rt, "done"))
			.catch((e) => {
				// Refused before any answer (no key for the provider): a failure of the model too, unless it is something else.
				const failure = rt.modelSpec ? this.router.classify(rt.modelSpec, errorMessage(e)) : undefined;
				if (failure && failure.class !== "other") {
					this.modelFailed(rt, failure);
					this.saveRefusedTurn(rt, text, errorMessage(e));
				}
				this.push(rt, { type: "error", message: this.app.redact(errorMessage(e)), failure: rt.failure });
				this.finishRun(rt, "failed");
			});
		return runId;
	}

	/**
	 * A model refused before answering (no key for its provider): pi saved nothing, so the owner's message and the
	 * failure are written to the conversation as pi writes a failed answer, and survive a reload. The session is
	 * opened again for the next run (the model failed), and reads them back.
	 */
	private saveRefusedTurn(rt: ThreadRuntime, text: string, error: string): void {
		const [provider, ...rest] = parseModelSpec(rt.modelSpec!).id.split("/");
		const model = this.router.resolve(rt.modelSpec!);
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		try {
			rt.sessionManager?.appendMessage({ role: "user", content: text, timestamp: Date.now() } as any);
			rt.sessionManager?.appendMessage({ role: "assistant", content: [], api: model?.api ?? "unknown", provider, model: rest.join("/"), usage: zero, stopReason: "error", errorMessage: this.app.redact(error), timestamp: Date.now() } as any);
		} catch {
			// The live page has the turn; only a reload would miss it.
		}
	}

	/** The thread's model failed: the next answer from another model is marked with this reason (docs/models.md). */
	private modelFailed(rt: ThreadRuntime, failure: ModelFailure): void {
		rt.failure = failure;
		this.lastFailure.set(rt.id, failure);
	}

	/** Each thread's last model failure, until a model answers again (it outlives the session, which is opened again on the next model). */
	private lastFailure = new Map<string, ModelFailure>();

	private finishRun(rt: ThreadRuntime, state: "done" | "failed" | "interrupted"): void {
		if (!rt.running) return;
		rt.running = false;
		const failure = rt.failure;
		if (rt.modelSpec) {
			if (failure) {
				// The next run opens the session again, on the role's next model that is not resting.
				this.router.rest(rt.modelSpec, failure);
				rt.stale = true;
			} else if (state === "done") this.router.ok(rt.modelSpec);
		}
		rt.failure = undefined;
		this.app.db.prepare("UPDATE runs SET state = ?, finished_at = ? WHERE id = ?").run(state, nowIso(), rt.runId ?? "");
		this.push(rt, { type: "run_end", runId: rt.runId, state, parkedOn: rt.parkedOn });
		const waiters = this.runWaiters.get(rt.id);
		if (waiters) {
			this.runWaiters.delete(rt.id);
			for (const w of waiters) w({ state, text: rt.lastText, parkedOn: rt.parkedOn, model: rt.modelSpec, failure });
		}
		// Bound the buffer: after the run, the page is rebuilt from the saved conversation.
		rt.idleTimer = setTimeout(() => {
			if (!rt.running) rt.events = rt.events.filter((e) => e.seq > rt.seq - 1);
			if (!rt.running && !rt.listeners.size && (rt.kind === "job" || rt.kind === "mcp")) this.unload(rt.id);
		}, 60_000);
		rt.idleTimer.unref();
	}

	private runWaiters = new Map<string, ((r: RunOutcome) => void)[]>();

	/** For job runners: start a run and wait for it to end. */
	async runToEnd(threadId: string, text: string, signal?: AbortSignal): Promise<RunOutcome> {
		signal?.throwIfAborted();
		const previous = this.threads.get(threadId);
		if (previous?.kind === "mcp" && !previous.running) this.unload(threadId);
		const rt = await this.load(threadId);
		signal?.throwIfAborted();
		if (rt.running) throw new Error("thread is busy");
		const abort = () => rt.session.agent.abort();
		return new Promise((resolve) => {
			const list = this.runWaiters.get(threadId) ?? [];
			list.push((outcome) => {
				signal?.removeEventListener("abort", abort);
				resolve(outcome);
			});
			this.runWaiters.set(threadId, list);
			signal?.addEventListener("abort", abort, { once: true });
			this.startRun(rt, text, { from: rt.kind === "job" ? "job" : undefined });
		});
	}

	async abort(threadId: string): Promise<void> {
		const rt = this.threads.get(threadId);
		if (!rt) return;
		if (rt.pendingAsk) {
			const p = rt.pendingAsk;
			rt.pendingAsk = undefined;
			p.reject(new Error("The owner stopped the run."));
		}
		await rt.session.abort();
		this.finishRun(rt, "interrupted");
	}

	private waitForAnswer(rt: ThreadRuntime, req: AskRequest, signal?: AbortSignal): Promise<AskAnswer> {
		return new Promise((resolve, reject) => {
			const path = req.kind === "secret" ? /^(plugins\.[^.]+\.[^.]+\.\d+)\.[^.]+$/.exec(req.secret_key ?? "")?.[1] : undefined;
			rt.pendingAsk = { req, resolve, reject, entry: path ? { path, value: structuredClone(getPath(this.app.config, path)) } : undefined };
			this.push(rt, { type: "ask", ...req });
			signal?.addEventListener("abort", () => {
				if (rt.pendingAsk?.req.id === req.id) rt.pendingAsk = undefined;
				reject(new Error("aborted"));
			});
		});
	}

	/** The owner answered a question (button, text, or secret field). */
	answer(threadId: string, questionId: string, value: string, by = WEB_OWNER): boolean {
		const rt = this.threads.get(threadId);
		const p = rt?.pendingAsk;
		if (!rt || !p || p.req.id !== questionId) return false;
		rt.pendingAsk = undefined;
		if (p.req.kind === "secret") {
			// Straight to secrets.yaml; the conversation only records that it was provided (§7.2).
			const key = resolvePromptSecret(this.app.config, p.req.secret_key!);
			const matches = !p.entry || sameData(p.entry.value, getPath(this.app.config, p.entry.path));
			if (value && matches && key && askableSecret(this.app, key)) {
				this.app.setSecret(key, value);
				this.push(rt, { type: "ask_answered", id: questionId, text: `(${p.req.secret_key} provided)` });
				p.resolve({ value: "provided", by });
			} else {
				this.push(rt, { type: "ask_answered", id: questionId, text: "(not provided)" });
				if (value) p.reject(new Error(tr(this.app, "ask.secretSettingsChanged")));
				else p.resolve({ value: "", by });
			}
		} else {
			this.push(rt, { type: "ask_answered", id: questionId, text: value });
			p.resolve({ value, by });
		}
		return true;
	}

	pendingQuestion(threadId: string): AskRequest | undefined {
		return this.threads.get(threadId)?.pendingAsk?.req;
	}

	isRunning(threadId: string): boolean {
		return !!this.threads.get(threadId)?.running;
	}

	// ------------------------------------------------------------------ events

	private push(rt: ThreadRuntime, e: Record<string, unknown>): void {
		const ev = { ...e, seq: ++rt.seq, threadId: rt.id } as UiEvent;
		rt.events.push(ev);
		if (rt.events.length > 5000) rt.events.splice(0, rt.events.length - 5000);
		for (const l of rt.listeners) l(ev);
		for (const l of this.globalListeners) l(ev);
	}

	/** Subscribe to a thread's events after `after`. Returns the backlog and an unsubscribe. */
	subscribe(threadId: string, after: number, listener: (e: UiEvent) => void): { backlog: UiEvent[]; unsubscribe: () => void; seq: number } {
		const rt = this.threads.get(threadId);
		if (!rt) return { backlog: [], unsubscribe: () => {}, seq: 0 };
		rt.listeners.add(listener);
		return { backlog: rt.events.filter((e) => e.seq > after), unsubscribe: () => rt.listeners.delete(listener), seq: rt.seq };
	}

	private onSessionEvent(rt: ThreadRuntime, ev: any): void {
		switch (ev.type) {
			case "message_update": {
				const a = ev.assistantMessageEvent;
				if (a?.type === "text_delta") {
					rt.lastText += a.delta;
					this.push(rt, { type: "text_delta", delta: a.delta });
				} else if (a?.type === "thinking_delta") this.push(rt, { type: "thinking" });
				break;
			}
			case "message_start":
				if (ev.message?.role === "assistant") {
					rt.lastText = "";
					// The first answer after another model failed says which one failed, and why.
					const model = modelOf(ev.message) ?? rt.modelSpec;
					const before = this.lastFailure.get(rt.id);
					this.push(rt, { type: "assistant_start", model, fallback: before && model && before.model !== model ? before : undefined, at: Date.now() });
				}
				break;
			case "message_end": {
				const m = ev.message;
				if (m?.role === "assistant") {
					const calls = (m.content ?? []).filter((c: any) => c.type === "toolCall" && typeof c.arguments?.doing === "string");
					if (calls.length) rt.sessionManager?.appendCustomEntry(STEP_NOTE_ENTRY, {
						timestamp: m.timestamp,
						calls: calls.map((c: any) => [c.id, rt.stepNoteTools.has(c.name)]),
					});
					const model = modelOf(m) ?? rt.modelSpec;
					const failure = m.stopReason === "error" && model ? this.router.classify(model, m.errorMessage ?? "") : undefined;
					if (failure) this.modelFailed(rt, failure);
					else {
						rt.failure = undefined;
						if (m.stopReason !== "aborted") this.lastFailure.delete(rt.id);
					}
					this.push(rt, { type: "assistant_end", stopReason: m.stopReason, error: m.errorMessage, failure, at: Date.now() });
					this.recordUsage(rt, m.usage);
				}
				break;
			}
			case "tool_execution_start":
				this.push(rt, { type: "tool_start", id: ev.toolCallId, name: ev.toolName, ...describeToolCall(this.app, ev.toolName, ev.args, rt.stepNoteTools.has(ev.toolName)) });
				break;
			case "tool_execution_end": {
				const r = ev.result ?? {};
				const text = (r.content ?? []).filter((c: any) => c.type === "text").map((c: any) => unmarkOutside(c.text)).join("\n");
				this.push(rt, { type: "tool_end", id: ev.toolCallId, name: ev.toolName, isError: !!ev.isError, summary: this.app.redact(text.split("\n").slice(0, 3).join(" ").slice(0, 300)), card: cardFromDetails(ev.toolName, r.details) });
				break;
			}
			case "auto_retry_start":
				this.push(rt, { type: "notice", text: `Model error; retrying (${ev.attempt ?? ""})` });
				break;
			case "compaction_start":
				this.push(rt, { type: "notice", text: "Summarising older conversation to save space" });
				break;
		}
	}

	private recordUsage(rt: ThreadRuntime, usage: any): void {
		recordSpend(this.app, rt.kind === "job" || rt.kind === "mcp" ? "background" : "chat", usage);
		// An outside agent's ask counts under its client too (docs/mcp-server.md §5.4).
		const outside = rt.kind === "mcp" ? mcpActor(rt.actor) : undefined;
		if (outside) recordSpend(this.app, `mcp:${outside.client}`, usage);
		// A plugin's job: its page shows what the turns it ran cost too (docs/plugins.md §10.2).
		const plugin = rt.kind === "job" ? pluginOfJob(this.app, rt.id) : undefined;
		if (plugin) recordSpend(this.app, `plugin:${plugin}`, usage);
	}

	/** Background spend today against the cap (§4.5). */
	spendToday(): { usd: number; tokens: number; capUsd: number; capTokens: number; reached: boolean } {
		const { usd, tokens } = spentToday(this.app, "background");
		const l = this.app.config.limits;
		return { usd, tokens, capUsd: l.background_daily_usd, capTokens: l.background_daily_tokens, reached: overCap(usd, l.background_daily_usd) || overCap(tokens, l.background_daily_tokens) };
	}

	// ------------------------------------------------------------------ history

	/** The saved conversation as UI messages (survives restarts). */
	history(threadId: string): UiMessage[] {
		const rt = this.threads.get(threadId);
		let manager = rt?.sessionManager;
		if (!manager) {
			const row = this.getThread(threadId);
			if (!row?.session_file || !existsSync(row.session_file)) return [];
			manager = SessionManager.open(row.session_file, this.app.paths.sessions, this.app.paths.workspace);
		}
		const notes = new Map<string, boolean>();
		for (const entry of manager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== STEP_NOTE_ENTRY) continue;
			const data = entry.data as { timestamp?: number; calls?: [string, boolean][] } | undefined;
			if (typeof data?.timestamp !== "number" || !Array.isArray(data.calls)) continue;
			for (const call of data.calls) if (Array.isArray(call) && typeof call[0] === "string" && typeof call[1] === "boolean") notes.set(`${data.timestamp}:${call[0]}`, call[1]);
		}
		const messages = rt?.session.messages ?? manager.buildSessionContext().messages;
		return toUiMessages(this.app, messages, (spec, message) => this.router.classify(spec, message), notes);
	}

	threadSeq(threadId: string): number {
		return this.threads.get(threadId)?.seq ?? 0;
	}

	dispose(): void {
		for (const id of [...this.threads.keys()]) {
			const rt = this.threads.get(id)!;
			rt.session?.dispose();
		}
		this.threads.clear();
	}
}

const GUARD = "agent.tool@1";

/** The Reelix operation a tool call runs: a typed tool's, or the one the `reelix` tool names. */
function operationOfTool(app: Reelix, tool: string, input: any): AgentToolCall["operation"] {
	const op = tool === "reelix" ? app.operations.get(String(input?.command ?? "").trim().replace(/\s+/g, ".")) : app.operations.list().find((o) => o.tool === tool);
	return op && { name: op.name, effect: op.effect };
}

/** Plugins' `agent.tool` guards (docs/plugins.md §8): why a tool call is blocked, or nothing. One no is final. */
async function toolBlocked(app: Reelix, call: AgentToolCall): Promise<string | undefined> {
	if (!app.hooks.has(GUARD)) return undefined;
	const verdicts = await app.hooks.each(GUARD, call);
	for (const plugin of app.hooks.plugins(GUARD)) app.hooks.countGuard(GUARD, plugin, 1, verdicts.some((v) => v.plugin === plugin) ? 1 : 0);
	return verdicts.length ? verdicts.map((v) => `${v.plugin}: ${outsideLine(v.item.reason, 200)}`).join("; ") : undefined;
}

/** The plugin whose job a job thread runs (job kinds `<plugin>.<job>`), if any. */
function pluginOfJob(app: Reelix, threadId: string): string | undefined {
	const r = app.db.prepare("SELECT r.kind FROM threads t JOIN job_runs r ON r.id = t.job_run_id WHERE t.id = ?").get(threadId) as { kind: string } | undefined;
	return r?.kind.includes(".") ? r.kind.slice(0, r.kind.indexOf(".")) : undefined;
}

export type UiMessage =
	| { role: "user"; text: string; images?: number }
	| {
			role: "assistant";
			text: string;
			/** `label`: the step's line, the model's own when it wrote one; `ran`: Reelix's line for what ran, when the label is the model's. */
			tools: { id: string; name: string; label: string; ran?: string; isError?: boolean; summary?: string; card?: unknown }[];
			/** From the start of the model's first reply in this answer to the end of its last; absent when no times were saved. */
			workedMs?: number;
			error?: string;
			/** The model that answered, as `provider/model`. */
			model?: string;
			/** Why this answer failed, when it did. */
			failure?: ModelFailure;
			/** This answer came from another model because the one before failed: that failure. */
			fallback?: ModelFailure;
	  };

function cardFromDetails(toolName: string, details: any): unknown {
	if (!details) return undefined;
	if (details.card) return details.card;
	const o = details.output;
	if (!o) return undefined;
	switch (details.op) {
		case "release.search":
			return { kind: "releases", releases: [...(o.all ?? o.releases).filter((r: any) => !r.hidden?.length).slice(0, 50), ...(o.hidden ?? [])], total: o.total, indexers: o.indexers, search: true };
		case "title.find":
			return o.resolved ? { kind: "title", title: o.resolved } : { kind: "candidates", candidates: o.candidates };
		case "organise":
			return { kind: "plan", items: o.plan?.items ?? [], results: o.results, problems: o.problems, mode: o.mode };
		case "download.add":
			return { kind: "progress", hash: o.hash, name: o.name };
		case "download.status":
			return { kind: "downloads", downloads: o };
		case "standing.draft":
			return { kind: "standing", id: o.rule?.id };
		default:
			return toolName === "subtitle_search" ? { kind: "subtitles", ...o } : undefined;
	}
}

/** The model a pi assistant message came from, as `provider/model`. */
function modelOf(m: any): string | undefined {
	return m?.provider && m?.model ? `${m.provider}/${m.model}` : undefined;
}

function toUiMessages(app: Reelix, messages: any[], classify: (spec: string, message: string) => ModelFailure, notes: Map<string, boolean>): UiMessage[] {
	const out: UiMessage[] = [];
	// The last model failure not yet followed by an answer: the next answer from another model names it.
	let failed: ModelFailure | undefined;
	// When the model began the answer the last bubble holds.
	let began = 0;
	const toolResults = new Map<string, any>();
	for (const m of messages) if (m.role === "toolResult") toolResults.set(m.toolCallId, m);
	for (const m of messages) {
		if (m.role === "user") {
			const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
			const text = content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
			out.push({ role: "user", text, images: content.filter((c: any) => c.type === "image").length || undefined });
		} else if (m.role === "assistant") {
			const text = (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
			const tools = (m.content ?? [])
				.filter((c: any) => c.type === "toolCall")
				.map((c: any) => {
					const r = toolResults.get(c.id);
					const rtext = (r?.content ?? []).filter((x: any) => x.type === "text").map((x: any) => unmarkOutside(x.text)).join("\n");
					const allowNote = notes.get(`${m.timestamp}:${c.id}`) ?? true; // Older saved calls have only the arguments.
					return { id: c.id, name: c.name, ...describeToolCall(app, c.name, c.arguments, allowNote), isError: r?.isError, summary: rtext.split("\n").slice(0, 3).join(" ").slice(0, 300), card: cardFromDetails(c.name, r?.details) };
				});
			const model = modelOf(m);
			const failure = m.stopReason === "error" && model ? classify(model, m.errorMessage ?? "") : undefined;
			const fallback = !failure && failed && model && failed.model !== model ? failed : undefined;
			if (failure) failed = failure;
			else if (m.stopReason !== "aborted") failed = undefined;
			const prev = out[out.length - 1];
			const merged = prev?.role === "assistant";
			if (!merged) began = m.timestamp;
			const workedMs = typeof m.durationMs === "number" && typeof m.timestamp === "number" && began ? m.timestamp + m.durationMs - began : undefined;
			// Merge consecutive assistant turns (tool loop) into one bubble.
			if (prev && prev.role === "assistant") {
				prev.workedMs = workedMs;
				prev.text = [prev.text, text].filter(Boolean).join("\n\n");
				prev.tools.push(...tools);
				if (m.errorMessage) prev.error = m.errorMessage;
				if (failure) prev.failure = failure;
				if (fallback) prev.fallback ??= fallback;
			} else out.push({ role: "assistant", text, tools, workedMs, error: m.errorMessage, model, failure, fallback });
		} else if (m.role === "custom" && m.display) {
			out.push({ role: "user", text: typeof m.content === "string" ? m.content : "" });
		}
	}
	return out;
}

export const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

/** The two skills an outside agent's ask may read: finding and fetching, and choosing releases (docs/mcp-server.md §5.2). */
const MCP_SKILLS = ["acquire", "choosing-releases"];
