/**
 * Minimal self-contained ISO/IEC 18004 QR Code encoder (Byte mode, versions 1–14, ECC M / L).
 * Zero external dependencies so it works in both Astro/Vite bundles and Node native TS tests.
 */

export type QrEcc = "M" | "L";
export type QrMatrix = { version: number; size: number; ecc: QrEcc; modules: boolean[][] };

/** [group1Blocks, group1DataCW, group2Blocks, group2DataCW, ecCWPerBlock] per version 1..14. */
type EcSpec = readonly [number, number, number, number, number];

const EC_TABLE: Record<QrEcc, readonly EcSpec[]> = {
	L: [
		[1, 19, 0, 0, 7], // v1
		[1, 34, 0, 0, 10], // v2
		[1, 55, 0, 0, 15], // v3
		[1, 80, 0, 0, 20], // v4
		[1, 108, 0, 0, 26], // v5
		[2, 68, 0, 0, 18], // v6
		[2, 78, 0, 0, 20], // v7
		[2, 97, 0, 0, 24], // v8
		[2, 116, 0, 0, 30], // v9
		[2, 68, 2, 69, 18], // v10
		[4, 81, 0, 0, 20], // v11
		[2, 92, 2, 93, 24], // v12
		[4, 107, 0, 0, 26], // v13
		[3, 115, 1, 116, 30], // v14
	],
	M: [
		[1, 16, 0, 0, 10], // v1
		[1, 28, 0, 0, 16], // v2
		[1, 44, 0, 0, 26], // v3
		[2, 32, 0, 0, 18], // v4
		[2, 43, 0, 0, 24], // v5
		[4, 27, 0, 0, 16], // v6
		[4, 31, 0, 0, 18], // v7
		[2, 38, 2, 39, 22], // v8
		[3, 36, 2, 37, 22], // v9
		[4, 43, 1, 44, 26], // v10
		[1, 50, 4, 51, 30], // v11
		[6, 36, 2, 37, 22], // v12
		[8, 37, 1, 38, 22], // v13
		[4, 40, 5, 41, 24], // v14
	],
};

const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
	[], // v1
	[6, 18], // v2
	[6, 22], // v3
	[6, 26], // v4
	[6, 30], // v5
	[6, 34], // v6
	[6, 22, 38], // v7
	[6, 24, 42], // v8
	[6, 26, 46], // v9
	[6, 28, 50], // v10
	[6, 30, 54], // v11
	[6, 32, 58], // v12
	[6, 34, 62], // v13
	[6, 26, 46, 66], // v14
];

const REMAINDER_BITS = [0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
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

const gfMul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!);

function rsGeneratorPoly(degree: number): Uint8Array {
	let poly = new Uint8Array([1]);
	for (let i = 0; i < degree; i++) {
		const next = new Uint8Array(poly.length + 1);
		const root = GF_EXP[i]!;
		for (let j = 0; j < poly.length; j++) {
			next[j]! ^= poly[j]!;
			next[j + 1]! ^= gfMul(poly[j]!, root);
		}
		poly = next;
	}
	return poly;
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
	const gen = rsGeneratorPoly(ecLen);
	const buf = new Uint8Array(data.length + ecLen);
	buf.set(data, 0);
	for (let i = 0; i < data.length; i++) {
		const factor = buf[i]!;
		if (factor === 0) continue;
		for (let j = 0; j < gen.length; j++) {
			buf[i + j]! ^= gfMul(gen[j]!, factor);
		}
	}
	return buf.subarray(data.length);
}

function dataCodewordsOf(spec: EcSpec): number {
	return spec[0] * spec[1] + spec[2] * spec[3];
}

function pickVersion(byteLen: number): { version: number; ecc: QrEcc; spec: EcSpec } {
	for (const ecc of ["M", "L"] as const) {
		const table = EC_TABLE[ecc];
		for (let v = 1; v <= table.length; v++) {
			const spec = table[v - 1]!;
			const lenBits = v <= 9 ? 8 : 16;
			const neededBytes = Math.ceil((4 + lenBits + byteLen * 8) / 8);
			if (neededBytes <= dataCodewordsOf(spec)) return { version: v, ecc, spec };
		}
	}
	throw new RangeError(`QR payload too long (${byteLen} bytes; max 458 bytes at version 14-L).`);
}

function encodeDataCodewords(bytes: Uint8Array, version: number, totalDataCw: number): Uint8Array {
	const bits: number[] = [];
	const push = (value: number, len: number) => {
		for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
	};
	// Byte mode indicator: 0100
	push(0b0100, 4);
	push(bytes.length, version <= 9 ? 8 : 16);
	for (const b of bytes) push(b, 8);

	const capacityBits = totalDataCw * 8;
	const terminator = Math.min(4, capacityBits - bits.length);
	push(0, terminator);
	while (bits.length % 8 !== 0) bits.push(0);

	const out = new Uint8Array(totalDataCw);
	const byteCount = bits.length / 8;
	for (let i = 0; i < byteCount; i++) {
		let v = 0;
		for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b]!;
		out[i] = v;
	}
	for (let i = byteCount, padIdx = 0; i < totalDataCw; i++, padIdx++) {
		out[i] = padIdx % 2 === 0 ? 0xec : 0x11;
	}
	return out;
}

