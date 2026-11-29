import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  encodeQr,
  QR_LONGEST_TEXT,
  QR_QUIET_ZONE,
  qrByteCapacity,
  qrFormatBits,
  qrPath,
  qrPenalty,
  QrTextTooLong,
  qrVersionBits,
} from '../../apps/web/src/qr-code.js';
import { qrStructure } from '../../apps/web/src/qr-code-check.js';
import { modulesFromPath, readQr, remainderModules } from './qr-code-reader.js';

/**
 * The expected codes in qr-code-known-good/codes.json were drawn by two encoders that share no code with Ledger's:
 * OpenCV's QRCodeEncoder and macOS Core Image's CIQRCodeGenerator, both at level M, for ten invented addresses, one of
 * each version from 1 to 10. make.py beside the file made it and says how to make it again; neither tool is a
 * dependency, and this test reads only the committed file.
 */
type KnownGood = { text: string; openCv: string[]; coreImage: string[] };
const knownGood = (
  JSON.parse(readFileSync(new URL('./qr-code-known-good/codes.json', import.meta.url), 'utf8')) as {
    codes: KnownGood[];
  }
).codes;

const matrix = (rows: string[]) => rows.map((row) => [...row].map((mark) => mark === '#'));
const drawn = (modules: boolean[][]) => modules.map((row) => row.map((dark) => (dark ? '#' : '.')).join(''));

/** Printable ASCII of a given length that differs at every length, shaped like an address. */
function address(length: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
  let text = 'https://ledger.example/report#';
  for (let index = 0; text.length < length; index += 1) text += alphabet[(index * 7 + length * 13) % alphabet.length];
  return text.slice(text.length - length);
}

