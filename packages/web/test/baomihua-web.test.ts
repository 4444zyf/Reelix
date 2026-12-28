import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBaomihuaImportUrl, encodeRfc3986 } from "../src/lib/baomihua-import.ts";
import { encodeQr, qrSvgPath, type QrEcc } from "../src/lib/qrcode.ts";

// ------------------------------------------------------------------ Import URL tests

test("buildBaomihuaImportUrl: RFC 3986 encoding, ports, IPv6, baseurl, TLS and no secrets", () => {
	assert.equal(encodeRfc3986("My NAS (Home)!*'"), "My%20NAS%20%28Home%29%21%2A%27");

	const httpsDefault = buildBaomihuaImportUrl({
		url: "https://jf.example.com/jellyfin/",
		username: "owner name",
		name: "我的 Jellyfin (家)",
		verifyTlsCert: true,
	});
	assert.equal(httpsDefault.ok, true);
	if (httpsDefault.ok) {
		assert.deepEqual(httpsDefault.parsed, { scheme: "https", host: "jf.example.com", port: "443", baseurl: "/jellyfin" });
		assert.ok(httpsDefault.url.startsWith("https://bmh.163.com/la/?import=jellyfin&"));
		assert.ok(httpsDefault.url.includes("name=%E6%88%91%E7%9A%84%20Jellyfin%20%28%E5%AE%B6%29"));
		assert.ok(httpsDefault.url.includes("username=owner%20name"));
		assert.ok(httpsDefault.url.includes("port=443"));
		assert.ok(httpsDefault.url.includes("verify_tls_cert=true"));
		assert.ok(httpsDefault.url.includes("baseurl=%2Fjellyfin"));
		assert.equal(httpsDefault.url.includes("+"), false, "spaces must be %20, never +");
		assert.doesNotMatch(httpsDefault.url, /(password|api_key|token)=/i);
	}

	const httpCustom = buildBaomihuaImportUrl({ url: "http://192.168.100.244:8096", username: "owner", service: "emby" });
	assert.equal(httpCustom.ok, true);
	if (httpCustom.ok) {
		assert.deepEqual(httpCustom.parsed, { scheme: "http", host: "192.168.100.244", port: "8096" });
		assert.ok(httpCustom.url.includes("import=emby"));
		assert.ok(httpCustom.url.includes("port=8096"));
		assert.equal(httpCustom.url.includes("verify_tls_cert="), false, "verify_tls_cert omitted on HTTP");
		assert.equal(httpCustom.url.includes("baseurl="), false);
	}

	const ipv6 = buildBaomihuaImportUrl({ url: "https://[2001:db8::1]:8443", username: "u", verifyTlsCert: false });
	assert.equal(ipv6.ok, true);
	if (ipv6.ok) {
		assert.equal(ipv6.parsed.host, "2001:db8::1");
		assert.ok(ipv6.url.includes("host=2001%3Adb8%3A%3A1"));
		assert.ok(ipv6.url.includes("verify_tls_cert=false"));
	}

	assert.deepEqual(buildBaomihuaImportUrl({ url: "", username: "owner" }), { ok: false, reason: "missing_url" });
	assert.deepEqual(buildBaomihuaImportUrl({ url: "not a url", username: "owner" }), { ok: false, reason: "invalid_url" });
	assert.deepEqual(buildBaomihuaImportUrl({ url: "ftp://nas.local", username: "owner" }), { ok: false, reason: "unsupported_scheme" });
	assert.deepEqual(buildBaomihuaImportUrl({ url: "https://jf.example.com", username: "  " }), { ok: false, reason: "missing_username" });
});

// ------------------------------------------------------------------ Full ISO/IEC 18004 QR decoder & RS syndrome verifier

