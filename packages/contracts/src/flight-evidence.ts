import type { DecisionEvidenceBundle, EvidenceManifest, EvidenceSection } from './evidence.js';
import type { CheckpointStatement } from './journal-checkpoints.js';

/** The flight evidence bundle Ledger issues; a record of an earlier name stays listed and downloadable. */
export const FLIGHT_EVIDENCE_FORMAT = 'ledger.flight-evidence.3';
export const FLIGHT_EVIDENCE_EARLIER_FORMATS = ['ledger.decision-evidence.1', 'ledger.flight-evidence.2'] as const;

export interface FlightEvidenceManifest extends Omit<EvidenceManifest, 'format' | 'sectionDigests'> {
  format: typeof FLIGHT_EVIDENCE_FORMAT;
  subject: { kind: 'flight'; id: string };
  /** Where the journal's signed checkpoints stood when the bundle was made (docs/design/journal-checkpoints.md). */
  checkpoint: CheckpointStatement;
  sectionDigests: Record<FlightEvidenceSection, string>;
}
export type FlightEvidenceSection = EvidenceSection | 'basisManifest';
export interface FlightEvidenceBundle extends Omit<DecisionEvidenceBundle, 'format' | 'manifest'> {
  format: typeof FLIGHT_EVIDENCE_FORMAT;
  manifest: FlightEvidenceManifest;
  basisManifest: { status: 'not_retained' };
}