describe('a QR code against codes drawn by other encoders', () => {
  it('has known-good codes of every version from 1 to 10', () => {
    expect(knownGood.map((code) => (code.coreImage.length - 17) / 4)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(knownGood.map((code) => (code.openCv.length - 17) / 4)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it.each(knownGood)('draws every module as Core Image does: $text', ({ text, coreImage }) => {
    const expected = qrStructure(matrix(coreImage));
    expect(expected).toMatchObject({ problems: [], level: 'M' });
    const code = encodeQr(text, { mask: expected.mask! });
    expect(code.version).toBe(expected.version);
    expect(drawn(code.modules)).toEqual(coreImage);
  });

  // OpenCV leaves the last one or two remainder modules of versions 2 to 6 unlike the standard (which lays zero bits
  // there and masks them, as Core Image does). They carry no information; every other module is compared.
  it.each(knownGood)('draws every module that carries information as OpenCV does: $text', ({ text, openCv }) => {
    const expected = qrStructure(matrix(openCv));
    expect(expected).toMatchObject({ problems: [], level: 'M' });
    const code = encodeQr(text, { mask: expected.mask! });
    const ours = code.modules.map((row) => [...row]);
    const theirs = matrix(openCv);
    for (const [row, column] of remainderModules(code.size)) {
      ours[row]![column] = false;
      theirs[row]![column] = false;
    }
    expect(drawn(ours)).toEqual(drawn(theirs));
  });

  // Which mask scores lowest turns on details of the penalty rules that encoders read differently; a reader reads any
  // of the eight. Ledger's choice is Core Image's for nine of these ten.
  it('chooses the mask Core Image chooses, but for one text', () => {
    const differing = knownGood.filter(
      ({ text, coreImage }) => encodeQr(text).mask !== qrStructure(matrix(coreImage)).mask,
    );
    expect(differing.map((code) => code.text)).toEqual([knownGood[6]!.text]);
  });

  it('chooses the mask with the lowest penalty', () => {
    for (const { text } of knownGood) {
      const penalties = [0, 1, 2, 3, 4, 5, 6, 7].map((mask) => qrPenalty(encodeQr(text, { mask }).modules));
      expect(encodeQr(text).mask).toBe(penalties.indexOf(Math.min(...penalties)));
    }
  });

  it.each(knownGood)('the test reader reads what the other encoders drew: $text', ({ text, openCv, coreImage }) => {
    expect(readQr(matrix(coreImage)).text).toBe(text);
    expect(readQr(matrix(openCv)).text).toBe(text);
  });
});

describe('a QR code of every length', () => {
  it('reads back to its text, with sound patterns and format bits for level M and the mask used', () => {
    for (let length = 1; length <= QR_LONGEST_TEXT; length += 1) {
      const text = address(length);
      const code = encodeQr(text);
      expect(qrStructure(code.modules), `length ${length}`).toEqual({
        problems: [],
        version: code.version,
        level: 'M',
        mask: code.mask,
      });
      expect(readQr(code.modules), `length ${length}`).toEqual({ text, version: code.version, mask: code.mask });
    }
  });

  it('reads back under each of the eight masks, in every version', () => {
    for (let version = 1; version <= 10; version += 1) {
      const text = address(qrByteCapacity(version));
      for (let mask = 0; mask < 8; mask += 1) {
        const code = encodeQr(text, { mask });
        expect(qrStructure(code.modules)).toMatchObject({ problems: [], level: 'M', mask });
        expect(readQr(code.modules)).toEqual({ text, version, mask });
      }
    }
  });

  it('uses the smallest version that holds the text, by the capacities the standard gives for level M', () => {
    const capacities = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
    capacities.forEach((capacity, index) => {
      expect(qrByteCapacity(index + 1)).toBe(capacity);
      expect(encodeQr(address(capacity)).version).toBe(index + 1);
      if (index < 9) expect(encodeQr(address(capacity + 1)).version).toBe(index + 2);
    });
    expect(encodeQr('').version).toBe(1);
    expect(readQr(encodeQr('').modules).text).toBe('');
  });

  it('counts a text by its UTF-8 bytes', () => {
    const text = 'https://ledger.example/report#é-ü-✓';
    expect(readQr(encodeQr(text).modules).text).toBe(text);
    expect(encodeQr('é'.repeat(7)).version).toBe(1);
    expect(encodeQr('é'.repeat(8)).version).toBe(2);
  });

  it('refuses, with a sentence, an address no code of versions 1 to 10 holds', () => {
    expect(QR_LONGEST_TEXT).toBe(213);
    expect(() => encodeQr(address(214))).toThrow(QrTextTooLong);
    expect(() => encodeQr(address(214))).toThrow(
      'This address is 214 characters long, and a code drawn here holds at most 213. Use the address in letters instead.',
    );
  });

  it('refuses a mask that is not one of the eight', () => {
    expect(() => encodeQr('a', { mask: 8 })).toThrow(RangeError);
  });
});

describe('format and version bits', () => {
  it('are the code words the standard tabulates', () => {
    const levelM = [
      '101010000010010',
      '101000100100101',
      '101111001111100',
      '101101101001011',
      '100010111111001',
      '100000011001110',
      '100111110010111',
      '100101010100000',
    ];
    expect(levelM.map((_bits, mask) => qrFormatBits(mask).toString(2).padStart(15, '0'))).toEqual(levelM);
    const versionBits = ['000111110010010100', '001000010110111100', '001001101010011001', '001010010011010011'];
    expect([7, 8, 9, 10].map((version) => qrVersionBits(version).toString(2).padStart(18, '0'))).toEqual(versionBits);
  });
});

describe('the checks themselves', () => {
  const code = encodeQr(address(100));
  const damaged = (row: number, column: number) => {
    const modules = code.modules.map((line) => [...line]);
    modules[row]![column] = !modules[row]![column];
    return modules;
  };

  it('the pattern check names a damaged finder, timing, alignment or format module', () => {
    expect(code.version).toBe(6);
    expect(qrStructure(damaged(3, 3)).problems).toEqual([
      'The upper left finder pattern is not drawn as the standard gives it.',
    ]);
    expect(qrStructure(damaged(7, 2)).problems).toEqual([
      'The upper left finder pattern has a dark module in its separator.',
    ]);
    expect(qrStructure(damaged(6, 12)).problems).toEqual(['A timing pattern does not alternate dark and light.']);
    expect(qrStructure(damaged(34, 34)).problems).toEqual([
      'The alignment pattern centred on row 34, column 34 is not drawn as the standard gives it.',
    ]);
    expect(qrStructure(damaged(8, 2)).problems).toEqual(['The two copies of the format bits differ.']);
    expect(qrStructure(damaged(33, 8)).problems).toEqual([
      'The module beside the lower left finder that is always dark is light.',
    ]);
    const both = damaged(8, 2);
    both[code.size - 3]![8] = !both[code.size - 3]![8];
    expect(qrStructure(both).problems).toEqual(['The format bits are not a valid code word.']);
  });

  it('the pattern check names damaged version bits', () => {
    const large = encodeQr(address(150));
    expect(large.version).toBe(8);
    const modules = large.modules.map((line) => [...line]);
    modules[0]![large.size - 11] = !modules[0]![large.size - 11];
    expect(qrStructure(modules).problems).toEqual(['The two copies of the version bits differ.']);
  });

  it('the reader refuses a code with one data module changed', () => {
    expect(() => readQr(damaged(20, 20))).toThrow('A block does not agree with its error correction codewords.');
  });
});

describe('the drawing', () => {
  it('is a path of exactly the dark modules, inside the quiet zone', () => {
    expect(QR_QUIET_ZONE).toBe(4);
    for (const length of [1, 60, 100, 213]) {
      const code = encodeQr(address(length));
      expect(modulesFromPath(qrPath(code), code.size, QR_QUIET_ZONE)).toEqual(code.modules);
    }
  });
});
