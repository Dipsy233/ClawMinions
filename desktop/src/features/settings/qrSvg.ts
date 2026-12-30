/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder & SVG path renderer.
 * Supports Byte mode (UTF-8), Error Correction Level L / M, Versions 1..10 (auto-selected),
 * Reed-Solomon GF(256), Finder/Alignment/Timing/Format/Version patterns, and full 8-mask penalty evaluation.
 */

export type QrEccLevel = 'L' | 'M';

interface VersionSpec {
  version: number;
  totalCodewords: number;
  ecCodewordsPerBlock: number;
  group1Blocks: number;
  group1DataCodewords: number;
  group2Blocks: number;
  group2DataCodewords: number;
  alignmentCenters: number[];
}

// ISO/IEC 18004 Table 9 & Annex E alignment pattern centers for Versions 1..10 (Levels L & M).
const VERSION_SPECS: Record<QrEccLevel, VersionSpec[]> = {
  L: [
    { version: 1, totalCodewords: 26, ecCodewordsPerBlock: 7, group1Blocks: 1, group1DataCodewords: 19, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [] },
    { version: 2, totalCodewords: 44, ecCodewordsPerBlock: 10, group1Blocks: 1, group1DataCodewords: 34, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 18] },
    { version: 3, totalCodewords: 70, ecCodewordsPerBlock: 15, group1Blocks: 1, group1DataCodewords: 55, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22] },
    { version: 4, totalCodewords: 100, ecCodewordsPerBlock: 20, group1Blocks: 1, group1DataCodewords: 80, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26] },
    { version: 5, totalCodewords: 134, ecCodewordsPerBlock: 26, group1Blocks: 1, group1DataCodewords: 108, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 30] },
    { version: 6, totalCodewords: 172, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 34] },
    { version: 7, totalCodewords: 196, ecCodewordsPerBlock: 20, group1Blocks: 2, group1DataCodewords: 78, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22, 38] },
    { version: 8, totalCodewords: 242, ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 97, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 24, 42] },
    { version: 9, totalCodewords: 292, ecCodewordsPerBlock: 30, group1Blocks: 2, group1DataCodewords: 116, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26, 46] },
    { version: 10, totalCodewords: 346, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 2, group2DataCodewords: 69, alignmentCenters: [6, 28, 50] },
  ],
  M: [
    { version: 1, totalCodewords: 26, ecCodewordsPerBlock: 10, group1Blocks: 1, group1DataCodewords: 16, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [] },
    { version: 2, totalCodewords: 44, ecCodewordsPerBlock: 16, group1Blocks: 1, group1DataCodewords: 28, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 18] },
    { version: 3, totalCodewords: 70, ecCodewordsPerBlock: 26, group1Blocks: 1, group1DataCodewords: 44, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22] },
    { version: 4, totalCodewords: 100, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 32, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26] },
    { version: 5, totalCodewords: 134, ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 43, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 30] },
    { version: 6, totalCodewords: 172, ecCodewordsPerBlock: 16, group1Blocks: 4, group1DataCodewords: 27, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 34] },
    { version: 7, totalCodewords: 196, ecCodewordsPerBlock: 18, group1Blocks: 4, group1DataCodewords: 31, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22, 38] },
    { version: 8, totalCodewords: 242, ecCodewordsPerBlock: 22, group1Blocks: 2, group1DataCodewords: 38, group2Blocks: 2, group2DataCodewords: 39, alignmentCenters: [6, 24, 42] },
    { version: 9, totalCodewords: 292, ecCodewordsPerBlock: 22, group1Blocks: 3, group1DataCodewords: 36, group2Blocks: 2, group2DataCodewords: 37, alignmentCenters: [6, 26, 46] },
    { version: 10, totalCodewords: 346, ecCodewordsPerBlock: 26, group1Blocks: 4, group1DataCodewords: 43, group2Blocks: 1, group2DataCodewords: 44, alignmentCenters: [6, 28, 50] },
  ],
};

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function buildGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function computeReedSolomon(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = buildGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] = (rem[j] ?? 0) ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function dataCapacityBytes(spec: VersionSpec): number {
  const totalDataCodewords =
    spec.group1Blocks * spec.group1DataCodewords + spec.group2Blocks * spec.group2DataCodewords;
  const countBits = spec.version <= 9 ? 8 : 16;
  // 4-bit mode indicator (0100) + countBits
  return Math.floor((totalDataCodewords * 8 - 4 - countBits) / 8);
}

