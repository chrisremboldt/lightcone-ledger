import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

// An organization's report form, the questions on both report forms, classifying a report and the counts by
// classification (docs/design/report-classification.md). Runs on the seeded stack, as the fictional utility: its safety
// manager configures safety records and reads reports, its accountable executive adopts, its pilot does neither.
//
// The tests run in order and share what the first puts on file. The form they adopt stays in force on the stack; a
// second run revises it, adding one classification each time.

test.describe.configure({ mode: 'serial' });

const ORGANIZATION = 'Fictional Valley Power';
const run = randomUUID().slice(0, 8);
const classification = { id: `link_${run}`, label: `Lost link ${run}` };
const second = { id: `battery_${run}`, label: `Battery ${run}` };
const narrative = `The link dropped behind the river towers ${run}`;
const answer = `Two seconds, then it recovered ${run}`;

// Signing in is kept in the page only: an address is opened first and signed in at.
async function openAs(page: Page, person: 'safety' | 'executive' | 'pilot', address = '/') {
  await page.goto(address);
  await page.getByRole('radio', { name: ORGANIZATION, exact: true }).check();
  await page.getByLabel('Person').selectOption(person);
  await page.getByRole('button', { name: 'Open operations' }).click();
}

const formCard = (page: Page) => page.getByRole('region', { name: 'Report form', exact: true });

/** Adds one classification to the editor that is open, at the next free row. */
async function addClassification(page: Page, entry: { id: string; label: string }) {
  const editor = page.locator('form[aria-label="Draft a report form"], form[aria-label="Revise the report form"]');
  const rows = editor.getByTestId('report-form-classification');
  const row = (await rows.count()) + 1;
  await editor.getByRole('button', { name: 'Add a classification', exact: true }).click();
  await expect(rows).toHaveCount(row);
  await editor.getByLabel(`Id of classification ${row}`, { exact: true }).fill(entry.id);
  await editor.getByLabel(`Label of classification ${row}`, { exact: true }).fill(entry.label);
}

