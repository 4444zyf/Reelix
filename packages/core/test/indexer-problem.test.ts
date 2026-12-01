import assert from "node:assert/strict";
import { test } from "node:test";
import { indexerProblem } from "../src/releases.ts";

test("indexer failures are sorted into the few categories the owner is shown (#19)", () => {
	const u = (message: string) => indexerProblem({ outcome: "unavailable", message });
	assert.equal(indexerProblem({ outcome: "needs_auth" }), "auth");
	assert.equal(indexerProblem({ outcome: "rate_limited" }), "rate_limited");
	assert.equal(indexerProblem({ outcome: "needs_verification", url: "https://example.org" }), "verification");
	assert.equal(indexerProblem(undefined), "failed");
	assert.equal(u("The operation was aborted due to timeout"), "timeout");
	assert.equal(u("no time left for this site"), "timeout");
	assert.equal(u("Jackett.Common.IndexerException: Exception (mteam): Login failed: 401 Unauthorized\n   at Jackett.Common.Indexers…"), "auth");
	assert.equal(u("getaddrinfo ENOTFOUND tracker.example.org"), "unreachable");
	assert.equal(u("connect ECONNREFUSED 127.0.0.1:9117"), "unreachable");
	assert.equal(u("HTTP 429 Too Many Requests"), "rate_limited");
	assert.equal(u("Something odd happened"), "failed");
});
