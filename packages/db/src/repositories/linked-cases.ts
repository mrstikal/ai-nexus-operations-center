import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { CustomerDependency } from '@nexus/contracts';
import type {
  LinkedCaseStore,
  LinkedChildRecord,
} from '@nexus/application/scenarios/customer/linked-case-coordinator';
import type { LinkedChildIntake } from '@nexus/application/cases/links';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type { NexusDb } from '../connection.js';
import { appendAuditInTransaction } from './audit.js';

/**
 * Link-type markers are persisted identifiers. They are duplicated here (the
 * database package may not import application values); the F43 integration
 * test imports the application constants and asserts the persisted values, so
 * drift fails the suite.
 */
type LinkedChildType = 'A' | 'B';
interface LinkedEntityRef {
  readonly system: 'enterprise';
  readonly type: string;
  readonly id: string;
}

const LINKED_ROOT_LINK_TYPE = 'dependency_root';
const LINKED_CHILD_LINK_TYPE: Readonly<Record<LinkedChildType, string>> = {
  A: 'dependency_child_supply',
  B: 'dependency_child_reconciliation',
};

interface Row {
  [key: string]: unknown;
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function mapChild(row: Row | undefined): LinkedChildRecord | null {
  if (row === undefined) {
    return null;
  }
  return {
    caseId: String(row['id']),
    status: String(row['status']),
    version: Number(row['version']),
    triggerEventId:
      typeof row['trigger_event_id'] === 'string'
        ? row['trigger_event_id']
        : null,
  };
}

type Executor = {
  execute(query: unknown): Promise<{ rows: unknown[] }>;
};

async function findLatest(
  tx: Executor,
  input: {
    readonly sandboxId: string;
    readonly rootCaseId: string;
    readonly childType: LinkedChildType;
    readonly entityRef: LinkedEntityRef;
  },
): Promise<LinkedChildRecord | null> {
  const rows = asRows<Row>(
    await tx.execute(sql`
      SELECT c.id, c.status, c.version,
             (SELECT r.trigger_event_id::text
              FROM nexus.workflow_runs r
              WHERE r.sandbox_id = c.sandbox_id AND r.case_id = c.id
              ORDER BY r.created_at ASC, r.id ASC
              LIMIT 1) AS trigger_event_id
      FROM nexus.cases c
      WHERE c.sandbox_id = ${input.sandboxId}
        AND EXISTS (
          SELECT 1 FROM nexus.case_entity_links l
          WHERE l.sandbox_id = c.sandbox_id AND l.case_id = c.id
            AND l.system = 'nexus'
            AND l.entity_type = ${LINKED_ROOT_LINK_TYPE}
            AND l.entity_id = ${input.rootCaseId}
        )
        AND EXISTS (
          SELECT 1 FROM nexus.case_entity_links l
          WHERE l.sandbox_id = c.sandbox_id AND l.case_id = c.id
            AND l.system = 'nexus'
            AND l.entity_type = ${LINKED_CHILD_LINK_TYPE[input.childType]}
            AND l.entity_id = ${input.rootCaseId}
        )
        AND EXISTS (
          SELECT 1 FROM nexus.case_entity_links l
          WHERE l.sandbox_id = c.sandbox_id AND l.case_id = c.id
            AND l.system = ${input.entityRef.system}
            AND l.entity_type = ${input.entityRef.type}
            AND l.entity_id = ${input.entityRef.id}
        )
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT 1
    `),
  );
  return mapChild(rows[0]);
}

/**
 * Durable linked-case persistence. Creation takes the same per-sandbox
 * advisory lock as the F11A dependency commit as its **first** lock, so a
 * concurrent duplicate creates exactly one child. The child is an ordinary
 * case with an ordinary `nexus.case.created.v1` outbox event; no synthetic
 * workflow run or result is written.
 */
export function createLinkedCaseStore(db: NexusDb): LinkedCaseStore {
  return {
    async findLatestLinkedChild(input) {
      return findLatest(db, input);
    },

    async createLinkedChild(input: {
      readonly sandboxId: string;
      readonly rootCaseId: string;
      readonly parentRunId: string;
      readonly childType: LinkedChildType;
      readonly entityRef: LinkedEntityRef;
      readonly dependency: CustomerDependency;
      readonly intake: LinkedChildIntake;
      readonly correlationId: string;
      readonly requestId: string;
    }): Promise<LinkedChildRecord> {
      return db.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(
            hashtextextended(
              ${`workflow-dependencies:${input.sandboxId}`},
              0
            )
          )
        `);
        const existing = await findLatest(tx, input);
        if (existing !== null) {
          return existing;
        }
        const parentRows = asRows<{ execution_context: unknown }>(
          await tx.execute(sql`
            SELECT execution_context FROM nexus.workflow_runs
            WHERE sandbox_id = ${input.sandboxId} AND id = ${input.parentRunId}
            LIMIT 1
          `),
        );
        const parentContext = parentRows[0]?.execution_context as
          | { readonly mode?: unknown }
          | undefined;
        const inheritedMode =
          parentContext?.mode === 'live' ? 'live' : 'replay';
        const childBudgetMicrousd =
          input.childType === 'A' ? '200000' : '150000';
        const intake = input.intake;
        const caseId = randomUUID();
        await tx.execute(sql`
          INSERT INTO nexus.cases (
            id, sandbox_id, title, summary, status, version, terminal_reason,
            created_at, updated_at
          ) VALUES (
            ${caseId}, ${input.sandboxId}, ${intake.title}, ${intake.summary},
            'new', 1, NULL, clock_timestamp(), clock_timestamp()
          )
        `);
        const links: Array<{ system: string; type: string; id: string }> = [
          { system: 'nexus', type: LINKED_ROOT_LINK_TYPE, id: input.rootCaseId },
          {
            system: 'nexus',
            type: LINKED_CHILD_LINK_TYPE[input.childType],
            id: input.rootCaseId,
          },
          {
            system: input.entityRef.system,
            type: input.entityRef.type,
            id: input.entityRef.id,
          },
        ];
        for (const link of links) {
          await tx.execute(sql`
            INSERT INTO nexus.case_entity_links (
              id, sandbox_id, case_id, system, entity_type, entity_id,
              entity_version, created_at
            ) VALUES (
              ${randomUUID()}, ${input.sandboxId}, ${caseId}, ${link.system},
              ${link.type}, ${link.id}, 1, clock_timestamp()
            )
          `);
        }
        const intakeFacts = {
          artifact: 'customer_linked_intake',
          parentCaseId: input.rootCaseId,
          rootCaseId: input.rootCaseId,
          childType: input.childType,
          reason: input.dependency.reason,
          proposedIntake: input.dependency.proposedIntake,
          sourceIdentity: intake.sourceIdentity,
          inheritedExecutionMode: inheritedMode,
          childBudgetMicrousd,
        };
        await tx.execute(sql`
          INSERT INTO nexus.evidence (
            id, sandbox_id, case_id, kind, source_status, source_system,
            source_type, source_id, source_version, source_sandbox_id,
            content_hash, locator, captured_facts, missing_reason, captured_at
          ) VALUES (
            ${randomUUID()}, ${input.sandboxId}, ${caseId}, 'human_input',
            'available', NULL, NULL, NULL, NULL, NULL,
            ${canonicalJsonSha256(intakeFacts)}, NULL,
            ${JSON.stringify(intakeFacts)}::jsonb, NULL, clock_timestamp()
          )
        `);
        await appendAuditInTransaction(tx, {
          actor: { kind: 'workflow', id: 'customer-v1', roles: [] },
          requestId: input.requestId.slice(0, 128),
          correlationId: input.correlationId.slice(0, 128),
          sandboxId: input.sandboxId,
          runId: input.parentRunId,
          targetType: 'case',
          targetId: caseId,
          targetVersion: '1',
          action: 'case.linked_child_created',
          beforeHash: null,
          afterHash: canonicalJsonSha256({ status: 'new', version: 1 }),
          outcome: 'succeeded',
          details: {
            caseId,
            entityType: input.entityRef.type,
            entityId: input.entityRef.id,
            reasonCode: input.childType === 'A' ? 'linked_supply' : 'linked_reconciliation',
            status: 'new',
          },
        });
        await tx.execute(sql`
          INSERT INTO nexus.event_outbox (
            id, sandbox_id, event_type, schema_version, producer, occurred_at,
            correlation_id, causation_id, aggregate_type, aggregate_id,
            aggregate_version, payload, status, attempt_count, next_attempt_at,
            last_error, version, created_at, updated_at
          ) VALUES (
            ${randomUUID()}, ${input.sandboxId}, 'nexus.case.created.v1', 1,
            'worker', clock_timestamp(), ${input.correlationId},
            ${input.parentRunId}, 'case', ${caseId}, 1,
            ${JSON.stringify({
              caseId,
              title: intake.title,
              scenario: intake.scenario,
              parentRunId: input.parentRunId,
              inheritedExecutionMode: inheritedMode,
              childBudgetMicrousd,
            })}::jsonb,
            'pending', 0, clock_timestamp(), NULL, 0,
            clock_timestamp(), clock_timestamp()
          )
        `);
        return {
          caseId,
          status: 'new',
          version: 1,
          triggerEventId: null,
        };
      });
    },

    async findChildTriggerEvent(sandboxId: string, caseId: string) {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT trigger_event_id::text AS trigger_event_id
          FROM nexus.workflow_runs
          WHERE sandbox_id = ${sandboxId} AND case_id = ${caseId}
          ORDER BY created_at ASC, id ASC
          LIMIT 1
        `),
      );
      const value = rows[0]?.['trigger_event_id'];
      return typeof value === 'string' ? value : null;
    },

    async isDepthBlocked(sandboxId: string, caseId: string) {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT 1
          FROM nexus.workflow_dependencies
          WHERE sandbox_id = ${sandboxId}
            AND child_case_id = ${caseId}
            AND state = 'waiting'
          LIMIT 1
        `),
      );
      return rows.length > 0;
    },
  };
}
