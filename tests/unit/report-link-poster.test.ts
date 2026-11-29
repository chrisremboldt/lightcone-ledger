import { createRequire } from 'node:module';
import { expect, test } from 'vitest';
import { drawableCode, QrCodeDrawing } from '../../apps/web/src/ReportLinkPoster.js';
import { modulesFromPath, readQr } from './qr-code-reader.js';

// Invented: the shape of a reporting link, never one a Ledger issued.
const address =
  'https://ledger.example-ridge-survey.example/report#ledger-report-exampleRidge-surveyHangar_posterLink-notRe';

test('a reporting link is drawn as a code that reads back to it, dark on white, with its quiet zone', () => {
  const drawn = drawableCode(address);
  if (!('code' in drawn)) throw new Error(drawn.reason);
  const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const { createElement } = webRequire('react') as typeof import('react');
  const { renderToStaticMarkup } = webRequire('react-dom/server') as typeof import('react-dom/server');
  const label = 'QR code of the reporting link for “Hangar crew room poster”';
  const shown = renderToStaticMarkup(createElement(QrCodeDrawing, { code: drawn.code, label }));

  const side = drawn.code.size + 8;
  expect(shown).toContain(`role="img"`);
  expect(shown).toContain(`aria-label="${label}"`);
  expect(shown).toContain(`viewBox="0 0 ${side} ${side}"`);
  expect(shown).toContain(`<rect width="${side}" height="${side}" fill="#ffffff"></rect>`);
  expect(shown).toContain('fill="#000000"');
  // Drawn here: no image, no address of anything, and the link itself nowhere in the markup.
  expect(shown).not.toMatch(/<image|href|src=|url\(|https?:/);
  expect(shown).not.toContain('ledger-report-');

  const path = /<path d="([^"]+)"/.exec(shown)![1]!;
  expect(readQr(modulesFromPath(path, drawn.code.size, 4)).text).toBe(address);
});

test('an address too long for a code gets a sentence instead of a code', () => {
  expect(drawableCode(`https://ledger.example/report#${'a'.repeat(200)}`)).toEqual({
    reason:
      'This address is 230 characters long, and a code drawn here holds at most 213. Use the address in letters instead.',
  });
});
