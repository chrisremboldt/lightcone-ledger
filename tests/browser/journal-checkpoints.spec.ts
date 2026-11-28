import { test, expect } from '@playwright/test';

// Journal checkpoints on the seeded stack, which has no signing key: every place that would show a checkpoint says
// so in the same words, and none is silent. A stack with LEDGER_CHECKPOINT_KEY and LEDGER_CHECKPOINT_ORIGIN set
// shows the latest checkpoint and each one to save instead; that part is exercised by
// tests/integration/journal-checkpoints.integration.test.ts and is not run here.
const NO_KEY = 'No checkpoint: this deployment has no signing key.';

test('a deployment with no signing key says so on the journal panel and on a produced set', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('radio', { name: 'Alpha Dispatch', exact: true }).check();
  await page.getByRole('button', { name: 'Open operations' }).click();
  await page.getByRole('link', { name: 'Records', exact: true }).click();
  const area = page.getByRole('main', { name: 'Operator records' });

  const lists = area.getByRole('navigation', { name: 'Records lists' });
  await lists.getByRole('button', { name: 'Produced records', exact: true }).click();
  const panel = page.getByTestId('journal-checkpoints');
  await expect(panel.getByRole('heading', { name: 'Journal checkpoints', exact: true })).toBeVisible();
  await expect(panel.getByTestId('journal-checkpoints-statement')).toHaveText(NO_KEY);
  // No list of checkpoints and nothing to save: there are none.
  await expect(panel.getByTestId('journal-checkpoint')).toHaveCount(0);

  // A produced set says the same where its proof would be offered.
  await lists.getByRole('button', { name: 'Produce records', exact: true }).click();
  const form = area.getByRole('form', { name: 'Produce records' });
  await form.getByLabel('Reason', { exact: true }).fill('Checking what a produced set says about checkpoints');
  await form.getByLabel('Requested by', { exact: true }).fill('Inspector, regional office');
  await form.getByRole('button', { name: 'Produce records', exact: true }).click();
  const produced = page.getByTestId('record-production');
  await expect(produced).toBeVisible();
  await produced.getByRole('link', { name: 'Open this set, to make a link to it', exact: true }).click();
  const proof = page.getByTestId('produced-set').getByTestId('journal-proof');
  await expect(proof).toHaveAttribute('data-state', 'none');
  await expect(proof).toContainText(NO_KEY);
  await expect(proof.getByRole('button', { name: 'Download journal proof', exact: true })).toHaveCount(0);
});

test('an administrator can ask for checkpoints to be posted to the webhook, and the panel says whether they are', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('radio', { name: 'Alpha Dispatch', exact: true }).check();
  await page.getByRole('button', { name: 'Open operations' }).click();
  await page.getByRole('link', { name: 'People', exact: true }).click();
  await page.getByRole('link', { name: 'Notices sent', exact: true }).click();
  await page.getByRole('navigation', { name: 'Notices' }).getByRole('link', { name: 'Webhook', exact: true }).click();
  const form = page.getByRole('form', { name: 'Set the webhook' });
  await form.getByLabel('Address to post notices to', { exact: true }).fill('http://127.0.0.1:4002/_notices/webhook');
  await form.getByLabel('Send checkpoints too', { exact: true }).check();
  await form.getByRole('button', { name: /^Set (the webhook|it again with a new secret)$/ }).click();
  await expect(page.getByTestId('webhook-checkpoints')).toHaveText(
    'Each signed checkpoint of your journal is posted here too',
  );
  // Set again without the tick, it posts notices only.
  await form.getByLabel('Send checkpoints too', { exact: true }).uncheck();
  await form.getByRole('button', { name: 'Set it again with a new secret', exact: true }).click();
  await expect(page.getByTestId('webhook-checkpoints')).toHaveText('Not posted here: only notices are');
});
