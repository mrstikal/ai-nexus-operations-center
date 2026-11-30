import type {
  Actor,
  ReconciliationResult,
  ReconciliationSnapshot,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { reconcileInvoice } from '@nexus/domain/reconciliation/three-way';

export interface ReconciliationEvidenceStore {
  saveArtifact(input: {
    readonly sandboxId: string;
    readonly caseId: string;
    readonly runId: string;
    readonly kind: 'reconciliation_report';
    readonly capturedFacts: Record<string, unknown>;
    readonly sourceRef: null;
    readonly requestId: string;
    readonly correlationId: string;
    readonly actor: Actor;
    readonly caseVerifiedDiscrepancyMinor?: string | null;
  }): Promise<string>;
}

export interface PersistReconciliationInput {
  readonly sandboxId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly snapshot: ReconciliationSnapshot;
  readonly requestId: string;
  readonly correlationId: string;
  readonly actor: Actor;
}

export interface PersistedReconciliationReport {
  readonly evidenceId: string;
  readonly result: ReconciliationResult;
}

/**
 * Persist the deterministic B report as one immutable reconciliation_report
 * evidence row. A hold/discrepancy report is persisted as evidence; it is never
 * converted into a clean reconciliation and it never writes an invoice status.
 */
export async function persistReconciliationReport(
  store: ReconciliationEvidenceStore,
  input: PersistReconciliationInput,
): Promise<PersistedReconciliationReport> {
  const result = reconcileInvoice(input.snapshot);
  if (canonicalJsonSha256(result.report) !== result.reportHash) {
    throw new Error('Reconciliation report hash does not match its canonical content');
  }
  const netDifference = result.report.totals.netDifferenceMinor;
  const verifiedDiscrepancy =
    result.report.outcome === 'reconciled'
      ? '0'
      : netDifference === null
        ? null
        : (netDifference.startsWith('-') ? netDifference.slice(1) : netDifference);
  const evidenceId = await store.saveArtifact({
    sandboxId: input.sandboxId,
    caseId: input.caseId,
    runId: input.runId,
    kind: 'reconciliation_report',
    capturedFacts: {
      artifact: 'reconciliation_report',
      ruleVersion: result.ruleVersion,
      inputHash: result.inputHash,
      reportHash: result.reportHash,
      report: result.report as unknown as Record<string, unknown>,
    },
    sourceRef: null,
    requestId: input.requestId,
    correlationId: input.correlationId,
    actor: input.actor,
    caseVerifiedDiscrepancyMinor: verifiedDiscrepancy,
  });
  return { evidenceId, result };
}
