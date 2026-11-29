import { describe, expect, test } from 'vitest';
import type { SmsDecisionRecord } from '@ledger/contracts';
import { decisionLabel } from '../../apps/web/src/sms-history.js';

const decision = (kind: string, outcome: object, note = 'A note.') =>
  ({ kind, outcome, note }) as unknown as SmsDecisionRecord;

describe('a decision as a line of a safety record’s history', () => {
  test('a signature, a closed action and a check of its effect each read as what they are', () => {
    const lines = [
      decisionLabel(decision('assurance.sign', { assurance: { versionNumber: 2 } })),
      decisionLabel(decision('action.close', { actionId: 'A1' }, 'The checklist was reissued.')),
      decisionLabel(decision('action.check', { actionId: 'A1', result: 'not_effective' })),
      decisionLabel(decision('action.check', { actionId: 'A1', result: 'not_yet' })),
    ];
    expect(lines).toEqual([
      'Signed version 2',
      'Closed action A1: The checklist was reissued.',
      'Checked the effect of action A1: Did not have the effect intended',
      'Checked the effect of action A1: Could not be told yet',
    ]);
    // No two of them read alike, and none is called an adoption.
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines.join(' ')).not.toMatch(/adoption/);
  });

  test('an adoption of a matrix or a document is still an adoption', () => {
    expect(decisionLabel(decision('matrix.adopt', {}))).toBe('Signed the adoption');
    expect(decisionLabel(decision('document.adopt', {}))).toBe('Signed the adoption');
  });
});
