import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { prepareInput, type OperationInfo } from "@reelix/core";
import { parseArgs, viaSocket } from "../src/main.ts";

const UNINSTALL_OP: OperationInfo = {
	name: "plugin.uninstall",
	summary: "Uninstall a plugin",
	effect: "admin",
	positional: ["id"],
	input: Type.Object({
		id: Type.String(),
		delete_data: Type.Optional(Type.Boolean()),
		dry_run: Type.Optional(Type.Boolean()),
	}),
};

const OPS = [UNINSTALL_OP];

test("parseArgs handles boolean flags with explicit values, bare flags, invalid values, and unexpected args", () => {
	assert.deepEqual(parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data", "false"])?.input, {
		id: "foo",
		delete_data: false,
	});
	assert.deepEqual(parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data=false"])?.input, {
		id: "foo",
		delete_data: false,
	});
	assert.deepEqual(parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data", "0"])?.input, {
		id: "foo",
		delete_data: false,
	});
	assert.deepEqual(parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data=0"])?.input, {
		id: "foo",
		delete_data: false,
	});
	assert.deepEqual(parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data", "true"])?.input, {
		id: "foo",
		delete_data: true,
	});
	assert.deepEqual(parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data=1"])?.input, {
		id: "foo",
		delete_data: true,
	});
	assert.deepEqual(parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data"])?.input, {
		id: "foo",
		delete_data: true,
	});
	const withJson = parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data", "--json"]);
	assert.deepEqual(withJson?.input, { id: "foo", delete_data: true });
	assert.equal(withJson?.json, true);

	assert.deepEqual(
		prepareInput({ ...UNINSTALL_OP, run: async () => ({}) }, parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data", "false"])!.input),
		{ id: "foo", delete_data: false },
	);

	assert.throws(
		() => parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data=maybe"]),
		/Invalid boolean value "maybe" for --delete-data/,
	);
	assert.throws(
		() => parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data="]),
		/Invalid boolean value "" for --delete-data/,
	);
	assert.throws(
		() => parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data", "maybe"]),
		/Unexpected argument "maybe"/,
	);
	assert.throws(
		() => parseArgs(OPS, ["plugin", "uninstall", "foo", "--json", "stray"]),
		/Unexpected argument "stray"/,
	);
	assert.throws(
		() => parseArgs(OPS, ["plugin", "uninstall", "foo", "--delete-data=false", "stray"]),
		/Unexpected argument "stray"/,
	);
});

test("viaSocket preserves multibyte UTF-8 characters split across response chunks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "reelix-cli-sock-"));
	const socketPath = join(dir, "test.sock");
	const payload = { text: "辛特尔 Привет мир Café résumé 🎬" };
	const full = Buffer.from(JSON.stringify(payload), "utf8");
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		// Write 1 byte at a time so every multibyte Chinese, Cyrillic, French, and emoji sequence splits across chunks.
		for (let i = 0; i < full.length; i++) {
			res.write(full.subarray(i, i + 1));
		}
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	try {
		const res = await viaSocket(socketPath, "GET", "/test", undefined, {});
		assert.equal(res.status, 200);
		assert.deepEqual(res.body, payload);
		assert.ok(!res.body.text.includes("\uFFFD"));
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
});
