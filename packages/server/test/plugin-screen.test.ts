import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { type AppEvent, type PluginInfo, runOperation } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import ts from "typescript";
import { makeSessionCookie } from "../src/auth.ts";
import { webApp } from "../src/http.ts";
import { declarations, readManifest } from "../src/plugins/manifest.ts";
import { SCREEN_CSP, screenDocument } from "../src/plugins/screen.ts";

function screenPlugin(root: string, screen: unknown, runtime = "process", id = "screeny") {
	const dir = join(root, id);
	mkdirSync(join(dir, "src"), { recursive: true });
	mkdirSync(join(dir, "ui"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: id, version: "1.0.0", type: "module", reelix: { api: 0, id, entry: "./src/index.ts", runtime, screen, uses: { operations: { look: "read", wipe: "destructive", publish: "write" } } } }));
	writeFileSync(join(dir, "src/index.ts"), `import { Type, definePlugin } from "@reelix/plugin";
export default definePlugin({ async activate(ctx) {
	await ctx.operation({ name: "look", summary: "Looks", effect: "read", input: Type.Object({}), async run() { return { seen: true }; } });
	await ctx.operation({ name: "publish", summary: "Publishes", effect: "write", input: Type.Object({ count: Type.Optional(Type.Number()) }), async run({ count }) {
		if (count !== undefined) await ctx.screen.badge(count);
		await ctx.screen.changed();
		return {};
	} });
	await ctx.operation({ name: "wipe", summary: "Wipes", effect: "destructive", input: Type.Object({}), async run() { return { wiped: true }; } });
} });
`);
	writeFileSync(join(dir, "ui/index.html"), `<!doctype html><html><head><link rel="stylesheet" href="look.css"><script src="../src/index.ts"></script></head><body><p>hi</p><script src="look.js"></script><script src="https://cdn.example/x.js"></script></body></html>`);
	writeFileSync(join(dir, "ui/look.js"), `document.body.dataset.ok = "1"; const s = "</script>";`);
	writeFileSync(join(dir, "ui/look.css"), `p { color: var(--fg); }`);
	return dir;
}

