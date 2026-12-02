import assert from "node:assert/strict";
import { test } from "node:test";
import { readNumber } from "../src/lib/number.ts";

test("readNumber: a thousands separator is never read as a decimal point (\"100,000\" is not 100)", () => {
	assert.deepEqual(readNumber("100,000", true), { error: "separator" });
	assert.deepEqual(readNumber("100.000", true), { error: "separator" });
	assert.deepEqual(readNumber("100 000", true), { error: "separator" });
	assert.deepEqual(readNumber("1 000 000", true), { error: "separator" });
	assert.deepEqual(readNumber("1,500"), { error: "separator" });
	assert.deepEqual(readNumber("1,000,000"), { error: "separator" });
	assert.deepEqual(readNumber("1,000.5"), { error: "separator" });
	assert.deepEqual(readNumber("1.000.000"), { error: "separator" });
});

test("readNumber: plain numbers, and a decimal comma where it cannot be a thousands separator", () => {
	assert.equal(readNumber(""), undefined);
	assert.equal(readNumber("   "), undefined);
	assert.deepEqual(readNumber("100000", true), { value: 100000 });
	assert.deepEqual(readNumber(" 30 ", true), { value: 30 });
	assert.deepEqual(readNumber("-5", true), { value: -5 });
	assert.deepEqual(readNumber("2.5"), { value: 2.5 });
	assert.deepEqual(readNumber("1,5"), { value: 1.5 });
	assert.deepEqual(readNumber("0,05"), { value: 0.05 });
	assert.deepEqual(readNumber("1.500"), { value: 1.5 });
});

test("readNumber: other text says why it is not a number", () => {
	assert.deepEqual(readNumber("6x"), { error: "notNumber" });
	assert.deepEqual(readNumber("Infinity"), { error: "notNumber" });
	assert.deepEqual(readNumber("1e3"), { error: "notNumber" });
	assert.deepEqual(readNumber("6x", true), { error: "notWhole" });
	assert.deepEqual(readNumber("1.5", true), { error: "notWhole" });
	assert.deepEqual(readNumber("1,5", true), { error: "notWhole" });
});
