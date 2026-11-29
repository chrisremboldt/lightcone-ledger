import type {
  EvidenceActor,
  EvidenceArtifact,
  EvidenceCounts,
  EvidenceCuts,
  EvidenceEntry,
  EvidenceInterpretations,
  EvidenceInterpreter,
  EvidenceLimits,
  EvidenceReceipt,
  EvidenceSection,
  EvidenceSnapshot,
  EvidenceStream,
} from './evidence.js';
import type { DecisionRecord } from './index.js';
import type { CheckpointStatement } from './journal-checkpoints.js';

/** The flight evidence bundle Ledger issues; a record of the earlier name stays listed and downloadable. */
export const FLIGHT_EVIDENCE_FORMAT = 'ledger.flight-evidence.3';
export const FLIGHT_EVIDENCE_EARLIER_FORMATS = ['ledger.flight-evidence.2'] as const;

export interface FlightEvidenceManifest {
  format: typeof FLIGHT_EVIDENCE_FORMAT;
  exportId: string;
  tenantId: string;
  scope: 'whole_tenant_prefixes';
  flightId: string;
  subject: { kind: 'flight'; id: string };
  decisionId: string;
  issuedBy: string;
  issuedAt: string;
  versions: { integrity: 'ledger.v6.sha256.jcs.1'; interpretation: 'evidence-cut.1'; snapshot: 'thread.1' };
  counts: EvidenceCounts;
  limits: EvidenceLimits;
  /** Where the journal's signed checkpoints stood when the bundle was made (docs/design/journal-checkpoints.md). */
  checkpoint: CheckpointStatement;
  sectionDigests: Record<FlightEvidenceSection, string>;
  interpretationDigests: { rendered: string; accepted: string; issuance: string };
  limitations: string[];
}
export type FlightEvidenceSection = EvidenceSection | 'basisManifest';
export interface FlightEvidenceBundle {
  format: typeof FLIGHT_EVIDENCE_FORMAT;
  manifest: FlightEvidenceManifest;
  manifestDigest: string;
  streams: EvidenceStream[];
  entries: EvidenceEntry[];
  receipts: EvidenceReceipt[];
  artifacts: EvidenceArtifact[];
  decision: DecisionRecord;
  actor: EvidenceActor;
  cuts: EvidenceCuts;
  snapshot: EvidenceSnapshot;
  interpreter: EvidenceInterpreter;
  interpretations: EvidenceInterpretations;
  basisManifest: { status: 'not_retained' };
}
