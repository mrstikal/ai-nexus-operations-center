import { sql } from 'drizzle-orm';
import {
  DashboardBriefingSchema,
  DashboardBriefingSectionSchema,
  DashboardSnapshotSchema,
  ExecutionContextSchema,
  type Cost,
  type DashboardBriefing,
  type DashboardBriefingSection,
  type DashboardCounts,
  type DashboardMetric,
  type DashboardSnapshot,
  type ExecutionContext,
  type GatewayAttribution,
  type ModelUsage,
} from '@nexus/contracts';
import type { DashboardAttentionInput } from '@nexus/application/dashboard/alerts';
import type {
  DashboardBriefingCreateInput,
  DashboardBriefingStore,
} from '@nexus/application/dashboard/briefing';
import type {
  DashboardStore,
  DashboardStoreData,
} from '@nexus/application/dashboard/queries';
import { findOperationAdmission } from './operation-admissions.js';
import type { NexusDb } from '../connection.js';

const BRIEFING_BUDGET_CAP_MICROUSD = 30000;

interface BriefingRow {
  readonly id: string;
  readonly sandbox_id: string;
  readonly snapshot_id: string;
  readonly snapshot: unknown;
  readonly status: string;
  readonly mode: string;
  readonly admission_id: string | null;
  readonly execution_context: unknown;
  readonly config_revision: string;
  readonly max_microusd: string | number;
  readonly sections: unknown;
  readonly usage_input_tokens: number | null;
  readonly usage_output_tokens: number | null;
  readonly attribution: unknown;
  readonly cost_amount_microusd: string | number | null;
  readonly cost_basis: string | null;
  readonly error_code: string | null;
  readonly created_at: Date | string;
  readonly completed_at: Date | string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function mapBriefing(row: BriefingRow): DashboardBriefing {
  const sections = DashboardBriefingSectionSchema.array()
    .max(8)
    .parse(row.sections);
  return DashboardBriefingSchema.parse({
    id: row.id,
    sandboxId: row.sandbox_id,
    snapshotId: row.snapshot_id,
    asOf: DashboardSnapshotSchema.parse(row.snapshot).asOf,
    status: row.status,
    mode: row.mode,
    admissionId: row.admission_id,
    configRevision: row.config_revision,
    maxMicrousd: String(row.max_microusd),
    sections,
    usage:
      row.usage_input_tokens === null || row.usage_output_tokens === null
        ? null
        : {
            inputTokens: row.usage_input_tokens,
            outputTokens: row.usage_output_tokens,
          },
    attribution:
      row.attribution === null || row.attribution === undefined
        ? null
        : row.attribution,
    cost:
      row.cost_amount_microusd === null || row.cost_basis === null
        ? null
        : {
            amountMicrousd: String(row.cost_amount_microusd),
            basis: row.cost_basis,
          },
    errorCode: row.error_code,
    createdAt: iso(row.created_at),
    completedAt: isoOrNull(row.completed_at),
  });
}

function mapExecutionContext(value: unknown): ExecutionContext | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = ExecutionContextSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function asRows<T>(result: unknown): T[] {
  const rows =
    result !== null && typeof result === 'object' && 'rows' in result
      ? (result as { rows: unknown }).rows
      : result;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

function count(value: unknown): number {
  return Number(value ?? 0);
}

const CASE_FIELDS: Record<string, keyof DashboardCounts['cases']> = {
  new: 'new',
  investigating: 'investigating',
  needs_input: 'needsInput',
  needs_approval: 'needsApproval',
  executing: 'executing',
  resolved: 'resolved',
  escalated: 'escalated',
  cancelled: 'cancelled',
};

const RUN_FIELDS: Record<string, keyof DashboardCounts['runs']> = {
  queued: 'queued',
  running: 'running',
  waiting_input: 'waitingInput',
  waiting_approval: 'waitingApproval',
  waiting_dependency: 'waitingDependency',
  blocked: 'blocked',
  budget_exhausted: 'budgetExhausted',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
};

const ACTION_FIELDS: Record<string, keyof DashboardCounts['actions']> = {
  pending: 'pending',
  in_progress: 'inProgress',
  succeeded: 'succeeded',
  retryable_failure: 'retryableFailure',
  unknown: 'unknown',
  permanent_failure: 'permanentFailure',
  cancelled: 'cancelled',
};

function zeroCases(): DashboardCounts['cases'] {
  return {
    new: 0,
    investigating: 0,
    needsInput: 0,
    needsApproval: 0,
    executing: 0,
    resolved: 0,
    escalated: 0,
    cancelled: 0,
  };
}

function zeroRuns(): DashboardCounts['runs'] {
  return {
    queued: 0,
    running: 0,
    waitingInput: 0,
    waitingApproval: 0,
    waitingDependency: 0,
    blocked: 0,
    budgetExhausted: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
}

function zeroActions(): DashboardCounts['actions'] {
  return {
    pending: 0,
    inProgress: 0,
    succeeded: 0,
    retryableFailure: 0,
    unknown: 0,
    permanentFailure: 0,
    cancelled: 0,
  };
}

export function createDashboardStore(db: NexusDb): DashboardStore &
  DashboardBriefingStore {
  return {
    async getActiveSandbox(): Promise<string | null> {
      const rows = asRows<{ sandbox_id: string }>(
        await db.execute(sql`
          SELECT a.sandbox_id
          FROM nexus.active_sandbox a
          JOIN nexus.sandboxes s ON s.id = a.sandbox_id
          WHERE s.status = 'active'
          LIMIT 1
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

    async materialVersion(sandboxId: string): Promise<string> {
      const rows = asRows<{ version: string }>(
        await db.execute(sql`
          SELECT md5(concat_ws('|',
            (SELECT count(*) FROM nexus.cases WHERE sandbox_id = ${sandboxId}),
            (SELECT coalesce(max(updated_at)::text, '') FROM nexus.cases WHERE sandbox_id = ${sandboxId}),
            (SELECT count(*) FROM nexus.workflow_runs WHERE sandbox_id = ${sandboxId}),
            (SELECT coalesce(max(updated_at)::text, '') FROM nexus.workflow_runs WHERE sandbox_id = ${sandboxId}),
            (SELECT count(*) FROM nexus.action_executions WHERE sandbox_id = ${sandboxId}),
            (SELECT coalesce(max(updated_at)::text, '') FROM nexus.action_executions WHERE sandbox_id = ${sandboxId}),
            (SELECT count(*) FROM nexus.action_revisions WHERE sandbox_id = ${sandboxId}),
            (SELECT coalesce(max(updated_at)::text, '') FROM nexus.action_revisions WHERE sandbox_id = ${sandboxId}),
            (SELECT count(*) FROM nexus.model_calls WHERE sandbox_id = ${sandboxId}),
            (SELECT coalesce(max(created_at)::text, '') FROM nexus.model_calls WHERE sandbox_id = ${sandboxId}),
            (SELECT count(*) FROM nexus.dead_letters WHERE sandbox_id = ${sandboxId}),
            (SELECT coalesce(max(created_at)::text, '') FROM nexus.dead_letters WHERE sandbox_id = ${sandboxId})
          )) AS version
        `),
      );
      return rows[0]?.version ?? '0';
    },

    async loadSnapshot(sandboxId: string): Promise<DashboardStoreData> {
      const asOfRows = asRows<{ as_of: Date | string }>(
        await db.execute(sql`SELECT clock_timestamp() AS as_of`),
      );
      const caseRows = asRows<{ status: string; count: number }>(
        await db.execute(sql`
          SELECT status, count(*)::int AS count
          FROM nexus.cases
          WHERE sandbox_id = ${sandboxId}
          GROUP BY status
        `),
      );
      const attentionCaseRows = asRows<{
        id: string;
        title: string;
        status: string;
        updated_at: Date | string;
      }>(
        await db.execute(sql`
          SELECT id, title, status, updated_at
          FROM nexus.cases
          WHERE sandbox_id = ${sandboxId}
            AND status IN ('needs_input', 'needs_approval', 'escalated')
          ORDER BY updated_at DESC, id DESC
          LIMIT 30
        `),
      );
      const caseIdRows = asRows<{ id: string }>(
        await db.execute(sql`
          SELECT id FROM nexus.cases
          WHERE sandbox_id = ${sandboxId}
          ORDER BY updated_at DESC, id DESC
          LIMIT 100
        `),
      );
      const runRows = asRows<{ status: string; count: number }>(
        await db.execute(sql`
          SELECT status, count(*)::int AS count
          FROM nexus.workflow_runs
          WHERE sandbox_id = ${sandboxId}
          GROUP BY status
        `),
      );
      const blockedRunRows = asRows<{
        id: string;
        case_id: string;
        status: string;
        last_error: string | null;
        updated_at: Date | string;
      }>(
        await db.execute(sql`
          SELECT id, case_id, status, last_error, updated_at
          FROM nexus.workflow_runs
          WHERE sandbox_id = ${sandboxId}
            AND status IN ('blocked', 'budget_exhausted')
          ORDER BY updated_at DESC, id DESC
          LIMIT 20
        `),
      );
      const actionRows = asRows<{ state: string; count: number }>(
        await db.execute(sql`
          SELECT state, count(*)::int AS count
          FROM nexus.action_executions
          WHERE sandbox_id = ${sandboxId}
          GROUP BY state
        `),
      );
      const unknownActionRows = asRows<{
        id: string;
        case_id: string;
        command_kind: string;
        updated_at: Date | string;
      }>(
        await db.execute(sql`
          SELECT id, case_id, command_kind, updated_at
          FROM nexus.action_executions
          WHERE sandbox_id = ${sandboxId} AND state = 'unknown'
          ORDER BY updated_at DESC, id DESC
          LIMIT 20
        `),
      );
      const approvalRows = asRows<{ count: number }>(
        await db.execute(sql`
          SELECT count(*)::int AS count
          FROM nexus.action_revisions
          WHERE sandbox_id = ${sandboxId} AND state = 'pending_approval'
        `),
      );
      const deadRows = asRows<{ count: number }>(
        await db.execute(sql`
          SELECT count(*)::int AS count
          FROM nexus.dead_letters
          WHERE sandbox_id = ${sandboxId}
        `),
      );
      const deadAttentionRows = asRows<{
        id: string;
        event_type: string | null;
        reason_code: string;
        reason_detail: string;
        created_at: Date | string;
      }>(
        await db.execute(sql`
          SELECT id, event_type, reason_code, reason_detail, created_at
          FROM nexus.dead_letters
          WHERE sandbox_id = ${sandboxId}
          ORDER BY created_at DESC, id DESC
          LIMIT 20
        `),
      );
      const aiRows = asRows<{
        calls: number;
        replay_calls: number;
        live_calls: number;
        reserved_calls: number;
        settled_calls: number;
        failed_calls: number;
        uncertain_calls: number;
        settled_microusd: string;
        reserved_microusd: string;
      }>(
        await db.execute(sql`
          SELECT
            count(*)::int AS calls,
            count(*) FILTER (WHERE mode = 'replay')::int AS replay_calls,
            count(*) FILTER (WHERE mode = 'live')::int AS live_calls,
            count(*) FILTER (WHERE state = 'reserved')::int AS reserved_calls,
            count(*) FILTER (WHERE state = 'settled')::int AS settled_calls,
            count(*) FILTER (WHERE state = 'failed')::int AS failed_calls,
            count(*) FILTER (WHERE state = 'uncertain')::int AS uncertain_calls,
            coalesce(sum(CASE WHEN state = 'settled' THEN settled_microusd ELSE 0 END), 0)::text AS settled_microusd,
            coalesce(sum(CASE WHEN state IN ('reserved', 'uncertain') THEN reserved_microusd ELSE 0 END), 0)::text AS reserved_microusd
          FROM nexus.model_calls
          WHERE sandbox_id = ${sandboxId}
        `),
      );

      const cases = zeroCases();
      for (const row of caseRows) {
        const field = CASE_FIELDS[row.status];
        if (field) {
          cases[field] = count(row.count);
        }
      }
      const runs = zeroRuns();
      for (const row of runRows) {
        const field = RUN_FIELDS[row.status];
        if (field) {
          runs[field] = count(row.count);
        }
      }
      const actions = zeroActions();
      for (const row of actionRows) {
        const field = ACTION_FIELDS[row.state];
        if (field) {
          actions[field] = count(row.count);
        }
      }
      const aiRow = aiRows[0];
      const ai = {
        calls: count(aiRow?.calls),
        replayCalls: count(aiRow?.replay_calls),
        liveCalls: count(aiRow?.live_calls),
        reservedCalls: count(aiRow?.reserved_calls),
        settledCalls: count(aiRow?.settled_calls),
        failedCalls: count(aiRow?.failed_calls),
        uncertainCalls: count(aiRow?.uncertain_calls),
        settledMicrousd: aiRow?.settled_microusd ?? '0',
        reservedMicrousd: aiRow?.reserved_microusd ?? '0',
      };
      const counts: DashboardCounts = {
        cases,
        runs,
        actions,
        ai,
        pendingApprovals: count(approvalRows[0]?.count),
        deadLetters: count(deadRows[0]?.count),
      };
      const attentionCaseIds = [...new Set(attentionCaseRows.map((row) => row.id))];
      const metrics: DashboardMetric[] = [
        {
          key: 'cases.open',
          label: 'Open cases',
          value: String(
            cases.new +
              cases.investigating +
              cases.needsInput +
              cases.needsApproval +
              cases.executing,
          ),
          unit: 'count',
          sourceIds: attentionCaseIds.slice(0, 20),
        },
        {
          key: 'cases.needs_input',
          label: 'Cases needing input',
          value: String(cases.needsInput),
          unit: 'count',
          sourceIds: attentionCaseRows
            .filter((row) => row.status === 'needs_input')
            .map((row) => row.id)
            .slice(0, 20),
        },
        {
          key: 'cases.needs_approval',
          label: 'Cases awaiting approval',
          value: String(cases.needsApproval),
          unit: 'count',
          sourceIds: attentionCaseRows
            .filter((row) => row.status === 'needs_approval')
            .map((row) => row.id)
            .slice(0, 20),
        },
        {
          key: 'cases.resolved',
          label: 'Resolved cases',
          value: String(cases.resolved),
          unit: 'count',
          sourceIds: [],
        },
        {
          key: 'cases.escalated',
          label: 'Escalated cases',
          value: String(cases.escalated),
          unit: 'count',
          sourceIds: [],
        },
        {
          key: 'cases.cancelled',
          label: 'Cancelled cases',
          value: String(cases.cancelled),
          unit: 'count',
          sourceIds: [],
        },
        {
          key: 'runs.blocked',
          label: 'Blocked workflow runs',
          value: String(runs.blocked),
          unit: 'count',
          sourceIds: blockedRunRows
            .filter((row) => row.status === 'blocked')
            .map((row) => row.id)
            .slice(0, 20),
        },
        {
          key: 'runs.budget_exhausted',
          label: 'Budget-exhausted workflow runs',
          value: String(runs.budgetExhausted),
          unit: 'count',
          sourceIds: blockedRunRows
            .filter((row) => row.status === 'budget_exhausted')
            .map((row) => row.id)
            .slice(0, 20),
        },
        {
          key: 'approvals.pending',
          label: 'Revisions pending approval',
          value: String(counts.pendingApprovals),
          unit: 'count',
          sourceIds: [],
        },
        {
          key: 'events.dead_letters',
          label: 'Dead-letter events',
          value: String(counts.deadLetters),
          unit: 'count',
          sourceIds: deadAttentionRows.map((row) => row.id).slice(0, 20),
        },
        {
          key: 'actions.unknown',
          label: 'Unknown action executions',
          value: String(actions.unknown),
          unit: 'count',
          sourceIds: unknownActionRows.map((row) => row.id).slice(0, 20),
        },
        {
          key: 'ai.calls',
          label: 'Model calls',
          value: String(ai.calls),
          unit: 'count',
          sourceIds: [],
        },
        {
          key: 'ai.replay_calls',
          label: 'Replay model calls',
          value: String(ai.replayCalls),
          unit: 'count',
          sourceIds: [],
        },
        {
          key: 'ai.live_calls',
          label: 'Live model calls',
          value: String(ai.liveCalls),
          unit: 'count',
          sourceIds: [],
        },
        {
          key: 'ai.settled_microusd',
          label: 'Settled AI cost',
          value: ai.settledMicrousd,
          unit: 'microusd',
          sourceIds: [],
        },
        {
          key: 'ai.reserved_microusd',
          label: 'Reserved or uncertain AI cost',
          value: ai.reservedMicrousd,
          unit: 'microusd',
          sourceIds: [],
        },
        {
          key: 'ai.uncertain_calls',
          label: 'Uncertain model calls',
          value: String(ai.uncertainCalls),
          unit: 'count',
          sourceIds: [],
        },
      ];
      const attention: DashboardAttentionInput = {
        needsInput: attentionCaseRows
          .filter((row) => row.status === 'needs_input')
          .map((row) => ({
            id: row.id,
            title: row.title,
            updatedAt: iso(row.updated_at),
          })),
        needsApproval: attentionCaseRows
          .filter((row) => row.status === 'needs_approval')
          .map((row) => ({
            id: row.id,
            title: row.title,
            updatedAt: iso(row.updated_at),
          })),
        escalated: attentionCaseRows
          .filter((row) => row.status === 'escalated')
          .map((row) => ({
            id: row.id,
            title: row.title,
            updatedAt: iso(row.updated_at),
          })),
        blockedRuns: blockedRunRows.map((row) => ({
          runId: row.id,
          caseId: row.case_id,
          status:
            row.status === 'budget_exhausted' ? 'budget_exhausted' : 'blocked',
          lastError: row.last_error,
          updatedAt: iso(row.updated_at),
        })),
        deadLetters: deadAttentionRows.map((row) => ({
          id: row.id,
          eventType: row.event_type,
          reasonCode: row.reason_code,
          reasonDetail: row.reason_detail,
          receivedAt: iso(row.created_at),
        })),
        unknownActions: unknownActionRows.map((row) => ({
          executionId: row.id,
          caseId: row.case_id,
          commandKind: row.command_kind,
          updatedAt: iso(row.updated_at),
        })),
      };
      return {
        asOf: iso(asOfRows[0]?.as_of ?? new Date()),
        counts,
        metrics,
        attention,
        caseIds: caseIdRows.map((row) => row.id),
      };
    },

    async createBriefing(
      input: DashboardBriefingCreateInput,
    ): Promise<DashboardBriefing> {
      const inserted = asRows<BriefingRow>(
        await db.execute(sql`
          INSERT INTO nexus.dashboard_briefings (
            id, sandbox_id, snapshot_id, snapshot, snapshot_hash, status,
            mode, admission_id, execution_context, config_revision,
            max_microusd, sections, usage_input_tokens, usage_output_tokens,
            cost_amount_microusd, cost_basis, error_code,
            idempotency_key, requested_by_id, version, created_at, updated_at,
            completed_at
          ) VALUES (
            ${input.briefingId}, ${input.snapshot.sandboxId},
            ${input.snapshot.snapshotId}, ${JSON.stringify(input.snapshot)}::jsonb,
            ${input.snapshotHash}, 'queued', ${input.admission.mode},
            ${input.admission.admissionId},
            ${JSON.stringify(input.executionContext)}::jsonb,
            ${input.admission.config.configRevision},
            ${input.admission.mode === 'live' ? input.admission.maxMicrousd : '0'}::bigint,
            '[]'::jsonb, NULL, NULL, NULL, NULL, NULL,
            ${input.idempotencyKey}, ${input.actorId}, 1,
            clock_timestamp(), clock_timestamp(), NULL
          )
          ON CONFLICT (sandbox_id, idempotency_key) DO NOTHING
          RETURNING *
        `),
      );
      if (inserted[0]) {
        return mapBriefing(inserted[0]);
      }
      const existing = asRows<BriefingRow>(
        await db.execute(sql`
          SELECT * FROM nexus.dashboard_briefings
          WHERE sandbox_id = ${input.snapshot.sandboxId}
            AND idempotency_key = ${input.idempotencyKey}
          LIMIT 1
        `),
      );
      if (!existing[0]) {
        throw new Error('Dashboard briefing idempotency lookup returned no row');
      }
      return mapBriefing(existing[0]);
    },

    async getBriefing(
      sandboxId: string,
      briefingId: string,
    ): Promise<DashboardBriefing | null> {
      const rows = asRows<BriefingRow>(
        await db.execute(sql`
          SELECT * FROM nexus.dashboard_briefings
          WHERE sandbox_id = ${sandboxId} AND id = ${briefingId}
          LIMIT 1
        `),
      );
      return rows[0] ? mapBriefing(rows[0]) : null;
    },

    async claimNextBriefing(): Promise<{
      readonly briefing: DashboardBriefing;
      readonly snapshot: DashboardSnapshot;
      readonly executionContext: ExecutionContext | null;
    } | null> {
      const rows = asRows<BriefingRow>(
        await db.execute(sql`
          UPDATE nexus.dashboard_briefings b
          SET status = 'running',
              version = b.version + 1,
              updated_at = clock_timestamp()
          FROM (
            SELECT id
            FROM nexus.dashboard_briefings
            WHERE status = 'queued'
               OR (status = 'running' AND updated_at < clock_timestamp() - interval '5 minutes')
            ORDER BY created_at ASC, id ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          ) candidate
          WHERE b.id = candidate.id
          RETURNING b.*
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      return {
        briefing: mapBriefing(row),
        snapshot: DashboardSnapshotSchema.parse(row.snapshot),
        executionContext: mapExecutionContext(row.execution_context),
      };
    },

    async ensureBudgetAccount(briefing: DashboardBriefing): Promise<string> {
      const cap =
        briefing.mode === 'live'
          ? Math.min(
              Number(briefing.maxMicrousd),
              BRIEFING_BUDGET_CAP_MICROUSD,
            )
          : BRIEFING_BUDGET_CAP_MICROUSD;
      return db.transaction(async (tx) => {
        const inserted = asRows<{ id: string }>(
          await tx.execute(sql`
            INSERT INTO nexus.budget_accounts (
              id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
              cap_microusd, used_microusd, reserved_microusd, state,
              created_at, updated_at
            ) VALUES (
              gen_random_uuid(), ${briefing.sandboxId}, 'briefing',
              ${briefing.id}, NULL, 0, ${cap}::bigint, 0, 0, 'active',
              clock_timestamp(), clock_timestamp()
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
              WHERE sandbox_id = ${briefing.sandboxId}
                AND owner_kind = 'briefing'
                AND owner_id = ${briefing.id}
              LIMIT 1
            `),
          );
          accountId = existing[0]?.id;
        }
        if (typeof accountId !== 'string') {
          throw new Error('Briefing budget account lookup returned no row');
        }
        if (briefing.admissionId !== null) {
          const bound = asRows<{ id: string }>(
            await tx.execute(sql`
              UPDATE nexus.operation_admissions AS admission
              SET budget_account_id = COALESCE(admission.budget_account_id, ${accountId})
              WHERE admission.sandbox_id = ${briefing.sandboxId}
                AND admission.id = ${briefing.admissionId}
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
              'The briefing admission is already bound to another budget account',
            );
          }
        }
        return accountId;
      });
    },

    async finishBriefing(input: {
      readonly sandboxId: string;
      readonly briefingId: string;
      readonly sections: readonly DashboardBriefingSection[];
      readonly usage: ModelUsage | null;
      readonly attribution: GatewayAttribution | null;
      readonly cost: Cost;
    }): Promise<DashboardBriefing> {
      const rows = asRows<BriefingRow>(
        await db.execute(sql`
          UPDATE nexus.dashboard_briefings
          SET status = 'completed',
              sections = ${JSON.stringify(input.sections)}::jsonb,
              usage_input_tokens = ${input.usage?.inputTokens ?? null},
              usage_output_tokens = ${input.usage?.outputTokens ?? null},
              attribution = ${input.attribution === null ? null : JSON.stringify(input.attribution)}::jsonb,
              cost_amount_microusd = ${input.cost.amountMicrousd}::bigint,
              cost_basis = ${input.cost.basis},
              error_code = NULL,
              version = version + 1,
              updated_at = clock_timestamp(),
              completed_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId} AND id = ${input.briefingId}
          RETURNING *
        `),
      );
      if (!rows[0]) {
        throw new Error('Completing a briefing returned no row');
      }
      return mapBriefing(rows[0]);
    },

    async failBriefing(input: {
      readonly sandboxId: string;
      readonly briefingId: string;
      readonly errorCode: string;
    }): Promise<DashboardBriefing> {
      const rows = asRows<BriefingRow>(
        await db.execute(sql`
          UPDATE nexus.dashboard_briefings
          SET status = 'failed',
              error_code = ${input.errorCode},
              version = version + 1,
              updated_at = clock_timestamp(),
              completed_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId} AND id = ${input.briefingId}
          RETURNING *
        `),
      );
      if (!rows[0]) {
        throw new Error('Failing a briefing returned no row');
      }
      return mapBriefing(rows[0]);
    },
  };
}