const DEC_EC_TABLE: Record<QrEcc, readonly (readonly [number, number, number, number, number])[]> = {
	L: [
		[1, 19, 0, 0, 7],
		[1, 34, 0, 0, 10],
		[1, 55, 0, 0, 15],
		[1, 80, 0, 0, 20],
		[1, 108, 0, 0, 26],
		[2, 68, 0, 0, 18],
		[2, 78, 0, 0, 20],
		[2, 97, 0, 0, 24],
		[2, 116, 0, 0, 30],
		[2, 68, 2, 69, 18],
		[4, 81, 0, 0, 20],
		[2, 92, 2, 93, 24],
		[4, 107, 0, 0, 26],
		[3, 115, 1, 116, 30],
	],
	M: [
		[1, 16, 0, 0, 10],
		[1, 28, 0, 0, 16],
		[1, 44, 0, 0, 26],
		[2, 32, 0, 0, 18],
		[2, 43, 0, 0, 24],
		[4, 27, 0, 0, 16],
		[4, 31, 0, 0, 18],
		[2, 38, 2, 39, 22],
		[3, 36, 2, 37, 22],
		[4, 43, 1, 44, 26],
		[1, 50, 4, 51, 30],
		[6, 36, 2, 37, 22],
		[8, 37, 1, 38, 22],
		[4, 40, 5, 41, 24],
	],
};

const DEC_ALIGN: readonly (readonly number[])[] = [
	[],
	[6, 18],
	[6, 22],
	[6, 26],
	[6, 30],
	[6, 34],
	[6, 22, 38],
	[6, 24, 42],
	[6, 26, 46],
	[6, 28, 50],
	[6, 30, 54],
	[6, 32, 58],
	[6, 34, 62],
	[6, 26, 46, 66],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
	let x = 1;
	for (let i = 0; i < 255; i++) {
		GF_EXP[i] = x;
		GF_LOG[x] = i;
		x <<= 1;
		if (x & 0x100) x ^= 0x11d;
	}
	for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}
const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!);

function polyEval(block: Uint8Array, x: number): number {
	let y = 0;
	for (const c of block) y = gfMul(y, x) ^ c;
	return y;
}

function maskBit(mask: number, r: number, c: number): boolean {
	switch (mask) {
		case 0:
			return (r + c) % 2 === 0;
		case 1:
			return r % 2 === 0;
		case 2:
			return c % 3 === 0;
		case 3:
			return (r + c) % 3 === 0;
		case 4:
			return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
		case 5:
			return ((r * c) % 2) + ((r * c) % 3) === 0;
		case 6:
			return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
		default:
			return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
	}
}

function reservedMap(version: number): boolean[][] {
	const size = 17 + 4 * version;
	const res = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
	const mark = (r: number, c: number) => {
		if (r >= 0 && r < size && c >= 0 && c < size) res[r]![c] = true;
	};
	for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
		for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) mark(top + dr, left + dc);
	}
	const centers = DEC_ALIGN[version - 1]!;
	for (const cr of centers) {
		for (const cc of centers) {
			if (res[cr]![cc]) continue;
			for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) mark(cr + dr, cc + dc);
		}
	}
	for (let i = 8; i < size - 8; i++) {
		mark(6, i);
		mark(i, 6);
	}
	mark(4 * version + 9, 8);
	for (let i = 0; i <= 8; i++) {
		if (i !== 6) {
			mark(8, i);
			mark(i, 8);
		}
	}
	for (let i = size - 8; i < size; i++) mark(8, i);
	for (let i = size - 7; i < size; i++) mark(i, 8);
	if (version >= 7) {
		for (let i = 0; i < 18; i++) {
			const a = size - 11 + (i % 3);
			const b = Math.floor(i / 3);
			mark(b, a);
			mark(a, b);
		}
	}
	return res;
}

function bchRemainder(bits: number, poly: number, dataBits: number, totalBits: number): number {
	const ecBits = totalBits - dataBits;
	let rem = bits;
	for (let i = totalBits - 1; i >= ecBits; i--) {
		if ((rem >>> i) & 1) rem ^= poly << (i - ecBits);
	}
	return rem;
}

