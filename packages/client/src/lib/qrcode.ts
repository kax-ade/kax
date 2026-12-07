/**
 * Minimal, zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, EC level M, versions 1–10).
 *
 * Used by phone-approved sign-in (#140) to render a crisp inline SVG QR code of the relay's
 * `/device?user_code=...` verification URL without adding a runtime dependency or canvas step.
 * Versions 1–10 at EC level M hold up to 213 UTF-8 bytes, comfortably covering any relay origin
 * plus `/device?user_code=XXXXXXXX`.
 */

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  /** `modules[row][col] === true` means a dark module. */
  readonly modules: readonly (readonly boolean[])[];
}

interface VersionSpec {
  readonly version: number;
  /** Total data codewords at EC level M. */
  readonly dataCodewords: number;
  /** EC codewords per block at EC level M. */
  readonly ecPerBlock: number;
  /** Block layout at EC level M: `[group1Count, group1Data, group2Count, group2Data]`. */
  readonly blocks: readonly [number, number, number, number];
  /** Alignment pattern center coordinates (empty for version 1). */
  readonly alignment: readonly number[];
}

// ISO/IEC 18004 Table 9 (EC level M) and Annex E (alignment pattern locations) for versions 1–10.
const VERSIONS: readonly VersionSpec[] = [
  { version: 1, dataCodewords: 16, ecPerBlock: 10, blocks: [1, 16, 0, 0], alignment: [] },
  { version: 2, dataCodewords: 28, ecPerBlock: 16, blocks: [1, 28, 0, 0], alignment: [6, 18] },
  { version: 3, dataCodewords: 44, ecPerBlock: 26, blocks: [1, 44, 0, 0], alignment: [6, 22] },
  { version: 4, dataCodewords: 64, ecPerBlock: 18, blocks: [2, 32, 0, 0], alignment: [6, 26] },
  { version: 5, dataCodewords: 86, ecPerBlock: 24, blocks: [2, 43, 0, 0], alignment: [6, 30] },
  { version: 6, dataCodewords: 108, ecPerBlock: 16, blocks: [4, 27, 0, 0], alignment: [6, 34] },
  { version: 7, dataCodewords: 124, ecPerBlock: 18, blocks: [4, 31, 0, 0], alignment: [6, 22, 38] },
  { version: 8, dataCodewords: 154, ecPerBlock: 22, blocks: [2, 38, 2, 39], alignment: [6, 24, 42] },
  { version: 9, dataCodewords: 182, ecPerBlock: 22, blocks: [3, 36, 2, 37], alignment: [6, 26, 46] },
  { version: 10, dataCodewords: 216, ecPerBlock: 26, blocks: [4, 43, 1, 44], alignment: [6, 28, 50] },
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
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
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1]!;
    }
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) {
      rem[j]! ^= gfMul(gen[j + 1]!, factor);
    }
  }
  return rem;
}

