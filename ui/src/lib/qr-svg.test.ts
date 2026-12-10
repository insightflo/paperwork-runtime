import { describe, expect, it } from "vitest";
import { encodeQrMatrix, renderQrSvgPath } from "./qr-svg";

const VERSION_BLOCKS: Record<number, { dataCodewords: number; blocks: number }> = {
  1: { dataCodewords: 16, blocks: 1 },
  2: { dataCodewords: 28, blocks: 1 },
  3: { dataCodewords: 44, blocks: 1 },
  4: { dataCodewords: 64, blocks: 2 },
  5: { dataCodewords: 86, blocks: 2 },
  6: { dataCodewords: 108, blocks: 4 },
};

function readFormatCopies(modules: boolean[][]) {
  const n = modules.length;
  let copy1 = 0, copy2 = 0;
  const setBit = (acc: number, i: number, v: boolean) => (v ? acc | (1 << i) : acc);
  for (let i = 0; i <= 5; i++) copy1 = setBit(copy1, i, modules[i][8]);
  copy1 = setBit(copy1, 6, modules[7][8]);
  copy1 = setBit(copy1, 7, modules[8][8]);
  copy1 = setBit(copy1, 8, modules[8][7]);
  for (let i = 9; i < 15; i++) copy1 = setBit(copy1, i, modules[8][14 - i]);
  for (let i = 0; i < 8; i++) copy2 = setBit(copy2, i, modules[8][n - 1 - i]);
  for (let i = 8; i < 15; i++) copy2 = setBit(copy2, i, modules[n - 15 + i][8]);
  return { copy1, copy2 };
}

function bchSyndrome(format15: number): number {
  let rem = format15;
  for (let shift = 4; shift >= 0; shift--) {
    if ((rem & (1 << (shift + 10))) !== 0) rem ^= 0x537 << shift;
  }
  return rem;
}

function maskBit(mask: number, r: number, c: number): boolean {
  const fns = [
    (r + c) % 2 === 0, r % 2 === 0, c % 3 === 0, (r + c) % 3 === 0,
    (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    ((r * c) % 2) + ((r * c) % 3) === 0,
    (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];
  return fns[mask];
}

function decodePayloadUtf8(version: number, modules: boolean[][]): string {
  const n = modules.length;
  const mask = ((readFormatCopies(modules).copy1 ^ 0x5412) >>> 10) & 0x7;
  const isFunc = (r: number, c: number) =>
    (r < 9 && c < 9) || (r < 9 && c >= n - 8) || (r >= n - 8 && c < 9) || r === 6 || c === 6 ||
    (version >= 2 && Math.abs(r - (n - 7)) <= 2 && Math.abs(c - (n - 7)) <= 2);

  const bits: number[] = [];
  for (let right = n - 1, upward = true; right >= 1; right -= 2, upward = !upward) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      const r = upward ? n - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc(r, c)) bits.push(modules[r][c] !== maskBit(mask, r, c) ? 1 : 0);
      }
    }
  }

  const { dataCodewords, blocks } = VERSION_BLOCKS[version];
  const interleaved = new Uint8Array(dataCodewords);
  for (let i = 0; i < dataCodewords; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    interleaved[i] = b;
  }
  const perBlock = dataCodewords / blocks;
  const data = new Uint8Array(dataCodewords);
  for (let i = 0, pos = 0; i < perBlock; i++) {
    for (let b = 0; b < blocks; b++) data[b * perBlock + i] = interleaved[pos++];
  }
  expect(data[0] >>> 4).toBe(0b0100);
  const len = ((data[0] & 0x0f) << 4) | (data[1] >>> 4);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = ((data[i + 1] & 0x0f) << 4) | (data[i + 2] >>> 4);
  return new TextDecoder().decode(out);
}

describe("qr-svg", () => {
  it.each([
    ["pairing code (v1)", "ABCD23", 1, 21],
    ["https url (v5)", "https://app.paperwork.invalid/companies/demo/bots?tab=endpoints", 5, 37],
    ["max capacity (v6)", "https://app.paperwork.invalid/" + "a".repeat(76), 6, 41],
  ])("encodes %s with valid ISO-18004 structure, BCH format info, and round-trip payload", (_label, text, expectedVersion, expectedSize) => {
    const qr = encodeQrMatrix(text);
    expect(qr.version).toBe(expectedVersion);
    expect(qr.size).toBe(expectedSize);
    expect(qr.modules).toHaveLength(expectedSize);

    for (const [tr, tc] of [[0, 0], [0, qr.size - 7], [qr.size - 7, 0]] as const) {
      for (let dr = 0; dr < 7; dr++) {
        for (let dc = 0; dc < 7; dc++) {
          expect(qr.modules[tr + dr][tc + dc]).toBe(Math.max(Math.abs(dr - 3), Math.abs(dc - 3)) !== 2);
        }
      }
    }
    for (let i = 8; i < qr.size - 8; i++) {
      expect(qr.modules[6][i]).toBe(i % 2 === 0);
      expect(qr.modules[i][6]).toBe(i % 2 === 0);
    }
    expect(qr.modules[4 * qr.version + 9][8]).toBe(true);
    if (qr.version >= 2) {
      const c = qr.size - 7;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) expect(qr.modules[c + dr][c + dc]).toBe(Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    }

    const { copy1, copy2 } = readFormatCopies(qr.modules);
    expect(copy1).toBe(copy2);
    const rawFormat = copy1 ^ 0x5412;
    expect(bchSyndrome(rawFormat)).toBe(0);
    expect(rawFormat >>> 13).toBe(0b00);
    expect(decodePayloadUtf8(qr.version, qr.modules)).toBe(text);
  });

  it("renders deterministic SVG path with requested quiet zone and rejects invalid inputs", () => {
    const first = renderQrSvgPath("ABCD23", 4);
    expect(first).toEqual(renderQrSvgPath("ABCD23", 4));
    expect(first.version).toBe(1);
    expect(first.viewBoxSize).toBe(29);
    expect(first.path.startsWith("M4 4h7v1h-7z")).toBe(true);
    expect(() => encodeQrMatrix("")).toThrow(/empty/i);
    expect(() => encodeQrMatrix("x".repeat(107))).toThrow(/106/);
  });
});
