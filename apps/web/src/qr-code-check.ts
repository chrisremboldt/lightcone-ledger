/**
 * What a reader needs before it can read a QR code at all, checked on a drawn code without decoding it: the three
 * finder patterns and their separators, the timing patterns, the alignment patterns, the module that is always dark,
 * and format and version bits that are valid code words. It shares no code with the encoder (qr-code.ts), so a
 * mistake there is not repeated here; Ledger draws a code only when this finds nothing.
 */

export type QrStructure = {
  /** Sentences, one for each thing found wrong; empty when the patterns are as the standard gives them. */
  problems: string[];
  version: number;
  /** The error correction level the format bits state: 'M' is the only one Ledger draws. */
  level: 'L' | 'M' | 'Q' | 'H' | null;
  /** The mask pattern the format bits state. */
  mask: number | null;
};

const finderRows = ['#######', '#.....#', '#.###.#', '#.###.#', '#.###.#', '#.....#', '#######'];
const alignmentRows = ['#####', '#...#', '#.#.#', '#...#', '#####'];
const levels = ['M', 'L', 'Q', 'H'] as const;

/** The remainder of a polynomial over GF(2), given as bits, divided by a generator of the given degree. */
function remainder(bits: number, length: number, generator: number, degree: number): number {
  let rest = bits;
  for (let position = length - 1; position >= degree; position -= 1) {
    if ((rest >>> position) & 1) rest ^= generator << (position - degree);
  }
  return rest;
}

/** Row and column centres of the alignment patterns, versions 1 to 10: the edges, and from version 7 the middle. */
function alignmentCentres(version: number, size: number): number[] {
  if (version === 1) return [];
  return version < 7 ? [6, size - 7] : [6, (size - 1) / 2, size - 7];
}

export function qrStructure(modules: boolean[][]): QrStructure {
  const size = modules.length;
  const version = (size - 17) / 4;
  const problems: string[] = [];
  if (!Number.isInteger(version) || version < 1 || version > 10 || modules.some((row) => row.length !== size)) {
    return {
      problems: ['The code is not a square of a size versions 1 to 10 have.'],
      version,
      level: null,
      mask: null,
    };
  }
  const dark = (row: number, column: number) => modules[row]![column] === true;
  const last = size - 1;

  const patternAt = (rows: string[], top: number, left: number) =>
    rows.every((line, dy) => [...line].every((mark, dx) => dark(top + dy, left + dx) === (mark === '#')));
  const corners: [string, number, number][] = [
    ['upper left', 0, 0],
    ['upper right', 0, size - 7],
    ['lower left', size - 7, 0],
  ];
  for (const [name, top, left] of corners) {
    if (!patternAt(finderRows, top, left))
      problems.push(`The ${name} finder pattern is not drawn as the standard gives it.`);
    // The separator: the light row and column on the finder's inner sides.
    const separatorRow = top === 0 ? 7 : top - 1;
    const separatorColumn = left === 0 ? 7 : left - 1;
    const columnStart = left === 0 ? 0 : left - 1;
    const rowStart = top === 0 ? 0 : top - 1;
    for (let step = 0; step < 8; step += 1) {
      if (dark(separatorRow, columnStart + step) || dark(rowStart + step, separatorColumn)) {
        problems.push(`The ${name} finder pattern has a dark module in its separator.`);
        break;
      }
    }
  }

  for (let index = 8; index <= size - 9; index += 1) {
    if (dark(6, index) !== (index % 2 === 0) || dark(index, 6) !== (index % 2 === 0)) {
      problems.push('A timing pattern does not alternate dark and light.');
      break;
    }
  }

  const centres = alignmentCentres(version, size);
  for (const row of centres) {
    for (const column of centres) {
      const inFinder =
        (row === 6 && column === 6) || (row === 6 && column === last - 6) || (row === last - 6 && column === 6);
      if (!inFinder && !patternAt(alignmentRows, row - 2, column - 2)) {
        problems.push(
          `The alignment pattern centred on row ${row}, column ${column} is not drawn as the standard gives it.`,
        );
      }
    }
  }

  if (!dark(size - 8, 8)) problems.push('The module beside the lower left finder that is always dark is light.');

  // Format bits, most significant first: once around the upper left finder, once split between the other two.
  const around: [number, number][] = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  const split: [number, number][] = [];
  for (let step = 0; step < 7; step += 1) split.push([last - step, 8]);
  for (let step = 7; step >= 0; step -= 1) split.push([8, last - step]);
  const word = (cells: [number, number][]) =>
    cells.reduce((bits, [row, column]) => (bits << 1) | (dark(row, column) ? 1 : 0), 0);
  const format = word(around) ^ 0x5412;
  let level: QrStructure['level'] = null;
  let mask: number | null = null;
  if (word(split) !== word(around)) {
    problems.push('The two copies of the format bits differ.');
  } else if (remainder(format, 15, 0x537, 10) !== 0) {
    problems.push('The format bits are not a valid code word.');
  } else {
    level = levels[format >>> 13]!;
    mask = (format >>> 10) & 7;
    if (level !== 'M') problems.push(`The format bits state error correction level ${level}, not M.`);
  }

  if (version >= 7) {
    // Version bits, least significant first: a block of six by three beside two of the finders.
    let upperRight = 0;
    let lowerLeft = 0;
    for (let index = 17; index >= 0; index -= 1) {
      const near = Math.floor(index / 3);
      const far = size - 11 + (index % 3);
      upperRight = (upperRight << 1) | (dark(near, far) ? 1 : 0);
      lowerLeft = (lowerLeft << 1) | (dark(far, near) ? 1 : 0);
    }
    if (upperRight !== lowerLeft) problems.push('The two copies of the version bits differ.');
    else if (remainder(upperRight, 18, 0x1f25, 12) !== 0) problems.push('The version bits are not a valid code word.');
    else if (upperRight >>> 12 !== version) problems.push('The version bits state another version than the size.');
  }

  return { problems, version, level, mask };
}
