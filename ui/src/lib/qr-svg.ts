/**
 * Clean-room zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, EC Level M, Versions 1-6).
 * Supports 1..106 UTF-8 bytes (pairing codes through full HTTPS URLs).
 */
export interface QrMatrix { version: number; size: number; modules: boolean[][]; }
export interface QrSvgPath { version: number; viewBoxSize: number; path: string; }
interface VersionSpec { version: number; dataCodewords: number; blocks: number; ecPerBlock: number; }

// ISO/IEC 18004 Table 9 — Error Correction Level M (Versions 1-6, uniform block sizes)
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, dataCodewords: 16, blocks: 1, ecPerBlock: 10 },
  { version: 2, dataCodewords: 28, blocks: 1, ecPerBlock: 16 },
  { version: 3, dataCodewords: 44, blocks: 1, ecPerBlock: 26 },
  { version: 4, dataCodewords: 64, blocks: 2, ecPerBlock: 18 },
  { version: 5, dataCodewords: 86, blocks: 2, ecPerBlock: 24 },
  { version: 6, dataCodewords: 108, blocks: 4, ecPerBlock: 16 },
];
const MAX_BYTES = VERSION_SPECS[VERSION_SPECS.length - 1].dataCodewords - 2; // 106 UTF-8 bytes
const EC_M_FORMAT_BITS = 0b00;

function gfMul(a: number, b: number): number {
  let x = a, y = b, out = 0;
  while (y > 0) {
    if ((y & 1) !== 0) out ^= x;
    x = (x << 1) ^ ((x & 0x80) !== 0 ? 0x11d : 0);
    y >>>= 1;
  }
  return out;
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0, root = 1; i < degree; i++, root = gfMul(root, 2)) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, gen: Uint8Array): Uint8Array {
  const ecLen = gen.length - 1;
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
  }
  return rem;
}

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4); // Byte mode
  push(bytes.length, 8);
  for (let i = 0; i < bytes.length; i++) push(bytes[i], 8);
  const termLen = Math.min(4, spec.dataCodewords * 8 - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  const byteLen = bits.length / 8;
  for (let i = 0; i < byteLen; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    data[i] = b;
  }
  for (let i = byteLen; i < spec.dataCodewords; i++) data[i] = (i - byteLen) % 2 === 0 ? 0xec : 0x11;

  const perBlock = spec.dataCodewords / spec.blocks;
  const gen = rsGenerator(spec.ecPerBlock);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const chunk = data.subarray(b * perBlock, (b + 1) * perBlock);
    dataBlocks.push(chunk);
    ecBlocks.push(rsRemainder(chunk, gen));
  }

  const out = new Uint8Array(spec.dataCodewords + spec.blocks * spec.ecPerBlock);
  let pos = 0;
  for (let i = 0; i < perBlock; i++) for (let b = 0; b < spec.blocks; b++) out[pos++] = dataBlocks[b][i];
  for (let i = 0; i < spec.ecPerBlock; i++) for (let b = 0; b < spec.blocks; b++) out[pos++] = ecBlocks[b][i];
  return out;
}

function drawFormatBits(modules: boolean[][], size: number, mask: number): void {
  const data = (EC_M_FORMAT_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((bits >>> i) & 1) === 1;

  for (let i = 0; i <= 5; i++) modules[i][8] = bit(i);
  modules[7][8] = bit(6);
  modules[8][8] = bit(7);
  modules[8][7] = bit(8);
  for (let i = 9; i < 15; i++) modules[8][14 - i] = bit(i);
  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = bit(i);
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(modules: boolean[][]): number {
  const n = modules.length;
  let score = 0, dark = 0;
  const checkLine = (get: (i: number) => boolean) => {
    let runColor = get(0), runLen = 1, pattern = runColor ? 1 : 0;
    for (let i = 1; i < n; i++) {
      const cur = get(i);
      if (cur === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = cur;
        runLen = 1;
      }
      pattern = ((pattern << 1) | (cur ? 1 : 0)) & 0x7ff;
      if (i >= 10 && (pattern === 0x5d0 || pattern === 0x05d)) score += 40;
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  };

  for (let r = 0; r < n; r++) {
    checkLine((c) => modules[r][c]);
    checkLine((c) => modules[c][r]);
    for (let c = 0; c < n; c++) {
      if (modules[r][c]) dark++;
      if (r + 1 < n && c + 1 < n) {
        const v = modules[r][c];
        if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += 3;
      }
    }
  }
  const total = n * n;
  return score + Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
}

export function encodeQrMatrix(text: string): QrMatrix {
  if (!text) throw new Error("QR input text must not be empty");
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((s) => bytes.length <= s.dataCodewords - 2);
  if (!spec) throw new Error(`QR input exceeds maximum capacity of ${MAX_BYTES} UTF-8 bytes (got ${bytes.length})`);

  const size = 17 + 4 * spec.version;
  const base: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const setFunc = (r: number, c: number, dark: boolean) => { base[r][c] = dark; isFunc[r][c] = true; };

  for (const [tr, tc] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr, c = tc + dc;
        if (r >= 0 && r < size && c >= 0 && c < size) {
          const d = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          setFunc(r, c, d !== 2 && d !== 4);
        }
      }
    }
  }
  if (spec.version >= 2) {
    const center = size - 7;
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) setFunc(center + dr, center + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
  for (let i = 8; i < size - 8; i++) { setFunc(6, i, i % 2 === 0); setFunc(i, 6, i % 2 === 0); }
  setFunc(4 * spec.version + 9, 8, true);
  for (let i = 0; i <= 8; i++) { isFunc[8][i] = true; isFunc[i][8] = true; }
  for (let i = 0; i < 8; i++) isFunc[8][size - 1 - i] = true;
  for (let i = 0; i < 7; i++) isFunc[size - 1 - i][8] = true;

  const codewords = buildCodewords(bytes, spec);
  const totalBits = codewords.length * 8;
  for (let right = size - 1, bitIdx = 0, upward = true; right >= 1; right -= 2, upward = !upward) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        base[r][c] = bitIdx < totalBits && ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
        bitIdx++;
      }
    }
  }

  let bestPenalty = Number.POSITIVE_INFINITY, bestModules = base;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) => row.map((v, c) => (isFunc[r][c] ? v : v !== maskBit(mask, r, c))));
    drawFormatBits(candidate, size, mask);
    const score = penaltyScore(candidate);
    if (score < bestPenalty) { bestPenalty = score; bestModules = candidate; }
  }
  return { version: spec.version, size, modules: bestModules };
}

export function renderQrSvgPath(text: string, quietZone = 4): QrSvgPath {
  const qz = Math.max(0, Math.floor(quietZone));
  const { version, size, modules } = encodeQrMatrix(text);
  const parts: string[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; ) {
      if (!modules[r][c]) { c++; continue; }
      const start = c;
      while (c < size && modules[r][c]) c++;
      parts.push(`M${start + qz} ${r + qz}h${c - start}v1h-${c - start}z`);
    }
  }
  return { version, viewBoxSize: size + qz * 2, path: parts.join("") };
}