test("a screen: one document with Reelix's CSP and bridge first, its own files inline; it runs only its plugin's operations, as the plugin", async () => {
	const root = mkdtempSync(join(tmpdir(), "reelix-screen-"));
	const dir = screenPlugin(root, { entry: "./ui/index.html", title: "Screeny" });
	const other = screenPlugin(root, { entry: "./ui/index.html", title: "Other screen", place: "main" }, "in-process", "other-screen");
	const external = screenPlugin(root, { entry: "./ui/index.html", title: "External", place: "main" }, "in-process", "external-screen");
	const t = await startPlugins([dir, other, external], { builtIn: [other] });
	try {
		assert.equal(t.info("other-screen").screen?.title, "Other screen");
		t.app.setSecret("web.password_hash", "x");
		const cookie = makeSessionCookie(t.app, false).split(";")[0]!;
		const api = webApp({ app: t.app, host: {} as never, jobs: {} as never, routes: t.manager.routes });
		const req = (path: string, body?: unknown) =>
			api.request(`http://reelix.local${path}`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: { host: "reelix.local", origin: "http://reelix.local", cookie, "content-type": "application/json" } });


		const { output: plugins } = (await (await req("/api/op/plugin.list", {})).json()) as { output: PluginInfo[] };
		assert.deepEqual(plugins.find((p) => p.id === "other-screen")?.screen, { title: "Other screen", place: "main" });
		assert.deepEqual(plugins.find((p) => p.id === "screeny")?.screen, { title: "Screeny" });
		const refused = plugins.find((p) => p.id === "external-screen");
		assert.equal(refused?.state, "failed");
		assert.match(refused?.error ?? "", /screen\.place.*built-in plugins/);
		assert.equal(refused?.screen, undefined);

		const doc = (await (await req("/api/plugin-screens/screeny?lang=fr")).json()) as { title: string; html: string };
		assert.equal(doc.title, "Screeny");
		assert.ok(doc.html.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${SCREEN_CSP}">`), "the CSP comes before anything the plugin wrote");
		assert.match(SCREEN_CSP, /default-src 'none'/);
		assert.match(SCREEN_CSP, /connect-src 'none'/);
		assert.match(doc.html, /document\.documentElement\.lang = "fr"/);
		assert.match(doc.html, /Object\.defineProperty\(window, "reelix"/);
		assert.match(doc.html, /<style>p \{ color: var\(--fg\); \}<\/style>/, "its style sheet inline");
		assert.match(doc.html, /document\.body\.dataset\.ok = "1"; const s = "<\\\/script>";/, "its script inline, unable to close the tag");
		assert.match(doc.html, /<script src="\.\.\/src\/index\.ts"><\/script>/, "a file outside the screen's folder is not put inline");
		assert.match(doc.html, /<script src="https:\/\/cdn\.example\/x\.js"><\/script>/, "another site is left to the CSP, which refuses it");

		// Its own operations, as the plugin: a destructive one needs the owner's approval like any plugin's.
		assert.deepEqual(await (await req("/api/plugin-screens/screeny/run", { operation: "look" })).json(), { output: { seen: true }, text: JSON.stringify({ seen: true }, null, 1) });
		const wipe = await req("/api/plugin-screens/screeny/run", { operation: "wipe" });
		assert.equal(((await wipe.json()) as { code: string }).code, "approval_required");
		for (const operation of ["download.remove", "other-screen.look", "../look", "config.set"]) {
			const r = await req("/api/plugin-screens/screeny/run", { operation });
			assert.equal(((await r.json()) as { code: string }).code, "unknown_operation", operation);
		}
		const published = await req("/api/plugin-screens/other-screen/run", { operation: "publish", input: { count: 2 } });
		assert.equal(published.status, 200);
		assert.equal(t.info("other-screen").screen?.badge, 2);
		const ledger = t.app.db.prepare("SELECT op, actor FROM actions WHERE op LIKE 'other-screen.%' OR op LIKE 'screeny.%'").all().map((r) => ({ ...r }));
		assert.deepEqual(ledger, [{ op: "other-screen.publish", actor: "plugin:other-screen" }], "recorded as the plugin; the refused destructive one never ran");

		// The frame can navigate itself, and the browser sends the cookie with that: Reelix's API is never a document in a frame.
		const framed = await api.request("http://reelix.local/api/status", { headers: { host: "reelix.local", cookie, "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" } });
		assert.equal(framed.status, 403);

		// No screen while the plugin is off; none without sign-in.
		await t.manager.disable("other-screen");
		assert.equal((await req("/api/plugin-screens/other-screen")).status, 404);
		assert.equal(((await (await req("/api/plugin-screens/other-screen/run", { operation: "look" })).json()) as { code: string }).code, "unknown_operation");
		assert.equal((await api.request("http://reelix.local/api/plugin-screens/screeny", { headers: { host: "reelix.local" } })).status, 401);
	} finally {
		await t.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a screen's manifest entry: an .html file inside the folder, with a short title", () => {
	const root = mkdtempSync(join(tmpdir(), "reelix-screen-"));
	try {
		const refused = (screen: unknown, why: RegExp) => assert.throws(() => readManifest(screenPlugin(root, screen), new Set()), why);
		refused({ entry: "../outside.html", title: "x" }, /inside the plugin's folder/);
		refused({ entry: "ui/look.js", title: "x" }, /an \.html file/);
		refused({ entry: "ui/missing.html", title: "x" }, /does not exist/);
		refused({ entry: "ui/index.html", title: "" }, /title must be one line/);
		refused({ entry: "ui/index.html", title: "x", route: "/" }, /reelix\.screen must be/);
		assert.deepEqual(readManifest(screenPlugin(root, { entry: "./ui/index.html", title: "Ok" }), new Set()).screen, { entry: "ui/index.html", title: "Ok" });
		const valid = { entry: "ui/index.html", title: "Ok", icon: "globe", kit: 1 };
		refused({ ...valid, icon: "unknown" }, /screen\.icon/);
		for (const kit of [0, 2, "1", null]) refused({ ...valid, kit }, /screen\.kit/);
		for (const place of ["sidebar", true, null]) refused({ ...valid, place }, /screen\.place must be/);
		const dir = screenPlugin(root, valid);
		const manifest = readManifest(dir, new Set());
		assert.deepEqual(manifest.screen, valid);
		const preview = declarations(dir, manifest);
		assert.equal(preview.screenIcon, "globe");
		assert.equal(preview.screenKit, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

for (const runtime of ["in-process", "process"]) {
	test(`screen events and badge lifecycle in the ${runtime} runtime`, async (test) => {
		const root = mkdtempSync(join(tmpdir(), "reelix-screen-events-"));
		test.after(() => rmSync(root, { recursive: true, force: true }));
		const dir = screenPlugin(root, { entry: "./ui/index.html", title: "Screeny", icon: "globe" }, runtime);
		const t = await startPlugins([dir]);
		test.after(() => t.close());
		assert.equal(t.info("screeny").state, "active", t.info("screeny").error);
		assert.deepEqual(t.manager.describe(), [{ plugin: "screeny", line: "screen (icon=globe)" }]);
		const changes: string[] = [];
		t.app.events.on("event", (event: AppEvent) => {
			if (event.type !== "plugin-screen") return;
			assert.deepEqual(event, { type: "plugin-screen", plugin: "screeny", change: event.change });
			changes.push(String(event.change));
		});
		const publish = (input: { count?: number } = {}) => runOperation(t.app, "screeny.publish", input, { actor: "owner:web" });
		await assert.rejects(publish({ count: -1 }), /non-negative integer/);
		await assert.rejects(publish({ count: 1.5 }), /non-negative integer/);
		await publish({ count: 3 });
		assert.deepEqual(t.info("screeny").screen, { title: "Screeny", icon: "globe", badge: 3 });
		await publish({});
		await publish({ count: 0 });
		assert.deepEqual(changes, ["badge", "changed", "badge"]);
		assert.deepEqual(t.info("screeny").screen, { title: "Screeny", icon: "globe" });
		await delay(1100);
		assert.deepEqual(changes, ["badge", "changed", "badge", "changed"]);
		await publish({ count: 2 });
		await t.manager.disable("screeny");
		assert.equal(t.info("screeny").screen?.badge, undefined);
		await delay(1050);
		assert.deepEqual(changes, ["badge", "changed", "badge", "changed", "badge", "badge"]);

		screenPlugin(root, undefined, runtime);
		await t.manager.enable("screeny");
		await assert.rejects(publish({ count: 1 }), /no reelix\.screen declaration/);
		await assert.rejects(publish(), /no reelix\.screen declaration/);
	});
}

test("the screen bridge translates messages and validates navigation and actions", async (test) => {
	const root = mkdtempSync(join(tmpdir(), "reelix-screen-i18n-"));
	const dir = screenPlugin(root, { entry: "ui/index.html", title: "Screeny" }, "in-process");
	test.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(dir, "locales"));
	writeFileSync(join(dir, "locales/en.json"), JSON.stringify({ screen: { greeting: "Hi {name}", markup: "</script>", nested: { home: "Home" }, item_one: "{{count}} item", item_other: "{{count}} items" }, secret: "excluded" }));
	writeFileSync(join(dir, "locales/fr.json"), JSON.stringify({ screen: { title: "Écran", greeting: "Salut {name}", people_one: "{{count}} personne", people_other: "{{ count }} personnes" } }));
	const t = await startPlugins([dir]);
	test.after(() => t.close());
	const { title, html } = t.manager.screen("screeny", "fr");
	assert.equal(title, "Écran");
	assert.doesNotMatch(html, /excluded|<script>[^<]*self\.__rxKit\s*=/);
	const bootstrap = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]!).slice(0, 2);
	const sent: unknown[] = [];
	const port = { postMessage: (m: unknown) => sent.push(m), onmessage: (_: { data: unknown }) => {} };
	const parent = { postMessage: (m: unknown) => sent.push(m) };
	const window = {};
	const navigator = { userActivation: { isActive: true } };
	let connect: (event: unknown) => void = () => assert.fail("missing connect handler");
	const fonts: Record<string, string> = {};
	const element = { lang: "", style: { colorScheme: "", setProperty: (name: string, value: string) => { fonts[name] = value; } } };
	const frame = runInNewContext(bootstrap.join("\n") + "\nwindow.reelix", { document: { documentElement: element }, window, self: window, parent, navigator, addEventListener: (_: string, fn: typeof connect) => { connect = fn; } });
	assert.deepEqual([frame.lang, element.lang], ["fr", "fr"]);
	assert.equal(frame.t("screen.greeting", { name: "Alex" }), "Salut Alex");
	assert.equal(frame.t("screen.nested.home"), "Home");
	assert.equal(frame.t("screen.people", { count: 1 }), "1 personne");
	assert.equal(frame.t("screen.people", { count: 3 }), "3 personnes");
	assert.equal(frame.t("screen.item", { count: 0 }), "0 items", "the fallback uses English plural rules");
	assert.equal(frame.t("screen.greeting", { count: 1, name: "Alex" }), "Salut Alex");
	assert.equal(frame.t("screen.markup"), "</script>");
	assert.equal(frame.t("screen.missing"), "screen.missing");
	assert.equal(frame.format, undefined);
	assert.equal(frame.path, "");
	const received: string[] = [];
	frame.onPath((path: string) => received.push(path));
	frame.onAction((id: string) => received.push(id));
	frame.onChanged(() => received.push("changed"));
	connect({ source: parent, data: { reelix: 1, type: "connect" }, ports: [port] });
	port.onmessage({ data: { reelix: 1, type: "path", path: "tracker.example" } });
	port.onmessage({ data: { reelix: 1, type: "action", id: "visit" } });
	port.onmessage({ data: { reelix: 1, type: "changed" } });
	assert.deepEqual(received, ["tracker.example", "visit", "changed"]);
	assert.equal(frame.path, "tracker.example");
	// Chinese: the screen reads `zh`, and its document carries the app's own tag, so the device picks Simplified Chinese glyphs.
	port.onmessage({ data: { reelix: 1, type: "context", lang: "zh", scheme: "light", theme: { "--ui-font": '"Inter Variable", system-ui, "PingFang SC", sans-serif' } } });
	assert.deepEqual([frame.lang, element.lang, element.style.colorScheme], ["zh", "zh-CN", "light"]);
	assert.deepEqual(fonts, { "--ui-font": '"Inter Variable", system-ui, "PingFang SC", sans-serif' });
	assert.match(t.manager.screen("screeny", "zh").html, /document\.documentElement\.lang = "zh-CN"[\s\S]*\}, "zh", \{"en":"en","zh":"zh-CN","fr":"fr","ru":"ru"\}\);<\/script>/);
	for (const invalid of ["site?query", "site/../outside", ".", "//site", "x".repeat(201)]) {
		assert.throws(() => frame.go(invalid, { title: "Details" }), /Invalid screen path/);
	}
	assert.throws(() => frame.go("site", { title: "\nDetails" }), /Invalid screen path/);
	assert.throws(() => frame.actions([{ id: "x", label: "" }]), /Invalid screen actions/);
	frame.go("tracker.example", { title: "<Details>", replace: true });
	assert.throws(() => frame.actions([{ id: "bad", label: "Bad", open: "/elsewhere" }]), /Invalid screen actions/);
	frame.actions([{ id: "visit", label: "Visit", primary: true }, { id: "question", label: "Question", open: "inbox" }]);
	// The set-up is Reelix's to open: the screen names at most an entry and a part of it, in its own safe words.
	for (const invalid of ["", "site/one", "a b", "x".repeat(81), 7]) {
		assert.throws(() => frame.setup(invalid), /Invalid set-up/);
		assert.throws(() => frame.setup("site", invalid), /Invalid set-up/);
	}
	frame.setup();
	frame.setup("abc123", "login");
	assert.deepEqual(JSON.parse(JSON.stringify(sent.splice(-2))), [{ reelix: 1, type: "setup" }, { reelix: 1, type: "setup", entry: "abc123", part: "login" }]);
	assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
		{ reelix: 1, type: "ready" },
		{ reelix: 1, type: "go", path: "tracker.example", title: "<Details>", replace: true },
		{ reelix: 1, type: "actions", actions: [{ id: "visit", label: "Visit", primary: true }, { id: "question", label: "Question", open: "inbox" }] },
	]);

	const allowed = [
		{ kind: "inbox" },
		{ kind: "title", id: "movie:123" },
		{ kind: "title", id: "local:a_b-2" },
		{ kind: "chat", draft: "First line\nSecond line" },
		{ kind: "play", titleId: "tv:23", season: 0, episode: 1 },
	];
	const refused = [
		"javascript:alert(1)", "/admin", "../inbox",
		{ kind: "inbox", url: "/admin" },
		{ kind: "title", id: "javascript:alert(1)" },
		{ kind: "title", id: "/admin" },
		{ kind: "title", id: "local:../inbox" },
		{ kind: "title", id: "local:" + "x".repeat(41) },
		{ kind: "title", id: "tv:10\n" },
		{ kind: "chat", draft: "\x00 " },
		{ kind: "play", titleId: "tv:23", season: -1 },
		{ kind: "play", titleId: "tv:23", episode: 1.5 },
		{ kind: "play", titleId: "tv:23", episode: "2" },
		{ kind: "play", titleId: "tv:23", url: "https://elsewhere.example" },
	];
	sent.length = 0;
	for (const input of refused) assert.throws(() => frame.open(input), /Invalid screen open target/);
	navigator.userActivation.isActive = false;
	frame.open(allowed[0]);
	assert.deepEqual(sent, []);
	navigator.userActivation.isActive = true;
	for (const target of allowed) frame.open(target);
	frame.open({ kind: "chat", draft: "\t A\x01\r\nB " + "x".repeat(600) });
	const wire = JSON.parse(JSON.stringify(sent));
	assert.deepEqual(wire.slice(0, -1), allowed.map((target) => ({ reelix: 1, type: "open", target })));
	assert.equal(wire.at(-1).target.draft.length, 500);
	assert.match(wire.at(-1).target.draft, /^A\nB x/);

	const uploaded = { attachmentId: "scene-1", sha256: "a".repeat(64), mimeType: "image/jpeg", thumbDataUrl: "data:image/jpeg;base64,AAAA", width: 10, height: 10 };
	const uploads: unknown[] = [];
	frame.onUploaded((attachment: unknown) => uploads.push(attachment));
	port.onmessage({ data: { reelix: 1, type: "uploaded", attachment: uploaded } });
	assert.deepEqual(uploads, [uploaded]);
	assert.match(SCREEN_CSP, /connect-src 'none'/);

	// Load the real host validator independently of the iframe and React renderer.
	const hostFile = readFileSync(new URL("../../web/src/screens/PluginScreen.tsx", import.meta.url), "utf8");
	const { outputText } = ts.transpileModule(hostFile, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } });
	const exports: { parseOpenTarget?: (target: unknown) => unknown } = {};
	runInNewContext(outputText, { exports, require: () => ({}) });
	const parse = exports.parseOpenTarget!;
	for (const input of refused) assert.equal(parse(input), undefined);
	assert.equal(parse({ kind: "chat", draft: "x".repeat(501) }), undefined);
	assert.equal(parse(Object.create({ kind: "inbox" })), undefined);
	for (const target of allowed) assert.deepEqual(JSON.parse(JSON.stringify(parse(target))), target);
	assert.deepEqual(JSON.parse(JSON.stringify(parse({ kind: "chat", draft: "  A\x00\x7f\r\nB\tC  " }))), { kind: "chat", draft: "A\nB C" });
});