function buildCodewords(data: Uint8Array, spec: EcSpec): Uint8Array {
	const [g1Count, g1Data, g2Count, g2Data, ecLen] = spec;
	const dataBlocks: Uint8Array[] = [];
	const ecBlocks: Uint8Array[] = [];
	let off = 0;
	for (let i = 0; i < g1Count; i++) {
		const block = data.subarray(off, off + g1Data);
		off += g1Data;
		dataBlocks.push(block);
		ecBlocks.push(rsRemainder(block, ecLen));
	}
	for (let i = 0; i < g2Count; i++) {
		const block = data.subarray(off, off + g2Data);
		off += g2Data;
		dataBlocks.push(block);
		ecBlocks.push(rsRemainder(block, ecLen));
	}
	const maxDataLen = Math.max(g1Data, g2Data);
	const out: number[] = [];
	for (let i = 0; i < maxDataLen; i++) {
		for (const block of dataBlocks) {
			if (i < block.length) out.push(block[i]!);
		}
	}
	for (let i = 0; i < ecLen; i++) {
		for (const ec of ecBlocks) out.push(ec[i]!);
	}
	return Uint8Array.from(out);
}

function bchFormatBits(ecc: QrEcc, mask: number): number {
	// ECC indicator bits: M = 00, L = 01
	const eccBits = ecc === "M" ? 0 : 1;
	const data = (eccBits << 3) | mask;
	let rem = data << 10;
	for (let i = 14; i >= 10; i--) {
		if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
	}
	return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version: number): number {
	let rem = version << 12;
	for (let i = 17; i >= 12; i--) {
		if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
	}
	return (version << 12) | rem;
}

function makeBaseMatrix(version: number): { modules: boolean[][]; reserved: boolean[][] } {
	const size = 17 + 4 * version;
	const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
	const reserved = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

	const setFunc = (r: number, c: number, dark: boolean) => {
		if (r < 0 || r >= size || c < 0 || c >= size) return;
		modules[r]![c] = dark;
		reserved[r]![c] = true;
	};

	const drawFinder = (top: number, left: number) => {
		for (let dr = -1; dr <= 7; dr++) {
			for (let dc = -1; dc <= 7; dc++) {
				const r = top + dr;
				const c = left + dc;
				if (r < 0 || r >= size || c < 0 || c >= size) continue;
				const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
				const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
				const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
				setFunc(r, c, inOuter && (onBorder || inCenter));
			}
		}
	};

	drawFinder(0, 0);
	drawFinder(0, size - 7);
	drawFinder(size - 7, 0);

	const centers = ALIGNMENT_CENTERS[version - 1]!;
	for (const cr of centers) {
		for (const cc of centers) {
			if (reserved[cr]![cc]) continue;
			for (let dr = -2; dr <= 2; dr++) {
				for (let dc = -2; dc <= 2; dc++) {
					const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
					setFunc(cr + dr, cc + dc, dark);
				}
			}
		}
	}

	// Timing patterns
	for (let i = 8; i < size - 8; i++) {
		if (!reserved[6]![i]) setFunc(6, i, i % 2 === 0);
		if (!reserved[i]![6]) setFunc(i, 6, i % 2 === 0);
	}

	// Dark module
	setFunc(4 * version + 9, 8, true);

	// Reserve format info strips
	for (let i = 0; i <= 8; i++) {
		if (i !== 6) {
			reserved[8]![i] = true;
			reserved[i]![8] = true;
		}
	}
	for (let i = size - 8; i < size; i++) reserved[8]![i] = true;
	for (let i = size - 7; i < size; i++) reserved[i]![8] = true;

	// Reserve & write version info (v7+)
	if (version >= 7) {
		const bits = bchVersionBits(version);
		for (let i = 0; i < 18; i++) {
			const dark = ((bits >>> i) & 1) === 1;
			const a = size - 11 + (i % 3);
			const b = Math.floor(i / 3);
			setFunc(b, a, dark);
			setFunc(a, b, dark);
		}
	}

	return { modules, reserved };
}

function writeFormatInfo(modules: boolean[][], ecc: QrEcc, mask: number): void {
	const size = modules.length;
	const bits = bchFormatBits(ecc, mask);

	for (let i = 0; i <= 5; i++) modules[8]![i] = ((bits >>> i) & 1) === 1;
	modules[8]![7] = ((bits >>> 6) & 1) === 1;
	modules[8]![8] = ((bits >>> 7) & 1) === 1;
	modules[7]![8] = ((bits >>> 8) & 1) === 1;
	for (let i = 9; i < 15; i++) modules[14 - i]![8] = ((bits >>> i) & 1) === 1;

	for (let i = 0; i < 7; i++) modules[size - 1 - i]![8] = ((bits >>> i) & 1) === 1;
	for (let i = 7; i < 15; i++) modules[8]![size - 15 + i] = ((bits >>> i) & 1) === 1;
}

