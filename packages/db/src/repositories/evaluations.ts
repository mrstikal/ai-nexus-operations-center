import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  EvaluationCaseResultSchema,
  EvaluationSummarySchema,
  type EvaluationCaseResult,
  type EvaluationSummary,
} from '@nexus/contracts';
import type { NexusDb } from '../connection.js';

interface Row {
  [key: string]: unknown;
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Stored evaluation ${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Stored evaluation ${label} is not an array`);
  }
  return value;
}

export interface StoredEvaluationRun {
  readonly id: string;
  readonly sandboxId: string;
  readonly summary: EvaluationSummary;
  readonly createdAt: string;
}

export interface StoredEvaluationResult {
  readonly run: StoredEvaluationRun;
  readonly results: readonly EvaluationCaseResult[];
}

export interface EvaluationStore {
  activeSandboxId(): Promise<string | null>;
  saveRun(input: {
    readonly sandboxId: string;
    readonly summary: EvaluationSummary;
    readonly results: readonly EvaluationCaseResult[];
    readonly runId?: string;
  }): Promise<StoredEvaluationRun>;
  loadRun(input: {
    readonly sandboxId: string;
    readonly runId: string;
  }): Promise<StoredEvaluationResult | null>;
  listRuns(input: {
    readonly sandboxId: string;
    readonly limit?: number;
  }): Promise<readonly StoredEvaluationRun[]>;
}

/**
 * Append-only persistence for offline evaluation runs. The API role may insert
 * and read, never update or delete; a recorded result stays immutable. The
 * daemon-run isolation id (`case_sandbox_id`) is diagnostic and not a nexus
 * sandbox row: the offline engine writes no business state.
 */
export function createEvaluationStore(db: NexusDb): EvaluationStore {
  return {
    async activeSandboxId() {
      const rows = await db.execute(sql`
        SELECT sandbox_id FROM nexus.active_sandbox WHERE singleton = true LIMIT 1
      `);
      const row = (rows.rows as Row[])[0];
      return row ? String(row['sandbox_id']) : null;
    },

    async saveRun(input) {
      const summary = EvaluationSummarySchema.parse(input.summary);
      const results = input.results.map((result) => EvaluationCaseResultSchema.parse(result));
      if (results.length > 100) {
        throw new Error('Evaluation run exceeds the supported result count');
      }
      const runId = input.runId ?? randomUUID();
      const createdAt = new Date().toISOString();
      await db.transaction(async (tx) => {
        await tx.execute(sql`
          INSERT INTO nexus.evaluation_runs (
            id, sandbox_id, dataset_version, dataset_hash, mode, status, exit_code,
            software_revision, seed, environment, summary, created_at
          ) VALUES (
            ${runId}, ${input.sandboxId}, ${summary.datasetVersion}, ${summary.datasetHash},
            ${summary.mode}, ${summary.status}, ${summary.exitCode},
            ${summary.softwareRevision}, ${summary.seed},
            ${JSON.stringify(summary.environment)}::jsonb,
            ${JSON.stringify(summary)}::jsonb,
            ${createdAt}
          )
        `);
        for (const [ordinal, result] of results.entries()) {
          await tx.execute(sql`
            INSERT INTO nexus.evaluation_results (
              id, sandbox_id, run_id, ordinal, case_sandbox_id, case_id, scenario,
              status, actual, labels, metrics, failure_codes, cost_microusd,
              cost_basis, duration_ms, created_at
            ) VALUES (
              ${randomUUID()}, ${input.sandboxId}, ${runId}, ${ordinal},
              ${result.sandboxId}, ${result.caseId}, ${result.scenario},
              ${result.status}, ${JSON.stringify(result.actual)}::jsonb,
              ${JSON.stringify(result.labels)}::jsonb,
              ${JSON.stringify(result.metrics)}::jsonb,
              ${JSON.stringify(result.failureCodes)}::jsonb,
              ${BigInt(result.actual.costMicrousd)}, ${summary.cost.basis},
              ${result.actual.durationMs}, ${createdAt}
            )
          `);
        }
      });
      return { id: runId, sandboxId: input.sandboxId, summary, createdAt };
    },

    async loadRun(input) {
      const runRows = await db.execute(sql`
        SELECT id, sandbox_id, summary, created_at
        FROM nexus.evaluation_runs
        WHERE sandbox_id = ${input.sandboxId} AND id = ${input.runId}
        LIMIT 1
      `);
      const runRow = (runRows.rows as Row[])[0];
      if (!runRow) {
        return null;
      }
      const summary = EvaluationSummarySchema.parse(asObject(runRow['summary'], 'summary'));
      const resultRows = await db.execute(sql`
        SELECT case_sandbox_id, case_id, scenario, status, actual, labels, metrics,
               failure_codes
        FROM nexus.evaluation_results
        WHERE sandbox_id = ${input.sandboxId} AND run_id = ${input.runId}
        ORDER BY ordinal ASC
      `);
      const results = (resultRows.rows as Row[]).map((row) =>
        EvaluationCaseResultSchema.parse({
          caseId: String(row['case_id']),
          scenario: String(row['scenario']),
          sandboxId: String(row['case_sandbox_id']),
          status: String(row['status']),
          actual: asObject(row['actual'], 'actual'),
          labels: asObject(row['labels'], 'labels'),
          metrics: asObject(row['metrics'], 'metrics'),
          failureCodes: asArray(row['failure_codes'], 'failure_codes'),
        }),
      );
      return {
        run: {
          id: String(runRow['id']),
          sandboxId: String(runRow['sandbox_id']),
          summary,
          createdAt: iso(runRow['created_at']),
        },
        results,
      };
    },

    async listRuns(input) {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const rows = await db.execute(sql`
        SELECT id, sandbox_id, summary, created_at
        FROM nexus.evaluation_runs
        WHERE sandbox_id = ${input.sandboxId}
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit}
      `);
      return (rows.rows as Row[]).map((row) => ({
        id: String(row['id']),
        sandboxId: String(row['sandbox_id']),
        summary: EvaluationSummarySchema.parse(asObject(row['summary'], 'summary')),
        createdAt: iso(row['created_at']),
      }));
    },
  };
}