test("kit 1 is injected ahead of the bridge and excluded from the screen size limit", (test) => {
	const root = mkdtempSync(join(tmpdir(), "reelix-screen-kit-"));
	test.after(() => rmSync(root, { recursive: true, force: true }));
	const entry = "ui/index.html";
	const dir = screenPlugin(root, { entry, title: "Kit", kit: 1 });
	const kitDir = new URL("../../plugin/kit/1/", import.meta.url);
	const css = readFileSync(new URL("kit.css", kitDir), "utf8").replace(/<\/style/gi, "<\\/style");
	const js = readFileSync(new URL("kit.js", kitDir), "utf8").replace(/<\/script/gi, "<\\/script");
	const plain = { entry, title: "Kit" };
	const limit = 1024 * 1024;
	writeFileSync(join(dir, entry), "");
	const overhead = Buffer.byteLength(screenDocument(dir, plain, "en", {}));
	writeFileSync(join(dir, entry), " ".repeat(limit - overhead));
	const html = screenDocument(dir, { ...plain, kit: 1 }, "en", {});
	assert.ok(Buffer.byteLength(html) > limit);
	assert.ok(html.indexOf(`<style>${css}</style><script>${js}</script>`) > 0);
	assert.ok(html.indexOf(`<script>${js}</script>`) < html.indexOf('Object.defineProperty(window, "reelix"'));
	assert.doesNotMatch(screenDocument(dir, plain, "en", {}), /<style>/);
	const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]!);
	const window = {};
	const result = runInNewContext(scripts.join("\n") + "\n[window.reelix.format.ratio(2), typeof window.reelix.spark, self.__rxKit]", {
		window, self: window, document: { documentElement: {} }, addEventListener() {}, parent: { postMessage() {} },
	});
	assert.deepEqual(Array.from(result), ["2.00", "function", undefined]);
});

