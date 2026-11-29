import { test, expect } from '@playwright/test';

// What a publisher has listed since the text a pack quotes, on the Rules screen
// (docs/design/published-text-changes.md). It needs a stack of its own, and skips on the seeded one:
//   1. Start pnpm dev with EMULATOR_PUBLISHED_TEXT_SCENE=changed, so the emulators serve their invented later
//      documents and versions beside the recorded ones. Nobody published them.
//   2. As Alpha Dispatch, adopt "Part 108 NPRM checks (shadow only)" version 3 in shadow (tests/browser/rules.spec.ts
//      does, when run first).
//   3. Issue a credential for a source that may submit inputs, with observation grants for
//      published-text.amendment, published-text.document and published-text.read under one source id:
//        pnpm credential:issue --organization tenant-alpha --by principal-alpha-operator \
//          --for "Fictional publisher reader" --label "<a label>" --add source --capability input:write \
//          --grant published-text:published-text.amendment --grant published-text:published-text.document \
//          --grant published-text:published-text.read
//   4. With that credential as LEDGER_API_CREDENTIAL, run each adapter until it logs its first summary with nothing
//      queued, then stop it:
//        pnpm adapter:run published-register-documents --api-url http://127.0.0.1:4000 \
//          --credential-label "<the credential's label>" --service-url http://127.0.0.1:4002 \
//          --publications "RIN:2120-AL82;DOCKET:FAA-2025-1908;14CFR108@2025-08-07"
//        pnpm adapter:run published-code-amendments --api-url http://127.0.0.1:4000 \
//          --credential-label "<the credential's label>" --service-url http://127.0.0.1:4002 \
//          --publications "14CFR108@2025-08-07"
//      pnpm ledger coverage --pack ledger.part108-nprm prints both --publications values.
test('the Rules screen says what the publishers have listed since the proposal a pack quotes', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('radio', { name: 'Alpha Dispatch', exact: true }).check();
  await page.getByRole('button', { name: 'Open operations' }).click();
  await page.getByRole('link', { name: 'Rules', exact: true }).click();
  const area = page.getByRole('main', { name: 'Rules and findings' });
  const adopted = area.getByTestId('adoption').filter({ hasText: 'Part 108 NPRM checks (shadow only) · version 3' });
  await expect(area.getByTestId('organization-coverage')).toBeVisible();
  test.skip((await adopted.count()) === 0, 'Needs the Part 108 pack adopted (see above)');
  const coverage = adopted.getByTestId('rule-coverage');
  const published = coverage.getByTestId('rule-published-text');
  await expect(published).toBeVisible();
  const lines = published.getByTestId('rule-published-text-line');
  await expect(lines).toHaveCount(2);
  const register = (await lines.nth(0).textContent()) ?? '';
  test.skip(
    register.includes('No read of the Federal Register is on file') || !register.includes('later documents'),
    'Needs both adapters run once against the emulators’ changed scene (see above)',
  );

  // The rulemaking the pack quotes, and when the Federal Register was last read: no sentence without the read.
  await expect(lines.nth(0)).toHaveText(
    /^Published text: a proposed rule, Federal Register document 2025-14992 of 7 August 2025 \(RIN 2120-AL82, docket FAA-2025-1908\)\. The Federal Register was last read on \d{1,2} \w+ \d{4}, \d{2}:\d{2} \S+ and lists \d+ later documents for this rulemaking, below\.$/,
  );
  await expect(lines.nth(1)).toHaveText(
    /^The Code of Federal Regulations was last read on \d{1,2} \w+ \d{4}, \d{2}:\d{2} \S+ and lists 2 sections of 14 CFR Part 108 that this pack quotes from the proposal, marked below\.$/,
  );

  // A document of the publisher's type Rule is raised with its action line quoted; a reopening is only listed.
  const raised = published.getByTestId('rule-published-rule-document');
  await expect(
    raised.filter({
      hasText: 'On 14 May 2027 the Federal Register published a document of type Rule in this rulemaking.',
    }),
  ).toHaveText(
    'On 14 May 2027 the Federal Register published a document of type Rule in this rulemaking. Its action line reads “Final rule.” It states an effective date of 13 July 2027. This pack quotes the proposal of 7 August 2025.',
  );
  await expect(raised.filter({ hasText: 'reopening of comment period' })).toHaveCount(0);
  const documents = published.getByRole('list', { name: 'Later documents for this rulemaking', exact: true });
  await expect(
    documents.getByRole('link', {
      name: '20 January 2027 · Proposed Rule · “Notice of proposed rulemaking; reopening of comment period.”',
      exact: true,
    }),
  ).toHaveAttribute('href', /^https:\/\/www\.federalregister\.gov\/documents\/2027\/01\/20\/2027-90001\//);
  await expect(documents.getByRole('link', { name: '14 May 2027 · Rule · “Final rule.”', exact: true })).toBeVisible();

  // Beside each rule quoting a section the Code now holds: the line, in a fold that opens by itself. On a stack with
  // no aircraft on record the section's rules count nothing yet and stand under "Nothing counted yet"; with one on
  // record they stand under the section's own heading, whose counts then name the changed text.
  const row = coverage.locator('[data-testid="rule-coverage-row"][data-rule="ledger.nprm.108.40.a.1"]');
  const fold = row.locator('xpath=ancestor::details[1]');
  await expect(fold).toHaveAttribute('open', '');
  if ((await fold.getAttribute('data-testid')) === 'rule-coverage-section') {
    await expect(fold).toHaveAttribute('data-section', '108.40');
    await expect(fold.getByTestId('rule-coverage-section-counts')).toContainText('with changed text');
  } else await expect(fold).toHaveAttribute('data-testid', 'rule-coverage-nothing-yet');
  const change = row.getByTestId('rule-text-change');
  await expect(change).toContainText(
    '§ 108.40 is now published in the Code of Federal Regulations, with text dated 13 July 2027. This pack quotes the proposal of 7 August 2025, not that text.',
  );
  await expect(change.getByRole('link', { name: 'Read § 108.40 as of that day', exact: true })).toHaveAttribute(
    'href',
    'https://www.ecfr.gov/on/2027-07-13/title-14/section-108.40',
  );
  // A section whose text the Code does not hold says nothing.
  const untouched = coverage.locator('[data-testid="rule-coverage-section"][data-section="108.165"]');
  await expect(untouched.getByTestId('rule-text-change')).toHaveCount(0);
  // The pack is what it was: in shadow, at the version adopted.
  await expect(adopted.getByText('Shadow: findings recorded, not counted', { exact: true }).first()).toBeVisible();
});
