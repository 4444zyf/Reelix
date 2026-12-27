/**
 * The Reelix server: one Node process (§3). Web UI + API + event streams, the private local
 * socket for the CLI, the pi host, job runner, completion watcher and the plugins.
 * Run this file to start it; `reelix serve`, `reelix plugin dev` and scripts/demo.ts call `startServer`.
 */
import { BrowserHandoffManager } from "./browser/handoff.ts";
import { attachBrowserUpgrade } from "./browser/routes.ts";
import { BrowserStreamHub } from "./browser/stream.ts";
import { BrowserService } from "./browser/service.ts";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Type } from "typebox";
import { Reelix, type StrategyTickState, applyEnvDefaults, dataPaths, errorMessage, pluginsWithZeroBudget, reconcileOnStartup, runStrategyTick, upgradeDailyLimits } from "@reelix/core";
import { acquireLock } from "@reelix/core/lock.ts";
import { AgentHost, REPO_ROOT } from "./agent/host.ts";
import { postToInbox } from "./agent/tools.ts";
import { startFollows } from "./follows.ts";
import { agentSocketApp, socketApp, webApp } from "./http.ts";
import { ISOLATION, isolateData } from "./isolation.ts";
import { JobRunner } from "./jobs.ts";
import { McpAsks } from "./mcp-ask.ts";
import { modelPaths, signIn } from "./model-proxy.ts";
import { ProviderLogins, providerOperations } from "./model-login.ts";
import { modelTestOperation } from "./models.ts";
import { registerNightly } from "./nightly.ts";
import { registerCurator } from "./curator.ts";
import { registerCollections } from "./collections.ts";
import { registerFilmNight } from "./film-night.ts";
import { GuestListener } from "./film-night-guest.ts";
import { Watcher } from "./watcher.ts";
import { PluginManager } from "./plugins/manager.ts";
import { PiExtensions } from "./plugins/pi.ts";
import { PluginRoutes } from "./plugins/routes.ts";
import { startTranslation } from "./translation.ts";
import { startWatch } from "./watch.ts";

/**
 * Start Reelix on the data folder of `REELIX_DATA`.
 * `devPlugin`: a plugin folder loaded as well, without install record or hash (`reelix plugin dev`, docs/plugins.md §13.3);
 * only the command line can name one.
 */
