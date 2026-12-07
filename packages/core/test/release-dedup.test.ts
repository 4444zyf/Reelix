import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ReleaseHit } from "@reelix/plugin";
import { startPlugins } from "@reelix/plugin-testing";
import { fetchRelease, getHandle, searchReleases } from "../src/releases.ts";
import { createLocalTitle } from "../src/titles.ts";

const title = "Sintel.2010.1080p.BluRay-GRP";
const hash = "a".repeat(40);
const tracker = (id: string, origin = "https://tracker.example") => ({ id, origin });

async function runSearch(context: TestContext, hits: Partial<ReleaseHit>[], options: {
	secondServerHits?: Partial<ReleaseHit>[];
	fetch?: (provider: string, ref: string) => { magnet: string } | Promise<{ magnet: string }>;
	indexers?: string[];
	episode?: number;
	freeText?: boolean;
} = {}) {
	const t = await startPlugins([]);
	context.after(t.close);
	const servers = { jackett: hits, ...(options.secondServerHits && { "jackett-2": options.secondServerHits }) };
	for (const [id, serverHits] of Object.entries(servers)) {
		const unregister = t.app.seams.register("reelix:indexer@1", {
			id, label: id, kinds: ["movie"],
			async sites() { return [{ id: "one", name: "One" }, { id: "two", name: "Two" }, { id: "three", name: "Three" }]; },
			async search(query) {
				const hits = serverHits.map((hit, index) => ({ title, size: 100, ref: String(index), site: ["one", "two", "three"][index]!, hasMagnet: false, ...hit }));
				return { hits: hits.filter((hit) => query.sites?.includes(hit.site)), sites: [] };
			},
			async fetch(ref) {
				if (!options.fetch) throw new Error("No download expected");
				return options.fetch(id, ref);
			},
		}, { plugin: "jackett", builtIn: true, order: 0, track: (fn) => fn(), isOpen: () => true, signal: new AbortController().signal, onFailure: (_registration, failure) => assert.fail(String(failure)) });
		context.after(unregister);
	}
	const { episode, freeText, indexers } = options;
	const input = episode === undefined ? { query: "Sintel" } : freeText ? { query: "Test Show" } : {
		title: createLocalTitle(t.app, { kind: "tv", name: "Test Show" }),
	};
	const { releases } = await searchReleases(t.app, { ...input, indexers, season: episode === undefined ? undefined : 1, episode });
	return { app: t.app, releases };
}

async function search(context: TestContext, hits: Partial<ReleaseHit>[], secondServerHits?: Partial<ReleaseHit>[]) {
	const { app, releases } = await runSearch(context, hits, { secondServerHits });
	return releases.map(({ handle }) => getHandle(app, handle));
}

test("equal known sizes and case-insensitive titles match for plain hits", async (context) => {
	const hits = await search(context, [{ seeders: 1 }, { size: 101 }], [
		{ title: title.toUpperCase(), ref: "best", seeders: 9 }, { title: `${title}.Proper` },
	]);
	assert.deepEqual(hits.map(({ provider, ref }) => [provider, ref]), [
		["jackett-2", "best"], ["jackett", "1"], ["jackett-2", "1"],
	]);
});

test("zero and missing sizes never establish a title match", async (context) => {
	const hits = await search(context, [{ size: 0 }, { size: 0 }, { size: undefined }], [
		{ size: undefined },
	]);
	assert.equal(hits.length, 4);
});

test("equal approximate sizes never establish a title match", async (context) => {
	const size = 10 * 1024 ** 3;
	const attrs = { sizeApprox: true };
	const hits = await search(context, [
		{ size, attrs, trackerTorrent: tracker("1"), seeders: 3 },
		{ size, attrs, trackerTorrent: tracker("2", "https://other.example"), seeders: 2 },
	], [{ size, seeders: 1 }]);
	assert.deepEqual(hits.map(({ provider, ref, size }) => [provider, ref, size]), [
		["jackett", "0", size], ["jackett", "1", size], ["jackett-2", "0", size],
	]);
});

test("title and size match hashless hits unless their tracker IDs conflict", async (context) => {
	const hits = await search(context, [
		{ seeders: 10 }, { trackerTorrent: tracker("1") }, { trackerTorrent: tracker("2"), seeders: 5 },
	], [{ infoHash: hash }]);
	assert.deepEqual(hits.map(({ provider, ref }) => [provider, ref]), [
		["jackett", "0"], ["jackett", "2"], ["jackett-2", "0"],
	]);
});

test("matching hashes merge across providers even when titles and sizes differ", async (context) => {
	const hits = await search(context, [{ infoHash: hash, attrs: { sizeApprox: true } }], [
		{ infoHash: hash.toUpperCase(), title: "Another title", size: 120, seeders: 9 },
	]);
	assert.deepEqual(hits.map(({ provider, ref, infoHash }) => [provider, ref, infoHash]), [
		["jackett-2", "0", hash],
	]);
});

test("matching tracker IDs merge only within the same origin", async (context) => {
	const hits = await search(context, [{ trackerTorrent: tracker("1"), attrs: { sizeApprox: true } }], [
		{ trackerTorrent: tracker("1"), title: "Another title", seeders: 9 },
		{ trackerTorrent: tracker("1", "https://other.example"), size: 101 },
	]);
	assert.deepEqual(hits.map(({ provider, ref }) => [provider, ref]), [
		["jackett-2", "0"], ["jackett-2", "1"],
	]);
});

