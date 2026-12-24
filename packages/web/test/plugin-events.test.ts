import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

test("the app stream refreshes mounted plugin screens after reconnect", () => {
	let stream: { onOpen(): void; onMessage(event: unknown): void } | undefined;
	const invalidated: string[] = [];
	const exports: typeof import("../src/lib/events.tsx") = Object.create(null);
	// Run the production event callbacks without a DOM or live connection.
	const source = readFileSync(new URL("../src/lib/events.tsx", import.meta.url), "utf8");
	const code = ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
	const imports = {
		react: { useRef: (current: boolean) => ({ current }), useCallback: <T>(fn: T) => fn, useEffect: () => {} },
		"@tanstack/react-query": { useQueryClient: () => ({
			invalidateQueries: ({ queryKey }: { queryKey?: string[] }) => { if (queryKey?.[0]) invalidated.push(queryKey[0]); },
		}) },
		"./api": { useEventStream: (options: typeof stream) => { stream = options; } },
	};
	runInNewContext(code, { exports, require: (name: keyof typeof imports) => imports[name] ?? {} });
	let changes = 0;
	const off = exports.onPluginScreenChanged("sites", () => { changes++; });
	let otherChanges = 0;
	exports.onPluginScreenChanged("another", () => { otherChanges++; });
	exports.AppEvents({});
	assert.ok(stream);
	stream.onOpen();
	stream.onMessage({ type: "plugin-screen", change: "changed", plugin: "sites" });
	assert.deepEqual([changes, otherChanges], [1, 0]);
	stream.onOpen();
	assert.deepEqual([changes, otherChanges], [2, 1]);
	assert.ok(invalidated.includes("plugins"));
	off();
	stream.onOpen();
	assert.deepEqual([changes, otherChanges], [2, 2]);
});
