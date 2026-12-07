import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("a superseded tracker status response cannot replace the screen's latest result", async () => {
	class Node {
		children: Node[] = [];
		readonly text: string;
		constructor(text = "") { this.text = text; }
		append(...children: Node[]) { this.children.push(...children); }
		setAttribute() {}
		addEventListener() {}
		replaceChildren(...children: Node[]) { this.children = children; }
		get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(" "); }
	}
	const page = new Node();
	const requests: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
	let changed = () => {};
	const reelix = {
		format: { ratio: () => "0.0", bytes: () => "0 B" },
		spark: () => new Node(),
		t: (key: string) => key,
		run() {
			return new Promise<unknown>((resolve, reject) => { requests.push({ resolve, reject }); });
		},
		actions() {}, onAction() {}, onPath() {}, onContext() {},
		onChanged(callback: () => void) { changed = callback; },
	};
	const document = { getElementById: () => page, createElement: () => new Node(), createTextNode: (text: string) => new Node(text) };
	runInNewContext(readFileSync(new URL("../screen/screen.js", import.meta.url), "utf8"), { Node, document, reelix });
	changed();
	const payload = (site: string) => ({ output: { sites: [{ site, id: site, stats: {}, history: [] }] } });
	requests[1]!.resolve(payload("current.example"));
	await setImmediate();
	assert.match(page.textContent, /current\.example/);
	requests[0]!.resolve(payload("stale.example"));
	await setImmediate();
	assert.match(page.textContent, /current\.example/);
	assert.doesNotMatch(page.textContent, /stale\.example/);

	changed();
	changed();
	requests[3]!.resolve(payload("new.example"));
	await setImmediate();
	requests[2]!.reject(new Error("old error"));
	await setImmediate();
	assert.match(page.textContent, /new\.example/);
	assert.doesNotMatch(page.textContent, /old error/);
});