test('a safety manager drafts the report form and the accountable executive adopts it by signature', async ({
  page,
}) => {
  await openAs(page, 'safety', '/safety/reports');
  const card = formCard(page);
  await expect(card.getByTestId('report-form-in-force')).toBeVisible();
  // The first run drafts the form; a later run opens the one on file and records its next version.
  const firstRun = (await card.getByRole('button', { name: 'Draft a report form', exact: true }).count()) === 1;
  if (firstRun) {
    await card.getByRole('button', { name: 'Draft a report form', exact: true }).click();
  } else {
    await card.getByRole('button', { name: /^Open the (report form|draft, version \d+)$/ }).click();
    await page.getByRole('button', { name: 'Revise the report form', exact: true }).click();
  }
  const editor = page.locator('form[aria-label="Draft a report form"], form[aria-label="Revise the report form"]');
  // The editor says who will see the questions before anything is saved.
  await expect(editor).toContainText('People who open a reporting link will see these questions.');
  await expect(editor).toContainText('Every question is optional.');
  await addClassification(page, classification);
  await addClassification(page, second);
  if (firstRun) {
    await editor.getByRole('button', { name: 'Add a question', exact: true }).click();
    await editor.getByLabel('Id of question 1', { exact: true }).fill('phase');
    await editor.getByLabel('Words of question 1', { exact: true }).fill('Phase of flight');
    await editor.getByLabel('Id of choice 1 of question 1', { exact: true }).fill('before_flight');
    await editor.getByLabel('Label of choice 1 of question 1', { exact: true }).fill('Before flight');
    await editor.getByLabel('Id of choice 2 of question 1', { exact: true }).fill('in_flight');
    await editor.getByLabel('Label of choice 2 of question 1', { exact: true }).fill('In flight');
    await editor.getByRole('button', { name: 'Add a question', exact: true }).click();
    await editor.getByLabel('Id of question 2', { exact: true }).fill('anything_else');
    await editor.getByLabel('Words of question 2', { exact: true }).fill('Anything else we should know');
    await editor.getByLabel('Kind of question 2', { exact: true }).selectOption('text');
  }
  await editor
    .getByRole('button', { name: firstRun ? 'Save as a draft' : 'Save as a new draft version', exact: true })
    .click();
  // The record's page: a draft until someone with adoption authority signs it. The safety manager has none.
  await expect(page).toHaveURL(/\/safety\/report-forms\/[^/]+$/);
  const address = new URL(page.url()).pathname;
  await expect(page.getByTestId('report-form-classifications')).toContainText(classification.label);
  await expect(page.getByTestId('report-form-questions')).toContainText('Phase of flight');
  await expect(page.getByTestId('adopt-unavailable')).toBeVisible();

  await openAs(page, 'executive', address);
  await page.getByRole('button', { name: 'Review and sign adoption', exact: true }).click();
  await expect(page.getByTestId('sms-intent')).toContainText('I, Morgan Ellis, adopt version');
  await expect(page.getByTestId('sms-intent')).toContainText(
    'People who open a reporting link will see these questions. Every question is optional.',
  );
  const statement = page.getByTestId('report-form-statement');
  await expect(statement).toContainText(classification.label);
  await expect(statement).toContainText('Anything else we should know');
  const sign = page.getByRole('form', { name: 'Sign', exact: true });
  await sign.getByLabel('I have reviewed the content and the intent statement.', { exact: true }).check();
  await sign.getByLabel('Rationale for adopting', { exact: true }).fill('Our report form for the line crews.');
  await sign.getByLabel('Fixture credential', { exact: true }).fill('ledger-dev-utility-executive');
  await sign.getByRole('button', { name: 'Confirm it’s you', exact: true }).click();
  await expect(sign.getByText(/Confirmed\. Sign within five minutes/)).toBeVisible();
  await sign.getByRole('button', { name: 'Sign and adopt', exact: true }).click();
  await expect(page.getByTestId('sms-signature').first()).toContainText('I, Morgan Ellis, adopt version');
  await expect(page.getByTestId('sms-signature').first()).toContainText('adopted');
});

