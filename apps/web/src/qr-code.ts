/**
 * A QR code for a short address, made in the browser and nowhere else: byte mode, error correction level M, versions
 * 1 to 10 (ISO/IEC 18004). What is encoded here may be a secret, so nothing in this file sends, stores or logs it.
 */

export type QrCode = {
  /** 1 to 10. */
  version: number;
  /** Modules along one side, without the quiet zone. */
  size: number;
  /** The mask pattern applied, 0 to 7. */
  mask: number;
  /** modules[row][column]; true is dark. */
  modules: boolean[][];
};

/** The quiet zone the standard asks for around a code, in modules. */
export const QR_QUIET_ZONE = 4;

type Version = {
  /** Error correction codewords in each block. */
  correction: number;
  /** Data codewords in each block, the shorter blocks first. */
  blocks: number[];
  /** Row and column centres of the alignment patterns. */
  alignment: number[];
};

/** Level M, versions 1 to 10, from the standard's tables of blocks and alignment pattern centres. */
const versions: Version[] = [
  { correction: 10, blocks: [16], alignment: [] },
  { correction: 16, blocks: [28], alignment: [6, 18] },
  { correction: 26, blocks: [44], alignment: [6, 22] },
  { correction: 18, blocks: [32, 32], alignment: [6, 26] },
  { correction: 24, blocks: [43, 43], alignment: [6, 30] },
  { correction: 16, blocks: [27, 27, 27, 27], alignment: [6, 34] },
  { correction: 18, blocks: [31, 31, 31, 31], alignment: [6, 22, 38] },
  { correction: 22, blocks: [38, 38, 39, 39], alignment: [6, 24, 42] },
  { correction: 22, blocks: [36, 36, 36, 37, 37], alignment: [6, 26, 46] },
  { correction: 26, blocks: [43, 43, 43, 43, 44], alignment: [6, 28, 50] },
];

const LEVEL_M_FORMAT_BITS = 0b00;

function dataCodewords(version: number): number {
  return versions[version - 1]!.blocks.reduce((sum, block) => sum + block, 0);
}

/** Bits of the character count in byte mode. */
function countBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

/** The longest text, in UTF-8 bytes, a code of this version holds. */
export function qrByteCapacity(version: number): number {
  return Math.floor((dataCodewords(version) * 8 - 4 - countBits(version)) / 8);
}

/** The longest text, in UTF-8 bytes, this encoder takes. */
export const QR_LONGEST_TEXT = qrByteCapacity(versions.length);

/** Thrown for a text no code of versions 1 to 10 holds; its message is a sentence for the person. */
export class QrTextTooLong extends Error {
  constructor(bytes: number) {
    super(
      `This address is ${bytes} characters long, and a code drawn here holds at most ${QR_LONGEST_TEXT}. Use the address in letters instead.`,
    );
    this.name = 'QrTextTooLong';
  }
}

// --- Reed-Solomon over GF(256), reduced by x^8 + x^4 + x^3 + x^2 + 1 ---

const exponent = new Uint8Array(510);
const logarithm = new Uint8Array(256);
for (let power = 0, value = 1; power < 255; power += 1) {
  exponent[power] = value;
  exponent[power + 255] = value;
  logarithm[value] = power;
  value <<= 1;
  if (value & 0x100) value ^= 0x11d;
}

function multiply(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : exponent[logarithm[a]! + logarithm[b]!]!;
}

/** The generator polynomial's coefficients below its leading 1, highest power first. */
function generator(degree: number): number[] {
  let coefficients = [1];
  for (let root = 0; root < degree; root += 1) {
    const next = new Array<number>(coefficients.length + 1).fill(0);
    coefficients.forEach((coefficient, index) => {
      next[index]! ^= coefficient;
      next[index + 1]! ^= multiply(coefficient, exponent[root]!);
    });
    coefficients = next;
  }
  return coefficients.slice(1);
}

/** The error correction codewords of one block: the remainder of its data divided by the generator. */
function correctionCodewords(data: number[], degree: number): number[] {
  const divisor = generator(degree);
  const remainder = new Array<number>(degree).fill(0);
  for (const codeword of data) {
    const factor = codeword ^ remainder.shift()!;
    remainder.push(0);
    divisor.forEach((coefficient, index) => {
      remainder[index]! ^= multiply(coefficient, factor);
    });
  }
  return remainder;
}

// --- The codewords ---

/** Mode, count, the bytes, a terminator and padding, as the data codewords of the version. */
function dataFor(bytes: Uint8Array, version: number): number[] {
  const capacity = dataCodewords(version) * 8;
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let bit = length - 1; bit >= 0; bit -= 1) bits.push((value >>> bit) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, countBits(version));
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacity - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  const codewords: number[] = [];
  for (let start = 0; start < bits.length; start += 8) {
    codewords.push(bits.slice(start, start + 8).reduce((value, bit) => (value << 1) | bit, 0));
  }
  for (let pad = 0xec; codewords.length < capacity / 8; pad ^= 0xec ^ 0x11) codewords.push(pad);
  return codewords;
}

