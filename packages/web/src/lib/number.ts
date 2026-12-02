/** Why the text of a number field is not a number it can take. */
export type NumberError = "separator" | "notNumber" | "notWhole";

/**
 * What the text of a number field means (docs/settings.md, "Limits and the assistant"): `undefined` when empty, else
 * the number or why it is not one. Digits with an optional minus and at most one decimal point. A comma is read as a
 * decimal comma only where it cannot be a thousands separator ("1,5", never "1,500"); grouped digits ("100,000",
 * "100 000", "1.000.000") are refused rather than guessed, and in a whole-number field "100.000" is refused too.
 */
export function readNumber(text: string, integer?: boolean): { value: number } | { error: NumberError } | undefined {
	const t = text.trim();
	if (!t) return undefined;
	const grouped = /^-?\d{1,3}(?:([,. '  ])\d{3})(?:\1\d{3})*$/.exec(t);
	if (grouped && (integer || grouped[1] !== "." || /\..*\./.test(t))) return { error: "separator" };
	if (/^-?\d{1,3}(?:[, '  ]\d{3})+[.,]\d+$/.test(t)) return { error: "separator" };
	if (!/^-?\d+(?:[.,]\d+)?$/.test(t)) return { error: integer ? "notWhole" : "notNumber" };
	const value = Number(t.replace(",", "."));
	if (integer && !Number.isInteger(value)) return { error: "notWhole" };
	return { value };
}
