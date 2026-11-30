import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type {
  SandboxReset,
  SandboxResetState,
  SandboxResetStepName,
  SandboxResetStepRecord,
} from '@nexus/contracts';
import {
  nextSandboxResetStep,
  SandboxResetBlockedError,
  SandboxResetConflictError,
  SandboxResetIdempotencyMismatchError,
  SandboxResetNotFoundError,
  SandboxResetSchema,
  SandboxResetValidationError,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type {
  SandboxResetStore,
  SandboxResetStep,
} from '@nexus/application/demo/reset';
import type { NexusDb } from '../connection.js';
import { workflowRuns as runIds } from '../schema/workflows.js';

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function uuidFromHash(hash: string): string {
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(
    16,
    20,
  )}-${hash.slice(20, 32)}`;
}

function perSandboxId(sandboxId: string, kind: string, value: string): string {
  return uuidFromHash(
    canonicalJsonSha256({
      kind,
      sandboxId,
      value,
    }),
  );
}

interface ResetRow {
  id: string;
  idempotency_key: string;
  request_hash: string;
  requested_by: string;
  reason: string;
  state: string;
  step: string;
  source_sandbox_id: string;
  target_sandbox_id: string | null;
  target_enterprise_sandbox_id: string | null;
  failure_code: string | null;
  failure_detail: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  version: number;
}

interface StepRow {
  step: string;
  expected_prior_state: string;
  receipt: unknown;
  attempt_count: number;
  started_at: Date | string;
  completed_at: Date | string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function resetFromRows(row: ResetRow, steps: StepRow[]): SandboxReset {
  const stepRecords: SandboxResetStepRecord[] = steps.map((step) => ({
    step: step.step as SandboxResetStepName,
    expectedPriorState: step.expected_prior_state,
    receipt: step.receipt as SandboxResetStepRecord['receipt'],
    attemptCount: step.attempt_count,
    startedAt: iso(step.started_at),
    completedAt: step.completed_at === null ? null : iso(step.completed_at),
  }));
  return SandboxResetSchema.parse({
    id: row.id,
    state: row.state as SandboxResetState,
    step: row.step as SandboxResetStepName,
    requestedBy: row.requested_by,
    reason: row.reason,
    sourceSandboxId: row.source_sandbox_id,
    targetSandboxId: row.target_sandbox_id,
    targetEnterpriseSandboxId: row.target_enterprise_sandbox_id,
    failureCode: row.failure_code,
    failureDetail: row.failure_detail,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    version: row.version,
    steps: stepRecords.sort(
      (left, right) =>
        stepIndex(left.step) - stepIndex(right.step),
    ),
  });
}

function stepIndex(step: SandboxResetStepName): number {
  const order: SandboxResetStepName[] = [
    'maintenance',
    'drain_runs',
    'freeze_simulator',
    'reconcile_receipts',
    'seed_generation',
    'activate_simulator',
    'switch_nexus',
    'retire_old',
  ];
  return order.indexOf(step);
}

function isUniqueViolation(error: unknown): error is { code: string; constraint?: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}

export async function maintenanceEnabled(db: NexusDb): Promise<boolean> {
  const result = asRows<{ enabled: boolean }>(
    await db.execute(
      sql`SELECT enabled FROM nexus.maintenance_state WHERE singleton = true LIMIT 1`,
    ),
  );
  return result[0]?.enabled === true;
}

export function createSandboxResetStore(db: NexusDb): SandboxResetStore {
  async function loadById(id: string): Promise<SandboxReset | null> {
    const result = asRows<ResetRow>(
      await db.execute(sql`SELECT * FROM nexus.sandbox_resets WHERE id = ${id} LIMIT 1`),
    );
    const row = result[0];
    if (!row) {
      return null;
    }
    const steps = asRows<StepRow>(
      await db.execute(
        sql`SELECT step, expected_prior_state, receipt, attempt_count, started_at, completed_at
            FROM nexus.sandbox_reset_steps WHERE reset_id = ${id}`,
      ),
    );
    return resetFromRows(row, steps);
  }

  async function loadByKey(key: string): Promise<SandboxReset | null> {
    const result = asRows<ResetRow>(
      await db.execute(
        sql`SELECT * FROM nexus.sandbox_resets WHERE idempotency_key = ${key} LIMIT 1`,
      ),
    );
    const row = result[0];
    if (!row) {
      return null;
    }
    return loadById(row.id);
  }

  async function loadActive(): Promise<SandboxReset | null> {
    const result = asRows<{ id: string }>(
      await db.execute(
        sql`SELECT id FROM nexus.sandbox_resets
            WHERE state IN ('pending', 'running', 'blocked')
            ORDER BY created_at ASC, id ASC LIMIT 1`,
      ),
    );
    return result[0] ? loadById(result[0].id) : null;
  }

  return {
    async requestReset(input) {
      const existing = await loadByKey(input.idempotencyKey);
      if (existing) {
        const row = asRows<{ request_hash: string }>(
          await db.execute(
            sql`SELECT request_hash FROM nexus.sandbox_resets WHERE id = ${existing.id}`,
          ),
        )[0];
        if (row?.request_hash !== input.requestHash) {
          throw new SandboxResetIdempotencyMismatchError();
        }
        return existing;
      }
      const active = await loadActive();
      if (active) {
        throw new SandboxResetConflictError(active.id);
      }
      const sandboxRows = asRows<{
        id: string;
        name: string;
        business_effective_at: Date | string;
      }>(
        await db.execute(sql`
          SELECT sandbox.id, sandbox.name, sandbox.business_effective_at
          FROM nexus.active_sandbox AS active
          JOIN nexus.sandboxes AS sandbox ON sandbox.id = active.sandbox_id
          LIMIT 1
        `),
      );
      const sandbox = sandboxRows[0];
      if (!sandbox) {
        throw new SandboxResetValidationError(
          'No active sandbox is available for a reset',
        );
      }
      const sandboxId = sandbox.id;
      const id = randomUUID();
      try {
        await db.execute(
          sql`INSERT INTO nexus.sandbox_resets (
                id, idempotency_key, request_hash, requested_by, reason,
                state, step, source_sandbox_id, created_at, updated_at, version
              ) VALUES (
                ${id}, ${input.idempotencyKey}, ${input.requestHash},
                ${input.requestedBy}, ${input.reason}, 'pending', 'maintenance',
                ${sandboxId}, clock_timestamp(), clock_timestamp(), 0
              )`,
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          const raced = await loadActive();
          if (raced) {
            throw new SandboxResetConflictError(raced.id);
          }
          const byKey = await loadByKey(input.idempotencyKey);
          if (byKey) {
            return byKey;
          }
        }
        throw error;
      }
      const created = await loadById(id);
      if (!created) {
        throw new SandboxResetValidationError('The reset request could not be persisted');
      }
      return created;
    },

    findById: loadById,

    async findLatest() {
      const result = asRows<{ id: string }>(
        await db.execute(
          sql`SELECT id FROM nexus.sandbox_resets ORDER BY created_at DESC, id DESC LIMIT 1`,
        ),
      );
      return result[0] ? loadById(result[0].id) : null;
    },

    async resumeBlocked(id) {
      const reset = await loadById(id);
      if (!reset) {
        throw new SandboxResetNotFoundError();
      }
      if (reset.state !== 'blocked') {
        throw new SandboxResetValidationError('Only a blocked reset can be resumed');
      }
      await db.execute(
        sql`UPDATE nexus.sandbox_resets
            SET state = 'pending', failure_code = NULL, failure_detail = NULL,
                lease_owner = NULL, lease_expires_at = NULL,
                updated_at = clock_timestamp(), version = version + 1
            WHERE id = ${id} AND state = 'blocked'`,
      );
      const resumed = await loadById(id);
      if (!resumed) {
        throw new SandboxResetNotFoundError();
      }
      return resumed;
    },

    async claimNext(ownerId, leaseMs) {
      const result = asRows<{ id: string }>(
        await db.execute(sql`
          WITH candidate AS (
            SELECT id FROM nexus.sandbox_resets
            WHERE state = 'pending'
               OR (state = 'running'
                   AND (lease_expires_at IS NULL
                        OR lease_expires_at < clock_timestamp()
                        OR lease_owner = ${ownerId}))
            ORDER BY created_at ASC, id ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          )
          UPDATE nexus.sandbox_resets AS reset
          SET state = 'running',
              lease_owner = ${ownerId},
              lease_expires_at = clock_timestamp() + (${leaseMs}::text || ' milliseconds')::interval,
              updated_at = clock_timestamp(),
              version = reset.version + 1
          FROM candidate
          WHERE reset.id = candidate.id
          RETURNING reset.id
        `),
      );
      return result[0] ? loadById(result[0].id) : null;
    },

    async renewLease(id, ownerId, leaseMs) {
      const result = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.sandbox_resets
          SET lease_expires_at = clock_timestamp() + (${leaseMs}::text || ' milliseconds')::interval,
              updated_at = clock_timestamp()
          WHERE id = ${id} AND state = 'running' AND lease_owner = ${ownerId}
          RETURNING id
        `),
      );
      return result.length === 1;
    },

    async completeStep(input) {
      const step = input.step as SandboxResetStep;
      await db.transaction(async (tx) => {
        const rows = asRows<ResetRow>(
          await tx.execute(
            sql`SELECT * FROM nexus.sandbox_resets WHERE id = ${input.resetId} FOR UPDATE`,
          ),
        );
        const row = rows[0];
        if (!row) {
          throw new SandboxResetNotFoundError();
        }
        if (row.state !== 'running') {
          return;
        }
        const previous = asRows<{ attempt_count: number }>(
          await tx.execute(
            sql`SELECT attempt_count FROM nexus.sandbox_reset_steps
                WHERE reset_id = ${input.resetId} AND step = ${step}`,
          ),
        )[0];
        await tx.execute(
          sql`INSERT INTO nexus.sandbox_reset_steps (
                reset_id, step, expected_prior_state, receipt, attempt_count,
                started_at, completed_at
              ) VALUES (
                ${input.resetId}, ${step}, ${input.expectedPriorState},
                ${JSON.stringify(input.receipt)}::jsonb,
                ${(previous?.attempt_count ?? 0) + 1},
                clock_timestamp(), clock_timestamp()
              )
              ON CONFLICT (reset_id, step) DO UPDATE
              SET expected_prior_state = EXCLUDED.expected_prior_state,
                  receipt = EXCLUDED.receipt,
                  attempt_count = nexus.sandbox_reset_steps.attempt_count + 1,
                  completed_at = clock_timestamp()`,
        );
        const next = nextSandboxResetStep(step);
        await tx.execute(
          sql`UPDATE nexus.sandbox_resets
              SET step = ${next ?? step},
                  state = ${next === null ? 'completed' : 'running'},
                  lease_owner = ${next === null ? null : sql`lease_owner`},
                  lease_expires_at = ${
                    next === null
                      ? null
                      : sql`clock_timestamp() + interval '30 seconds'`
                  },
                  failure_code = NULL,
                  failure_detail = NULL,
                  updated_at = clock_timestamp(),
                  version = version + 1
              WHERE id = ${input.resetId}`,
        );
      });
      const current = await loadById(input.resetId);
      if (!current) {
        throw new SandboxResetNotFoundError();
      }
      return current;
    },

    async block(input) {
      await db.execute(
        sql`UPDATE nexus.sandbox_resets
            SET state = 'blocked', step = ${input.step as SandboxResetStep},
                failure_code = ${input.code}, failure_detail = ${input.detail},
                lease_owner = NULL, lease_expires_at = NULL,
                updated_at = clock_timestamp(), version = version + 1
            WHERE id = ${input.resetId}
              AND state IN ('pending', 'running')`,
      );
    },

    async activeSandbox() {
      const result = asRows<{
        id: string;
        name: string;
        business_effective_at: Date | string;
      }>(
        await db.execute(sql`
          SELECT sandbox.id, sandbox.name, sandbox.business_effective_at
          FROM nexus.active_sandbox AS active
          JOIN nexus.sandboxes AS sandbox ON sandbox.id = active.sandbox_id
          LIMIT 1
        `),
      );
      const row = result[0];
      if (!row) {
        return null;
      }
      return {
        id: row.id,
        name: row.name,
        businessEffectiveAt: iso(row.business_effective_at),
      };
    },

    async sandboxBusinessEffectiveAt(sandboxId) {
      const result = asRows<{ business_effective_at: Date | string }>(
        await db.execute(
          sql`SELECT business_effective_at FROM nexus.sandboxes WHERE id = ${sandboxId} LIMIT 1`,
        ),
      );
      return result[0] ? iso(result[0].business_effective_at) : null;
    },

    async enterMaintenance(resetId) {
      return db.transaction(async (tx) => {
        const rows = asRows<{
          enabled: boolean;
          reset_id: string | null;
        }>(
          await tx.execute(
            sql`SELECT enabled, reset_id FROM nexus.maintenance_state
                WHERE singleton = true FOR UPDATE`,
          ),
        );
        const row = rows[0];
        if (!row) {
          throw new SandboxResetValidationError('Maintenance state is missing');
        }
        if (row.enabled) {
          if (row.reset_id === resetId) {
            return { enabledBefore: true };
          }
          throw new SandboxResetBlockedError(
            'MAINTENANCE_HELD',
            'Another reset already holds the maintenance lock',
          );
        }
        await tx.execute(
          sql`UPDATE nexus.maintenance_state
              SET enabled = true,
                  reset_id = ${resetId},
                  version = version + 1,
                  updated_at = clock_timestamp()
              WHERE singleton = true`,
        );
        return { enabledBefore: false };
      });
    },

    async listNonTerminalRunIds(sandboxId) {
      const result = await db
        .select({ id: runIds.id })
        .from(runIds)
        .where(
          and(
            eq(runIds.sandboxId, sandboxId),
            inArray(runIds.status, [
              'queued',
              'running',
              'waiting_input',
              'waiting_approval',
              'waiting_dependency',
              'blocked',
              'budget_exhausted',
              'cancel_requested',
            ]),
          ),
        );
      return result.map((row) => row.id);
    },

    async countUnresolvedExecutions(sandboxId) {
      const result = asRows<{ count: string }>(
        await db.execute(sql`
          SELECT count(*)::text AS count FROM nexus.action_executions
          WHERE sandbox_id = ${sandboxId}
            AND state IN ('pending', 'in_progress', 'unknown')
        `),
      );
      return Number(result[0]?.count ?? '0');
    },

    async assignTargets(input) {
      await db.execute(
        sql`UPDATE nexus.sandbox_resets
            SET target_sandbox_id = COALESCE(target_sandbox_id, ${input.targetSandboxId}),
                target_enterprise_sandbox_id =
                  COALESCE(target_enterprise_sandbox_id, ${input.targetEnterpriseSandboxId}),
                updated_at = clock_timestamp(),
                version = version + 1
            WHERE id = ${input.resetId}`,
      );
    },

    async seedNexusSandbox(input) {
      const result = asRows<{ id: string }>(
        await db.execute(sql`
          INSERT INTO nexus.sandboxes (
            id, name, status, business_effective_at, version, created_at, updated_at
          ) VALUES (
            ${input.sandboxId}, ${input.name}, 'inactive',
            ${input.businessEffectiveAt}, 0, clock_timestamp(), clock_timestamp()
          )
          ON CONFLICT (id) DO NOTHING
          RETURNING id
        `),
      );
      return { inserted: result.length === 1 };
    },

    async seedHistoricalCases(sandboxId, cases) {
      return db.transaction(async (tx) => {
        let inserted = 0;
        let existing = 0;
        for (const item of cases) {
          // The fixture case id is reused across generations; scope it to the
          // new sandbox so reset cannot collide with imported history.
          const caseId = perSandboxId(sandboxId, 'demo.history.case', item.caseId);
          const caseRows = asRows<{ id: string }>(
            await tx.execute(sql`
              INSERT INTO nexus.cases (
                id, sandbox_id, title, summary, status, version,
                terminal_reason, origin, created_at, updated_at
              ) VALUES (
                ${caseId}, ${sandboxId}, ${item.title}, ${item.summary},
                ${item.outcome}, 1, ${item.terminalReason}, 'historical_import',
                ${new Date(item.closedAt)}, ${new Date(item.closedAt)}
              )
              ON CONFLICT (id) DO NOTHING
              RETURNING id
            `),
          );
          if (!caseRows[0]) {
            existing += 1;
            continue;
          }
          inserted += 1;
          for (const [index, ref] of item.entityRefs.entries()) {
            await tx.execute(sql`
              INSERT INTO nexus.case_entity_links (
                id, sandbox_id, case_id, system, entity_type, entity_id,
                entity_version, created_at
              ) VALUES (
                ${perSandboxId(sandboxId, 'demo.history.link', `${item.caseId}:${index}`)},
                ${sandboxId}, ${caseId}, ${ref.system},
                ${ref.type}, ${ref.id}, ${ref.version},
                ${new Date(item.closedAt)}
              )
              ON CONFLICT (
                sandbox_id, case_id, system, entity_type, entity_id,
                entity_version
              ) DO NOTHING
            `);
          }
          for (const [index, snapshot] of item.sourceSnapshots.entries()) {
            await tx.execute(sql`
              INSERT INTO nexus.evidence (
                id, sandbox_id, case_id, kind, source_status, source_system,
                source_type, source_id, source_version, source_sandbox_id,
                content_hash, locator, captured_facts, missing_reason,
                captured_at
              ) VALUES (
                ${perSandboxId(
                  sandboxId,
                  'demo.history.evidence',
                  `${item.caseId}:${index}`,
                )},
                ${sandboxId}, ${caseId},
                'enterprise_snapshot', 'available', 'enterprise',
                ${snapshot.sourceType}, ${snapshot.sourceId},
                ${snapshot.sourceVersion}, ${sandboxId},
                ${canonicalJsonSha256(snapshot.capturedFacts)}, NULL,
                ${JSON.stringify(snapshot.capturedFacts)}::jsonb, NULL,
                ${new Date(item.closedAt)}
              )
            `);
          }
        }
        return { inserted, existing };
      });
    },

    async switchSandbox(input) {
      return db.transaction(async (tx) => {
        const activeRows = asRows<{ sandbox_id: string }>(
          await tx.execute(
            sql`SELECT sandbox_id FROM nexus.active_sandbox WHERE singleton = true FOR UPDATE`,
          ),
        );
        const active = activeRows[0]?.sandbox_id;
        if (active === input.targetSandboxId) {
          return { changed: false };
        }
        if (active !== input.sourceSandboxId) {
          throw new SandboxResetBlockedError(
            'SANDBOX_CHANGED',
            'The active sandbox changed while the reset was running',
          );
        }
        const maintenanceRows = asRows<{ reset_id: string | null; enabled: boolean }>(
          await tx.execute(
            sql`SELECT reset_id, enabled FROM nexus.maintenance_state
                WHERE singleton = true FOR UPDATE`,
          ),
        );
        if (!maintenanceRows[0]) {
          throw new SandboxResetBlockedError(
            'MAINTENANCE_HELD',
            'Maintenance state is missing during the switch',
          );
        }
        await tx.execute(sql`
          UPDATE nexus.sandboxes
          SET status = 'retired', retired_at = clock_timestamp(),
              updated_at = clock_timestamp(), version = version + 1
          WHERE id = ${input.sourceSandboxId} AND status = 'active'
        `);
        await tx.execute(sql`
          UPDATE nexus.sandboxes
          SET status = 'active', updated_at = clock_timestamp(), version = version + 1
          WHERE id = ${input.targetSandboxId} AND status = 'inactive'
        `);
        await tx.execute(sql`
          UPDATE nexus.active_sandbox
          SET sandbox_id = ${input.targetSandboxId},
              updated_at = clock_timestamp(), version = version + 1
          WHERE singleton = true
        `);
        await tx.execute(sql`
          UPDATE nexus.maintenance_state
          SET enabled = false, reset_id = NULL,
              updated_at = clock_timestamp(), version = version + 1
          WHERE singleton = true
        `);
        return { changed: true };
      });
    },
  };
}
