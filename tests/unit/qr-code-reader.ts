import { qrStructure } from '../../apps/web/src/qr-code-check.js';

/**
 * Reads a QR code's module matrix back to its text, for tests: byte mode, level M, versions 1 to 10. It shares no
 * code with the encoder. It corrects no errors: it requires every block's Reed-Solomon syndromes to be zero, which
 * is what an undamaged code has, and fails otherwise.
 */

// Level M, by version: all codewords, error correction codewords in a block, and blocks (the standard's table).
const totalCodewords = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const correctionPerBlock = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const blockCounts = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

const maskFlips: ((row: number, column: number) => boolean)[] = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0,
];

function isFunctionModule(row: number, column: number, size: number): boolean {
  const version = (size - 17) / 4;
  if (row === 6 || column === 6) return true;
  if ((row < 9 && column < 9) || (row < 9 && column >= size - 8) || (row >= size - 8 && column < 9)) return true;
  if (version >= 7) {
    if (row < 6 && column >= size - 11 && column < size - 8) return true;
    if (column < 6 && row >= size - 11 && row < size - 8) return true;
  }
  if (version === 1) return false;
  const centres = version < 7 ? [size - 7] : [6, (size - 1) / 2, size - 7];
  return centres.some((centreRow) =>
    centres.some(
      (centreColumn) =>
        !(centreRow === 6 && centreColumn === size - 7) &&
        !(centreRow === size - 7 && centreColumn === 6) &&
        Math.abs(row - centreRow) <= 2 &&
        Math.abs(column - centreColumn) <= 2,
    ),
  );
}

/** Every module that carries a bit, in the order the bits are laid: [row, column]. */
export function dataModuleOrder(size: number): [number, number][] {
  const order: [number, number][] = [];
  let up = true;
  for (let pair = size - 1; pair > 0; pair -= 2) {
    if (pair === 6) pair -= 1;
    for (let count = 0; count < size; count += 1) {
      const row = up ? size - 1 - count : count;
      if (!isFunctionModule(row, pair, size)) order.push([row, pair]);
      if (!isFunctionModule(row, pair - 1, size)) order.push([row, pair - 1]);
    }
    up = !up;
  }
  return order;
}

/** The modules after the last codeword: they carry no information. */
export function remainderModules(size: number): [number, number][] {
  const version = (size - 17) / 4;
  return dataModuleOrder(size).slice(totalCodewords[version - 1]! * 8);
}

/** Multiplication in GF(256) reduced by x^8 + x^4 + x^3 + x^2 + 1, a bit at a time. */
function times(a: number, b: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    if ((b >>> bit) & 1) product ^= a;
  }
  return product;
}

function syndromesAreZero(block: number[], correction: number): boolean {
  let root = 1;
  for (let power = 0; power < correction; power += 1) {
    if (block.reduce((value, codeword) => times(value, root) ^ codeword, 0) !== 0) return false;
    root = times(root, 2);
  }
  return true;
}

export function readQr(modules: boolean[][]): { text: string; version: number; mask: number } {
  const structure = qrStructure(modules);
  if (structure.problems.length > 0 || structure.mask === null) {
    throw new Error(structure.problems.join(' ') || 'The format bits could not be read.');
  }
  const size = modules.length;
  const { version, mask } = structure;
  const flip = maskFlips[mask]!;
  const bits = dataModuleOrder(size).map(([row, column]) => (modules[row]![column] !== flip(row, column) ? 1 : 0));
  const total = totalCodewords[version - 1]!;
  if (bits.length < total * 8 || bits.length - total * 8 > 7)
    throw new Error('The code has the wrong number of modules.');
  const codewords: number[] = [];
  for (let index = 0; index < total; index += 1) {
    codewords.push(bits.slice(index * 8, index * 8 + 8).reduce<number>((value, bit) => (value << 1) | bit, 0));
  }

  const blockCount = blockCounts[version - 1]!;
  const correction = correctionPerBlock[version - 1]!;
  const longBlocks = total % blockCount;
  const shortData = Math.floor(total / blockCount) - correction;
  const blocks = Array.from({ length: blockCount }, () => ({ data: [] as number[], correction: [] as number[] }));
  let next = 0;
  for (let index = 0; index <= shortData; index += 1) {
    blocks.forEach((block, number) => {
      if (index < shortData || number >= blockCount - longBlocks) block.data.push(codewords[next++]!);
    });
  }
  for (let index = 0; index < correction; index += 1) {
    for (const block of blocks) block.correction.push(codewords[next++]!);
  }
  for (const block of blocks) {
    if (!syndromesAreZero([...block.data, ...block.correction], correction)) {
      throw new Error('A block does not agree with its error correction codewords.');
    }
  }

  const stream = blocks
    .flatMap((block) => block.data)
    .flatMap((codeword) => [7, 6, 5, 4, 3, 2, 1, 0].map((bit) => (codeword >>> bit) & 1));
  let position = 0;
  const take = (length: number) => {
    let value = 0;
    for (let count = 0; count < length; count += 1) value = (value << 1) | stream[position++]!;
    return value;
  };
  if (take(4) !== 0b0100) throw new Error('The code does not start in byte mode.');
  const length = take(version <= 9 ? 8 : 16);
  const bytes = Uint8Array.from({ length }, () => take(8));
  const terminator = stream.slice(position, position + 4);
  if (terminator.some((bit) => bit !== 0)) throw new Error('The text is not followed by a terminator.');
  return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), version, mask };
}

/** The module matrix an SVG path of unit-high runs draws, as qrPath writes it, with the quiet zone taken off. */
export function modulesFromPath(path: string, size: number, quietZone: number): boolean[][] {
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  for (const run of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    const [column, row, width] = [Number(run[1]), Number(run[2]), Number(run[3])];
    for (let step = 0; step < width; step += 1) modules[row - quietZone]![column - quietZone + step] = true;
  }
  return modules;
}
