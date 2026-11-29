import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ReconciliationSnapshotSchema,
  type Actor,
  type ReconciliationSnapshot,
} from '@nexus/contracts';
import {
  persistReconciliationReport,
  type ReconciliationEvidenceStore,
} from '@nexus/application/reconciliation/report-evidence';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { createReconciliationToolDefinition } from '@nexus/integrations/tools/reconciliation';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const fixtureDirectory = path.join(root, 'fixtures/scenarios');
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = '00000000-0000-4000-8000-000000000010';
const RUN_ID = '00000000-0000-4000-8000-000000000020';
const EVIDENCE_ID = '00000000-0000-4000-8000-000000000030';
const ACTOR: Actor = { kind: 'workflow', id: 'reconciliation-v1', roles: [] };

interface Fixture {
  readonly version: number;
  readonly snapshot: ReconciliationSnapshot;
  readonly expected: {
    readonly inputHash: string;
    readonly reportHash: string;
    readonly report: Record<string, unknown>;
  };
}

function fixture(name: string): Fixture {
  return JSON.parse(
    readFileSync(path.join(fixtureDirectory, name), 'utf8'),
  ) as Fixture;
}

function memoryStore(): ReconciliationEvidenceStore & {
  readonly saved: Array<Parameters<ReconciliationEvidenceStore['saveArtifact']>[0]>;
} {
  const saved: Array<Parameters<ReconciliationEvidenceStore['saveArtifact']>[0]> = [];
  return {
    saved,
    async saveArtifact(input) {
      saved.push(input);
      return EVIDENCE_ID;
    },
  };
}

function persistInput(snapshot: ReconciliationSnapshot) {
  return {
    sandboxId: SANDBOX_ID,
    caseId: CASE_ID,
    runId: RUN_ID,
    snapshot,
    requestId: RUN_ID,
    correlationId: RUN_ID,
    actor: ACTOR,
  };
}

describe('F33 reconciliation report evidence', () => {
  it('persists an exact report as a reconciliation_report evidence artifact with a matching hash', async () => {
    const store = memoryStore();
    const { snapshot, expected } = fixture('b-exact.json');
    const persisted = await persistReconciliationReport(
      store,
      persistInput(ReconciliationSnapshotSchema.parse(snapshot)),
    );

    expect(persisted.evidenceId).toBe(EVIDENCE_ID);
    expect(persisted.result).toEqual(expected);
    expect(store.saved).toHaveLength(1);
    const saved = store.saved[0]!;
    expect(saved.kind).toBe('reconciliation_report');
    expect(saved.sourceRef).toBeNull();
    expect(saved.sandboxId).toBe(SANDBOX_ID);
    expect(saved.caseId).toBe(CASE_ID);
    expect(saved.actor).toEqual(ACTOR);
    expect(saved.capturedFacts['artifact']).toBe('reconciliation_report');
    expect(saved.capturedFacts['ruleVersion']).toBe('reconciliation-v1');
    expect(saved.capturedFacts['reportHash']).toBe(expected.reportHash);
    expect(
      canonicalJsonSha256(saved.capturedFacts['report']),
    ).toBe(expected.reportHash);
    expect(
      (saved.capturedFacts['report'] as { outcome: string }).outcome,
    ).toBe('reconciled');
  });

  it('persists a hold report without converting it into a clean reconciliation', async () => {
    const store = memoryStore();
    const { snapshot, expected } = fixture('b-tax-mismatch.json');
    const persisted = await persistReconciliationReport(
      store,
      persistInput(ReconciliationSnapshotSchema.parse(snapshot)),
    );

    expect(persisted.result.report.outcome).toBe('hold');
    expect(
      persisted.result.report.discrepancies.map((entry) => entry.ruleId),
    ).toEqual(['B-TAX-001']);
    expect(store.saved).toHaveLength(1);
    expect(store.saved[0]?.capturedFacts['reportHash']).toBe(
      expected.reportHash,
    );
    const savedReport = store.saved[0]?.capturedFacts['report'] as {
      outcome: string;
      discrepancies: Array<{ requiredResolution: string }>;
    };
    expect(savedReport.outcome).toBe('hold');
    expect(savedReport.discrepancies[0]?.requiredResolution).toBe('hold');
  });

  it('gates a missing receipt and missing fields as holds, never as zero-filled matches', async () => {
    for (const name of ['b-missing-receipt.json', 'b-missing-field.json']) {
      const store = memoryStore();
      const { snapshot } = fixture(name);
      const persisted = await persistReconciliationReport(
        store,
        persistInput(ReconciliationSnapshotSchema.parse(snapshot)),
      );
      expect(persisted.result.report.outcome, name).toBe('hold');
      expect(
        persisted.result.report.discrepancies.length,
        name,
      ).toBeGreaterThan(0);
    }
  });

  it('exposes the deterministic reconciliation as a scenario-B compute tool', async () => {
    const tool = createReconciliationToolDefinition();
    expect(tool.descriptor.name).toBe('domain.reconcile_document');
    expect(tool.descriptor.toolClass).toBe('compute');
    expect(tool.descriptor.supportedScenarios).toEqual(['B']);
    expect(tool.descriptor.budgetWeight).toBe(0);
    const { snapshot, expected } = fixture('b-cumulative-partial.json');
    const result = await tool.execute(
      ReconciliationSnapshotSchema.parse(snapshot),
      {
        requestId: RUN_ID,
        correlationId: RUN_ID,
        sandboxId: SANDBOX_ID,
        actor: { kind: 'workflow', id: 'reconciliation-v1', roles: [] },
        scenario: 'B',
        workflowStep: 'reconciliation.calculate',
        allowedToolNames: ['domain.reconcile_document'],
        timeoutMs: 5_000,
      },
    );
    expect(result).toEqual(expected);
    expect(tool.resultSchema.safeParse(result).success).toBe(true);
  });
});
