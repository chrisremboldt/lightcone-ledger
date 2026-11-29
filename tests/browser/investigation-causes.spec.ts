import { test, expect, type Page } from '@playwright/test';
import { openAccount } from './account-fixture.js';

/**
 * An investigation walked on the screens from a safety report to a checked action (docs/design/assurance-records.md):
 * its causes and contributing factors, a finding that names the causes behind it, an action that names the cause it
 * addresses, the signature that binds them, the closing, a check that found the action had not had its effect, and
 * the further action that follows it. For a new organization made with `pnpm org:create`; its
 * people sign in through the test issuer, so it needs a stack of its own, set up as first-day-safety.spec.ts
 * describes, on a database no other spec that signs in through the issuer used:
 *
 *   pnpm test-issuer
 *   LEDGER_OIDC_ISSUER=http://127.0.0.1:4010 LEDGER_OIDC_CLIENT_ID=ledger-local pnpm dev
 *   LEDGER_OIDC_ISSUER=http://127.0.0.1:4010 LEDGER_OIDC_CLIENT_ID=ledger-local pnpm org:create \
 *     --name "Example Ridge Survey" --time-zone America/Denver --admin "Test Administrator" \
 *     --sign-in-issuer http://127.0.0.1:4010 --sign-in-subject test-administrator
 *   LEDGER_BROWSER_TEST_ISSUER=http://127.0.0.1:4010 pnpm test:browser investigation-causes
 */
const issuer = process.env.LEDGER_BROWSER_TEST_ISSUER;

async function signInAs(page: Page, person: string) {
  await page.goto('/');
  await page.getByRole('button', { name: `Sign in through ${new URL(issuer!).host}` }).click();
  await expect(page.getByRole('heading', { name: 'Test issuer' })).toBeVisible();
  await page.getByRole('link', { name: person, exact: true }).click();
  await openAccount(page);
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.keyboard.press('Escape');
}

async function openSafety(page: Page) {
  await page.getByRole('link', { name: 'Safety', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'What needs attention' })).toBeVisible();
}

/** Ticks boxes for a person on the People screen and saves. */
async function grant(page: Page, name: string, labels: string[]) {
  await page.getByRole('link', { name: 'People', exact: true }).click();
  const area = page.getByRole('main', { name: 'People' });
  await area
    .getByRole('complementary', { name: 'People list' })
    .getByRole('button', { name: new RegExp(name) })
    .click();
  const person = area.getByRole('form', { name: `What ${name} may do` });
  for (const label of labels) await person.getByLabel(label, { exact: true }).check();
  await person.getByRole('button', { name: 'Save what they may do' }).click();
  await expect(area.getByText(`What ${name} may do was changed. The change is recorded.`)).toBeVisible();
  await page.getByRole('link', { name: 'Flights', exact: true }).click();
}

/** Signs on the signing screen: reviewed, a rationale, and a fresh sign-in at the issuer in its own window. */
async function sign(page: Page, rationale: string, person: string) {
  const form = page.getByRole('form', { name: 'Sign', exact: true });
  await form.getByLabel('I have reviewed the content and the intent statement.', { exact: true }).check();
  await form.getByRole('textbox').first().fill(rationale);
  const popup = page.waitForEvent('popup');
  await form.getByRole('button', { name: 'Confirm it’s you', exact: true }).click();
  await (await popup).getByRole('link', { name: person, exact: true }).click();
  await expect(form.getByText(/You signed in again at/)).toBeVisible();
  await form.getByRole('button', { name: 'Sign the record', exact: true }).click();
}

/** A calendar day counted from today in the organization's zone, America/Denver, as its screens read dates. */
function day(offset: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver' }).format(Date.now() + offset * 86_400_000);
}

test.skip(!issuer, 'Set LEDGER_BROWSER_TEST_ISSUER to run against a stack configured with the test issuer');