test("a shared hash merges the other tracker's copy despite conflicting IDs on the first tracker", async (context) => {
	const firstTracker = [
		{ ref: "first", trackerTorrent: tracker("1"), infoHash: hash },
		{ ref: "second", trackerTorrent: tracker("2"), infoHash: hash },
	];
	const otherTracker = [{ trackerTorrent: tracker("3", "https://other.example"), infoHash: hash, seeders: 10 }];
	for (const rows of [firstTracker, firstTracker.toReversed()]) {
		const hits = await search(context, rows, otherTracker);
		assert.deepEqual(hits.map(({ provider, ref }) => [provider, ref]), [["jackett-2", "0"], ["jackett", "second"]]);
	}
});

test("a shared tracker ID cannot hide hits with conflicting hashes", async (context) => {
	const hits = await search(context, [
		{ trackerTorrent: tracker("1"), infoHash: hash }, { trackerTorrent: tracker("1"), infoHash: "b".repeat(40) },
	]);
	assert.deepEqual(hits.map(({ ref }) => ref).sort(), ["0", "1"]);
});

test("a tracker ID cannot bridge a hash match to a conflicting hash", async (context) => {
	const hits = await search(context, [
		{ infoHash: hash }, { infoHash: hash, trackerTorrent: tracker("1"), seeders: 1 },
		{ infoHash: "b".repeat(40), trackerTorrent: tracker("1"), seeders: 2 },
	]);
	assert.deepEqual(hits.map(({ ref }) => ref).sort(), ["1", "2"]);
});

test("a shared Jackett magnet reference produces one release that fetches that magnet", async (context) => {
	const magnet = `magnet:?xt=urn:btih:${hash}`;
	const ref = JSON.stringify({ link: null, magnet });
	const shared = { ref, infoHash: hash, hasMagnet: true };
	const { app, releases } = await runSearch(context, [
		{ ...shared, site: "one", trackerTorrent: tracker("1"), seeders: 10 },
		{ ...shared, site: "one", title: `${title}.Proper`, trackerTorrent: tracker("2"), seeders: 5 },
	], {
		async fetch(_provider, requestedRef) {
			assert.equal(requestedRef, ref);
			return { magnet };
		},
	});
	assert.equal(releases.length, 1);
	const [release] = releases;
	assert.ok(release);
	assert.equal(release.seeders, 10);
	assert.deepEqual(await fetchRelease(app, getHandle(app, release.handle)), { magnet, hash });
});

test("Jackett query variants that return the same reference reuse one release", async (context) => {
	const repeated = { ref: "same-download", site: "one", size: undefined };
	const hits = await search(context, [
		{ ...repeated, seeders: 1 }, { ...repeated, title: `${title}.Proper`, seeders: 9 },
	]);
	assert.deepEqual(hits.map(({ ref, seeders }) => ({ ref, seeders })), [{ ref: "same-download", seeders: 9 }]);
});

test("a losing alias cannot match a different download by title and size", async (context) => {
	const hits = await search(context, [
		{ ref: "shared", title: "Sintel.1080p", seeders: 10 },
		{ ref: "shared", title: "Sintel.720p", seeders: 1 },
		{ ref: "other", title: "Sintel.720p", seeders: 5 },
	]);
	assert.deepEqual(hits.map(({ ref, title }) => ({ ref, title })), [
		{ ref: "shared", title: "Sintel.1080p" },
		{ ref: "other", title: "Sintel.720p" },
	]);
});

for (const freeText of [false, true]) {
	test(`an episode search by ${freeText ? "free-text query" : "title"} keeps the matching alias`, async (context) => {
		const { releases } = await runSearch(context, [
			{ ref: "shared", title: "Test.Show.S01E01.1080p", seeders: 1 },
			{ ref: "shared", title: "Test.Show.S01E02.1080p", seeders: 10 },
			{ ref: "different-season", title: "Test.Show.S02E01.1080p", seeders: 20 },
		], { episode: 1, freeText });
		assert.deepEqual(releases.map(({ title, seeders }) => ({ title, seeders })), [
			{ title: "Test.Show.S01E01.1080p", seeders: 1 },
		]);
	});
}

test("a later search for the same hash leaves each card bound to its download", async (context) => {
	const fetched: [string, string][] = [];
	const { app, releases: first } = await runSearch(context, [{ infoHash: hash, ref: "first-ref" }], {
		secondServerHits: [{ infoHash: hash, ref: "second-ref", site: "two" }],
		indexers: ["one"],
		fetch(provider, ref) {
			fetched.push([provider, ref]);
			return { magnet: `magnet:?xt=urn:btih:${hash}` };
		},
	});
	const { releases: second } = await searchReleases(app, { query: "Sintel", indexers: ["two"] });
	const [firstCard] = first;
	const [secondCard] = second;
	assert.ok(firstCard && secondCard);
	assert.notEqual(firstCard.handle, secondCard.handle);
	await fetchRelease(app, getHandle(app, firstCard.handle));
	await fetchRelease(app, getHandle(app, secondCard.handle));
	assert.deepEqual(fetched, [["jackett", "first-ref"], ["jackett-2", "second-ref"]]);
});
