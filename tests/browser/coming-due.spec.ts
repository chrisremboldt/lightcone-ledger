import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';

// What comes due (docs/design/coming-due.md), with the worked example of a maintenance program adopted
// (examples/maintenance-program). The list opens from Records at an address of its own and from an aircraft's file,
// states the days and hours left as the rule's latest result gives them, narrows by days, and reads on a phone.
// It needs the seeded stack with that pack loaded and adopted by Alpha Dispatch:
//   pnpm pack:build examples/maintenance-program --out .local/packs
//   set LEDGER_PACKS_DIR to the full path of .local/packs, then start pnpm dev
//   pnpm ledger packs adopt example-ridge-maintenance --mode active --from <today> --until <a year on> \
//     --set example-ridge-maintenance.battery-cycles.limit=295 --reason "Browser test"
//     with Alpha Dispatch's development token as LEDGER_TOKEN
// Without it, the pack's record type is not offered and these tests skip.
// The card on the Records home is shown to an organization with no order source: that test needs a database made with
// pnpm org:create, the same pack adopted there, and its token in LEDGER_BROWSER_NEW_ORGANIZATION_TOKEN.

const newOrganizationToken = process.env.LEDGER_BROWSER_NEW_ORGANIZATION_TOKEN;
const api = (process.env.LEDGER_API_URL || 'http://127.0.0.1:4000').replace(/\/$/, '');
const run = randomUUID().slice(0, 6).toUpperCase();
const aircraft = `${run}-RIDGE-AC-1`;
const propellers = `${run}-RIDGE-PROP-1`;
const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString().replace(/\.\d{3}Z$/, 'Z');

const files = {
  inspections: [
    'subjectId,inspectionKind,inspectedAt,nextDueAt,nextDueTimeInServiceHours,recordedResult,inspectorName',
    `${aircraft},manufacturer_interval,${at(-30)},${at(20)},160,serviceable,Sam Example`,
  ],
  totals: [
    'subjectId,entryKind,totalTimeHours,coveredThroughAt,sourceReference,coverage,coverageNotes',
    `${aircraft},running_total,100,${at(-10)},Aircraft logbook,complete,Every flight is in the logbook.`,
  ],
  parts: [
    'subjectId,partName,aircraftId,installedAt,lifeLimitHours,partTimeAtInstallHours',
    `${propellers},FR-8 propeller set,${aircraft},${at(-5)},200,150`,
  ],
};

async function openAs(page: Page, address = '/') {
  await page.goto(address);
  await page.getByRole('radio', { name: 'Alpha Dispatch', exact: true }).check();
  await page.getByRole('button', { name: 'Open operations' }).click();
}

const recordsArea = (page: Page) => page.getByRole('main', { name: 'Operator records' });

/** Skips unless the example pack is adopted: its record type is then among the types Records offers. */
async function needsThePack(area: Locator) {
  const types = area.getByLabel('Record type', { exact: true });
  await expect(types).toBeEnabled();
  const offered = await types.locator('option').allTextContents();
  test.skip(!offered.includes('Battery charge cycles'), 'Needs examples/maintenance-program loaded and adopted');
}

async function importFile(area: Locator, recordTypeTitle: string, name: string, lines: string[]) {
  await area.getByLabel('Record type', { exact: true }).selectOption({ label: recordTypeTitle });
  await area.getByRole('button', { name: 'Import a file', exact: true }).click();
  await area
    .getByLabel('File to import')
    .setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(`${lines.join('\n')}\n`) });
  await area.getByRole('button', { name: 'Check file', exact: true }).click();
  await area.getByRole('button', { name: 'Record 1 row', exact: true }).click();
  await expect(area.getByText(/^Recorded 1 of 1 row/)).toBeVisible();
}

const itemOf = (within: Locator | Page, subject: string) =>
  within.locator(`[data-testid="coming-due-item"][data-subject="${subject}"]`);
/**
 * The example pack's item for an aircraft. Another adopted pack may state a due rule of its own about the same
 * aircraft, which the list sets beside this one, so the aircraft's item is told by its rule's title.
 */
const AIRFRAME_RULE = 'Airframe within the next due date and hours in service of its latest inspection';
const airframeOf = (within: Locator | Page, subject: string) =>
  itemOf(within, subject).filter({ hasText: AIRFRAME_RULE });