/** The data split into blocks, each given its error correction, then interleaved a codeword at a time. */
function interleaved(data: number[], version: number): number[] {
  const { blocks, correction } = versions[version - 1]!;
  let start = 0;
  const dataBlocks = blocks.map((length) => data.slice(start, (start += length)));
  const correctionBlocks = dataBlocks.map((block) => correctionCodewords(block, correction));
  const out: number[] = [];
  const longest = Math.max(...blocks);
  for (let index = 0; index < longest; index += 1) {
    for (const block of dataBlocks) if (index < block.length) out.push(block[index]!);
  }
  for (let index = 0; index < correction; index += 1) {
    for (const block of correctionBlocks) out.push(block[index]!);
  }
  return out;
}

// --- The symbol ---

type Grid = { size: number; dark: boolean[][]; reserved: boolean[][] };

function emptyGrid(size: number): Grid {
  const rows = () => Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  return { size, dark: rows(), reserved: rows() };
}

function setFunction(grid: Grid, row: number, column: number, dark: boolean) {
  if (row < 0 || column < 0 || row >= grid.size || column >= grid.size) return;
  grid.dark[row]![column] = dark;
  grid.reserved[row]![column] = true;
}

/** A finder pattern with its light separator, centred on the given module. */
function drawFinder(grid: Grid, centreRow: number, centreColumn: number) {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const ring = Math.max(Math.abs(dx), Math.abs(dy));
      setFunction(grid, centreRow + dy, centreColumn + dx, ring !== 2 && ring !== 4);
    }
  }
}

function drawAlignment(grid: Grid, centreRow: number, centreColumn: number) {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      setFunction(grid, centreRow + dy, centreColumn + dx, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
}

/** The remainder of value·x^degree divided by the generator, appended to the value: a BCH code word. */
function bch(value: number, degree: number, generatorBits: number): number {
  let remainder = value;
  for (let step = 0; step < degree; step += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> (degree - 1)) * generatorBits);
  }
  return (value << degree) | remainder;
}

/** The fifteen format bits for level M and a mask: BCH(15,5), then the standard's fixed mask. */
export function qrFormatBits(mask: number): number {
  return bch((LEVEL_M_FORMAT_BITS << 3) | mask, 10, 0x537) ^ 0x5412;
}

/** The eighteen version bits, BCH(18,6), carried by versions 7 and above. */
export function qrVersionBits(version: number): number {
  return bch(version, 12, 0x1f25);
}

function drawFormat(grid: Grid, mask: number) {
  const bits = qrFormatBits(mask);
  const bit = (index: number) => ((bits >>> index) & 1) === 1;
  const last = grid.size - 1;
  for (let index = 0; index <= 5; index += 1) setFunction(grid, index, 8, bit(index));
  setFunction(grid, 7, 8, bit(6));
  setFunction(grid, 8, 8, bit(7));
  setFunction(grid, 8, 7, bit(8));
  for (let index = 9; index <= 14; index += 1) setFunction(grid, 8, 14 - index, bit(index));
  for (let index = 0; index <= 7; index += 1) setFunction(grid, 8, last - index, bit(index));
  for (let index = 8; index <= 14; index += 1) setFunction(grid, last - 14 + index, 8, bit(index));
  // The module beside the lower-left finder that is always dark.
  setFunction(grid, last - 7, 8, true);
}

function drawVersion(grid: Grid, version: number) {
  if (version < 7) return;
  const bits = qrVersionBits(version);
  for (let index = 0; index < 18; index += 1) {
    const dark = ((bits >>> index) & 1) === 1;
    const near = Math.floor(index / 3);
    const far = grid.size - 11 + (index % 3);
    setFunction(grid, near, far, dark);
    setFunction(grid, far, near, dark);
  }
}

function drawFunctionPatterns(grid: Grid, version: number) {
  const last = grid.size - 1;
  for (let index = 0; index < grid.size; index += 1) {
    setFunction(grid, 6, index, index % 2 === 0);
    setFunction(grid, index, 6, index % 2 === 0);
  }
  drawFinder(grid, 3, 3);
  drawFinder(grid, 3, last - 3);
  drawFinder(grid, last - 3, 3);
  const centres = versions[version - 1]!.alignment;
  for (const row of centres) {
    for (const column of centres) {
      const onFinder =
        (row === 6 && column === 6) || (row === 6 && column === last - 6) || (row === last - 6 && column === 6);
      if (!onFinder) drawAlignment(grid, row, column);
    }
  }
  drawFormat(grid, 0);
  drawVersion(grid, version);
}

/** The codewords' bits laid in the standard's two-column zigzag, from the lower right, around what is reserved. */
function drawCodewords(grid: Grid, codewords: number[]) {
  let index = 0;
  let upward = true;
  for (let right = grid.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < grid.size; step += 1) {
      const row = upward ? grid.size - 1 - step : step;
      for (const column of [right, right - 1]) {
        if (grid.reserved[row]![column]) continue;
        const byte = codewords[index >>> 3];
        // Past the last codeword are the version's remainder bits, left light.
        grid.dark[row]![column] = byte !== undefined && ((byte >>> (7 - (index & 7))) & 1) === 1;
        index += 1;
      }
    }
    upward = !upward;
  }
}