test("process settings restarts drain operation output and coalesce changes in the old activation", async (test) => {
	const root = mkdtempSync(join(tmpdir(), "reelix-settings-operations-"));
	const dir = screenPlugin(root, { entry: "ui/index.html", title: "Tracker test" }, "process", "sites");
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	pkg.reelix.uses.operations = { change: "write", duplicate: "write", write: "write" };
	pkg.reelix.uses.secrets = [{ name: "password", per: "sites" }];
	writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
	writeFileSync(join(dir, "src/index.ts"), `import { Type, definePlugin } from "@reelix/plugin";
export default definePlugin({
	config: Type.Object({ sites: Type.Array(Type.Object({ url: Type.String() })) }),
	async activate(ctx) {
		await ctx.kv.set("activations", (await ctx.kv.get("activations") ?? 0) + 1);
		await ctx.operation({ name: "change", summary: "Remaps one tracker", effect: "write", input: Type.Object({}),
			async run() {
				await ctx.settings.update((current) => ({
					settings: { ...current, sites: [{ url: "https://different.example" }, current.sites[0]] },
					origins: { sites: [1, 0] },
				}));
				return {};
			},
		});
		await ctx.operation({ name: "duplicate", summary: "Tries to add a duplicate origin", effect: "write", input: Type.Object({}),
			async run() {
				await ctx.settings.update((current) => ({
					settings: { ...current, sites: [...current.sites, { url: "https://first.example/" }] },
					origins: { sites: [0, 1, null] },
				}));
			},
		});
		await ctx.operation({ name: "write", summary: "Records a side effect", effect: "write", input: Type.Object({}),
			async run() { await ctx.kv.set("sideEffect", true); return { kept: true }; },
			async recordOutput(output) {
				await ctx.kv.set("recording", true);
				await new Promise((resolve) => setTimeout(resolve, 250));
				return output;
			},
			async toText() { await new Promise((resolve) => setTimeout(resolve, 100)); return "Recorded"; },
		});
	},
});
`);
	const t = await startPlugins([dir], {
		settings: { sites: { sites: [{ url: "https://first.example" }, { url: "https://second.example" }] } },
		secrets: { "plugins.sites.sites.0.password": "first-login", "plugins.sites.sites.1.password": "second-login" },
	});
	test.after(async () => {
		await t.close();
		rmSync(root, { recursive: true, force: true });
	});
	const waitFor = async (condition: () => boolean) => {
		for (let i = 0; i < 500 && !condition(); i++) await delay(20);
		assert.ok(condition(), t.info("sites").error ?? `Tracker process state: ${t.info("sites").state}, activations: ${t.kv("sites", "activations")}`);
	};
	const actor = "owner:web";
	await assert.rejects(runOperation(t.app, "sites.duplicate", {}, { actor }), { code: "invalid_settings" });
	assert.equal(t.app.getConfig("plugins.sites.sites.2"), undefined);
	const write = runOperation(t.app, "sites.write", {}, { actor, requestId: "settled-write" });
	void write.catch(() => {});
	await waitFor(() => t.kv("sites", "recording") === true);
	await runOperation(t.app, "sites.change", {}, { actor });
	assert.equal(t.app.secrets["plugins.sites.sites.0.password"], undefined);
	t.app.setSecret("plugins.sites.sites.0.password", "replacement");
	t.app.setSecret("plugins.sites.sites.0.password", undefined);
	const result = await write;
	assert.deepEqual(result.output, { kept: true });
	assert.equal(result.text, "Recorded");
	assert.equal(t.app.db.prepare("SELECT status FROM actions WHERE request_id = ?").get("settled-write")?.status, "succeeded");
	await waitFor(() => t.kv("sites", "activations") === 2 && t.info("sites").state === "active");
	await delay(150);
	assert.equal(t.kv("sites", "activations"), 2);
	assert.equal(t.app.getConfig("plugins.sites.sites.0.url"), "https://different.example");
	assert.equal(t.app.secrets["plugins.sites.sites.0.password"], undefined);
	assert.equal(t.app.secrets["plugins.sites.sites.1.password"], "first-login");
});