/**
 * The rules are evaluated by the worker after the import, so the list is read again until it holds the item. A page
 * loaded again is signed out on the seeded stack, so each reading opens the list's address as the person again.
 */
async function untilListed(page: Page, subject: string) {
  await expect(async () => {
    await openAs(page, '/records/due');
    await expect(airframeOf(page, subject)).toHaveCount(1, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
}

// The first four read the records the first one imports as Alpha Dispatch, so they run in order, on the seeded stack
// only; the last one needs a database without the seed and stands apart, so that it still runs there.
test.describe('with the example pack adopted by Alpha Dispatch', () => {
  test.describe.configure({ mode: 'serial' });
  test.beforeEach(async ({ request }) => {
    const seeded = await request.get(`${api}/v1/me`, {
      headers: { authorization: 'Bearer ledger-dev-alpha-operator' },
    });
    test.skip(!seeded.ok(), 'Needs the seeded fictional organizations: Alpha Dispatch adopts the example pack');
  });

  test('an aircraft and its propeller set are recorded through the import form', async ({ page }) => {
    await openAs(page, '/records');
    const area = recordsArea(page);
    await needsThePack(area);
    await importFile(area, 'Aircraft inspection', 'aircraft.inspection.csv', files.inspections);
    await importFile(area, 'Aircraft time in service', 'aircraft.time-in-service.csv', files.totals);
    await importFile(area, 'Life-limited part', 'component.life-limit.csv', files.parts);
  });

  test('the list opens from Records at its own address, with the days and hours left, and narrows by days', async ({
    page,
  }) => {
    // The worker evaluates the rules after the import; the list is read until it holds the aircraft.
    test.setTimeout(120_000);
    await openAs(page, '/records');
    const area = recordsArea(page);
    await needsThePack(area);
    await area
      .getByRole('navigation', { name: 'Records lists', exact: true })
      .getByRole('button', { name: 'Coming due', exact: true })
      .click();
    await expect(page).toHaveURL(/\/records\/due$/);
    await expect(page).toHaveTitle('Coming due · Records · Ledger');
    const list = page.getByTestId('coming-due-page');
    await expect(list.getByRole('heading', { level: 2, name: 'Coming due', exact: true })).toBeVisible();
    await untilListed(page, aircraft);

    const row = airframeOf(list, aircraft);
    await expect(row).toHaveAttribute('data-passed', 'no');
    await expect(row.getByRole('rowheader')).toContainText(aircraft);
    await expect(row.getByRole('cell').nth(0)).toContainText(AIRFRAME_RULE);
    // 20 days from now, counted on the organization's calendar, so a day either way as the day turns.
    await expect(row.getByRole('cell').nth(1)).toHaveText(/^due \d{4}-\d{2}-\d{2}, in (19|20|21) days$/);
    await expect(row.getByRole('cell').nth(2)).toContainText('60 h left: 100 h in service, due at 160 h');
    // No flight is on file since the recorded total, and the row says the figure is as of that total.
    await expect(row.getByRole('cell').nth(2)).toContainText(
      'No later record is counted, so the figure is as of that total.',
    );
    const part = itemOf(list, propellers);
    await expect(part.getByRole('rowheader')).toContainText(`component on ${aircraft}`);
    await expect(part.getByRole('cell').nth(2)).toContainText('50 h left: 150 h, due at 200 h');
    await expect(list.getByTestId('coming-due-basis')).toContainText(
      'This is not a list of findings, and nothing here says whether an aircraft may fly.',
    );

    // Within five days: the aircraft, due in twenty, is left out, and the page says how many were.
    await list.getByLabel('Due within days', { exact: true }).fill('5');
    await list.getByRole('button', { name: 'Show', exact: true }).click();
    await expect(page).toHaveURL(/\/records\/due\?days=5$/);
    await expect(list.getByTestId('coming-due-filters')).toHaveText(
      'Showing what is due within 5 days by date. What has passed is always listed.',
    );
    await expect(itemOf(list, aircraft)).toHaveCount(0);
    await expect(list.getByTestId('coming-due-left-out')).toBeVisible();
    // The address alone names the filtered list, opened afresh.
    await openAs(page, '/records/due?days=5');
    await expect(list.getByLabel('Due within days', { exact: true })).toHaveValue('5');
    await expect(itemOf(list, aircraft)).toHaveCount(0);
    await list.getByRole('link', { name: 'Show everything', exact: true }).click();
    await expect(page).toHaveURL(/\/records\/due$/);
    await expect(airframeOf(list, aircraft)).toHaveCount(1);

    // On paper: the list without the screen's filter form.
    await page.emulateMedia({ media: 'print' });
    await expect(list.getByRole('form', { name: 'Narrow the list', exact: true })).toBeHidden();
    await expect(airframeOf(list, aircraft)).toBeVisible();
    await page.emulateMedia({ media: 'screen' });
  });

  test('an aircraft’s file lists what comes due on it and on the parts read for it', async ({ page }) => {
    await openAs(page, '/records');
    await needsThePack(recordsArea(page));
    await openAs(page, `/records/aircraft/${aircraft}`);
    const file = page.getByTestId('subject-file');
    const due = file.getByRole('region', { name: 'Coming due on this subject', exact: true });
    await expect(due.getByRole('heading', { level: 3, name: 'Coming due', exact: true })).toBeVisible();
    await expect(airframeOf(due, aircraft)).toHaveCount(1);
    await expect(itemOf(due, propellers)).toHaveCount(1);
    await expect(airframeOf(due, aircraft).getByRole('cell').nth(2)).toContainText('60 h left');
    await expect(itemOf(due, propellers).getByRole('cell').nth(2)).toContainText('50 h left');
    await due.getByRole('link', { name: 'Everything coming due', exact: true }).click();
    await expect(page).toHaveURL(/\/records\/due$/);
  });

  test('on a phone each item is a block with its labels, and nothing runs past the screen', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openAs(page, '/records/due');
    const list = page.getByTestId('coming-due-page');
    await expect(list.getByRole('heading', { level: 2, name: 'Coming due', exact: true })).toBeVisible();
    // The list is read first: what it rests on is said under it once it is, or that no adopted rule states a due date.
    await expect(list.getByTestId('coming-due-basis').or(list.getByTestId('coming-due-no-rule')).first()).toBeVisible();
    const rows = airframeOf(list, aircraft);
    test.skip((await rows.count()) === 0, 'Needs examples/maintenance-program loaded and adopted');
    const header = (await rows.getByRole('rowheader').boundingBox())!;
    const byDate = (await rows.getByRole('cell').nth(1).boundingBox())!;
    // Stacked: the date stands under the aircraft, not beside it.
    expect(byDate.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    // The table's caption is a line of its own, not a column as narrow as a cell.
    expect((await list.locator('caption').first().boundingBox())!.width).toBeGreaterThan(300);
  });
});

test('the Records home of an organization with no order source shows the soonest and leads to the list', async ({
  page,
}) => {
  test.skip(!newOrganizationToken, 'Set LEDGER_BROWSER_NEW_ORGANIZATION_TOKEN to a token pnpm org:create printed');
  await page.goto('/');
  const field = page.getByLabel('Development token', { exact: true });
  const disclosure = page.getByText('Use a development token', { exact: true });
  await expect(field.or(disclosure).first()).toBeVisible();
  if (await disclosure.count()) await disclosure.click();
  await field.fill(newOrganizationToken!);
  await page.getByRole('button', { name: 'Open with this token', exact: true }).click();
  await expect(page).toHaveURL(/\/(setup|flights)$/);
  if (page.url().endsWith('/setup')) await page.getByRole('link', { name: 'Flights', exact: true }).click();
  const card = page.getByTestId('records-home').getByRole('region', { name: 'Coming due', exact: true });
  await expect(card.getByRole('heading', { level: 3, name: 'Coming due', exact: true })).toBeVisible();
  // With no such rule adopted the card says so; with one, it lists at most three and leads to the whole list.
  const noRule = card.getByTestId('coming-due-no-rule');
  const open = card.getByTestId('coming-due-open');
  await expect(noRule.or(open).first()).toBeVisible();
  test.skip((await noRule.count()) > 0, 'Needs examples/maintenance-program adopted by the new organization');
  expect(await card.getByTestId('coming-due-item').count()).toBeLessThanOrEqual(3);
  await open.getByRole('link', { name: 'Everything coming due', exact: true }).click();
  await expect(page).toHaveURL(/\/records\/due$/);
  await expect(page.getByTestId('coming-due-page')).toBeVisible();
});
