import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { doctor, fetchRelease, getHandle, indexerHealth, runOperation, searchReleases } from "@reelix/core";
import { startPlugins } from "@reelix/plugin-testing";
import { magnetHash } from "../src/client.ts";
import check, { KEY } from "./check.ts";

const PLUGIN = join(import.meta.dirname, "..");
const SEAM = "reelix:indexer@1";
const start = () => startPlugins([PLUGIN], { settings: { jackett: check.settings }, secrets: { "plugins.jackett.servers.0.api_key": KEY }, http: check.http });

test("one broken site does not hide the others", async () => {
	const t = await start();
	try {
		const r = await t.app.seams.provider(SEAM, "jackett")!.call("search", [{ queries: ["Sintel"], sites: ["alpha", "beta"] }]);
		assert.deepEqual(r.sites.map((s) => [s.site, s.ok, s.outcome]), [["alpha", true, undefined], ["beta", false, { outcome: "unavailable", message: "Cloudflare" }]]);
	} finally {
		await t.close();
	}
});

test("Jackett accepts null size and seeders and drops hits without a link or magnet", async (context) => {
	const t = await startPlugins([PLUGIN], {
		settings: { jackett: check.settings }, secrets: { "plugins.jackett.servers.0.api_key": KEY },
		http: [check.http[0]!, {
			url: /indexers\/alpha\/results\?/,
			body: JSON.stringify({ Results: [
				{ Title: "Missing fields" },
				{ Title: "Empty fields", Link: "", MagnetUri: null },
				{ Title: "Link only", Link: "http://jackett.test:9117/dl/alpha/", Size: null, Seeders: null },
				{ Title: "Magnet only", Size: 100, Seeders: 7, MagnetUri: `magnet:?xt=urn:btih:${"a".repeat(40)}` },
			] }),
		}],
	});
	context.after(t.close);
	const result = await t.app.seams.provider(SEAM, "jackett")!.call("search", [{ queries: ["Sintel"], sites: ["alpha"] }]);
	assert.deepEqual(result.hits.map(({ title, size, seeders }) => [title, size, seeders]), [
		["Link only", undefined, undefined], ["Magnet only", 100, 7],
	]);
	assert.deepEqual(result.sites.map(({ ok, count }) => ({ ok, count })), [{ ok: true, count: 2 }]);
});

test("handles record their provider and never show the link; fetching goes back to that provider", async () => {
	const t = await start();
	try {
		const s = await searchReleases(t.app, { query: "Sintel" });
		assert.equal(s.total, 1);
		const [release] = s.releases;
		assert.equal(release!.indexer, "Alpha & Co");
		assert.equal(release!.freeleech, true);
		assert.ok(!JSON.stringify(s).includes(KEY), "the key stays out of what the model sees");
		const h = getHandle(t.app, release!.handle);
		assert.equal(h.provider, "jackett");
		assert.deepEqual(await fetchRelease(t.app, { ...h, ref: JSON.stringify({ link: null, magnet: "magnet:?xt=urn:btih:ABC" }) }).then((f) => f.magnet), "magnet:?xt=urn:btih:ABC");
		await t.manager.disable("jackett");
		await assert.rejects(fetchRelease(t.app, h), /not active now/);
	} finally {
		await t.close();
	}
});

test("the operation, the Doctor check and the nightly health all go through the plugin", async () => {
	const t = await start();
	try {
		const untested = (await doctor(t.app, { quick: true })).find((c) => c.name === "jackett")!;
		assert.deepEqual([untested.state, untested.cause.values, untested.raw], ["not_tested", { count: 2 }, "2 indexers: Alpha & Co, Beta"]);
		assert.deepEqual(untested.action, { label: { key: "jackett:checks.test_each", text: "Test each indexer" }, operation: "jackett.indexers", input: { test: true } });
		assert.equal(untested.cause.text, "2 indexers, not tested one by one");
		const op = await runOperation(t.app, "jackett.indexers", { test: true }, { actor: "agent:t" });
		assert.match(op.text, /alpha \| Alpha & Co \| private \| ok/);
		assert.match(op.text, /beta \| Beta \|  \| ERROR Cloudflare/);
		const check = (await doctor(t.app, { quick: true })).find((c) => c.name === "jackett")!;
		assert.equal(check.state, "degraded", "after the test, the quick check shows each indexer's own result");
		assert.equal(check.cause.text, "1 of 2 indexers do not answer");
		const full = (await doctor(t.app)).find((c) => c.name === "jackett")!;
		assert.equal(full.state, "degraded", "one site still answers");
		assert.match(full.raw!, /Beta: ERROR Cloudflare/);
		assert.deepEqual((await indexerHealth(t.app)).filter((o) => !o.ok).map((o) => [o.name, o.error]), [["Beta", "Cloudflare"]]);
	} finally {
		await t.close();
	}
});

test("without a server set up: no provider, and the check says so", async () => {
	const t = await startPlugins([PLUGIN], {});
	try {
		assert.equal(t.info("jackett").state, "active");
		assert.equal(t.app.seams.providers(SEAM).length, 0);
		await assert.rejects(searchReleases(t.app, { query: "x" }), (e: any) => e.code === "no_indexers");
		const check = (await doctor(t.app, { quick: true })).find((c) => c.name === "jackett")!;
		assert.deepEqual([check.state, check.cause.key, check.raw, check.cause_id], ["failed", "jackett:checks.not_set_up", "not configured", "jackett:setup"]);
		assert.match((await runOperation(t.app, "jackett.indexers", {}, { actor: "agent:t" })).text, /No Jackett server/);
	} finally {
		await t.close();
	}
});

