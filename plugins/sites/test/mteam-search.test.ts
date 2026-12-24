import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { Reelix, kvSet } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";

test("M-Team search uses its own API response in either order, with unchanged results and when empty", async () => {
	const dir = mkdtempSync(join(tmpdir(), "reelix-mteam-query-"));
	const app = new Reelix(dir);
	const origin = "https://tracker.example";
	let browser = createContext();
	let staleFirst = false;
	const response = (name: string) => new Response(JSON.stringify({
		data: { data: name === "empty" ? [] : [{ id: "72", name, size: "123456", status: { seeders: 15, discount: "PERCENT_50" } }] },
	}));
	const initPage = () => createContext({
		location: new URL("/browse/normal", origin),
		URL, URLSearchParams, Request, FormData, XMLHttpRequest: class {},
		setTimeout,
	});
	app.setConfig("browser.provider", "mteam-recording");
	app.seams.register("reelix:browser@1", {
		id: "mteam-recording", label: "M-Team recording", external: false,
		async open() {
			browser = initPage();
			browser.fetch = async (_url: string, init: RequestInit) => {
				const { keyword } = JSON.parse(String(init.body));
				await new Promise((resolve) => setTimeout(resolve, (keyword === "stale") === staleFirst ? 1 : 15));
				return response(keyword);
			};
			runInContext(`
				globalThis.window = globalThis;
				globalThis.listeners = {};
				globalThis.input = { value: "" };
				globalThis.document = { querySelector: (selector) => selector.startsWith("input[type=password]") ? null : input };
				globalThis.addEventListener = (type, listener) => { listeners[type] = listener; };
				XMLHttpRequest.prototype.open = () => {};
				XMLHttpRequest.prototype.send = () => {};
			`, browser);
			return { page: "fixture" };
		},
		async close() {},
		async act(_page, action) {
			const url = origin + "/browse/normal";
			const result = { url, title: "M-Team" };
			if (action.do === "eval") return { ...result, value: JSON.parse(JSON.stringify(await runInContext(action.expression, browser) ?? null)) };
			if (action.do === "fill") browser.input.value = action.value;
			if (action.do === "press") {
				await runInContext(`(async () => {
					listeners.keydown({ key: "Enter", target: input });
					const ask = (keyword) => fetch("/api/torrent/search", { body: JSON.stringify({ keyword }) });
					await Promise.all([ask("stale"), ask(input.value)]);
				})()`, browser);
			}
			return result;
		},
	}, { plugin: "test", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined });
	try {
		const path = new URL("..", import.meta.url).pathname;
		const t = await startPlugins([path], {
			app, builtIn: [path], settings: { sites: { sites: [{ url: origin, engine: "mteam", search: true }] } },
			secrets: { "plugins.sites.sites.0.username": "fixture-user", "plugins.sites.sites.0.password": "fixture-password" },
		});
		try {
			const provider = app.seams.provider("reelix:indexer@1", "sites")!;
			for (const [first, name] of [[true, "same title"], [false, "same title"], [false, "empty"]] as const) {
				staleFirst = first;
				kvSet(app.db, `plugin:sites:search:${origin}`, "{}");
				const result = await provider.call("search", [{ queries: [name] }]);
				assert.equal(result.sites[0]?.ok, true, JSON.stringify(result.sites));
				assert.deepEqual(result.hits.map(({ title, size, downloadFactor }) => [title, size, downloadFactor]), name === "empty" ? [] : [[name, 123456, 0.5]]);
			}
		} finally {
			await t.close();
		}
	} finally {
		app.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