function chooseVersion(byteLength: number, preferredEcc: QrEccLevel): { spec: VersionSpec; ecc: QrEccLevel } {
  for (const spec of VERSION_SPECS[preferredEcc]) {
    if (byteLength <= dataCapacityBytes(spec)) return { spec, ecc: preferredEcc };
  }
  if (preferredEcc === 'M') {
    for (const spec of VERSION_SPECS.L) {
      if (byteLength <= dataCapacityBytes(spec)) return { spec, ecc: 'L' };
    }
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max supported is ${dataCapacityBytes(VERSION_SPECS.L.at(-1)!)} bytes)`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalDataCodewords =
    spec.group1Blocks * spec.group1DataCodewords + spec.group2Blocks * spec.group2DataCodewords;
  const capacityBits = totalDataCodewords * 8;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte mode indicator = 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i]!, 8);

  // Terminator (up to 4 zero bits)
  const terminator = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminator);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  // Pad alternating 0xEC, 0x11 codewords
  const out = new Uint8Array(totalDataCodewords);
  const filledBytes = bits.length / 8;
  for (let i = 0; i < filledBytes; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j]!;
    out[i] = b;
  }
  for (let i = filledBytes; i < totalDataCodewords; i++) {
    out[i] = (i - filledBytes) % 2 === 0 ? 0xec : 0x11;
  }
  return out;
}

function interleaveCodewords(dataCodewords: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.group1Blocks; i++) {
    const block = dataCodewords.subarray(offset, offset + spec.group1DataCodewords);
    offset += spec.group1DataCodewords;
    dataBlocks.push(block);
    ecBlocks.push(computeReedSolomon(block, spec.ecCodewordsPerBlock));
  }
  for (let i = 0; i < spec.group2Blocks; i++) {
    const block = dataCodewords.subarray(offset, offset + spec.group2DataCodewords);
    offset += spec.group2DataCodewords;
    dataBlocks.push(block);
    ecBlocks.push(computeReedSolomon(block, spec.ecCodewordsPerBlock));
  }

  const result = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  const maxDataLen = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
  for (let col = 0; col < maxDataLen; col++) {
    for (const b of dataBlocks) {
      if (col < b.length) result[pos++] = b[col]!;
    }
  }
  for (let col = 0; col < spec.ecCodewordsPerBlock; col++) {
    for (const b of ecBlocks) {
      result[pos++] = b[col]!;
    }
  }
  return result;
}

function computeFormatBits(ecc: QrEccLevel, mask: number): number {
  // Format indicator: L = 01 (1), M = 00 (0)
  const eccBits = ecc === 'L' ? 0b01 : 0b00;
  const data = (eccBits << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function createBaseMatrix(spec: VersionSpec): { modules: boolean[][]; isFunction: boolean[][] } {
  const size = spec.version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  // Finder patterns (7x7) + 1-module white separator
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dist !== 2);
        setFunc(top + dr, left + dc, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    if (!isFunction[6]![i]) setFunc(6, i, dark);
    if (!isFunction[i]![6]) setFunc(i, 6, dark);
  }

  // Alignment patterns (5x5), skipping overlaps with finder patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      const cr = centers[i]!;
      const cc = centers[j]!;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Dark module
  setFunc(4 * spec.version + 9, 8, true);

  // Reserve format info slots
  for (let i = 0; i <= 8; i++) {
    if (!isFunction[8]![i]) setFunc(8, i, false);
    if (!isFunction[i]![8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunc(size - 1 - i, 8, false);
  }

  // Version info (for Version >= 7)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  return { modules, isFunction };
}

function drawFormatBits(modules: boolean[][], ecc: QrEccLevel, mask: number): void {
  const size = modules.length;
  const bits = computeFormatBits(ecc, mask);

  // ISO/IEC 18004 Table C.1 / Figure 25: bit 14 is MSB, bit 0 is LSB.
  // Top-left copy: bit 14 -> (8,0)..(8,5), (8,7), (8,8), (7,8), (5,8)..(0,8) <- bit 0
  for (let i = 0; i <= 5; i++) modules[8]![i] = ((bits >>> (14 - i)) & 1) === 1;
  modules[8]![7] = ((bits >>> 8) & 1) === 1;
  modules[8]![8] = ((bits >>> 7) & 1) === 1;
  modules[7]![8] = ((bits >>> 6) & 1) === 1;
  for (let i = 0; i <= 5; i++) modules[5 - i]![8] = ((bits >>> (5 - i)) & 1) === 1;

  // Second copy: bit 14..8 upward along bottom-left col 8; bit 7..0 rightwards along top-right row 8
  for (let i = 0; i < 7; i++) modules[size - 1 - i]![8] = ((bits >>> (14 - i)) & 1) === 1;
  for (let i = 0; i < 8; i++) modules[8]![size - 8 + i] = ((bits >>> (7 - i)) & 1) === 1;
}

function placeCodewords(modules: boolean[][], isFunction: boolean[][], codewords: Uint8Array): void {
  const size = modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunction[r]![c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        modules[r]![c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function cloneMatrix(m: boolean[][]): boolean[][] {
  return m.map((row) => row.slice());
}

function computePenalty(m: boolean[][]): number {
  const size = m.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in row/col
  for (let r = 0; r < size; r++) {
    let runColor = m[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (m[r]![c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = m[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = m[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (m[r]![c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = m[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of identical color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = m[r]![c]!;
      if (v === m[r]![c + 1] && v === m[r + 1]![c] && v === m[r + 1]![c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns preceded/followed by 4 light modules
  const matchFinderPattern = (get: (idx: number) => boolean) => {
    for (let i = 0; i <= size - 11; i++) {
      const p1 =
        get(i) && !get(i + 1) && get(i + 2) && get(i + 3) && get(i + 4) && !get(i + 5) && get(i + 6) &&
        !get(i + 7) && !get(i + 8) && !get(i + 9) && !get(i + 10);
      const p2 =
        !get(i) && !get(i + 1) && !get(i + 2) && !get(i + 3) &&
        get(i + 4) && !get(i + 5) && get(i + 6) && get(i + 7) && get(i + 8) && !get(i + 9) && get(i + 10);
      if (p1 || p2) penalty += 40;
    }
  };
  for (let r = 0; r < size; r++) matchFinderPattern((c) => m[r]![c]!);
  for (let c = 0; c < size; c++) matchFinderPattern((r) => m[r]![c]!);

  // Rule 4: Dark/light balance
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (m[r]![c]) darkCount++;
    }
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  if (k > 0) penalty += k * 10;

  return penalty;
}

/**
 * Encode a UTF-8 string into an ISO/IEC 18004 QR boolean matrix (`true` = dark module).
 */
export function encodeQrMatrix(text: string, preferredEcc: QrEccLevel = 'M'): boolean[][] {
  const utf8 = new TextEncoder().encode(text);
  const { spec, ecc } = chooseVersion(utf8.length, preferredEcc);
  const dataCodewords = encodeDataCodewords(utf8, spec);
  const allCodewords = interleaveCodewords(dataCodewords, spec);
  const { modules: baseModules, isFunction } = createBaseMatrix(spec);
  placeCodewords(baseModules, isFunction, allCodewords);

  let bestMatrix: boolean[][] | null = null;
  let bestPenalty = Infinity;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = cloneMatrix(baseModules);
    const size = candidate.length;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunction[r]![c] && maskPredicate(mask, r, c)) {
          candidate[r]![c] = !candidate[r]![c];
        }
      }
    }
    drawFormatBits(candidate, ecc, mask);
    const score = computePenalty(candidate);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestMatrix = candidate;
    }
  }

  return bestMatrix!;
}

/**
 * Render a QR code into a compact horizontal-run-coalesced SVG `<path d="...">` with quiet zone.
 * Example usage:
 * ```tsx
 * const qr = renderQrSvgPath(url);
 * <svg viewBox={`0 0 ${qr.size} ${qr.size}`} shapeRendering="crispEdges">
 *   <rect width={qr.size} height={qr.size} fill="#fff" />
 *   <path d={qr.pathD} fill="#000" />
 * </svg>
 * ```
 */
export function renderQrSvgPath(
  text: string,
  options?: { ecc?: QrEccLevel; margin?: number },
): { size: number; moduleCount: number; margin: number; pathD: string } {
  const margin = Math.max(0, options?.margin ?? 2);
  const matrix = encodeQrMatrix(text, options?.ecc ?? 'M');
  const moduleCount = matrix.length;
  const size = moduleCount + margin * 2;
  const parts: string[] = [];

  for (let r = 0; r < moduleCount; r++) {
    const row = matrix[r]!;
    let c = 0;
    while (c < moduleCount) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < moduleCount && row[c]) c++;
      const width = c - start;
      parts.push(`M${start + margin} ${r + margin}h${width}v1h-${width}z`);
    }
  }

  return {
    size,
    moduleCount,
    margin,
    pathD: parts.join(''),
  };
}
