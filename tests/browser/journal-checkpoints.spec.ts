import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

// Journal checkpoints, on either stack. The seeded stack has no signing key: every place that would show a
// checkpoint says so in the same words, and none is silent. A stack started with LEDGER_CHECKPOINT_KEY (or
// LEDGER_CHECKPOINT_KEY_FILE) and LEDGER_CHECKPOINT_ORIGIN shows the checkpoints and offers each to save, and a
// produced set gets its journal proof. Which stack this is comes from the deployment's own page of public keys,
// never from the screen under test.
const api = (process.env.LEDGER_API_URL || 'http://127.0.0.1:4000').replace(/\/$/, '');
const NO_KEY = 'No checkpoint: this deployment has no signing key.';
const RAW_INSTANT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

interface Keys {
  origin: string | null;
  keys: { sha256: string; state: 'current' | 'retired' }[];
}
let keys: Keys;
test.beforeAll(async ({ request }) => {
  keys = (await (await request.get(`${api}/v1/journal/keys`)).json()) as Keys;
});
const signing = () => keys.keys.some((key) => key.state === 'current');

test('a deployment with no signing key says so on the journal panel and on a produced set', async ({ page }) => {
  test.skip(signing(), 'This stack has a signing key; the test beside this one covers it.');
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

test('a deployment with a signing key lists its checkpoints to save and gives a produced set its journal proof', async ({
  page,
}) => {
  test.skip(!signing(), 'This stack has no signing key; the test above covers it.');
  // A checkpoint is signed within about a minute of a production of records.
  test.setTimeout(180_000);
  const current = keys.keys.find((key) => key.state === 'current')!;
  await page.goto('/');
  await page.getByRole('radio', { name: 'Alpha Dispatch', exact: true }).check();
  await page.getByRole('button', { name: 'Open operations' }).click();
  await page.getByRole('link', { name: 'Records', exact: true }).click();
  const area = page.getByRole('main', { name: 'Operator records' });
  const lists = area.getByRole('navigation', { name: 'Records lists' });

  await lists.getByRole('button', { name: 'Produce records', exact: true }).click();
  const form = area.getByRole('form', { name: 'Produce records' });
  await form.getByLabel('Reason', { exact: true }).fill('Checking the journal proof of a produced set');
  await form.getByLabel('Requested by', { exact: true }).fill('Inspector, regional office');
  await form.getByRole('button', { name: 'Produce records', exact: true }).click();
  const produced = page.getByTestId('record-production');
  await expect(produced).toBeVisible();
  await produced.getByRole('link', { name: 'Open this set, to make a link to it', exact: true }).click();
  const proof = page.getByTestId('produced-set').getByTestId('journal-proof');
  await expect(proof).toHaveAttribute('data-state', /^(waiting|ready)$/);
  await expect(proof).not.toContainText(NO_KEY);
  // The line does not read again by itself: a person asks, and so does this.
  await expect(async () => {
    if ((await proof.getAttribute('data-state')) === 'waiting')
      await proof.getByRole('button', { name: 'Check again', exact: true }).click();
    await expect(proof).toHaveAttribute('data-state', 'ready', { timeout: 3000 });
  }).toPass({ timeout: 150_000, intervals: [5000] });
  await expect(proof).toContainText('The time is this deployment’s own statement.');
  // Times are in the organization's time zone, never a raw UTC instant.
  await expect(proof).not.toContainText(RAW_INSTANT);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    proof.getByRole('button', { name: 'Download journal proof', exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.journal-proof\.json$/);
  const saved = JSON.parse(await readFile(await download.path(), 'utf8')) as { checkpoint: { note: string } };
  expect(saved.checkpoint.note.startsWith(`${keys.origin}/journal/`)).toBe(true);

  // The panel names the journal and the key, and offers the checkpoint that now exists as a file.
  await lists.getByRole('button', { name: 'Produced records', exact: true }).click();
  const panel = page.getByTestId('journal-checkpoints');
  await expect(panel.getByTestId('journal-checkpoints-statement')).not.toHaveText(NO_KEY);
  await expect(panel.getByText(current.sha256, { exact: true })).toBeVisible();
  await expect(panel.getByText(new RegExp(`^${keys.origin}/journal/`))).toBeVisible();
  await expect(panel).not.toContainText(RAW_INSTANT);
  const row = panel.getByTestId('journal-checkpoint').first();
  await expect(row).toContainText(/^\d+ entr(y|ies), signed /);
  const [note] = await Promise.all([
    page.waitForEvent('download'),
    row.getByRole('button', { name: 'Save as text', exact: true }).click(),
  ]);
  expect(note.suggestedFilename()).toMatch(/^checkpoint-\d{12}-\d{8}T\d{6}Z\.txt$/);
  expect((await readFile(await note.path(), 'utf8')).startsWith(`${keys.origin}/journal/`)).toBe(true);
});