test('a pilot answers the questions signed in, and opening the form sends no request', async ({ page }) => {
  await openAs(page, 'pilot');
  await expect(page.getByRole('heading', { name: 'What needs attention' })).toBeVisible();
  // The questions were read once after sign-in. From here on, nothing is asked for them.
  const asked: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.includes('safety-report') || path.includes('report-form')) asked.push(`${request.method()} ${path}`);
  });
  await page.getByRole('button', { name: 'Report a safety concern', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Report a safety concern' });
  const questions = dialog.getByTestId('report-questions');
  await expect(questions).toContainText('You may leave any of them unanswered.');
  await expect(questions).toContainText('The people cleared to read safety reports read your answers.');
  await expect(dialog.getByLabel('Phase of flight (optional)', { exact: true })).toHaveValue('');
  expect(asked).toEqual([]);
  await dialog.getByLabel('What happened or what you saw', { exact: true }).fill(narrative);
  await dialog.getByLabel('Phase of flight (optional)', { exact: true }).selectOption({ label: 'In flight' });
  await dialog.getByLabel('Anything else we should know (optional)', { exact: true }).fill(answer);
  expect(asked).toEqual([]);
  await dialog.getByRole('button', { name: 'Send report', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Your report is received' })).toBeVisible();
  // The one request is the report itself.
  expect(asked).toEqual(['POST /v1/safety-reports']);
});

test('a reporting link’s page shows the questions and nothing else of the organization, and takes the answers', async ({
  page,
}) => {
  const label = `Substation gate poster ${run}`;
  await openAs(page, 'safety', '/safety/reports');
  const links = page.getByRole('region', { name: 'Reporting links', exact: true });
  const issue = links.getByRole('form', { name: 'Issue a reporting link', exact: true });
  await issue.getByLabel('Label', { exact: true }).fill(label);
  await issue.getByRole('button', { name: 'Issue a reporting link', exact: true }).click();
  const address = (await links.getByTestId('issued-report-link').locator('.safety-report-code').textContent())!.trim();

  await page.goto(address);
  const form = page.getByRole('form', { name: 'Send a safety report', exact: true });
  await expect(form.getByLabel('Phase of flight (optional)', { exact: true })).toBeVisible();
  await expect(form.getByTestId('report-questions')).toContainText('You may leave any of them unanswered.');
  // The page names no organization, no link and no classification.
  const text = (await page.locator('body').textContent()) ?? '';
  for (const absent of [ORGANIZATION, label, classification.label, second.label]) expect(text).not.toContain(absent);
  await form.getByLabel('What happened or what you saw', { exact: true }).fill(`Ground wire across the walkway ${run}`);
  await form.getByLabel('Phase of flight (optional)', { exact: true }).selectOption({ label: 'Before flight' });
  await form.getByRole('button', { name: 'Send report', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your report is received' })).toBeVisible();
});

test('a safety manager reads the answers, classifies the report, changes it and withdraws it', async ({ page }) => {
  await openAs(page, 'safety', '/safety/reports');
  // The newest reports first: the one sent through the link, then the pilot's.
  const rows = page.locator('[aria-label="Recorded safety reports"] [data-testid^="sms-row-"]');
  await expect(rows.first()).toBeVisible();
  await rows.nth(1).click();
  await page.getByRole('button', { name: 'Read the report', exact: true }).click();
  const content = page.getByTestId('report-content');
  await expect(content).toContainText(narrative);
  await expect(content.getByTestId('report-answer')).toHaveCount(2);
  await expect(content).toContainText('In flight');
  await expect(content).toContainText(answer);

  const panel = page.getByTestId('report-classification');
  await expect(panel.getByTestId('report-classified-as')).toHaveText('Not classified yet.');
  const classify = panel.getByRole('form', { name: 'Classify this report', exact: true });
  await classify.getByLabel(classification.label, { exact: true }).check();
  await classify.getByLabel('Note (optional)', { exact: true }).fill('Agreed at the weekly review.');
  await classify.getByRole('button', { name: 'Record the classification', exact: true }).click();
  await expect(panel.getByTestId('report-classified-as')).toContainText(classification.label);
  await expect(panel).toContainText('Agreed at the weekly review.');
  await expect(panel.getByTestId('report-classified-as')).toContainText('Avery Chen');

  // Changing it is another record: the first stays in the history.
  await classify.getByLabel(classification.label, { exact: true }).uncheck();
  await classify.getByLabel(second.label, { exact: true }).check();
  await classify.getByRole('button', { name: 'Record the change', exact: true }).click();
  await expect(panel.getByTestId('report-classified-as')).toContainText(second.label);
  await panel.locator('summary', { hasText: 'Earlier classifications of this report' }).click();
  await expect(panel.getByTestId('report-classification-history')).toContainText(classification.label);

  // Ticking none withdraws it.
  await classify.getByLabel(second.label, { exact: true }).uncheck();
  await classify.getByRole('button', { name: 'Record the change', exact: true }).click();
  await expect(panel.getByTestId('report-classified-as')).toContainText('No classification');
  // The panel is drawn again after each record, with its history folded.
  await panel.locator('summary', { hasText: 'Earlier classifications of this report' }).click();
  await expect(panel.getByTestId('report-classification-history').getByRole('listitem')).toHaveCount(2);

  // Classified again, so the counts below have something to count.
  await classify.getByLabel(classification.label, { exact: true }).check();
  await classify.getByRole('button', { name: 'Record the change', exact: true }).click();
  await expect(panel.getByTestId('report-classified-as')).toContainText(classification.label);
  // The report itself is as it was: received, version 1.
  await expect(content).toContainText(narrative);
});

test('a person cleared to read reports sees the counts by classification, with no download', async ({ page }) => {
  await openAs(page, 'safety', '/reports/safety-reports');
  await expect(page).toHaveTitle('Safety reports by classification · Reports · Ledger');
  const counts = page.getByTestId('safety-report-counts');
  await expect(counts.getByTestId('report-counts-confidential')).toHaveText(
    'These are counts of confidential safety reports, for the people cleared to read them. This reading is retained.',
  );
  const row = counts.getByTestId('classification-count').filter({ hasText: classification.label });
  await expect(row).toHaveCount(1);
  // One report this month under the classification, and the same in its total.
  await expect(row.getByRole('cell').last()).toHaveText('1');
  await expect(counts.getByTestId('unclassified-count')).toBeVisible();
  await expect(counts.getByTestId('received-count')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Print or save as PDF', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /download|csv/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /download|csv/i })).toHaveCount(0);
  // Twelve months are wider than a phone: the table scrolls within its own width, never the page.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(counts.getByTestId('received-count')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(
    0,
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  // The list of reports names the page, and the Safety home says how many reports wait.
  await page
    .getByRole('navigation', { name: 'Reports', exact: true })
    .getByRole('link', { name: 'All reports', exact: true })
    .click();
  await expect(
    page.getByRole('region', { name: 'Safety reports by classification', exact: true }).getByRole('link', {
      name: 'The last twelve months',
      exact: true,
    }),
  ).toBeVisible();
  await openAs(page, 'safety', '/safety');
  await expect(page.getByTestId('reports-to-classify')).toContainText(
    /not classified yet|Every safety report is classified/,
  );
});

test('a person who may not read reports is told the counts and the home part are not theirs to read', async ({
  page,
}) => {
  const asked: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/reports/safety-reports') asked.push(request.url());
  });
  // The same address the safety manager opened.
  await openAs(page, 'pilot', '/reports/safety-reports');
  await expect(page.getByRole('heading', { name: 'Safety reports by classification', exact: true })).toBeVisible();
  await expect(page.getByTestId('report-counts-not-readable')).toHaveText(
    'Safety reports by classification: not yours to read. Reading them needs permission to read safety reports.',
  );
  await expect(page.getByTestId('safety-report-counts')).toHaveCount(0);
  await expect(page.getByTestId('classification-count')).toHaveCount(0);
  // Nothing was asked of Ledger for them, and the page holds no number and no classification.
  expect(asked).toEqual([]);
  const text = (await page.getByRole('main', { name: 'Reports', exact: true }).textContent()) ?? '';
  expect(text).not.toContain(classification.label);
  // The list of reports names the page as not theirs, never as a zero.
  await page
    .getByRole('navigation', { name: 'Reports', exact: true })
    .getByRole('link', { name: 'All reports', exact: true })
    .click();
  await expect(
    page
      .getByRole('region', { name: 'Safety reports by classification', exact: true })
      .getByTestId('report-counts-not-readable'),
  ).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Reports', exact: true }).getByRole('link', {
      name: 'Safety reports by classification',
      exact: true,
    }),
  ).toHaveCount(0);

  await openAs(page, 'pilot', '/safety');
  await expect(page.getByTestId('reports-to-classify-not-readable')).toHaveText(
    'Not yours to read. Reading how safety reports are classified needs permission to read safety reports.',
  );
  await expect(page.getByTestId('reports-to-classify')).toHaveCount(0);
  // A report's page shows them that it was received, and nothing of what it says or is classified as.
  await openAs(page, 'pilot', '/safety/reports');
  await page.locator('[aria-label="Recorded safety reports"] [data-testid^="sms-row-"]').first().click();
  await expect(page.getByTestId('report-unreadable')).toBeVisible();
  await expect(page.getByTestId('report-classification')).toHaveCount(0);
});