test("two servers are two providers; results merge by info-hash, keeping the best seeded", async (context) => {
	const servers = [{ url: "http://first.test" }, { url: "http://second.test" }];
	const t = await startPlugins([PLUGIN], {
		settings: { jackett: { servers } },
		secrets: { "plugins.jackett.servers.0.api_key": "k1", "plugins.jackett.servers.1.api_key": "k2" },
		http: servers.flatMap(({ url }, index) => {
			const name = index === 0 ? "A" : "B";
			const site = name.toLowerCase();
			return [
				{ url: new RegExp(`^${url.replace(".", "[.]")}/.*t=indexers`), body: `<indexers><indexer id="${site}"><title>${name}</title></indexer></indexers>` },
				{ url: new RegExp(`^${url.replace(".", "[.]")}/.*/indexers/${site}/results`), body: JSON.stringify({ Results: [{
					Title: "Sintel.2010.1080p.BluRay.x264-GRP", Size: 1000, Seeders: index === 0 ? 5 : 50,
					InfoHash: "a".repeat(40), Link: `${url}/dl/${site}/`,
				}] }) },
			];
		}),
	});
	context.after(t.close);
	assert.deepEqual(t.app.seams.providers(SEAM).map((p) => p.id), ["jackett", "jackett-2"]);
	const { releases, indexers } = await searchReleases(t.app, { query: "Sintel" });
	assert.deepEqual(releases.map(({ seeders, provider, indexer }) => [seeders, provider, indexer]), [[50, "jackett-2", "B"]]);
	assert.deepEqual(indexers.map(({ name }) => name), ["A", "B"]);
});

test("magnet hashes in hex and base32", () => {
	assert.equal(magnetHash(`magnet:?xt=urn:btih:${"AB".repeat(20)}&dn=x`), "ab".repeat(20));
	assert.equal(magnetHash(`magnet:?xt=urn:btih:${"A".repeat(32)}`), "0".repeat(40));
	assert.equal(magnetHash("magnet:?dn=x"), undefined);
});

test("Jackett detail links match a tracker hit by origin and torrent ID", async () => {
	const origin = "https://tracker.example";
	const jackettHit = { Title: "Another name", Size: 100, Seeders: 2, Link: `${origin}/download/1` };
	let results: unknown[] = [];
	const t = await startPlugins([PLUGIN], {
		settings: { jackett: check.settings }, secrets: { "plugins.jackett.servers.0.api_key": KEY },
		http: [{ ...check.http[0]! }, {
			url: /indexers\/alpha\/results\?/,
			get body() { return JSON.stringify({ Results: results }); },
		}, { ...check.http[2]! }],
	});
	const hit = { ref: "tracker-ref", site: "tracker", title: "A release", hasMagnet: false, seeders: 10, size: 120, trackerTorrent: { origin, id: "72" } } satisfies import("@reelix/plugin").ReleaseHit;
	try {
		t.app.seams.register(SEAM, {
			id: "tracker-fixture", label: "Tracker", kinds: ["movie"],
			async sites() { return [{ id: "tracker", name: "Tracker" }]; },
			async search() { return { hits: [hit], sites: [{ site: "tracker", ok: true, count: 1, ms: 0 }] }; },
			async fetch() { return { torrent: new Uint8Array() }; },
		}, { plugin: "tracker-fixture", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: () => undefined });
		const search = () => searchReleases(t.app, { query: "test" });

		for (const extra of [{ Details: `${origin}/details.php?id=72&passkey=private` }, { Guid: `${origin}/detail/72` }]) {
			results = [{ ...jackettHit, ...extra }];
			const found = await search();
			assert.equal(found.total, 1);
			assert.equal(found.releases[0]?.provider, "tracker-fixture");
			assert.doesNotMatch(JSON.stringify(found), /passkey|details\.php/);
		}

		results = [{ ...jackettHit, Details: "https://other.example/details.php?id=72" }];
		assert.equal((await search()).total, 2, "the ID belongs to a different origin");
	} finally {
		await t.close();
	}
});

test("hashless Jackett results from different trackers match by title and exact size", async (context) => {
	const t = await startPlugins([PLUGIN], {
		settings: { jackett: check.settings }, secrets: { "plugins.jackett.servers.0.api_key": KEY },
		http: [check.http[0]!, ...["alpha", "beta"].map((site, index) => ({
			url: new RegExp(`/indexers/${site}/results\\?`),
			body: JSON.stringify({ Results: [{
				Title: "Sintel.2010.1080p", Size: 100, Seeders: index + 1,
				Link: `http://jackett.test:9117/dl/${site}/`,
				Details: `https://${site}.example/details.php?id=${index + 1}`,
			}] }),
		}))],
	});
	context.after(t.close);
	const { releases } = await searchReleases(t.app, { query: "Sintel" });
	assert.deepEqual(releases.map(({ indexerId, seeders }) => [indexerId, seeders]), [["beta", 2]]);
});
