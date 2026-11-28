import { createHmac } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The bytes of a base32 secret, as authenticator apps show it (spaces, dashes and padding ignored). */
function base32(secret: string): Buffer {
	const clean = secret.toUpperCase().replace(/[\s=-]/g, "");
	let bits = "";
	for (const c of clean) {
		const v = ALPHABET.indexOf(c);
		if (v < 0) throw new Error("the 2FA secret is not base32 (letters A to Z and digits 2 to 7)");
		bits += v.toString(2).padStart(5, "0");
	}
	const bytes: number[] = [];
	for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
	return Buffer.from(bytes);
}

/** The six-digit code of a TOTP secret (RFC 6238: SHA-1, 30 seconds), as an authenticator app shows it now. */
export function totp(secret: string, now = Date.now()): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
	const mac = createHmac("sha1", base32(secret)).update(counter).digest();
	const at = mac[mac.length - 1]! & 0x0f;
	const n = (mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000;
	return String(n).padStart(6, "0");
}