function decodeQrRoundTrip(modules: boolean[][]): { version: number; ecc: QrEcc; text: string } {
	const size = modules.length;
	const version = (size - 17) / 4;
	assert.ok(Number.isInteger(version) && version >= 1 && version <= 14);

	// Format info (both copies must match and pass BCH(15,5))
	let f1 = 0;
	for (let i = 0; i <= 5; i++) f1 |= (modules[8]![i] ? 1 : 0) << i;
	f1 |= (modules[8]![7] ? 1 : 0) << 6;
	f1 |= (modules[8]![8] ? 1 : 0) << 7;
	f1 |= (modules[7]![8] ? 1 : 0) << 8;
	for (let i = 9; i < 15; i++) f1 |= (modules[14 - i]![8] ? 1 : 0) << i;

	let f2 = 0;
	for (let i = 0; i < 7; i++) f2 |= (modules[size - 1 - i]![8] ? 1 : 0) << i;
	for (let i = 7; i < 15; i++) f2 |= (modules[8]![size - 15 + i] ? 1 : 0) << i;
	assert.equal(f1, f2, `v${version}: format info copies differ`);

	const unmaskedFmt = f1 ^ 0x5412;
	assert.equal(bchRemainder(unmaskedFmt, 0x537, 5, 15), 0, `v${version}: format BCH(15,5) invalid`);
	const eccBits = (unmaskedFmt >>> 13) & 0x3;
	const mask = (unmaskedFmt >>> 10) & 0x7;
	const ecc: QrEcc = eccBits === 0 ? "M" : eccBits === 1 ? "L" : (() => { throw new Error(`unexpected ECC bits ${eccBits}`); })();

	// Version info (v7+, both copies must match and pass BCH(18,6))
	if (version >= 7) {
		let v1 = 0;
		let v2 = 0;
		for (let i = 0; i < 18; i++) {
			const a = size - 11 + (i % 3);
			const b = Math.floor(i / 3);
			v1 |= (modules[b]![a] ? 1 : 0) << i;
			v2 |= (modules[a]![b] ? 1 : 0) << i;
		}
		assert.equal(v1, v2, `v${version}: version info copies differ`);
		assert.equal(bchRemainder(v1, 0x1f25, 6, 18), 0, `v${version}: version BCH(18,6) invalid`);
		assert.equal(v1 >>> 12, version, `v${version}: version bits mismatch`);
	}

	// Unmask & read zigzag bits
	const res = reservedMap(version);
	const bits: number[] = [];
	let up = true;
	for (let col = size - 1; col >= 1; col -= 2) {
		if (col === 6) col--;
		for (let i = 0; i < size; i++) {
			const r = up ? size - 1 - i : i;
			for (let dc = 0; dc < 2; dc++) {
				const c = col - dc;
				if (res[r]![c]) continue;
				const raw = modules[r]![c]!;
				bits.push((maskBit(mask, r, c) ? !raw : raw) ? 1 : 0);
			}
		}
		up = !up;
	}

	const spec = DEC_EC_TABLE[ecc][version - 1]!;
	const [g1Count, g1Data, g2Count, g2Data, ecLen] = spec;
	const totalCw = g1Count * (g1Data + ecLen) + g2Count * (g2Data + ecLen);
	assert.ok(bits.length >= totalCw * 8, `v${version}: not enough data modules (${bits.length} < ${totalCw * 8})`);

	const allCw = new Uint8Array(totalCw);
	for (let i = 0; i < totalCw; i++) {
		let b = 0;
		for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j]!;
		allCw[i] = b;
	}

	// De-interleave data and EC blocks
	const blockLens = [...Array<number>(g1Count).fill(g1Data), ...Array<number>(g2Count).fill(g2Data)];
	const dataBlocks = blockLens.map((len) => new Uint8Array(len));
	const ecBlocks = blockLens.map(() => new Uint8Array(ecLen));
	const maxLen = Math.max(...blockLens);
	let p = 0;
	for (let i = 0; i < maxLen; i++) {
		for (let b = 0; b < blockLens.length; b++) {
			if (i < blockLens[b]!) dataBlocks[b]![i] = allCw[p++]!;
		}
	}
	for (let i = 0; i < ecLen; i++) {
		for (let b = 0; b < blockLens.length; b++) ecBlocks[b]![i] = allCw[p++]!;
	}

	// Verify Reed-Solomon syndrome === 0 at every root alpha^0 .. alpha^(ecLen-1) for EVERY block
	for (let b = 0; b < blockLens.length; b++) {
		const full = new Uint8Array(dataBlocks[b]!.length + ecLen);
		full.set(dataBlocks[b]!, 0);
		full.set(ecBlocks[b]!, dataBlocks[b]!.length);
		for (let r = 0; r < ecLen; r++) {
			assert.equal(polyEval(full, GF_EXP[r]!), 0, `v${version}-${ecc} block ${b} RS syndrome[${r}] != 0`);
		}
	}

	// Reassemble byte stream & decode byte mode
	const dataBits: number[] = [];
	for (const blk of dataBlocks) {
		for (const byte of blk) {
			for (let i = 7; i >= 0; i--) dataBits.push((byte >>> i) & 1);
		}
	}
	let cursor = 0;
	const readBits = (n: number) => {
		let v = 0;
		for (let i = 0; i < n; i++) v = (v << 1) | dataBits[cursor++]!;
		return v;
	};
	assert.equal(readBits(4), 0b0100, "mode must be Byte");
	const len = readBits(version <= 9 ? 8 : 16);
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) out[i] = readBits(8);
	return { version, ecc, text: new TextDecoder().decode(out) };
}

