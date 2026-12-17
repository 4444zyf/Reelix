import assert from "node:assert/strict";
import { test } from "node:test";
import { firstVisit, leftSavedOrigin, savedOrigin, siteAddress, siteDrop, siteSave, type SiteEntry } from "../src/lib/tracker-site.ts";

const entry = (url: string, more: Partial<SiteEntry> = {}): SiteEntry => ({ url, engine: "auto", visit: false, checkin: false, search: false, inactive_days: 0, ...more });

test("a site's address: the site alone, https when no scheme is typed, and nothing else in it", () => {
	assert.deepEqual(siteAddress(" https://hdsky.me/ "), { origin: "https://hdsky.me" });
	assert.deepEqual(siteAddress("hdsky.me"), { origin: "https://hdsky.me" });
	assert.deepEqual(siteAddress("http://tracker.example:8080"), { origin: "http://tracker.example:8080" });
	assert.deepEqual(siteAddress("http://nas:8080"), { origin: "http://nas:8080" }, "a bare host name is an address once its scheme is typed");
	for (const bad of ["", "   ", "not an address", "ftp://hdsky.me", "https://", "hdsky"]) assert.deepEqual(siteAddress(bad), { problem: "invalid" }, bad);
	for (const more of ["https://hdsky.me/login.php", "https://hdsky.me/?a=1", "https://hdsky.me/#top", "https://me:secret@hdsky.me", "hdsky.me/torrents.php"]) assert.deepEqual(siteAddress(more), { problem: "extra" }, more);
});

test("a saved login is shown as unset once the address names another site, and again as saved when it is changed back", () => {
	const saved = entry("https://a.example");
	assert.equal(leftSavedOrigin(saved, "https://a.example/"), false);
	assert.equal(leftSavedOrigin(saved, "a.example"), false);
	assert.equal(leftSavedOrigin(saved, "http://a.example"), true, "another scheme is another origin");
	assert.equal(leftSavedOrigin(saved, "https://b.example"), true);
	assert.equal(leftSavedOrigin(saved, "https://a.exa"), true);
	assert.equal(leftSavedOrigin(saved, ""), true);
	// A new site has no saved login to lose.
	assert.equal(leftSavedOrigin(undefined, "https://b.example"), false);
	// A hand edit left no address: the server drops that login, and the form shows it so.
	assert.equal(savedOrigin(entry("nonsense here")), undefined);
	assert.equal(leftSavedOrigin(entry("nonsense here"), "https://a.example"), true);
});

test("Save sends every entry, where each was before, and the login under its entry's index", () => {
	const saved = [entry("https://a.example"), entry("https://b.example", { visit: true })];
	const added = siteSave(saved, null, entry("https://c.example"), { username: "me", password: "hunter2", totp: "" });
	assert.deepEqual(added.sites.map((s) => s.url), ["https://a.example", "https://b.example", "https://c.example"]);
	assert.deepEqual(added.origins, [0, 1, null]);
	assert.deepEqual(added.secrets, { "sites.2.username": "me", "sites.2.password": "hunter2" });

	const edited = siteSave(saved, 0, entry("https://a.example", { checkin: true }), { password: "new", totp: null });
	assert.deepEqual(edited.sites, [entry("https://a.example", { checkin: true }), saved[1]]);
	assert.deepEqual(edited.origins, [0, 1]);
	// A replaced password, a removed 2FA secret, and the username left as it is.
	assert.deepEqual(edited.secrets, { "sites.0.password": "new", "sites.0.totp": null });

	// An address alone is a site too: it is listed as having no login yet.
	assert.deepEqual(siteSave([], null, entry("https://a.example"), {}), { sites: [entry("https://a.example")], origins: [null], secrets: {} });
});

test("a row that repeats another's address is taken out of the list, and the rows after it keep their logins", () => {
	const saved = [entry("https://a.example"), entry("https://a.example/"), entry("https://b.example")];
	assert.deepEqual(siteDrop(saved, 1), { sites: [saved[0], saved[2]], origins: [0, 2] });
	assert.deepEqual(siteDrop(saved, 0), { sites: [saved[1], saved[2]], origins: [1, 2] });
});

test("the first visit of a new site, as its banner reads it from the site's status", () => {
	const row = { visiting: false, queued: false, question: false };
	assert.equal(firstVisit({ ...row, problem: { code: "no_login", text: "No login yet" } }), "no_login");
	assert.equal(firstVisit(row), "ready");
	assert.equal(firstVisit({ ...row, queued: true }), "visiting");
	assert.equal(firstVisit({ ...row, visiting: true }), "visiting");
	// The visit waits on the owner's answer: the question is what to show.
	assert.equal(firstVisit({ ...row, visiting: true, question: true }), "question");
	const visited = { ...row, lastVisit: "2026-12-15T10:00:00.000Z" };
	assert.equal(firstVisit(visited), "done");
	assert.equal(firstVisit({ ...visited, problem: { code: "credentials", text: "refused" } }), "refused");
	assert.equal(firstVisit({ ...visited, problem: { code: "error", text: "failed" } }), "refused");
	assert.equal(firstVisit({ ...visited, problem: { code: "checkin", text: "check-in failed" } }), "done", "signed in and read; only the check-in failed");
	// Trying again after a refusal.
	assert.equal(firstVisit({ ...visited, queued: true, problem: { code: "credentials", text: "refused" } }), "visiting");
});
