import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

// A short audit run from the example question list (examples/audit-question-list, docs/design/audit-question-lists.md):
// chosen when the audit is opened, saved part way, answered, a finding recorded from a question, signed, and printed
// with every question, its answer and what was not looked at. It needs the seeded stack with the example pack loaded
// and adopted by Fictional Valley Power:
//   pnpm pack:build examples/audit-question-list --out .local/packs
//   set LEDGER_PACKS_DIR to the full path of .local/packs, then start pnpm dev
//   pnpm ledger packs adopt example-ridge-audits --mode active --from <today> --until <a year on> --reason "Browser test"
//     with the development token of its safety manager, ledger-dev-utility-safety, as LEDGER_TOKEN: the one person
//     of the seeded Fictional Valley Power who may adopt a pack
// Without it, the list is not offered and the test skips.
const LIST = 'Operations audit question list (an invented example), version 1';

async function openAs(page: Page, person: 'safety' | 'executive') {
  await page.goto('/');
  await page.getByRole('radio', { name: 'Fictional Valley Power', exact: true }).check();
  await page.getByLabel('Person').selectOption(person);
  await page.getByRole('button', { name: 'Open operations' }).click();
  await expect(page.getByRole('heading', { name: 'What needs attention' })).toBeVisible();
}

/** A calendar day counted from today in UTC; yesterday there is not in the future in any organization's zone. */
function day(offset: number): string {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
}