export async function startServer(o: { devPlugin?: string } = {}): Promise<void> {
	// SIGUSR1 would open Node's debugger, code execution in Reelix for any process of its user (a plugin's too). Every
	// start passes --disable-sigusr1; a listener keeps it closed for a start by hand without it (docs/plugins.md §11.7).
	process.on("SIGUSR1", () => undefined);
	const paths = dataPaths();
	const release = acquireLock(paths, "server");
	if (!release) {
		console.error(`Another Reelix process holds the lock on ${paths.root}.`);
		process.exit(1);
	}
	let app: Reelix | undefined;
	try {
		app = new Reelix();
		// In the image the agent's shell and plugins' processes run as other users: close the data folder to them first.
		if (ISOLATION) isolateData(app.paths, ISOLATION);
		app.watchConfig();
		if (app.configWarning) console.warn(app.configWarning);
		// Before anything saves config.yaml, which is how the upgrade tells an older data folder from a new one.
		upgradeDailyLimits(app, pluginsWithZeroBudget(app).map((id) => `plugin ${id}`));
		// Addresses docker-compose.yml passes for the services it started (only into empty settings).
		for (const a of applyEnvDefaults(app)) console.log(`Setting from the environment: ${a}`);

		const binDir = process.env.REELIX_BIN_DIR ?? join(REPO_ROOT, "bin");
		process.env.REELIX_BIN_DIR = binDir;
		let jobs!: JobRunner;
		// Plugins' raw pi extensions and routes: the agent host and the web server read what the plugins register.
		const extensions = new PiExtensions();
		const routes = new PluginRoutes();

		const host = new AgentHost(app, {
			piDir: process.env.REELIX_PI_DIR ?? app.paths.pi,
			binDir,
			skillsDir: join(REPO_ROOT, "skills"),
			extensions,
			notify: async (n) => postToInbox(app!, n).id,
		});
		try {
			await host.init();
		} catch (e) {
			console.error(`The agent could not start: ${errorMessage(e)}. Operations, the watcher and the web UI still run.`);
		}

		jobs = new JobRunner(app, host);
		const asks = new McpAsks(app, jobs);
		const watcher = new Watcher(app, jobs);
		const rescheduled = [registerNightly(app, jobs)];
		registerCurator(app, jobs, host);
		const stopCollections = registerCollections(app, jobs, host);
		registerFilmNight(app, jobs, host);
		// A new time or day takes effect at once, not after the old one has passed.
		app.pluginEvents.on("config.changed", ({ paths }) => {
			if (!paths.some((p) => p.startsWith("schedule."))) return;
			for (const schedule of rescheduled) {
				try {
					schedule();
				} catch (e) {
					console.warn(`Schedule not changed: ${errorMessage(e)}`);
				}
			}
		});

		// Operations that need the running server.
		app.operations.add(modelTestOperation(host.router));
		const browser = new BrowserService(app, (thread) => host.browserGrants.get(thread));
		const streamHub = new BrowserStreamHub(browser);
		const handoffs = new BrowserHandoffManager(app, browser, streamHub);
		const logins = new ProviderLogins(
			() => host.runtime,
			(provider, type, ui, opts) => signIn(app!, modelPaths(app!, host.opts.piDir), host.runtime!, provider, type, ui, opts),
			{ app, handoffs },
		);
		for (const o of providerOperations(logins)) app.operations.add(o);
		app.operations.add({
			name: "job.run",
			summary: "Start a background agent job now with a task in plain words",
			effect: "write",
			input: Type.Object({ task: Type.String(), title: Type.Optional(Type.String()) }),
			positional: ["task"],
			async run(_ctx, i) {
				return { id: jobs.enqueue("agent", { prompt: i.task, title: i.title ?? i.task.slice(0, 60) }) };
			},
			toText: (o: any) => `Queued background job ${o.id}.`,
		});
		app.operations.add({
			name: "job.list",
			summary: "Scheduled jobs and recent job runs",
			effect: "read",
			input: Type.Object({}),
			async run() {
				return jobs.list();
			},
			toText: (o: any) => `${o.jobs.map((j: any) => `${j.id} | ${j.kind} | ${j.schedule} | next ${j.next_run_at}`).join("\n")}\nruns:\n${o.runs.slice(0, 20).map((r: any) => `${r.id} | ${r.kind} | ${r.state} | ${r.created_at.slice(0, 16)} | ${(r.summary ?? "").slice(0, 80)}`).join("\n")}`,
		});
		startFollows({ app, host, jobs });
		startTranslation({ app, host, jobs });
		startWatch({ app, router: host.router, jobs });
		const builtInPlugins = join(REPO_ROOT, "plugins");
		const pluginManager = new PluginManager({ app, jobs, host, browser, handoffs, dirs: [builtInPlugins], builtInDirs: [builtInPlugins], plugins: o.devPlugin ? [o.devPlugin] : [], install: { dir: app.paths.plugins, npmCache: join(app.paths.cache, "npm") }, model: host.router, routes, pi: extensions });
		// Restarting is offered only where something starts Reelix again: docker-compose.yml (restart: unless-stopped) says so.
		if (process.env.REELIX_RESTART === "exit") {
			app.operations.add({
				name: "server.restart",
				summary: "Restart Reelix: it stops and its supervisor starts it again, loading plugins installed or updated since it started",
				effect: "admin",
				input: Type.Object({}),
				async run() {
					setTimeout(() => void shutdown(75), 300).unref();
					return { next: "Reelix is restarting; the page reconnects by itself." };
				},
				toText: (o: { next: string }) => o.next,
			});
		}
		app.plugins = pluginManager;
		await browser.start();
		handoffs.start();
		await pluginManager.start();

		const settled = await reconcileOnStartup(app);
		if (settled.settled || settled.unknown) console.log(`Ledger: settled ${settled.settled} interrupted actions; ${settled.unknown} remain unknown.`);

		const deps = { app, host, jobs, browser, streamHub, handoffs, webDir: process.env.REELIX_WEB_DIR ?? join(REPO_ROOT, "packages/web/dist"), routes, devPlugin: o.devPlugin, asks };

		// Local sockets (§3.3): the owner's, private to Reelix's user, and the agent shell's, which needs a session's token.
		for (const f of [app.paths.socket, app.paths.agentSocket]) if (existsSync(f)) unlinkSync(f);
		host.tokens.writeOwnerToken(app);
		const { createServer } = await import("node:http");
		const { getRequestListener } = await import("@hono/node-server");
		const socketServer = createServer(getRequestListener(socketApp(deps).fetch));
		socketServer.listen(app!.paths.socket, () => chmodSync(app!.paths.socket, 0o600));
		const agentSocketServer = createServer(getRequestListener(agentSocketApp(deps).fetch));
		agentSocketServer.listen(app!.paths.agentSocket, () => chmodSync(app!.paths.agentSocket, 0o666));

		const web = serve({ fetch: webApp(deps).fetch, hostname: app.config.web.host, port: Number(process.env.REELIX_PORT ?? app.config.web.port) }, (info) => {
			console.log(`Reelix is listening on http://${info.address}:${info.port} (data: ${app!.paths.root})`);
		});

		const detachBrowserUpgrade = attachBrowserUpgrade(web, deps);

		jobs.start();
		// The guests' own port, open only while a film night is live (docs/film-night.md §5.2).
		const guests = new GuestListener(app);
		void guests.sync();
		asks.start();
		watcher.start();
		// The tracker strategy's tick (docs/tracker-strategy.md §5.2): every 5 minutes, and soon after a start, which is the
		// restart's comparison of its records with the downloader.
		const strategyState: StrategyTickState = {};
		const strategyFirst = setTimeout(() => void runStrategyTick(app!, strategyState), 20_000);
		const strategyTimer = setInterval(() => void runStrategyTick(app!, strategyState), 5 * 60_000);

		let stopping = false;
		/** `code` 75: stopped to be started again (server.restart). */
		async function shutdown(code = 0) {
			if (stopping) return;
			stopping = true;
			console.log("Stopping…");
			await watcher.stop();
			clearTimeout(strategyFirst);
			clearInterval(strategyTimer);
			await jobs.stop();
			asks.stop();
			await stopCollections();
			detachBrowserUpgrade();
			await handoffs.shutdown();
			await streamHub.shutdown();
			await pluginManager.stop();
			await browser.shutdownService();
			web.close();
			await guests.close();
			socketServer.close();
			agentSocketServer.close();
			host.dispose();
			for (const f of [app!.paths.socket, app!.paths.agentSocket, app!.paths.ownerToken]) {
				try {
					unlinkSync(f);
				} catch {}
			}
			app!.close();
			release!();
			process.exit(code);
		}
		process.on("SIGINT", () => void shutdown());
		process.on("SIGTERM", () => void shutdown());
	} catch (e) {
		try {
			app?.close();
		} catch {}
		release();
		throw e;
	}
}

if (process.argv[1] === import.meta.filename) await startServer();
