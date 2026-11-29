import { assuranceCheckResultWords } from '@ledger/contracts';
import type {
  SmsActionCheckOutcome,
  SmsActionCloseOutcome,
  SmsAssessmentOutcome,
  SmsAssuranceSignOutcome,
  SmsDecisionRecord,
  SmsStatusOutcome,
} from '@ledger/contracts';
import { levelName } from './sms-labels.js';

/** One decision as a line of a record's history: what the person did, in words that tell two decisions apart. */
export function decisionLabel(decision: SmsDecisionRecord): string {
  if (decision.kind === 'risk.assess')
    return `Assessed the risk: residual ${levelName((decision.outcome as SmsAssessmentOutcome).residual.level)}`;
  if (decision.kind === 'risk.accept') return 'Signed the risk acceptance';
  if (decision.kind === 'document.review') return `Reviewed the document revision: ${decision.note}`;
  if (decision.kind === 'document.issue') return `Issued the document revision: ${decision.note}`;
  if (decision.kind === 'document.distribute') return `Assigned document reading: ${decision.note}`;
  if (decision.kind === 'document.withdraw') return `Withdrew a scheduled issue: ${decision.note}`;
  if (decision.kind === 'document.periodic-review') return `Recorded a periodic review: ${decision.note}`;
  if (decision.kind === 'assurance.sign')
    return `Signed version ${(decision.outcome as SmsAssuranceSignOutcome).assurance.versionNumber}`;
  if (decision.kind === 'action.close')
    return `Closed action ${(decision.outcome as SmsActionCloseOutcome).actionId}: ${decision.note}`;
  if (decision.kind === 'action.check') {
    const outcome = decision.outcome as SmsActionCheckOutcome;
    return `Checked the effect of action ${outcome.actionId}: ${assuranceCheckResultWords[outcome.result]}`;
  }
  if (decision.kind === 'record.close') {
    const cited = (decision.outcome as SmsStatusOutcome).review;
    return cited
      ? `Closed citing a review that concluded ${cited.conclusion}: ${decision.note}`
      : `Closed: ${decision.note}`;
  }
  if (decision.kind === 'record.reopen') return `Reopened: ${decision.note}`;
  return 'Signed the adoption';
}