test("encodeQr round-trip decoder + RS syndromes pass across versions 1–14 (including Chinese Jellyfin import URLs)", () => {
	const samples = [
		"hi", // v1-M (<=14)
		"https://bmh.163.com/la/?import=jellyfin&a=1", // v3-M (<=42)
		"a".repeat(50), // v4-M (<=62)
		"b".repeat(75), // v5-M (<=84)
		"c".repeat(95), // v6-M (<=106)
		"d".repeat(115), // v7-M (<=122, version info!)
		"e".repeat(140), // v8-M (<=152)
		"f".repeat(170), // v9-M (<=180)
		"g".repeat(200), // v10-M (<=213, 16-bit byte length!)
		"h".repeat(240), // v11-M (<=251)
		"i".repeat(275), // v12-M (<=287)
		"j".repeat(320), // v13-M (<=331)
		"k".repeat(350), // v14-M (<=362)
		"l".repeat(400), // v14-L fallback (<=458)
		buildBaomihuaImportUrl({
			url: "https://jf.example.com:8443/jellyfin",
			username: "owner",
			name: "家庭影院 NAS",
			verifyTlsCert: true,
		}),
	];

	const seenVersions = new Set<number>();
	let sawLFallback = false;
	for (const s of samples) {
		const input = typeof s === "string" ? s : s.ok ? s.url : "";
		assert.ok(input.length > 0);
		const qr = encodeQr(input);
		seenVersions.add(qr.version);
		if (qr.ecc === "L") sawLFallback = true;
		const decoded = decodeQrRoundTrip(qr.modules);
		assert.equal(decoded.version, qr.version);
		assert.equal(decoded.ecc, qr.ecc);
		assert.equal(decoded.text, input);
		const path = qrSvgPath(qr.modules, 4);
		assert.ok(path.startsWith("M") && path.endsWith("z"));
	}
	assert.ok(seenVersions.has(1));
	assert.ok(seenVersions.has(7));
	assert.ok(seenVersions.has(10));
	assert.ok(seenVersions.has(14));
	assert.ok(sawLFallback);
});