test('an investigation from a safety report records its causes, an action against one of them, its closing and a check of its effect', async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInAs(page, 'Test Administrator');
  await grant(page, 'Test Administrator', ['Read safety reports, including who reported']);

  // The safety report the investigation starts from.
  await openSafety(page);
  await page.getByRole('button', { name: /^Safety reports/ }).click();
  const report = page.getByRole('form', { name: 'Record a safety report' });
  await report.getByLabel('Short title', { exact: true }).fill('Hard landing at the north pad');
  await report.getByLabel('What was reported', { exact: true }).fill('RIDGE-AC-1 landed hard at the north pad.');
  await report.getByLabel('How it was received').selectOption({ label: 'By phone' });
  await report.getByRole('button', { name: 'Record report', exact: true }).click();
  const record = page.getByTestId('sms-record');
  await expect(record.getByRole('button', { name: 'Read the report', exact: true })).toBeVisible();

  // The investigation: the kind of record selects the form's fields, causes among them.
  await page.getByRole('button', { name: /^Safety assurance/ }).click();
  await page.getByRole('button', { name: 'Record a safety assurance record', exact: true }).click();
  const form = page.getByRole('form', { name: 'Record a safety assurance record', exact: true });
  await expect(form.getByRole('group', { name: 'Causes and contributing factors', exact: true })).toHaveCount(0);
  await form
    .getByLabel('Kind of record', { exact: true })
    .selectOption({ label: 'Investigation of an incident or accident' });
  const causes = form.getByRole('group', { name: 'Causes and contributing factors', exact: true });
  await expect(causes).toBeVisible();
  await form.getByLabel('Title', { exact: true }).fill('Hard landing of RIDGE-AC-1');
  await form.getByLabel('Performed on', { exact: true }).fill(day(0));
  await form.getByLabel('When the occurrence happened', { exact: true }).fill(day(-1));
  // The label ends with its note, so it is matched from its start; the one report on file is the second option.
  await form.getByLabel(/^Safety report it started from \(optional\)/).selectOption({ index: 1 });
  await form.getByLabel('What it covered', { exact: true }).fill('The hard landing of RIDGE-AC-1 at the north pad.');
  await form.getByLabel('What it looked at', { exact: true }).fill('The flight record and the battery log.');
  await causes.getByRole('button', { name: 'Add a cause or contributing factor', exact: true }).click();
  await causes
    .getByLabel('Statement of C1', { exact: true })
    .fill('The battery was below the stated minimum at takeoff.');
  await causes.getByRole('button', { name: 'Add a cause or contributing factor', exact: true }).click();
  // A label that wraps its select is matched by the select's name: the label's own text runs on into the options.
  await causes
    .getByRole('combobox', { name: 'Kind of C2', exact: true })
    .selectOption({ label: 'Contributing factor' });
  await causes
    .getByLabel('Statement of C2', { exact: true })
    .fill('The preflight checklist has no line for the battery level.');
  await form.getByRole('button', { name: 'Add a finding', exact: true }).click();
  await form.getByLabel('Finding F1', { exact: true }).fill('The aircraft took off with a battery at 31 percent.');
  const behind = form.getByRole('group', { name: 'Causes behind finding F1 (optional)', exact: true });
  await behind.getByRole('checkbox', { name: 'C1', exact: true }).check();
  await behind.getByRole('checkbox', { name: 'C2', exact: true }).check();
  await form.getByRole('button', { name: 'Add an action', exact: true }).click();
  await form.getByLabel('Action A1', { exact: true }).fill('Add the battery level to the preflight checklist.');
  await form
    .getByRole('combobox', { name: 'Owner of action A1', exact: true })
    .selectOption({ label: 'Test Administrator' });
  await form.getByLabel('Due date of action A1', { exact: true }).fill(day(7));
  await form.getByLabel('Check the effect of action A1 by (optional)', { exact: true }).fill(day(20));
  await form
    .getByRole('combobox', { name: 'Finding action A1 answers (optional)', exact: true })
    .selectOption({ label: 'F1' });
  await form
    .getByRole('combobox', { name: 'Cause action A1 addresses (optional)', exact: true })
    .selectOption({ label: 'C2' });
  await form.getByRole('button', { name: 'Record as a draft', exact: true }).click();

  await expect(record.getByRole('heading', { name: 'Hard landing of RIDGE-AC-1', level: 2 })).toBeVisible();
  await expect(record.getByTestId('assurance-facts')).toContainText('A safety report, linked below.');
  await expect(record.getByTestId('assurance-cause-C1')).toContainText(
    'The battery was below the stated minimum at takeoff. · Cause · behind F1',
  );
  await expect(record.getByTestId('assurance-cause-C2')).toContainText(
    'Contributing factor · behind F1 · addressed by A1',
  );
  await expect(record.getByTestId('assurance-finding-F1')).toContainText('from C1, C2');
  await expect(record.getByTestId('assurance-action-A1')).toContainText('answers F1 · addresses C2');
  await expect(record.getByTestId('assurance-action-A1')).toContainText('Set when signed');

  // The person signing is shown the causes; the signature binds them with the rest of the version.
  await page.getByRole('button', { name: 'Review and sign', exact: true }).click();
  const signing = page.getByTestId('sms-signing');
  await expect(signing).toContainText('Causes and contributing factors');
  await expect(signing).toContainText(
    'The preflight checklist has no line for the battery level. · Contributing factor',
  );
  await sign(page, 'The investigation as it was done.', 'Test Administrator');
  await expect(record.getByTestId('assurance-facts')).toContainText('Version 1 signed');

  // The action is closed with what was done, and still names the cause it addressed.
  await record.getByRole('button', { name: 'Close action A1', exact: true }).click();
  const close = record.getByRole('form', { name: 'Close action A1', exact: true });
  await close
    .getByLabel('What was done', { exact: true })
    .fill('Both checklists now have a line for the battery level.');
  await close.getByRole('button', { name: 'Close action A1', exact: true }).click();
  await expect(record.getByTestId('assurance-action-A1')).toContainText('Closed by Test Administrator');
  await expect(record.getByTestId('assurance-action-A1')).toContainText('addresses C2');
  await expect(record.getByTestId('assurance-action-A1')).toContainText(
    `Effect to be checked by ${day(20)}, by Test Administrator`,
  );

  // The Safety home lists the check under the person who makes it, beside the actions due.
  await page.getByRole('button', { name: /^Safety home/ }).click();
  const checksDue = page.getByRole('region', { name: 'Checks of an action’s effect due', exact: true });
  await expect(checksDue.getByRole('heading', { name: 'Test Administrator', exact: true })).toBeVisible();
  await expect(checksDue.getByRole('button').first()).toContainText(
    'A1 · Add the battery level to the preflight checklist.',
  );
  await checksDue.getByRole('button').first().click();

  // The check: what was looked at and what it showed. The closed action stays as it was closed.
  await record.getByRole('button', { name: 'Record a check of action A1', exact: true }).click();
  const check = record.getByRole('form', { name: 'Record a check of action A1', exact: true });
  await check.getByLabel('What you looked at', { exact: true }).fill('Ten checklists of the following fortnight.');
  await expect(check.getByRole('button', { name: 'Record the check of action A1', exact: true })).toBeDisabled();
  await check
    .getByRole('combobox', { name: 'What it showed', exact: true })
    .selectOption({ label: 'Did not have the effect intended' });
  await check.getByRole('button', { name: 'Record the check of action A1', exact: true }).click();
  const checked = record.getByTestId('assurance-action-A1');
  await expect(checked.getByTestId('assurance-check-A1')).toContainText(
    'by Test Administrator: Did not have the effect intended. Looked at: Ten checklists of the following fortnight.',
  );
  await expect(checked).toContainText('Closed by Test Administrator');
  await expect(record.getByTestId('assurance-facts')).toContainText('Version 1 signed');
  await expect(record.getByRole('button', { name: 'Record a check of action A1', exact: true })).toHaveCount(0);

  // A further action, linked to the first, in the record's next version.
  await record.getByRole('button', { name: 'Set a further action after A1', exact: true }).click();
  const revise = page.getByRole('form', { name: 'Revise the safety assurance record', exact: true });
  await expect(
    revise.getByRole('combobox', { name: 'Earlier action that action A2 follows (optional)', exact: true }),
  ).toHaveValue('A1');
  await revise.getByLabel('Action A2', { exact: true }).fill('Brief each crew on the new checklist line.');
  await revise
    .getByRole('combobox', { name: 'Owner of action A2', exact: true })
    .selectOption({ label: 'Test Administrator' });
  await revise.getByLabel('Due date of action A2', { exact: true }).fill(day(14));
  await revise.getByRole('button', { name: 'Record the new version', exact: true }).click();
  await expect(record.getByTestId('assurance-action-A2')).toContainText('follows A1');
  await expect(record.getByTestId('assurance-action-A2')).toContainText('Set when signed');
  await expect(record.getByTestId('assurance-action-A1')).toContainText('Closed by Test Administrator');

  // An audit lists no causes: the same form for another kind of record does not ask for them. The open record has
  // a button back to its list under the same words, so the list's own button is the one that is current.
  await page.getByRole('button', { name: /^Safety assurance \d+$/ }).click();
  await page.getByRole('button', { name: 'Record a safety assurance record', exact: true }).click();
  await form
    .getByLabel('Kind of record', { exact: true })
    .selectOption({ label: 'Audit of operational processes and systems' });
  await expect(form.getByRole('group', { name: 'Causes and contributing factors', exact: true })).toHaveCount(0);
});
