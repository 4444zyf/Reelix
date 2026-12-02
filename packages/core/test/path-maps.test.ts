import assert from "node:assert/strict";
import { test } from "node:test";
import { toOurs, toTheirs } from "../src/config.ts";

test("a path map to the filesystem root keeps the root, both ways (#24)", () => {
	const maps = [{ theirs: "/", ours: "/media/downloads/" }];
	assert.equal(toTheirs(maps, "/media/downloads"), "/", "not an empty path, which would leave the downloader's default");
	assert.equal(toTheirs(maps, "/media/downloads/影视"), "/影视");
	assert.equal(toOurs([{ theirs: "/downloads", ours: "/" }], "/downloads"), "/");
	assert.equal(toTheirs([{ theirs: "/Downloads", ours: "/media" }], "/media"), "/Downloads");
});