const maskConditions: ((row: number, column: number) => boolean)[] = [
  (row, column) => (row + column) % 2 === 0,
  (row) => row % 2 === 0,
  (_row, column) => column % 3 === 0,
  (row, column) => (row + column) % 3 === 0,
  (row, column) => (Math.floor(row / 2) + Math.floor(column / 3)) % 2 === 0,
  (row, column) => ((row * column) % 2) + ((row * column) % 3) === 0,
  (row, column) => (((row * column) % 2) + ((row * column) % 3)) % 2 === 0,
  (row, column) => (((row + column) % 2) + ((row * column) % 3)) % 2 === 0,
];

/** A copy of the grid with the mask applied to its data modules and the mask's format bits written. */
function masked(grid: Grid, mask: number): Grid {
  const condition = maskConditions[mask]!;
  const copy: Grid = {
    size: grid.size,
    reserved: grid.reserved,
    dark: grid.dark.map((line, row) =>
      line.map((dark, column) => (grid.reserved[row]![column] ? dark : dark !== condition(row, column))),
    ),
  };
  drawFormat(copy, mask);
  return copy;
}

const finderLike = [
  [true, false, true, true, true, false, true, false, false, false, false],
  [false, false, false, false, true, false, true, true, true, false, true],
];

/** Penalty of one row or column: runs of five or more, and the finder-like 1:1:3:1:1 pattern beside four light. */
function linePenalty(line: boolean[]): number {
  let penalty = 0;
  let run = 1;
  for (let index = 1; index <= line.length; index += 1) {
    if (index < line.length && line[index] === line[index - 1]) {
      run += 1;
      continue;
    }
    if (run >= 5) penalty += run - 2;
    run = 1;
  }
  for (let start = 0; start + 11 <= line.length; start += 1) {
    for (const pattern of finderLike) {
      if (pattern.every((dark, offset) => line[start + offset] === dark)) penalty += 40;
    }
  }
  return penalty;
}

/** The standard's four penalty rules, summed; the mask with the lowest sum is used. */
export function qrPenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;
  let darkCount = 0;
  for (let index = 0; index < size; index += 1) {
    penalty += linePenalty(modules[index]!);
    penalty += linePenalty(modules.map((row) => row[index]!));
  }
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      const dark = modules[row]![column]!;
      if (dark) darkCount += 1;
      if (
        row + 1 < size &&
        column + 1 < size &&
        dark === modules[row]![column + 1] &&
        dark === modules[row + 1]![column] &&
        dark === modules[row + 1]![column + 1]
      ) {
        penalty += 3;
      }
    }
  }
  // Ten points for each whole five percent the dark share is away from half.
  const total = size * size;
  penalty += Math.floor(Math.abs(darkCount * 20 - total * 10) / total) * 10;
  return penalty;
}

function smallestVersionFor(bytes: number): number {
  for (let version = 1; version <= versions.length; version += 1) {
    if (bytes <= qrByteCapacity(version)) return version;
  }
  throw new QrTextTooLong(bytes);
}

/**
 * The code for a text, in the smallest version that holds it. The mask is the one with the lowest penalty unless one
 * is given; any of the eight gives a code a reader reads.
 */
export function encodeQr(text: string, options: { mask?: number } = {}): QrCode {
  const bytes = new TextEncoder().encode(text);
  const version = smallestVersionFor(bytes.length);
  const grid = emptyGrid(version * 4 + 17);
  drawFunctionPatterns(grid, version);
  drawCodewords(grid, interleaved(dataFor(bytes, version), version));
  const candidates = options.mask === undefined ? maskConditions.map((_condition, mask) => mask) : [options.mask];
  let best: { mask: number; grid: Grid; penalty: number } | null = null;
  for (const mask of candidates) {
    if (!maskConditions[mask]) throw new RangeError('A mask pattern is a whole number from 0 to 7.');
    const candidate = masked(grid, mask);
    const penalty = qrPenalty(candidate.dark);
    if (!best || penalty < best.penalty) best = { mask, grid: candidate, penalty };
  }
  return { version, size: grid.size, mask: best!.mask, modules: best!.grid.dark };
}

/** The dark modules as one SVG path, a unit square each, offset by the quiet zone. */
export function qrPath(code: QrCode): string {
  const parts: string[] = [];
  code.modules.forEach((line, row) => {
    let start = -1;
    for (let column = 0; column <= code.size; column += 1) {
      const dark = column < code.size && line[column]!;
      if (dark && start < 0) start = column;
      if (!dark && start >= 0) {
        parts.push(`M${start + QR_QUIET_ZONE} ${row + QR_QUIET_ZONE}h${column - start}v1h${start - column}z`);
        start = -1;
      }
    }
  });
  return parts.join('');
}
