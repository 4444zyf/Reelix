import assert from "node:assert/strict";
import { test } from "node:test";
import { Scope, ScopeClosed } from "../src/plugins/scope.ts";

test("restart stops waiting for a stuck operation and can abort and dispose the activation", { timeout: 500 }, async () => {
	const scope = new Scope();
	let undone = false;
	scope.add(() => { undone = true; });
	const operation = scope.trackOperation(() => new Promise<void>((resolve) => {
		scope.signal.addEventListener("abort", () => resolve(), { once: true });
	}));
	await scope.drainOperations(20);
	assert.equal(scope.signal.aborted, false);
	await assert.rejects(scope.trackOperation(async () => {}), ScopeClosed);
	await scope.dispose(20, (error) => assert.fail(String(error)));
	await operation;
	assert.equal(scope.signal.aborted, true);
	assert.equal(undone, true);
});
