import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  AssistantCaseSearchArgsSchema,
  AssistantConversationDetailSchema,
  AssistantEvidenceArgsSchema,
  AssistantMemoryArgsSchema,
  AssistantRunEventSchema,
  AssistantRunSchema,
  ExecutionContextSchema,
  type AssistantCaseSearchArgs,
  type AssistantCaseSearchItem,
  type AssistantCitation,
  type AssistantConversationDetail,
  type AssistantEvidenceArgs,
  type AssistantEvidenceItem,
  type AssistantMemoryArgs,
  type AssistantMemoryItem,
  type AssistantMode,
  type AssistantRun,
  type AssistantRunEvent,
  type AssistantRunStatus,
  type Cost,
  type ExecutionContext,
} from '@nexus/contracts';
import type {
  AssistantCaseContext,
  AssistantEventDraft,
  AssistantRunClaim,
  AssistantStore,
} from '@nexus/application/assistant/definition';
import { findOperationAdmission } from './operation-admissions.js';
import type { NexusDb } from '../connection.js';
import type { DbTransaction } from './types.js';

const ASSISTANT_BUDGET_CAP_MICROUSD = 50000;

interface RunRow {
  readonly id: string;
  readonly sandbox_id: string;
  readonly conversation_id: string;
  readonly case_id: string | null;
  readonly status: string;
  readonly mode: string;
  readonly admission_id: string | null;
  readonly execution_context: unknown;
  readonly config_revision: string;
  readonly max_microusd: string | number;
  readonly question: string;
  readonly answer: string | null;
  readonly citations: AssistantCitation[];
  readonly cost_amount_microusd: string | number | null;
  readonly cost_basis: string | null;
  readonly error_code: string | null;
  readonly version: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface ConversationRow {
  readonly id: string;
  readonly sandbox_id: string;
  readonly case_id: string | null;
  readonly title: string;
  readonly version: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface MessageRow {
  readonly id: string;
  readonly conversation_id: string;
  readonly run_id: string | null;
  readonly role: string;
  readonly content: string;
  readonly citations: AssistantCitation[];
  readonly created_at: Date | string;
}

interface EventRow {
  readonly sequence: number | string;
  readonly event: string;
  readonly data: Record<string, unknown>;
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function costOf(row: RunRow): Cost | null {
  if (row.cost_amount_microusd === null || row.cost_basis === null) {
    return null;
  }
  return {
    amountMicrousd: String(row.cost_amount_microusd),
    basis: row.cost_basis as Cost['basis'],
  };
}

function mapRun(row: RunRow): AssistantRun {
  return AssistantRunSchema.parse({
    id: row.id,
    sandboxId: row.sandbox_id,
    conversationId: row.conversation_id,
    caseId: row.case_id,
    status: row.status as AssistantRunStatus,
    mode: row.mode as AssistantMode,
    admissionId: row.admission_id,
    configRevision: row.config_revision,
    maxMicrousd: String(row.max_microusd),
    question: row.question,
    answer: row.answer,
    citations: row.citations,
    cost: costOf(row),
    errorCode: row.error_code,
    version: row.version,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
}

function mapExecutionContext(value: unknown): ExecutionContext | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = ExecutionContextSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const RUN_COLUMNS = sql`
  id, sandbox_id, conversation_id, case_id, status, mode, admission_id,
  execution_context, config_revision, max_microusd, question, answer,
  citations, cost_amount_microusd, cost_basis, error_code, version,
  created_at, updated_at
`;

async function loadRunInTransaction(
  tx: DbTransaction | NexusDb,
  sandboxId: string,
  runId: string,
  forUpdate = false,
): Promise<RunRow | null> {
  const rows = asRows<RunRow>(
    await tx.execute(sql`
      SELECT ${RUN_COLUMNS}
      FROM nexus.assistant_runs
      WHERE sandbox_id = ${sandboxId} AND id = ${runId}
      ${forUpdate ? sql`FOR UPDATE` : sql``}
    `),
  );
  return rows[0] ?? null;
}

async function nextSequence(
  tx: DbTransaction,
  sandboxId: string,
  runId: string,
): Promise<number> {
  const rows = asRows<{ next: number | string }>(
    await tx.execute(sql`
      SELECT COALESCE(MAX(sequence), 0) + 1 AS next
      FROM nexus.assistant_run_events
      WHERE sandbox_id = ${sandboxId} AND run_id = ${runId}
    `),
  );
  const next = Number(rows[0]?.next ?? 1);
  if (!Number.isSafeInteger(next) || next < 1) {
    throw new Error('Assistant event sequence allocation failed');
  }
  return next;
}

async function insertEvents(
  tx: DbTransaction,
  sandboxId: string,
  runId: string,
  events: readonly AssistantEventDraft[],
  sequence: number,
): Promise<number> {
  let next = sequence;
  for (const event of events) {
    await tx.execute(sql`
      INSERT INTO nexus.assistant_run_events (
        id, sandbox_id, run_id, sequence, event, data, created_at
      ) VALUES (
        ${randomUUID()}, ${sandboxId}, ${runId}, ${next}, ${event.event},
        ${JSON.stringify(event.data)}::jsonb, clock_timestamp()
      )
    `);
    next += 1;
  }
  return next;
}

function mapEvent(row: EventRow): AssistantRunEvent {
  return AssistantRunEventSchema.parse({
    id: Number(row.sequence),
    event: row.event,
    data: row.data,
  });
}

export function createAssistantStore(db: NexusDb): AssistantStore {
  return {
    async getActiveSandbox(): Promise<string | null> {
      const rows = asRows<{ sandbox_id: string }>(
        await db.execute(sql`
          SELECT sandbox_id FROM nexus.active_sandbox LIMIT 1
        `),
      );
      return rows[0]?.sandbox_id ?? null;
    },

    async findAdmission(sandboxId, admissionId) {
      const admission = await findOperationAdmission(
        db,
        sandboxId,
        admissionId,
      );
      if (admission === null) {
        return null;
      }
      return {
        admissionId: admission.admissionId,
        sandboxId: admission.sandboxId,
        operationKind: admission.operationKind,
        mode: admission.mode,
        state: admission.state,
        maxMicrousd: admission.maxMicrousd,
        inputHash: admission.inputHash,
        provenance: admission.provenance,
        admittedAt: admission.admittedAt,
        expiresAt: admission.expiresAt,
        config: admission.config,
      };
    },

    async getCaseContext(
      sandboxId: string,
      caseId: string,
    ): Promise<AssistantCaseContext | null> {
      const rows = asRows<{
        id: string;
        title: string;
        summary: string | null;
        status: string;
        version: number;
        terminal_reason: string | null;
        verified_discrepancy_minor: string | number | null;
        discrepancy_evidence_id: string | null;
      }>(
        await db.execute(sql`
          SELECT id, title, summary, status, version, terminal_reason,
                 verified_discrepancy_minor, discrepancy_evidence_id
          FROM nexus.cases
          WHERE sandbox_id = ${sandboxId} AND id = ${caseId}
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      return {
        caseId: row.id,
        title: row.title,
        summary: row.summary,
        status: row.status,
        version: row.version,
        terminalReason: row.terminal_reason,
        verifiedDiscrepancyMinor:
          row.verified_discrepancy_minor === null
            ? null
            : String(row.verified_discrepancy_minor),
        discrepancyEvidenceId: row.discrepancy_evidence_id,
      };
    },

    async createRun(input): Promise<AssistantRun> {
      return db.transaction(async (tx) => {
        let conversationId = input.conversationId;
        if (conversationId === null) {
          conversationId = randomUUID();
          await tx.execute(sql`
            INSERT INTO nexus.assistant_conversations (
              id, sandbox_id, case_id, title, version, created_at, updated_at
            ) VALUES (
              ${conversationId}, ${input.sandboxId}, ${input.caseId},
              ${input.question.slice(0, 80)}, 1, clock_timestamp(),
              clock_timestamp()
            )
          `);
        } else {
          const conversations = asRows<{ id: string }>(
            await tx.execute(sql`
              SELECT id FROM nexus.assistant_conversations
              WHERE sandbox_id = ${input.sandboxId} AND id = ${conversationId}
              FOR UPDATE
            `),
          );
          if (!conversations[0]) {
            throw new Error('Assistant conversation disappeared');
          }
          await tx.execute(sql`
            UPDATE nexus.assistant_conversations
            SET version = version + 1, updated_at = clock_timestamp()
            WHERE sandbox_id = ${input.sandboxId} AND id = ${conversationId}
          `);
        }
        await tx.execute(sql`
          INSERT INTO nexus.assistant_runs (
            id, sandbox_id, conversation_id, case_id, status, mode, question,
            admission_id, execution_context, config_revision, max_microusd,
            idempotency_key, answer, citations, cost_amount_microusd,
            cost_basis, error_code, version, started_at, completed_at,
            cancelled_at, created_at, updated_at
          ) VALUES (
            ${input.runId}, ${input.sandboxId}, ${conversationId},
            ${input.caseId}, 'queued', ${input.mode}, ${input.question},
            ${input.admissionId},
            ${input.executionContext === null ? null : JSON.stringify(input.executionContext)}::jsonb,
            ${input.configRevision}, ${input.maxMicrousd}::bigint,
            ${input.idempotencyKey}, NULL, '[]'::jsonb, NULL, NULL, NULL, 1,
            NULL, NULL, NULL, clock_timestamp(), clock_timestamp()
          )
        `);
        await tx.execute(sql`
          INSERT INTO nexus.assistant_messages (
            id, sandbox_id, conversation_id, run_id, role, content, citations,
            created_at
          ) VALUES (
            ${randomUUID()}, ${input.sandboxId}, ${conversationId},
            ${input.runId}, 'user', ${input.question}, '[]'::jsonb,
            clock_timestamp()
          )
        `);
        await insertEvents(
          tx,
          input.sandboxId,
          input.runId,
          [
            {
              event: 'status',
              data: {
                kind: 'status',
                status: 'queued',
                message: 'Assistant run queued',
              },
            },
          ],
          1,
        );
        const row = await loadRunInTransaction(
          tx,
          input.sandboxId,
          input.runId,
        );
        if (!row) {
          throw new Error('Assistant run insert returned no row');
        }
        return mapRun(row);
      });
    },

    async getRun(sandboxId, runId): Promise<AssistantRun | null> {
      const row = await loadRunInTransaction(db, sandboxId, runId);
      return row === null ? null : mapRun(row);
    },

    async findRunByIdempotencyKey(
      sandboxId,
      idempotencyKey,
    ): Promise<AssistantRun | null> {
      const rows = asRows<RunRow>(
        await db.execute(sql`
          SELECT ${RUN_COLUMNS}
          FROM nexus.assistant_runs
          WHERE sandbox_id = ${sandboxId}
            AND idempotency_key = ${idempotencyKey}
          LIMIT 1
        `),
      );
      return rows[0] ? mapRun(rows[0]) : null;
    },

    async getConversation(
      sandboxId,
      conversationId,
    ): Promise<AssistantConversationDetail | null> {
      const rows = asRows<ConversationRow>(
        await db.execute(sql`
          SELECT id, sandbox_id, case_id, title, version, created_at, updated_at
          FROM nexus.assistant_conversations
          WHERE sandbox_id = ${sandboxId} AND id = ${conversationId}
          LIMIT 1
        `),
      );
      const conversation = rows[0];
      if (!conversation) {
        return null;
      }
      const messages = asRows<MessageRow>(
        await db.execute(sql`
          SELECT id, conversation_id, run_id, role, content, citations,
                 created_at
          FROM nexus.assistant_messages
          WHERE sandbox_id = ${sandboxId} AND conversation_id = ${conversationId}
          ORDER BY created_at ASC, id ASC
          LIMIT 200
        `),
      );
      return AssistantConversationDetailSchema.parse({
        conversation: {
          id: conversation.id,
          sandboxId: conversation.sandbox_id,
          caseId: conversation.case_id,
          title: conversation.title,
          version: conversation.version,
          createdAt: iso(conversation.created_at),
          updatedAt: iso(conversation.updated_at),
        },
        messages: messages.map((message) => ({
          id: message.id,
          conversationId: message.conversation_id,
          runId: message.run_id,
          role: message.role,
          content: message.content,
          citations: message.citations,
          createdAt: iso(message.created_at),
        })),
      });
    },

    async listEvents(input): Promise<AssistantRunEvent[]> {
      const rows = asRows<EventRow>(
        await db.execute(sql`
          SELECT sequence, event, data
          FROM nexus.assistant_run_events
          WHERE sandbox_id = ${input.sandboxId}
            AND run_id = ${input.runId}
            AND sequence > ${input.after}
          ORDER BY sequence ASC
          LIMIT ${input.limit}
        `),
      );
      return rows.map(mapEvent);
    },

    async cancelRun(sandboxId, runId) {
      return db.transaction(async (tx) => {
        const row = await loadRunInTransaction(tx, sandboxId, runId, true);
        if (row === null) {
          return { ok: false as const, conflict: 'NOT_FOUND' as const };
        }
        if (
          row.status === 'completed' ||
          row.status === 'failed' ||
          row.status === 'cancelled'
        ) {
          return { ok: false as const, conflict: 'TERMINAL' as const };
        }
        const sequence = await nextSequence(tx, sandboxId, runId);
        await insertEvents(
          tx,
          sandboxId,
          runId,
          [
            {
              event: 'status',
              data: {
                kind: 'status',
                status: 'cancelled',
                message: 'Assistant run cancelled by the operator',
              },
            },
          ],
          sequence,
        );
        const updated = asRows<RunRow>(
          await tx.execute(sql`
            UPDATE nexus.assistant_runs
            SET status = 'cancelled',
                cancelled_at = clock_timestamp(),
                version = version + 1,
                updated_at = clock_timestamp()
            WHERE sandbox_id = ${sandboxId} AND id = ${runId}
            RETURNING id, sandbox_id, conversation_id, case_id, status, mode,
                      admission_id, execution_context, config_revision,
                      max_microusd, question, answer, citations,
                      cost_amount_microusd, cost_basis, error_code, version,
                      created_at, updated_at
          `),
        );
        if (!updated[0]) {
          throw new Error('Assistant cancellation returned no row');
        }
        return { ok: true as const, run: mapRun(updated[0]) };
      });
    },

    async claimNextRun(): Promise<AssistantRunClaim | null> {
      return db.transaction(async (tx) => {
        const claimed = asRows<RunRow>(
          await tx.execute(sql`
            WITH candidate AS (
              SELECT id
              FROM nexus.assistant_runs
              WHERE status = 'queued'
                 OR (
                   status = 'running'
                   AND updated_at < clock_timestamp() - interval '5 minutes'
                 )
              ORDER BY created_at ASC, id ASC
              LIMIT 1
              FOR UPDATE SKIP LOCKED
            )
            UPDATE nexus.assistant_runs r
            SET status = 'running',
                started_at = COALESCE(r.started_at, clock_timestamp()),
                version = r.version + 1,
                updated_at = clock_timestamp()
            FROM candidate c
            WHERE r.id = c.id
            RETURNING r.id, r.sandbox_id, r.conversation_id, r.case_id, r.status,
                      r.mode, r.admission_id, r.execution_context,
                      r.config_revision, r.max_microusd, r.question, r.answer,
                      r.citations, r.cost_amount_microusd, r.cost_basis,
                      r.error_code, r.version, r.created_at, r.updated_at
          `),
        );
        const row = claimed[0];
        if (!row) {
          return null;
        }
        return {
          run: mapRun(row),
          executionContext: mapExecutionContext(row.execution_context),
        };
      });
    },

    async ensureBudgetAccount(run: AssistantRun): Promise<string> {
      const cap =
        run.mode === 'live'
          ? Math.min(
              Number(run.maxMicrousd),
              ASSISTANT_BUDGET_CAP_MICROUSD,
            )
          : ASSISTANT_BUDGET_CAP_MICROUSD;
      return db.transaction(async (tx) => {
        const inserted = asRows<{ id: string }>(
          await tx.execute(sql`
            INSERT INTO nexus.budget_accounts (
              id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
              cap_microusd, used_microusd, reserved_microusd, state, created_at,
              updated_at
            ) VALUES (
              ${randomUUID()}, ${run.sandboxId}, 'assistant', ${run.id}, NULL, 0,
              ${cap}::bigint, 0, 0, 'active', clock_timestamp(),
              clock_timestamp()
            )
            ON CONFLICT (sandbox_id, owner_kind, owner_id) DO NOTHING
            RETURNING id
          `),
        );
        let accountId = inserted[0]?.id;
        if (accountId === undefined) {
          const existing = asRows<{ id: string }>(
            await tx.execute(sql`
              SELECT id FROM nexus.budget_accounts
              WHERE sandbox_id = ${run.sandboxId}
                AND owner_kind = 'assistant'
                AND owner_id = ${run.id}
              LIMIT 1
            `),
          );
          accountId = existing[0]?.id;
        }
        if (typeof accountId !== 'string') {
          throw new Error('Assistant budget account resolution failed');
        }
        if (run.admissionId !== null) {
          const bound = asRows<{ id: string }>(
            await tx.execute(sql`
              UPDATE nexus.operation_admissions AS admission
              SET budget_account_id = COALESCE(admission.budget_account_id, ${accountId})
              WHERE admission.sandbox_id = ${run.sandboxId}
                AND admission.id = ${run.admissionId}
                AND (admission.budget_account_id IS NULL OR admission.budget_account_id = ${accountId})
                AND NOT EXISTS (
                  SELECT 1
                  FROM nexus.operation_admissions AS other
                  WHERE other.sandbox_id = admission.sandbox_id
                    AND other.budget_account_id = ${accountId}
                    AND other.id <> admission.id
                )
              RETURNING admission.id
            `),
          );
          if (bound.length !== 1) {
            throw new Error(
              'The assistant admission is already bound to another budget account',
            );
          }
        }
        return accountId;
      });
    },

    async appendEvents(sandboxId, runId, events): Promise<void> {
      if (events.length === 0) {
        return;
      }
      await db.transaction(async (tx) => {
        const row = await loadRunInTransaction(tx, sandboxId, runId, true);
        if (row === null || row.status !== 'running') {
          return;
        }
        const sequence = await nextSequence(tx, sandboxId, runId);
        await insertEvents(tx, sandboxId, runId, events, sequence);
      });
    },

    async finishRun(input): Promise<AssistantRun> {
      return db.transaction(async (tx) => {
        const row = await loadRunInTransaction(
          tx,
          input.sandboxId,
          input.runId,
          true,
        );
        if (row === null) {
          throw new Error('Assistant run disappeared');
        }
        if (row.status !== 'running') {
          return mapRun(row);
        }
        const sequence = await nextSequence(tx, input.sandboxId, input.runId);
        await insertEvents(
          tx,
          input.sandboxId,
          input.runId,
          input.events,
          sequence,
        );
        await tx.execute(sql`
          INSERT INTO nexus.assistant_messages (
            id, sandbox_id, conversation_id, run_id, role, content, citations,
            created_at
          ) VALUES (
            ${randomUUID()}, ${input.sandboxId}, ${row.conversation_id},
            ${input.runId}, 'assistant', ${input.answer},
            ${JSON.stringify(input.citations)}::jsonb, clock_timestamp()
          )
        `);
        const updated = asRows<RunRow>(
          await tx.execute(sql`
            UPDATE nexus.assistant_runs
            SET status = 'completed',
                answer = ${input.answer},
                citations = ${JSON.stringify(input.citations)}::jsonb,
                cost_amount_microusd = ${input.cost?.amountMicrousd ?? null},
                cost_basis = ${input.cost?.basis ?? null},
                version = version + 1,
                completed_at = clock_timestamp(),
                updated_at = clock_timestamp()
            WHERE sandbox_id = ${input.sandboxId} AND id = ${input.runId}
            RETURNING id, sandbox_id, conversation_id, case_id, status, mode,
                      admission_id, execution_context, config_revision,
                      max_microusd, question, answer, citations,
                      cost_amount_microusd, cost_basis, error_code, version,
                      created_at, updated_at
          `),
        );
        if (!updated[0]) {
          throw new Error('Assistant completion returned no row');
        }
        return mapRun(updated[0]);
      });
    },

    async failRun(input): Promise<AssistantRun> {
      return db.transaction(async (tx) => {
        const row = await loadRunInTransaction(
          tx,
          input.sandboxId,
          input.runId,
          true,
        );
        if (row === null) {
          throw new Error('Assistant run disappeared');
        }
        if (
          row.status === 'completed' ||
          row.status === 'failed' ||
          row.status === 'cancelled'
        ) {
          return mapRun(row);
        }
        const sequence = await nextSequence(tx, input.sandboxId, input.runId);
        await insertEvents(
          tx,
          input.sandboxId,
          input.runId,
          [
            {
              event: 'error',
              data: {
                kind: 'error',
                code: input.errorCode,
                message: input.message.slice(0, 2000),
              },
            },
            {
              event: 'status',
              data: {
                kind: 'status',
                status: 'failed',
                message: 'Assistant run failed',
              },
            },
          ],
          sequence,
        );
        const updated = asRows<RunRow>(
          await tx.execute(sql`
            UPDATE nexus.assistant_runs
            SET status = 'failed',
                error_code = ${input.errorCode.slice(0, 100)},
                version = version + 1,
                completed_at = clock_timestamp(),
                updated_at = clock_timestamp()
            WHERE sandbox_id = ${input.sandboxId} AND id = ${input.runId}
            RETURNING id, sandbox_id, conversation_id, case_id, status, mode,
                      admission_id, execution_context, config_revision,
                      max_microusd, question, answer, citations,
                      cost_amount_microusd, cost_basis, error_code, version,
                      created_at, updated_at
          `),
        );
        if (!updated[0]) {
          throw new Error('Assistant failure returned no row');
        }
        return mapRun(updated[0]);
      });
    },

    async searchCases(
      sandboxId: string,
      rawArgs: AssistantCaseSearchArgs,
    ): Promise<AssistantCaseSearchItem[]> {
      const args = AssistantCaseSearchArgsSchema.parse(rawArgs);
      const limit = Math.min(args.limit ?? 25, 25);
      const conditions = [
        sql`c.sandbox_id = ${sandboxId}`,
        sql`c.origin = 'runtime'`,
      ];
      if (args.query !== undefined) {
        const pattern = `%${args.query.replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
        conditions.push(sql`(c.title ILIKE ${pattern} OR c.summary ILIKE ${pattern})`);
      }
      if (args.statuses !== undefined && args.statuses.length > 0) {
        conditions.push(sql`c.status = ANY(${args.statuses}::text[])`);
      }
      if (args.minimumVerifiedDiscrepancyMinor !== undefined) {
        conditions.push(
          sql`c.verified_discrepancy_minor >= ${args.minimumVerifiedDiscrepancyMinor}::bigint`,
        );
      }
      if (args.entityType !== undefined) {
        const entityIds = args.entityIds;
        conditions.push(sql`EXISTS (
          SELECT 1 FROM nexus.case_entity_links l
          WHERE l.sandbox_id = c.sandbox_id
            AND l.case_id = c.id
            AND l.entity_type = ${args.entityType}
            ${
              entityIds === undefined || entityIds.length === 0
                ? sql``
                : sql`AND l.entity_id = ANY(${entityIds}::uuid[])`
            }
        )`);
      } else if (args.entityIds !== undefined && args.entityIds.length > 0) {
        conditions.push(sql`EXISTS (
          SELECT 1 FROM nexus.case_entity_links l
          WHERE l.sandbox_id = c.sandbox_id
            AND l.case_id = c.id
            AND l.entity_id = ANY(${args.entityIds}::uuid[])
        )`);
      }
      const rows = asRows<{
        id: string;
        title: string;
        status: string;
        version: number;
        verified_discrepancy_minor: string | number | null;
        discrepancy_evidence_id: string | null;
      }>(
        await db.execute(sql`
          SELECT c.id, c.title, c.status, c.version,
                 c.verified_discrepancy_minor, c.discrepancy_evidence_id
          FROM nexus.cases c
          WHERE ${sql.join(conditions, sql` AND `)}
          ORDER BY c.updated_at DESC, c.id ASC
          LIMIT ${limit}
        `),
      );
      return rows.map((row) => ({
        caseId: row.id,
        title: row.title,
        status: row.status as AssistantCaseSearchItem['status'],
        caseVersion: row.version,
        verifiedDiscrepancyMinor:
          row.verified_discrepancy_minor === null
            ? null
            : String(row.verified_discrepancy_minor),
        discrepancyEvidenceId: row.discrepancy_evidence_id,
      }));
    },

    async getEvidence(
      sandboxId: string,
      rawArgs: AssistantEvidenceArgs,
    ): Promise<AssistantEvidenceItem | null> {
      const args = AssistantEvidenceArgsSchema.parse(rawArgs);
      const rows = asRows<{
        id: string;
        case_id: string | null;
        kind: string;
        source_status: string;
        source_system: string | null;
        source_type: string | null;
        source_id: string | null;
        source_version: number | null;
        content_hash: string;
        captured_facts: unknown;
      }>(
        await db.execute(sql`
          SELECT id, case_id, kind, source_status, source_system, source_type,
                 source_id, source_version, content_hash, captured_facts
          FROM nexus.evidence
          WHERE sandbox_id = ${sandboxId} AND id = ${args.evidenceId}
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      const facts = JSON.stringify(row.captured_facts);
      const preview =
        facts.length <= 4000 ? row.captured_facts : { preview: facts.slice(0, 4000) };
      return {
        evidenceId: row.id,
        caseId: row.case_id,
        kind: row.kind,
        sourceStatus: row.source_status as 'available' | 'missing',
        sourceRef:
          row.source_system && row.source_type && row.source_id && row.source_version !== null
            ? {
                system: row.source_system as 'nexus' | 'enterprise',
                type: row.source_type,
                id: row.source_id,
                version: row.source_version,
              }
            : null,
        contentHash: row.content_hash,
        factsPreview: preview as AssistantEvidenceItem['factsPreview'],
      };
    },

    async searchApprovedMemory(
      sandboxId: string,
      rawArgs: AssistantMemoryArgs,
    ): Promise<AssistantMemoryItem[]> {
      const args = AssistantMemoryArgsSchema.parse(rawArgs);
      const rows = asRows<{
        entry_id: string;
        revision_id: string;
        summary: string;
        approved_at: Date | string;
        review_due_at: Date | string;
        evidence_ids: string[];
      }>(
        await db.execute(sql`
          SELECT me.id AS entry_id, mr.id AS revision_id, mr.summary,
                 me.approved_at, me.review_due_at,
                 ARRAY(
                   SELECT mev.evidence_id
                   FROM nexus.memory_evidence mev
                   WHERE mev.sandbox_id = me.sandbox_id
                     AND mev.revision_id = mr.id
                     AND mev.relation = 'case_evidence'
                   ORDER BY mev.evidence_id ASC
                 ) AS evidence_ids
          FROM nexus.memory_entries me
          JOIN nexus.memory_revisions mr
            ON mr.sandbox_id = me.sandbox_id
           AND mr.id = me.current_revision_id
          CROSS JOIN LATERAL (
            SELECT websearch_to_tsquery('english', ${args.query}) AS query
          ) q
          WHERE me.sandbox_id = ${sandboxId}
            AND me.state = 'approved'
            AND me.review_due_at > clock_timestamp()
            AND me.approved_at IS NOT NULL
            AND to_tsvector('english', mr.summary) @@ q.query
          ORDER BY ts_rank_cd(to_tsvector('english', mr.summary), q.query) DESC,
                   mr.id ASC
          LIMIT ${Math.min(args.limit ?? 5, 5)}
        `),
      );
      return rows.map((row) => ({
        entryId: row.entry_id,
        revisionId: row.revision_id,
        summary: row.summary,
        authority: 'historical_experience' as const,
        approvedAt: iso(row.approved_at),
        reviewDueAt: iso(row.review_due_at),
        evidenceIds: row.evidence_ids ?? [],
      }));
    },
  };
}

export type AssistantStoreBundle = AssistantStore;
