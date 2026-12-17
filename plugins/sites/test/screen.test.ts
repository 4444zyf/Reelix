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

test("the screen asks Reelix for the site form and never draws one: Add a site, Edit, Edit login", async () => {
	class Node {
		children: Node[] = [];
		readonly text: string;
		click?: (event: { stopPropagation(): void }) => void;
		constructor(text = "") { this.text = text; }
		append(...children: Node[]) { this.children.push(...children); }
		setAttribute() {}
		addEventListener(name: string, fn: Node["click"]) { if (name === "click") this.click = fn; }
		replaceChildren(...children: Node[]) { this.children = children; }
		get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(" "); }
		/** The buttons under this node whose label is `label`. */
		buttons(label: string): Node[] { return [...(this.click && this.textContent.trim() === label ? [this] : []), ...this.children.flatMap((child) => child.buttons(label))]; }
	}
	const page = new Node();
	const asked: unknown[][] = [];
	const headers: { id: string }[][] = [];
	let answer: { output: unknown } = { output: { sites: [] } };
	let changed = () => {};
	let toPath = (_: string) => {};
	const reelix = {
		format: { ratio: () => "0.0", bytes: () => "0 B", ago: () => "now", number: (n: number) => String(n), date: () => "today" },
		spark: () => new Node(),
		t: (key: string) => key,
		run: async () => answer,
		go() {},
		setup: (...args: unknown[]) => void asked.push(args),
		actions: (list: { id: string }[]) => void headers.push(list),
		onAction() {}, onContext() {},
		onPath(callback: (path: string) => void) { toPath = callback; },
		onChanged(callback: () => void) { changed = callback; },
	};
	const document = { getElementById: () => page, createElement: () => new Node(), createTextNode: (text: string) => new Node(text) };
	runInNewContext(readFileSync(new URL("../screen/screen.js", import.meta.url), "utf8"), { Node, document, reelix });
	const press = (label: string, at = 0) => page.buttons(label)[at]!.click!({ stopPropagation() {} });
	/** What the screen handed over, as plain data of this realm. */
	const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
	await setImmediate();

	// No site: nothing to visit in the header, and the empty state's button asks for a new site's form.
	assert.deepEqual(plain(headers.at(-1)), []);
	press("screen.add_site");
	assert.deepEqual(plain(asked.splice(0)), [[]]);

	// A refused login and a site with none get Edit login on their cards; a site that is fine does not.
	const site = (id: string, problem?: string) => ({ site: `${id}.example`, id, stats: {}, history: [], needsOwner: !!problem, problem: problem && { code: problem, text: problem } });
	answer = { output: { sites: [site("refused", "credentials"), site("empty", "no_login"), site("broken", "steps"), site("fine")] } };
	changed();
	await setImmediate();
	assert.deepEqual(plain(headers.at(-1))!.map((a) => a.id), ["visit_all"]);
	assert.equal(page.buttons("screen.edit_login").length, 2);
	press("screen.edit_login", 1);
	assert.deepEqual(plain(asked.splice(0)), [["refused", "login"]]);

	// On a site's page: Edit beside "Account", and Edit login where the problem is told.
	toPath("refused");
	press("screen.edit");
	press("screen.edit_login");
	assert.deepEqual(plain(asked.splice(0)), [["refused"], ["refused", "login"]]);

	// The header takes two buttons: a visit and a question leave no room for the plan's, and the page still draws.
	answer = { output: { sites: [{ ...site("refused"), question: true, strategy: { verified: true, on: true, plan: 7, torrents: [] } }] } };
	changed();
	await setImmediate();
	assert.deepEqual(plain(headers.at(-1))!.map((a) => a.id), ["visit", "question"]);
	assert.match(page.textContent, /screen\.strategy\.open_plan/);
});