test('an audit is run from the example question list, signed, and printed with what was not looked at', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const title = `Operations audit ${randomUUID().slice(0, 8)}`;
  await openAs(page, 'safety');
  await page.getByRole('button', { name: /^Safety assurance/ }).click();
  await page.getByRole('button', { name: 'Record a safety assurance record', exact: true }).click();
  const form = page.getByRole('form', { name: 'Record a safety assurance record', exact: true });
  await form
    .getByLabel('Kind of record', { exact: true })
    .selectOption({ label: 'Audit of operational processes and systems' });
  // The label ends with its note, so it is matched from its start.
  const lists = form.getByLabel(/^Question list \(optional\)/);
  await expect(lists.locator('option').first()).toHaveText('No list');
  await expect(form.getByText(/^(No pack your organization|The record copies the list)/)).toBeVisible();
  // The note changes once the lists are read; only then is the list of options the whole one.
  await page.waitForLoadState('networkidle');
  const offered = await lists.locator('option').allTextContents();
  test.skip(!offered.includes(LIST), 'Needs examples/audit-question-list loaded and adopted (see above)');

  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByLabel('Performed on', { exact: true }).fill(day(-1));
  await form.getByLabel('What it covered', { exact: true }).fill('The inspection operation, the last six months.');
  await form.getByLabel('What it looked at', { exact: true }).fill('Ten flight records and the battery log.');
  await lists.selectOption({ label: LIST });
  // A label that wraps its select is matched by the select's name: the label's own text runs on into the options.
  const questions = form.getByTestId('assurance-questions-form');
  await expect(questions.getByRole('heading', { name: 'Before the flight', exact: true })).toBeVisible();
  await questions
    .getByRole('combobox', { name: 'Answer to Q1', exact: true })
    .selectOption({ label: 'Looked at, nothing found' });
  await questions
    .getByRole('combobox', { name: 'Answer to Q3', exact: true })
    .selectOption({ label: 'Looked at, something found' });
  await questions.getByLabel('Note on Q3 (optional)', { exact: true }).fill('Two batteries are not in the log.');
  // Saved part way: four questions have no answer yet.
  await form.getByRole('button', { name: 'Record as a draft', exact: true }).click();

  const record = page.getByTestId('sms-record');
  await expect(record.getByRole('heading', { name: title, level: 2 })).toBeVisible();
  const answers = record.getByTestId('assurance-questions');
  await expect(answers).toContainText(`Run from ${LIST}`);
  await expect(answers.getByTestId('assurance-question-Q1')).toContainText('Looked at, nothing found');
  await expect(answers.getByTestId('assurance-question-Q2')).toContainText('Not answered yet');
  await expect(answers.getByTestId('assurance-questions-waiting')).toContainText(
    'Questions Q2, Q4, Q5, Q6 have no answer.',
  );
  await expect(answers.getByTestId('assurance-questions-waiting')).toContainText(
    'Question Q3 says something was found. Record the finding and link it to the question.',
  );

  // Revised: the rest answered, one of them not looked at, and the finding recorded from its question.
  await page.getByRole('button', { name: 'Record a new version', exact: true }).click();
  const revise = page.getByRole('form', { name: 'Revise the safety assurance record', exact: true });
  await expect(revise.getByLabel(/^Question list \(optional\)/)).toHaveCount(0);
  const again = revise.getByTestId('assurance-questions-form');
  await again
    .getByRole('combobox', { name: 'Answer to Q2', exact: true })
    .selectOption({ label: 'Looked at, nothing found' });
  await again.getByRole('combobox', { name: 'Answer to Q4', exact: true }).selectOption({ label: 'Not looked at' });
  await again
    .getByLabel('Note on Q4 (optional)', { exact: true })
    .fill('The inspection records were at the other site.');
  await again
    .getByRole('combobox', { name: 'Answer to Q5', exact: true })
    .selectOption({ label: 'Looked at, nothing found' });
  await again
    .getByRole('combobox', { name: 'Answer to Q6', exact: true })
    .selectOption({ label: 'Does not apply here' });
  await again.getByRole('button', { name: 'Add a finding from Q3', exact: true }).click();
  await revise.getByLabel('Finding F1', { exact: true }).fill('Two batteries in use are not in the battery log.');
  await expect(
    revise.getByRole('combobox', { name: 'Question finding F1 came from (optional)', exact: true }),
  ).toHaveValue('Q3');
  await revise.getByRole('button', { name: 'Record the new version', exact: true }).click();
  await expect(answers.getByTestId('assurance-questions-waiting')).toHaveCount(0);
  await expect(answers.getByTestId('assurance-question-Q3')).toContainText('finding F1');
  await expect(record.getByTestId('assurance-finding-F1')).toContainText('from question Q3');
  const notLookedAt = record.getByTestId('assurance-not-looked-at');
  await expect(notLookedAt.getByRole('listitem')).toHaveCount(1);
  await expect(notLookedAt).toContainText('Q4');
  await expect(notLookedAt).toContainText('The inspection records were at the other site.');

  // The accountable executive is shown the questions, the answers and what was not looked at, and signs.
  await openAs(page, 'executive');
  await page.getByRole('button', { name: /^Safety assurance/ }).click();
  await page
    .getByLabel('Safety assurance records', { exact: true })
    .getByRole('button', { name: new RegExp(title) })
    .click();
  await page.getByRole('button', { name: 'Review and sign', exact: true }).click();
  const signing = page.getByTestId('sms-signing');
  await expect(signing.getByTestId('assurance-not-looked-at')).toContainText('Q4');
  await expect(signing.getByTestId('assurance-question-Q6')).toContainText('Does not apply here');
  const sign = page.getByRole('form', { name: 'Sign', exact: true });
  await sign.getByLabel('I have reviewed the content and the intent statement.', { exact: true }).check();
  await sign.getByRole('textbox').first().fill('The audit as it was done.');
  await sign.getByLabel('Fixture credential', { exact: true }).fill('ledger-dev-utility-executive');
  await sign.getByRole('button', { name: 'Confirm it’s you', exact: true }).click();
  await expect(sign.getByText(/Confirmed\. Sign within five minutes/)).toBeVisible();
  await sign.getByRole('button', { name: 'Sign the record', exact: true }).click();
  await expect(record.getByTestId('assurance-facts')).toContainText('Version 2 signed');

  // The printed page lists every question with its answer, then what was not looked at as a list of its own.
  await page.emulateMedia({ media: 'print' });
  for (const id of ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6'])
    await expect(record.getByTestId(`assurance-question-${id}`)).toBeVisible();
  await expect(record.getByRole('heading', { name: 'Not looked at', exact: true })).toBeVisible();
  await expect(record.getByTestId('assurance-not-looked-at').getByRole('listitem')).toHaveCount(1);
  await page.emulateMedia({ media: 'screen' });
});