function placeDataBits(modules: boolean[][], reserved: boolean[][], codewords: Uint8Array, remainderBits: number): void {
	const size = modules.length;
	const totalBits = codewords.length * 8 + remainderBits;
	let bitIdx = 0;
	let up = true;
	for (let col = size - 1; col >= 1; col -= 2) {
		if (col === 6) col--;
		for (let i = 0; i < size; i++) {
			const r = up ? size - 1 - i : i;
			for (let dc = 0; dc < 2; dc++) {
				const c = col - dc;
				if (reserved[r]![c]) continue;
				if (bitIdx < codewords.length * 8) {
					const byte = codewords[bitIdx >>> 3]!;
					modules[r]![c] = ((byte >>> (7 - (bitIdx & 7))) & 1) === 1;
				} else if (bitIdx < totalBits) {
					modules[r]![c] = false;
				}
				bitIdx++;
			}
		}
		up = !up;
	}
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

function penaltyScore(modules: boolean[][]): number {
	const size = modules.length;
	let score = 0;

	// N1: runs of 5+ same-color modules
	for (let r = 0; r < size; r++) {
		let run = 1;
		for (let c = 1; c < size; c++) {
			if (modules[r]![c] === modules[r]![c - 1]) run++;
			else {
				if (run >= 5) score += 3 + (run - 5);
				run = 1;
			}
		}
		if (run >= 5) score += 3 + (run - 5);
	}
	for (let c = 0; c < size; c++) {
		let run = 1;
		for (let r = 1; r < size; r++) {
			if (modules[r]![c] === modules[r - 1]![c]) run++;
			else {
				if (run >= 5) score += 3 + (run - 5);
				run = 1;
			}
		}
		if (run >= 5) score += 3 + (run - 5);
	}

	// N2: 2x2 blocks of the same color
	for (let r = 0; r < size - 1; r++) {
		for (let c = 0; c < size - 1; c++) {
			const v = modules[r]![c];
			if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) score += 3;
		}
	}

	// N3: finder-like patterns in rows and columns
	const checkLine = (get: (i: number) => boolean) => {
		for (let i = 0; i <= size - 11; i++) {
			const a =
				get(i) && !get(i + 1) && get(i + 2) && get(i + 3) && get(i + 4) && !get(i + 5) && get(i + 6) && !get(i + 7) && !get(i + 8) && !get(i + 9) && !get(i + 10);
			const b =
				!get(i) && !get(i + 1) && !get(i + 2) && !get(i + 3) && get(i + 4) && !get(i + 5) && get(i + 6) && get(i + 7) && get(i + 8) && !get(i + 9) && get(i + 10);
			if (a || b) score += 40;
		}
	};
	for (let r = 0; r < size; r++) checkLine((c) => modules[r]![c]!);
	for (let c = 0; c < size; c++) checkLine((r) => modules[r]![c]!);

	// N4: balance of dark modules
	let dark = 0;
	for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (modules[r]![c]) dark++;
	const percent = (dark * 100) / (size * size);
	score += Math.floor(Math.abs(percent - 50) / 5) * 10;

	return score;
}

/** Encodes a UTF-8 string as an ISO/IEC 18004 Byte-mode QR code (versions 1–14, ECC M with L fallback). */
export function encodeQr(text: string): QrMatrix {
	const bytes = new TextEncoder().encode(text);
	const { version, ecc, spec } = pickVersion(bytes.length);
	const dataCw = encodeDataCodewords(bytes, version, dataCodewordsOf(spec));
	const allCw = buildCodewords(dataCw, spec);
	const { modules: base, reserved } = makeBaseMatrix(version);
	placeDataBits(base, reserved, allCw, REMAINDER_BITS[version - 1]!);

	let bestMask = 0;
	let bestScore = Number.POSITIVE_INFINITY;
	let bestModules = base;
	const size = base.length;

	for (let mask = 0; mask < 8; mask++) {
		const cand = base.map((row, r) => row.map((v, c) => (!reserved[r]![c] && maskBit(mask, r, c) ? !v : v)));
		writeFormatInfo(cand, ecc, mask);
		const score = penaltyScore(cand);
		if (score < bestScore) {
			bestScore = score;
			bestMask = mask;
			bestModules = cand;
		}
	}
	void bestMask;
	return { version, size, ecc, modules: bestModules };
}

/** Converts a QR boolean matrix into a compact single-path SVG `d` string. */
export function qrSvgPath(modules: boolean[][], quiet = 4): string {
	const parts: string[] = [];
	for (let r = 0; r < modules.length; r++) {
		const row = modules[r]!;
		let c = 0;
		while (c < row.length) {
			if (!row[c]) {
				c++;
				continue;
			}
			const start = c;
			while (c < row.length && row[c]) c++;
			parts.push(`M${start + quiet},${r + quiet}h${c - start}v1h-${c - start}z`);
		}
	}
	return parts.join("");
}
