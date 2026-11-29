import { expect, test } from '@playwright/test';
import type { IndicatorLevelsList, ReportIndicatorList } from '@ledger/contracts';
import { read } from './mission-fixture.js';

// A target and an alert level an organization sets for an indicator (docs/design/indicator-levels.md): set on the
// indicator's page under Reports, drawn over the time they were in force, and listed with who set them.
//
// Runs on the seeded stack, and needs an indicator with at least one recorded result: assurance.spec.ts records one.
// Without one it skips, with that reason. The seeded stack has no result that states a rate, so the Safety home entry
// and the notice at the alert level are not driven here: tests/integration/control-windows.integration.test.ts records
// results within, at and beyond a level and checks both.

test('a person who configures safety records sets an indicator’s levels and sees them drawn and listed', async ({
  page,
  request,
}) => {
  const listed = await read<ReportIndicatorList>(request, '/v1/reports/indicators');
  test.skip(
    listed.indicators.length === 0,
    'No indicator result is recorded on this stack: run tests/browser/assurance.spec.ts on it first.',
  );
  const indicator = listed.indicators[0]!;
  const levelsPath = `/v1/indicators/${encodeURIComponent(indicator.id)}/versions/${indicator.version}/levels`;
  const before = (await read<IndicatorLevelsList>(request, levelsPath)).levels.length;

  await page.goto(`/reports/indicators/${encodeURIComponent(indicator.id)}/${indicator.version}`);
  await page.getByRole('radio', { name: 'Alpha Dispatch', exact: true }).check();
  await page.getByRole('combobox', { name: 'Person', exact: true }).selectOption('operator');
  await page.getByRole('button', { name: 'Open operations', exact: true }).click();
  const chart = page.getByTestId('indicator-chart');
  await expect(chart).toBeVisible();

  // The form is folded under a summary, which is not a button.
  const folded = page.getByTestId('indicator-levels-form');
  await folded.getByText('Set a target and an alert level', { exact: true }).click();
  const form = folded.getByRole('form', { name: 'Set the levels', exact: true });
  await expect(form.getByTestId('indicator-worse')).toContainText('For this indicator a higher rate is worse.');
  await form.getByLabel('In force from', { exact: true }).fill('2020-01-01');
  await form.getByLabel('Target (optional)', { exact: true }).fill('1');
  await form.getByLabel('Alert level (optional)', { exact: true }).fill('2');
  await form.getByLabel('Why these levels', { exact: true }).fill('Agreed at the fictional safety meeting.');
  await form.getByRole('button', { name: 'Set the levels', exact: true }).click();

  // The setting is listed with who set it, and both levels are drawn across the chart and named in words.
  const history = chart.getByTestId('indicator-levels-history');
  await expect(history.getByTestId('indicator-levels-row')).toHaveCount(before + 1);
  await history.getByText('The levels and who set them', { exact: true }).click();
  const newest = history.getByTestId('indicator-levels-row').first();
  await expect(newest).toContainText('2020-01-01');
  await expect(newest).toContainText('Agreed at the fictional safety meeting.');
  await expect(chart.getByTestId('indicator-target-line')).toContainText('Target 1');
  await expect(chart.getByTestId('indicator-alert-line')).toContainText('Alert level 2');
  // A result recorded before the setting was compared with nothing, and the sentence says so.
  await expect(chart.locator('figcaption')).toContainText('no levels were in force for it when it was recorded');
  await expect(chart.getByTestId('indicator-result-comparison').first()).toHaveText('No levels in force');

  // Changing the levels is another setting: both stay listed, and the line is drawn at the one that stands. The page
  // was read again after the first setting, so the form is folded again.
  const again = folded.getByRole('form', { name: 'Set the levels', exact: true });
  await expect(again).toBeHidden();
  await folded.getByText('Set a target and an alert level', { exact: true }).click();
  await expect(again).toBeVisible();
  await again.getByLabel('In force from', { exact: true }).fill('2020-01-01');
  await again.getByLabel('Alert level (optional)', { exact: true }).fill('3');
  await again.getByLabel('Why these levels', { exact: true }).fill('Corrected after the fictional review.');
  await again.getByRole('button', { name: 'Set the levels', exact: true }).click();
  await expect(history.getByTestId('indicator-levels-row')).toHaveCount(before + 2);
  await expect(chart.getByTestId('indicator-alert-line')).toContainText('Alert level 3');
  const stored = await read<IndicatorLevelsList>(request, levelsPath);
  expect(stored.levels).toHaveLength(before + 2);
  expect(stored.levels.map((entry) => entry.reason)).toEqual(
    expect.arrayContaining(['Agreed at the fictional safety meeting.', 'Corrected after the fictional review.']),
  );

  // No colour stands for a verdict: the two lines differ by their dashes, in the same ink.
  const stroke = (testId: string) =>
    chart
      .getByTestId(testId)
      .locator('line')
      .first()
      .evaluate((line) => {
        const style = getComputedStyle(line);
        return { colour: style.stroke, dashes: style.strokeDasharray };
      });
  const [target, alert] = [await stroke('indicator-target-line'), await stroke('indicator-alert-line')];
  expect(target.colour).toBe(alert.colour);
  expect(target.dashes).not.toBe(alert.dashes);
});
