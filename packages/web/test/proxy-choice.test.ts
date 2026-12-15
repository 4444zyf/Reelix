import assert from "node:assert/strict";
import { test } from "node:test";
import { proxyFor } from "../../core/src/http.ts";
import { carry } from "../src/lib/config-draft.ts";
import { type ProxyStore, serviceChoice, withServiceChoice, withoutEmpty } from "../src/lib/proxy-choice.ts";

const SHARED = "http://192.168.1.2:7890";
const OWN = "socks5://10.0.0.9:1080";
/** The route core takes for `x` with these settings. */
const route = (s: ProxyStore) => proxyFor({ proxy: { default: SHARED, use_for: s.useFor, per_service: s.perService, models: {} } } as never, "x");

/** Every way config.yaml can hold one service, by hand or by an earlier version of the screen. */
const STORED: Record<string, ProxyStore> = {
	"nothing": { useFor: [], perService: {} },
	"none": { useFor: [], perService: { x: "none" } },
	"none, and listed": { useFor: ["x"], perService: { x: "none" } },
	"listed": { useFor: ["x"], perService: {} },
	"an address": { useFor: [], perService: { x: OWN } },
	"an address, and listed": { useFor: ["x"], perService: { x: OWN } },
};

test("proxy choice: the screen shows what core does, for every stored shape", () => {
	for (const [name, s] of Object.entries(STORED)) {
		const shown = serviceChoice(s, "x");
		assert.equal(shown === "default" ? SHARED : shown, route(s), name);
	}
});

test("proxy choice: a change takes effect as chosen and leaves other services alone", () => {
	for (const [name, s] of Object.entries(STORED)) {
		const start: ProxyStore = { useFor: [...s.useFor, "y"], perService: { ...s.perService, z: "none" } };
		for (const choice of [undefined, "default", OWN, "http://127.0.0.1:1"]) {
			const next = withServiceChoice(start, "x", choice);
			assert.equal(serviceChoice(next, "x"), choice, `${name} → ${choice}`);
			assert.equal(route(next), choice === "default" ? SHARED : choice, `${name} → ${choice}`);
			assert.equal(serviceChoice(next, "y"), "default");
			assert.equal(serviceChoice(next, "z"), undefined);
			assert.equal(next.perService.z, "none");
		}
	}
});

test("proxy choice: between the two saves a service is on its old route or its new one, never direct by accident", () => {
	for (const [name, before] of Object.entries(STORED)) {
		for (const choice of [undefined, "default", OWN, "http://127.0.0.1:1"]) {
			const after = withServiceChoice(before, "x", choice);
			// The form saves proxy.use_for, then proxy.per_service; the second save may also fail.
			const between: ProxyStore = { useFor: after.useFor, perService: before.perService };
			assert.ok([route(before), route(after)].includes(route(between)), `${name} → ${choice}: ${route(before)} → ${route(between)} → ${route(after)}`);
		}
	}
});

test("proxy choice: a hand-written empty entry is not an address", () => {
	assert.deepEqual(withoutEmpty({ x: "", y: "none", z: OWN }), { y: "none", z: OWN });
	assert.deepEqual(withoutEmpty(undefined), {});
	const s: ProxyStore = { useFor: ["x"], perService: withoutEmpty({ x: "" }) };
	assert.equal(serviceChoice(s, "x"), "default");
	assert.equal(route({ useFor: ["x"], perService: { x: "" } }), SHARED, "as core reads it");
});

test("settings draft: a save elsewhere is taken up without losing what is being changed here", () => {
	// Untouched: follows the save.
	assert.deepEqual(carry(["a"], ["a", "b"], ["a"]), ["a", "b"]);
	// Changed here: stays, whatever was saved elsewhere.
	assert.deepEqual(carry(["a"], ["a", "b"], ["a", "c"]), ["a", "c"]);
	assert.equal(carry("old", "new", "mine"), "mine");
	// Named entries: each one on its own.
	const was = { anthropic: "default" };
	const now = { anthropic: "default", openai: OWN };
	assert.deepEqual(carry(was, now, { anthropic: "default", google: "default" }), { anthropic: "default", openai: OWN, google: "default" });
	assert.deepEqual(carry(was, now, {}), { openai: OWN }, "an entry removed here stays removed");
	assert.deepEqual(carry({ a: "1", b: "2" }, { a: "1" }, { a: "9", b: "2" }), { a: "9" }, "an entry removed elsewhere goes, unless changed here");
	assert.deepEqual(carry(undefined, { a: "1" }, undefined), { a: "1" });
});
