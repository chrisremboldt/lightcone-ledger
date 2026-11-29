import { test, expect, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { modulesFromPath, readQr } from '../unit/qr-code-reader.js';

// People submit safety reports themselves: signed in from any screen, and through a reporting link without signing in.
// A reporting link is shown once, with its QR code drawn in the browser and a page to print.

async function openAs(page: Page, person: 'safety' | 'pilot') {
  await page.goto('/');
  await page.getByRole('radio', { name: 'Fictional Valley Power', exact: true }).check();
  await page.getByLabel('Person').selectOption(person);
  await page.getByRole('button', { name: 'Open operations' }).click();
  await expect(page.getByRole('heading', { name: 'What needs attention' })).toBeVisible();
}

async function receiptCode(page: Page): Promise<string> {
  const code = page.getByTestId('receipt-code');
  await expect(code).toHaveText(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  return (await code.textContent())!.trim();
}

test('a pilot submits a report without their name and is shown a receipt code once', async ({ page }) => {
  await openAs(page, 'pilot');
  await page.getByRole('button', { name: 'Report a safety concern', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Report a safety concern' });
  await dialog
    .getByLabel('What happened or what you saw', { exact: true })
    .fill(`Spare battery left charging unattended in the crew room ${randomUUID().slice(0, 8)}`);
  await dialog.getByLabel('Where it happened (optional)', { exact: true }).fill('Crew room');
  await expect(dialog.getByLabel('Put my name on this report', { exact: true })).not.toBeChecked();
  await expect(dialog.getByText('Files and photos cannot be sent with a report.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Send report', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Your report is received' })).toBeVisible();
  await receiptCode(page);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test('the report dialog keeps focus, closes on Escape without sending, and keeps the draft until discarded', async ({
  page,
}) => {
  await openAs(page, 'pilot');
  const opener = page.getByRole('button', { name: 'Report a safety concern', exact: true });
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Report a safety concern' });
  const seen = dialog.getByLabel('What happened or what you saw', { exact: true });
  await expect(seen).toBeFocused();
  const words = `Loose propeller guard on the spare aircraft ${randomUUID().slice(0, 8)}`;
  await seen.fill(words);
  // The page behind is inert: tabbing never reaches it (past the last control the browser may hold focus itself).
  for (let step = 0; step < 14; step += 1) {
    await page.keyboard.press('Tab');
    const inside = await dialog.evaluate(
      (element) => element.contains(document.activeElement) || document.activeElement === document.body,
    );
    expect(inside).toBe(true);
  }

  let sent = false;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/v1/safety-reports') sent = true;
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(sent).toBe(false);

  await opener.click();
  await expect(dialog.getByTestId('report-draft-kept')).toBeVisible();
  await expect(dialog.getByLabel('What happened or what you saw', { exact: true })).toHaveValue(words);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();

  await opener.click();
  await dialog.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(dialog.getByLabel('What happened or what you saw', { exact: true })).toHaveValue('');
  await expect(dialog.getByRole('button', { name: 'Discard', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await opener.click();
  await expect(dialog.getByTestId('report-draft-kept')).toHaveCount(0);
  expect(sent).toBe(false);
});

test('a safety manager issues a reporting link, and a report sent through it is received', async ({ page }) => {
  const label = `Line crew trailer ${randomUUID().slice(0, 8)}`;
  await openAs(page, 'safety');
  await page.getByRole('button', { name: /^Safety reports\s*\d*$/ }).click();
  const links = page.getByRole('region', { name: 'Reporting links' });
  const issue = links.getByRole('form', { name: 'Issue a reporting link' });
  await issue.getByLabel('Label', { exact: true }).fill(label);
  await issue.getByRole('button', { name: 'Issue a reporting link', exact: true }).click();
  const issued = links.getByTestId('issued-report-link');
  await expect(issued).toContainText(label);
  const address = (await issued.locator('.safety-report-code').textContent())!.trim();
  expect(address).toMatch(/\/report#ledger-report-[A-Za-z0-9_-]{43}$/);
  await expect(links.getByRole('list', { name: 'Issued reporting links' })).toContainText(label);

  // The link's page: no sign-in, only what was seen, when and where, and an optional way to reach the reporter.
  await page.goto(address);
  const form = page.getByRole('form', { name: 'Send a safety report' });
  await form.getByLabel('What happened or what you saw', { exact: true }).fill('Ground wire left across the walkway.');
  await form.getByLabel('Where it happened (optional)', { exact: true }).fill('Substation 4 gate');
  await expect(
    form.getByText('Optional. If you give one, the people cleared to read safety reports can see it.', { exact: true }),
  ).toBeVisible();
  await form.getByRole('button', { name: 'Send report', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your report is received' })).toBeVisible();
  const code = await receiptCode(page);

  const check = page.getByRole('form', { name: 'Check a report' });
  await check.getByLabel('Receipt code', { exact: true }).fill(code);
  await check.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(check.getByTestId('receipt-status')).toHaveText('Received. It is not closed yet.');

  // Back in Ledger, the link is named on the Safety home and can be revoked.
  await openAs(page, 'safety');
  await expect(page.getByTestId('first-step-reports')).toContainText(`“${label}”`);
  await page.getByRole('button', { name: /^Safety reports\s*\d*$/ }).click();
  const listed = page
    .getByRole('region', { name: 'Reporting links' })
    .getByRole('list', { name: 'Issued reporting links' })
    .getByRole('listitem')
    .filter({ hasText: label });
  await listed.getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(listed).toContainText('Revoked');
});

/** The text a drawn code reads back to: its modules are taken from the drawing's path, with no reader library. */
async function readDrawnCode(code: Locator): Promise<string> {
  const size = Number(await code.getAttribute('data-qr-modules'));
  const path = (await code.locator('path').getAttribute('d'))!;
  return readQr(modulesFromPath(path, size, 4)).text;
}

test('an issued reporting link is drawn as a code in the browser, sent nowhere, and has a page to print', async ({
  page,
}) => {
  const label = `Hangar crew room ${randomUUID().slice(0, 8)}`;
  await openAs(page, 'safety');
  await page.getByRole('button', { name: /^Safety reports\s*\d*$/ }).click();
  const links = page.getByRole('region', { name: 'Reporting links' });
  const issue = links.getByRole('form', { name: 'Issue a reporting link' });
  await issue.getByLabel('Label', { exact: true }).fill(label);

  // Everything the browser asks for from here on: the link comes back in an answer and must never go out again.
  const requests: { url: string; method: string; kind: string; body: string }[] = [];
  page.on('request', (request) =>
    requests.push({
      url: request.url(),
      method: request.method(),
      kind: request.resourceType(),
      body: request.postData() ?? '',
    }),
  );
  await page.evaluate(() => {
    window.print = () => document.documentElement.setAttribute('data-print-asked', 'yes');
  });
  await issue.getByRole('button', { name: 'Issue a reporting link', exact: true }).click();

  const issued = links.getByTestId('issued-report-link');
  const codeName = `QR code of the reporting link for “${label}”`;
  const code = issued.getByRole('img', { name: codeName, exact: true });
  await expect(code).toBeVisible();
  await expect(
    issued.getByText(
      `The link for “${label}”. Copy or print it now: Ledger keeps no copy, so neither the link nor its code can be shown again once you leave this screen.`,
      { exact: true },
    ),
  ).toBeVisible();
  const address = (await issued.locator('.safety-report-code').textContent())!.trim();
  expect(address).toMatch(/\/report#ledger-report-[A-Za-z0-9_-]{43}$/);
  const token = address.slice(address.indexOf('#') + 1);

  // The code reads back to the link, is dark on white whatever the theme, and is a drawing, not a fetched image.
  expect(await readDrawnCode(code)).toBe(address);
  await expect(code.locator('rect')).toHaveAttribute('fill', '#ffffff');
  await expect(code.locator('path')).toHaveAttribute('fill', '#000000');
  await expect(issued.locator('img, image, canvas, iframe')).toHaveCount(0);

  // On screen the page to print is not shown; printing shows it alone.
  const poster = page.locator('.report-link-poster');
  await expect(poster).toBeHidden();
  await issued.getByRole('button', { name: 'Print a page for this link', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-print-asked', 'yes');
  await expect(page.locator('html')).toHaveAttribute('data-print-page', 'report-link');
  await page.emulateMedia({ media: 'print' });
  await expect(poster).toBeVisible();
  await expect(poster.locator('.report-link-poster-organization')).toHaveText('Fictional Valley Power');
  await expect(poster.getByRole('heading', { name: 'Report a safety concern', exact: true })).toBeVisible();
  await expect(poster.locator('.report-link-poster-label')).toHaveText(label);
  await expect(poster.locator('.report-link-poster-address')).toHaveText(address);
  const printedCode = poster.getByRole('img', { name: codeName, exact: true });
  await expect(printedCode).toBeVisible();
  expect(await readDrawnCode(printedCode)).toBe(address);
  await expect(
    poster.getByText(
      'You are shown a receipt code once. With it, the same page tells you whether your report is received or closed, and nothing else.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(poster.locator('img, image, canvas, iframe, form, button')).toHaveCount(0);
  // Nothing else of the screen is on the page: no bar, no navigation, no forms.
  await expect(page.locator('#root')).toBeHidden();
  await expect(page.getByRole('navigation', { name: 'Sections' })).toBeHidden();
  await expect(issue).toBeHidden();

  // When the browser has printed, the screen is back and an ordinary print is the screen's again.
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await expect(page.locator('html')).not.toHaveAttribute('data-print-page', 'report-link');
  await page.emulateMedia({ media: 'screen' });
  await expect(poster).toBeHidden();
  await expect(code).toBeVisible();

  // No request left the browser to draw the code or the page: only Ledger's own API was called, on this origin, and
  // the link was in no address and no body.
  const origin = new URL(page.url()).origin;
  for (const request of requests) {
    const url = new URL(request.url);
    expect(url.origin, request.url).toBe(origin);
    expect(url.pathname.startsWith('/v1/'), request.url).toBe(true);
    expect(['fetch', 'xhr'], request.url).toContain(request.kind);
    expect(request.url, request.url).not.toContain(token);
    expect(request.body, request.url).not.toContain(token);
  }
  expect(
    requests.filter((request) => request.method === 'POST' && new URL(request.url).pathname === '/v1/sms/report-links'),
  ).toHaveLength(1);

  // Revoked, so the link in this test's record is of no use.
  const listed = links
    .getByRole('list', { name: 'Issued reporting links' })
    .getByRole('listitem')
    .filter({ hasText: label });
  await listed.getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(listed).toContainText('Revoked');
  await expect(issued).toHaveCount(0);
  await expect(poster).toHaveCount(0);
});
