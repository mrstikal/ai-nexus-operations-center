import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Actor, EvidenceKind } from '@nexus/contracts';
import type {
  SupplyDocumentContext,
  SupplyWorkflowStore,
} from '@nexus/application/scenarios/supply/steps';
import type { VerificationControlStore } from '@nexus/application/verification/disagreement';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type { NexusDb } from '../connection.js';
import { appendAuditInTransaction } from './audit.js';

interface Row {
  [key: string]: unknown;
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

export function createSupplyWorkflowStore(
  db: NexusDb,
): SupplyWorkflowStore & VerificationControlStore {
  return {
    async loadCaseContext(
      sandboxId: string,
      caseId: string,
    ): Promise<SupplyDocumentContext | null> {
      const caseRows = asRows<Row>(
        await db.execute(sql`
          SELECT status FROM nexus.cases
          WHERE sandbox_id = ${sandboxId} AND id = ${caseId}
          LIMIT 1
        `),
      );
      const caseStatus = caseRows[0]?.['status'];
      if (typeof caseStatus !== 'string') {
        return null;
      }
      const documentRows = asRows<Row>(
        await db.execute(sql`
          SELECT id FROM nexus.documents
          WHERE sandbox_id = ${sandboxId} AND case_id = ${caseId}
          ORDER BY created_at DESC, id DESC LIMIT 1
        `),
      );
      const documentId = documentRows[0]?.['id'];
      if (typeof documentId !== 'string') {
        return {
          caseStatus,
          documentId: null,
          documentVersionId: null,
          extractionRevisionId: null,
          extractionKind: null,
          reviewRequired: false,
          reviewReason: null,
          fields: {},
        };
      }
      const versionRows = asRows<Row>(
        await db.execute(sql`
          SELECT id FROM nexus.document_versions
          WHERE sandbox_id = ${sandboxId} AND document_id = ${documentId}
          ORDER BY version_no DESC LIMIT 1
        `),
      );
      const documentVersionId = versionRows[0]?.['id'];
      if (typeof documentVersionId !== 'string') {
        return {
          caseStatus,
          documentId,
          documentVersionId: null,
          extractionRevisionId: null,
          extractionKind: null,
          reviewRequired: false,
          reviewReason: null,
          fields: {},
        };
      }
      const revisionRows = asRows<Row>(
        await db.execute(sql`
          SELECT id, kind, review_required, review_reason
          FROM nexus.document_extraction_revisions
          WHERE sandbox_id = ${sandboxId} AND document_version_id = ${documentVersionId}
          ORDER BY revision_number DESC LIMIT 1
        `),
      );
      const revision = revisionRows[0];
      if (!revision) {
        return {
          caseStatus,
          documentId,
          documentVersionId,
          extractionRevisionId: null,
          extractionKind: null,
          reviewRequired: false,
          reviewReason: null,
          fields: {},
        };
      }
      const revisionId = String(revision['id']);
      const fieldRows = asRows<Row>(
        await db.execute(sql`
          SELECT field, value, status, evidence_id
          FROM nexus.document_extraction_fields
          WHERE sandbox_id = ${sandboxId} AND revision_id = ${revisionId}
        `),
      );
      const fields: Record<
        string,
        { value: string | null; status: string; evidenceId: string | null }
      > = {};
      for (const row of fieldRows) {
        const field = String(row['field']);
        fields[field] = {
          value: typeof row['value'] === 'string' ? row['value'] : null,
          status: String(row['status']),
          evidenceId:
            typeof row['evidence_id'] === 'string' ? row['evidence_id'] : null,
        };
      }
      return {
        caseStatus,
        documentId,
        documentVersionId,
        extractionRevisionId: revisionId,
        extractionKind: String(revision['kind']),
        reviewRequired: revision['review_required'] === true,
        reviewReason:
          typeof revision['review_reason'] === 'string'
            ? revision['review_reason']
            : null,
        fields,
      };
    },

    async loadLatestHumanInput(
      sandboxId: string,
      caseId: string,
    ): Promise<Record<string, string> | null> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT captured_facts FROM nexus.evidence
          WHERE sandbox_id = ${sandboxId}
            AND case_id = ${caseId}
            AND kind = 'human_input'
            AND captured_facts ? 'fields'
          ORDER BY captured_at DESC, id DESC
          LIMIT 1
        `),
      );
      const facts = rows[0]?.['captured_facts'];
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
        return null;
      }
      const fields = (facts as { fields?: unknown }).fields;
      if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
        return null;
      }
      const result: Record<string, string> = {};
      for (const [key, value] of Object.entries(fields as Record<string, unknown>)) {
        if (typeof value === 'string') {
          result[key] = value;
        }
      }
      return result;
    },

    async saveArtifact(input: {
      readonly sandboxId: string;
      readonly caseId: string;
      readonly runId: string;
      readonly kind: EvidenceKind;
      readonly capturedFacts: Record<string, unknown>;
      readonly sourceRef?: { id: string; type: string; version: number; system: string } | null;
      readonly requestId: string;
      readonly correlationId: string;
      readonly actor: Actor;
      readonly caseVerifiedDiscrepancyMinor?: string | null;
    }): Promise<string> {
      const evidenceId = randomUUID();
      const capturedFacts = { ...input.capturedFacts, runId: input.runId };
      const contentHash = canonicalJsonSha256(capturedFacts);
      await db.transaction(async (tx) => {
        await tx.execute(sql`
          INSERT INTO nexus.evidence (
            id, sandbox_id, case_id, kind, source_status, source_system,
            source_type, source_id, source_version, source_sandbox_id,
            content_hash, locator, captured_facts, missing_reason, captured_at
          ) VALUES (
            ${evidenceId}, ${input.sandboxId}, ${input.caseId}, ${input.kind},
            'available', ${input.sourceRef?.system ?? null},
            ${input.sourceRef?.type ?? null}, ${input.sourceRef?.id ?? null},
            ${input.sourceRef?.version ?? null},
            ${input.sourceRef === null || input.sourceRef === undefined
              ? null
              : input.sandboxId},
            ${contentHash}, NULL, ${JSON.stringify(capturedFacts)}::jsonb, NULL,
            clock_timestamp()
          )
        `);
        if (input.caseVerifiedDiscrepancyMinor !== undefined) {
          await tx.execute(sql`
            UPDATE nexus.cases
            SET discrepancy_evidence_id = ${evidenceId},
                verified_discrepancy_minor =
                  ${input.caseVerifiedDiscrepancyMinor}::bigint,
                updated_at = clock_timestamp()
            WHERE sandbox_id = ${input.sandboxId} AND id = ${input.caseId}
          `);
        }
        await appendAuditInTransaction(tx, {
          sandboxId: input.sandboxId,
          requestId: input.requestId.slice(0, 128),
          correlationId: input.correlationId.slice(0, 128),
          actor: input.actor,
          runId: input.runId,
          action: 'supply.evidence_saved',
          targetType: 'evidence',
          targetId: evidenceId,
          targetVersion: null,
          beforeHash: null,
          afterHash: contentHash,
          outcome: 'succeeded',
          details: { evidenceId, reasonCode: input.kind, contentHash },
        });
      });
      return evidenceId;
    },

    async loadArtifact(
      sandboxId: string,
      evidenceId: string,
    ): Promise<{ kind: EvidenceKind; capturedFacts: Record<string, unknown> } | null> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT kind, captured_facts FROM nexus.evidence
          WHERE sandbox_id = ${sandboxId} AND id = ${evidenceId}
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      const facts = row['captured_facts'];
      return {
        kind: row['kind'] as EvidenceKind,
        capturedFacts:
          facts !== null && typeof facts === 'object' && !Array.isArray(facts)
            ? (facts as Record<string, unknown>)
            : {},
      };
    },

    async loadRunArtifact(
      sandboxId: string,
      runId: string,
      artifact: string,
    ): Promise<Record<string, unknown> | null> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT captured_facts FROM nexus.evidence
          WHERE sandbox_id = ${sandboxId}
            AND captured_facts->>'runId' = ${runId}
            AND captured_facts->>'artifact' = ${artifact}
          ORDER BY captured_at DESC, id DESC
          LIMIT 1
        `),
      );
      const facts = rows[0]?.['captured_facts'];
      return facts !== null && typeof facts === 'object' && !Array.isArray(facts)
        ? (facts as Record<string, unknown>)
        : null;
    },

    async loadLatestCaseArtifact(
      sandboxId: string,
      caseId: string,
      artifact: string,
    ): Promise<{
      id: string;
      capturedFacts: Record<string, unknown>;
      createdAt: string;
    } | null> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT id, captured_facts, captured_at
          FROM nexus.evidence
          WHERE sandbox_id = ${sandboxId}
            AND case_id = ${caseId}
            AND captured_facts->>'artifact' = ${artifact}
          ORDER BY captured_at DESC, id DESC
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      const facts = row['captured_facts'];
      const capturedAt = row['captured_at'];
      const createdAt =
        capturedAt instanceof Date
          ? capturedAt.toISOString()
          : typeof capturedAt === 'string'
            ? new Date(capturedAt).toISOString()
            : String(capturedAt);
      return {
        id: String(row['id']),
        capturedFacts:
          facts !== null && typeof facts === 'object' && !Array.isArray(facts)
            ? (facts as Record<string, unknown>)
            : {},
        createdAt,
      };
    },

    async findLatestRun(
      sandboxId: string,
      caseId: string,
    ): Promise<{ runId: string; status: string } | null> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT id, status FROM nexus.workflow_runs
          WHERE sandbox_id = ${sandboxId} AND case_id = ${caseId}
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `),
      );
      const row = rows[0];
      return row
        ? { runId: String(row['id']), status: String(row['status']) }
        : null;
    },

    async activeSandboxId(): Promise<string | null> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT sandbox_id FROM nexus.active_sandbox LIMIT 1
        `),
      );
      const value = rows[0]?.['sandbox_id'];
      return typeof value === 'string' ? value : null;
    },

    async findCommandReplay(input: {
      sandboxId: string;
      actor: Actor;
      route: string;
      idempotencyKey: string;
    }): Promise<{ requestHash: string; response: unknown } | null> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT request_hash, response
          FROM nexus.action_command_idempotency
          WHERE sandbox_id = ${input.sandboxId}
            AND actor_kind = ${input.actor.kind}
            AND actor_id = ${input.actor.id}
            AND route = ${input.route}
            AND idempotency_key = ${input.idempotencyKey}
          LIMIT 1
        `),
      );
      const row = rows[0];
      return row
        ? {
            requestHash: String(row['request_hash']),
            response: row['response'],
          }
        : null;
    },

    async recordCommandReplay(input: {
      sandboxId: string;
      actor: Actor;
      route: string;
      idempotencyKey: string;
      requestHash: string;
      resourceType: string;
      resourceId: string;
      response: unknown;
    }): Promise<void> {
      await db.execute(sql`
        INSERT INTO nexus.action_command_idempotency (
          sandbox_id, actor_kind, actor_id, route, idempotency_key,
          request_hash, resource_type, resource_id, response, created_at
        ) VALUES (
          ${input.sandboxId}, ${input.actor.kind}, ${input.actor.id},
          ${input.route}, ${input.idempotencyKey}, ${input.requestHash},
          ${input.resourceType}, ${input.resourceId},
          ${JSON.stringify(input.response)}::jsonb, clock_timestamp()
        )
        ON CONFLICT (
          sandbox_id, actor_kind, actor_id, route, idempotency_key
        ) DO NOTHING
      `);
    },

    async findWaitingRun(sandboxId: string, caseId: string) {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT id, status FROM nexus.workflow_runs
          WHERE sandbox_id = ${sandboxId}
            AND case_id = ${caseId}
            AND status = 'waiting_input'
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `),
      );
      const row = rows[0];
      return row
        ? { runId: String(row['id']), status: String(row['status']) }
        : null;
    },

    async priorAdditionalCommittedMinor(
      sandboxId: string,
      caseId: string,
    ): Promise<string> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT COALESCE(SUM(committed_minor), 0)::text AS total
          FROM nexus.action_executions
          WHERE sandbox_id = ${sandboxId}
            AND case_id = ${caseId}
            AND state = 'succeeded'
        `),
      );
      return String(rows[0]?.['total'] ?? '0');
    },

    async ensureBudgetAccount(sandboxId: string, runId: string): Promise<string> {
      const runRows = asRows<Row>(
        await db.execute(sql`
          SELECT definition_name, parent_run_id,
                 execution_context->>'mode' AS execution_mode,
                 execution_context->>'maxMicrousd' AS execution_max
          FROM nexus.workflow_runs
          WHERE sandbox_id = ${sandboxId} AND id = ${runId}
          LIMIT 1
        `),
      );
      // The hard per-run ceiling is part of each scenario's specification:
      // supply A allows USD 0.20 while reconciliation B and customer C allow
      // USD 0.15. An unknown definition gets the stricter ceiling. A live
      // admission may lower the cap but can never raise it; replay keeps the
      // scenario ceiling because reservations are still recorded at zero.
      const scenarioCap =
        runRows[0]?.['definition_name'] === 'supply-v1'
          ? 200000n
          : 150000n;
      const requestedMax =
        runRows[0]?.['execution_mode'] === 'live'
          ? BigInt(String(runRows[0]?.['execution_max'] ?? '0'))
          : scenarioCap;
      const capMicrousd =
        requestedMax < scenarioCap ? requestedMax : scenarioCap;
      const parentRunId = runRows[0]?.['parent_run_id'];
      let parentAccountId: string | null = null;
      let depth = 0;
      if (typeof parentRunId === 'string' && parentRunId !== '') {
        const parentRows = asRows<{ id: string; depth: number }>(
          await db.execute(sql`
            SELECT id, depth FROM nexus.budget_accounts
            WHERE sandbox_id = ${sandboxId}
              AND owner_kind = 'run'
              AND owner_id = ${parentRunId}
            LIMIT 1
          `),
        );
        let parent = parentRows[0];
        if (parent === undefined) {
          // The linked child can be the first step to need the envelope. The
          // parent account is still created with its own admitted maximum so
          // the parent chain bounds the aggregate child spend.
          const parentRow = asRows<{
            definition_name: string;
            execution_context: unknown;
          }>(
            await db.execute(sql`
              SELECT definition_name, execution_context FROM nexus.workflow_runs
              WHERE sandbox_id = ${sandboxId} AND id = ${parentRunId}
              LIMIT 1
            `),
          )[0];
          const parentContext = parentRow?.execution_context as
            | { readonly mode?: unknown; readonly maxMicrousd?: unknown }
            | undefined;
          const parentCeiling =
            parentRow?.definition_name === 'supply-v1' ? 200000n : 150000n;
          const parentLive = parentContext?.mode === 'live';
          const parentRequested = parentLive
            ? BigInt(
                typeof parentContext?.maxMicrousd === 'string'
                  ? parentContext.maxMicrousd
                  : '0',
              )
            : parentCeiling;
          const parentCap =
            parentRequested < parentCeiling ? parentRequested : parentCeiling;
          const insertedParent = asRows<{ id: string; depth: number }>(
            await db.execute(sql`
              INSERT INTO nexus.budget_accounts (
                id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
                cap_microusd, used_microusd, reserved_microusd, state,
                created_at, updated_at
              ) VALUES (
                ${randomUUID()}, ${sandboxId}, 'run', ${parentRunId}, NULL, 0,
                ${parentCap.toString()}::bigint, 0, 0, 'active',
                clock_timestamp(), clock_timestamp()
              )
              ON CONFLICT (sandbox_id, owner_kind, owner_id) DO NOTHING
              RETURNING id, depth
            `),
          );
          parent =
            insertedParent[0] ??
            asRows<{ id: string; depth: number }>(
              await db.execute(sql`
                SELECT id, depth FROM nexus.budget_accounts
                WHERE sandbox_id = ${sandboxId}
                  AND owner_kind = 'run'
                  AND owner_id = ${parentRunId}
                LIMIT 1
              `),
            )[0];
          if (parent === undefined) {
            throw new Error('The parent run budget account could not be created');
          }
        }
        parentAccountId = parent.id;
        depth = parent.depth + 1;
      }
      const inserted = asRows<Row>(
        await db.execute(sql`
          INSERT INTO nexus.budget_accounts (
            id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
            cap_microusd, used_microusd, reserved_microusd, state, created_at,
            updated_at
          ) VALUES (
            ${randomUUID()}, ${sandboxId}, 'run', ${runId}, ${parentAccountId},
            ${depth}, ${capMicrousd.toString()}::bigint, 0, 0, 'active',
            clock_timestamp(), clock_timestamp()
          )
          ON CONFLICT (sandbox_id, owner_kind, owner_id) DO NOTHING
          RETURNING id
        `),
      );
      if (inserted[0]) {
        return String(inserted[0]['id']);
      }
      const existing = asRows<Row>(
        await db.execute(sql`
          SELECT id FROM nexus.budget_accounts
          WHERE sandbox_id = ${sandboxId}
            AND owner_kind = 'run'
            AND owner_id = ${runId}
          LIMIT 1
        `),
      );
      const id = existing[0]?.['id'];
      if (typeof id !== 'string') {
        throw new Error('Budget account resolution failed');
      }
      return id;
    },

    async proposalState(sandboxId: string, proposalId: string) {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT status, current_revision_id FROM nexus.action_proposals
          WHERE sandbox_id = ${sandboxId} AND id = ${proposalId}
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      return {
        status: String(row['status']),
        revisionId:
          typeof row['current_revision_id'] === 'string'
            ? row['current_revision_id']
            : null,
      };
    },

    async executionStates(sandboxId: string, actionRevisionId: string) {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT state FROM nexus.action_executions
          WHERE sandbox_id = ${sandboxId}
            AND action_revision_id = ${actionRevisionId}
        `),
      );
      return rows.map((row) => String(row['state']));
    },

    async appendSummary(input) {
      await db.transaction(async (tx) => {
        await appendAuditInTransaction(tx, {
          sandboxId: input.sandboxId,
          requestId: input.requestId.slice(0, 128),
          correlationId: input.correlationId.slice(0, 128),
          actor: { kind: 'workflow', id: 'supply-v1', roles: [] },
          runId: input.runId,
          action: 'supply.workflow_summarized',
          targetType: 'case',
          targetId: input.caseId,
          targetVersion: null,
          beforeHash: null,
          afterHash: null,
          outcome: 'succeeded',
          details: input.details,
        });
      });
    },
  };
}