function chooseVersion(byteLength: number): VersionSpec {
  for (const spec of VERSIONS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const headerBits = 4 + countBits;
    const capacityBytes = Math.floor((spec.dataCodewords * 8 - headerBits) / 8);
    if (byteLength <= capacityBytes) return spec;
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max 213)`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };

  // Mode indicator: 0100 (Byte mode).
  pushBits(0b0100, 4);
  // Character count indicator: 8 bits for versions 1–9, 16 bits for version 10.
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const totalBits = spec.dataCodewords * 8;
  // Terminator (up to 4 zero bits).
  const terminator = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  // Pad to byte boundary.
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(spec.dataCodewords);
  const dataLen = bits.length / 8;
  for (let i = 0; i < dataLen; i++) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i * 8 + j]!;
    codewords[i] = byte;
  }
  // Pad codewords alternating 0xEC, 0x11.
  let pad = 0;
  for (let i = dataLen; i < spec.dataCodewords; i++) {
    codewords[i] = pad % 2 === 0 ? 0xec : 0x11;
    pad++;
  }
  return codewords;
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const [g1Count, g1Size, g2Count, g2Size] = spec.blocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < g1Count; i++) {
    const block = data.slice(offset, offset + g1Size);
    offset += g1Size;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
  }
  for (let i = 0; i < g2Count; i++) {
    const block = data.slice(offset, offset + g2Size);
    offset += g2Size;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
  }

  const maxData = Math.max(g1Size, g2Size);
  const totalBytes = data.length + (g1Count + g2Count) * spec.ecPerBlock;
  const out = new Uint8Array(totalBytes);
  let idx = 0;
  for (let col = 0; col < maxData; col++) {
    for (const block of dataBlocks) {
      if (col < block.length) out[idx++] = block[col]!;
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const block of ecBlocks) {
      out[idx++] = block[col]!;
    }
  }
  return out;
}

function bchFormatBits(mask: number): number {
  // EC level M indicator is 00; 5-bit data is (0b00 << 3) | mask.
  const data = mask & 0x7;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if (rem & (1 << i)) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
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

function placeFunctionPatterns(spec: VersionSpec): { modules: boolean[][]; reserved: boolean[][] } {
  const size = spec.version * 4 + 17;
  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const reserved = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const set = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r]![c] = dark;
    reserved[r]![c] = true;
  };

  // Finder patterns + 1-module white separators.
  const placeFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dark =
          dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        set(top + dr, left + dc, dark);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }

  // Alignment patterns (skip only the three corners that overlap finder patterns; alignment
  // patterns at row/col 6 on versions >= 7 legitimately overlap the timing patterns).
  for (const r of spec.alignment) {
    for (const c of spec.alignment) {
      const overlapsFinder =
        (r < 9 && c < 9) || (r < 9 && c >= size - 8) || (r >= size - 8 && c < 9);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          set(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Reserve format info areas (filled after masking) + fixed dark module.
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      reserved[8]![i] = true;
      reserved[i]![8] = true;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8]![size - 1 - i] = true;
  }
  for (let i = 0; i < 7; i++) {
    reserved[size - 1 - i]![8] = true;
  }
  set(size - 8, 8, true);

  // Version info blocks (versions >= 7).
  if (spec.version >= 7) {
    const vBits = bchVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }

  return { modules, reserved };
}

function writeFormatInfo(modules: boolean[][], mask: number): void {
  const size = modules.length;
  const bits = bchFormatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;

  // Around top-left finder.
  const topLeftRows = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < 8; i++) {
    modules[topLeftRows[i]!]![8] = bit(i);
  }
  const topLeftCols = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < 7; i++) {
    modules[8]![topLeftCols[i]!] = bit(8 + i);
  }

  // Split across bottom-left and top-right finders.
  for (let i = 0; i < 7; i++) {
    modules[size - 1 - i]![8] = bit(14 - i);
  }
  for (let i = 0; i < 8; i++) {
    modules[8]![size - 8 + i] = bit(7 - i);
  }
}

function penaltyScore(modules: boolean[][]): number {
  const size = modules.length;
  let score = 0;

  // Rule 1: 5+ consecutive same-color modules in any row or column.
  for (let r = 0; r < size; r++) {
    let runRow = 1;
    let runCol = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r]![c] === modules[r]![c - 1]) runRow++;
      else {
        if (runRow >= 5) score += 3 + (runRow - 5);
        runRow = 1;
      }
      if (modules[c]![r] === modules[c - 1]![r]) runCol++;
      else {
        if (runCol >= 5) score += 3 + (runCol - 5);
        runCol = 1;
      }
    }
    if (runRow >= 5) score += 3 + (runRow - 5);
    if (runCol >= 5) score += 3 + (runCol - 5);
  }

  // Rule 2: 2x2 blocks of same color.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r]![c];
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side.
  const checkPattern = (line: boolean[]): number => {
    let hits = 0;
    for (let i = 0; i <= line.length - 11; i++) {
      const p1 =
        line[i] && !line[i + 1] && line[i + 2] && line[i + 3] && line[i + 4] && !line[i + 5] && line[i + 6] &&
        !line[i + 7] && !line[i + 8] && !line[i + 9] && !line[i + 10];
      const p2 =
        !line[i] && !line[i + 1] && !line[i + 2] && !line[i + 3] &&
        line[i + 4] && !line[i + 5] && line[i + 6] && line[i + 7] && line[i + 8] && !line[i + 9] && line[i + 10];
      if (p1 || p2) hits += 40;
    }
    return hits;
  };
  for (let i = 0; i < size; i++) {
    score += checkPattern(modules[i]!);
    const col = Array.from({ length: size }, (_, r) => modules[r]![i]!);
    score += checkPattern(col);
  }

  // Rule 4: dark-module balance around 50%.
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r]![c]) dark++;
    }
  }
  const percent = (dark * 100) / (size * size);
  const k = Math.floor(Math.abs(percent - 50) / 5);
  score += k * 10;

  return score;
}

/** Encode a UTF-8 string into a QR matrix (EC level M). */
export function encodeQr(text: string): QrMatrix {
  if (text.length === 0) throw new Error("QR payload cannot be empty");
  const bytes = new TextEncoder().encode(text);
  const spec = chooseVersion(bytes.length);
  const codewords = interleaveCodewords(encodeDataCodewords(bytes, spec), spec);
  const { modules: base, reserved } = placeFunctionPatterns(spec);
  const size = base.length;

  // Place data bits in two-column upward/downward zig-zag, skipping vertical timing column 6.
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (reserved[r]![c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1;
        }
        base[r]![c] = dark;
        bitIndex++;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 masks and pick the lowest penalty.
  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = base;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (reserved[r]![c] ? val : maskPredicate(mask, r, c) ? !val : val)),
    );
    writeFormatInfo(candidate, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  void bestMask;

  return { version: spec.version, size, modules: bestModules };
}

/** Build a single SVG path covering every dark module, offset by the quiet zone (default 4). */
export function qrSvgPath(matrix: QrMatrix, quietZone = 4): { viewBoxSize: number; path: string } {
  const parts: string[] = [];
  for (let r = 0; r < matrix.size; r++) {
    const row = matrix.modules[r]!;
    for (let c = 0; c < matrix.size; c++) {
      if (row[c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return {
    viewBoxSize: matrix.size + quietZone * 2,
    path: parts.join(""),
  };
}
