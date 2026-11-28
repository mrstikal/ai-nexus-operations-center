import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  DemoLaunchResponseSchema,
  DemoLaunchStatusSchema,
  SandboxSummarySchema,
  WorkflowStatusSchema,
  type CaseStatus,
  type DemoLaunchStatus,
  type SandboxSummary,
} from '@nexus/contracts';
import type {
  DemoLaunchLookup,
  DemoStore,
  StoredDemoLaunch,
} from '@nexus/application/demo/launcher';
import type { NexusDb } from '../connection.js';
import { activeSandbox, sandboxes } from '../schema/cases.js';
import { demoLaunchClaims, demoLaunches } from '../schema/demo.js';

type SandboxResolution =
  | SandboxSummary
  | { readonly status: 'sandbox_inactive' | 'sandbox_unavailable' };

function toIsoTimestamp(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function rowToStatus(row: Record<string, unknown>): DemoLaunchStatus {
  return DemoLaunchStatusSchema.parse({
    launchId: String(row['launch_id']),
    caseId: String(row['case_id']),
    documentId: String(row['document_id']),
    eventId: String(row['event_id']),
    caseStatus: String(row['case_status']) as CaseStatus,
    runId: typeof row['run_id'] === 'string' ? row['run_id'] : null,
    runStatus:
      typeof row['run_status'] === 'string'
        ? WorkflowStatusSchema.parse(row['run_status'])
        : null,
    createdAt: toIsoTimestamp(row['created_at']),
  });
}

export function createDemoStore(db: NexusDb): DemoStore {
  return {
    async resolveActiveSandbox(): Promise<SandboxResolution> {
      const rows = await db
        .select({
          id: sandboxes.id,
          name: sandboxes.name,
          status: sandboxes.status,
          businessEffectiveAt: sandboxes.businessEffectiveAt,
        })
        .from(activeSandbox)
        .innerJoin(sandboxes, eq(sandboxes.id, activeSandbox.sandboxId))
        .limit(1);
      const row = rows[0];
      if (!row) {
        return { status: 'sandbox_unavailable' };
      }
      if (row.status !== 'active') {
        return { status: 'sandbox_inactive' };
      }
      return SandboxSummarySchema.parse({
        id: row.id,
        name: row.name,
        status: row.status,
        businessEffectiveAt: row.businessEffectiveAt.toISOString(),
      });
    },

    async findLaunchByKey(input: DemoLaunchLookup): Promise<StoredDemoLaunch | null> {
      const rows = await db
        .select()
        .from(demoLaunches)
        .where(
          and(
            eq(demoLaunches.sandboxId, input.sandboxId),
            eq(demoLaunches.actorId, input.actorId),
            eq(demoLaunches.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (!row) {
        return null;
      }
      return {
        launchId: row.id,
        scenarioId: row.scenarioId,
        requestHash: row.requestHash,
        response: DemoLaunchResponseSchema.parse(row.response),
      };
    },

    async claimFixtures(input): Promise<boolean> {
      return db.transaction(async (tx) => {
        if (input.fixtureKeys.length === 0) {
          return true;
        }
        const inserted = await tx
          .insert(demoLaunchClaims)
          .values(
            input.fixtureKeys.map((fixtureKey) => ({
              id: randomUUID(),
              sandboxId: input.sandboxId,
              launchId: input.launchId,
              fixtureKey,
              createdAt: sql`clock_timestamp()`,
            })),
          )
          .onConflictDoNothing()
          .returning({ id: demoLaunchClaims.id });
        return inserted.length === input.fixtureKeys.length;
      });
    },

    async releaseFixtures(input): Promise<void> {
      await db
        .delete(demoLaunchClaims)
        .where(
          and(
            eq(demoLaunchClaims.sandboxId, input.sandboxId),
            eq(demoLaunchClaims.launchId, input.launchId),
          ),
        );
    },

    async saveLaunch(input): Promise<void> {
      await db.insert(demoLaunches).values({
        id: input.launchId,
        sandboxId: input.sandboxId,
        scenarioId: input.scenarioId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        caseId: input.caseId,
        documentId: input.documentId,
        eventId: input.eventId,
        response: input.response as unknown as Record<string, unknown>,
        createdAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
        version: 0,
      });
    },

    async latestLaunches(
      sandboxId: string,
      scenarioIds: readonly string[],
    ): Promise<Map<string, DemoLaunchStatus>> {
      const result = new Map<string, DemoLaunchStatus>();
      if (scenarioIds.length === 0) {
        return result;
      }
      const scenarioFilter = sql.join(
        scenarioIds.map((scenarioId) => sql`${scenarioId}`),
        sql`, `,
      );
      const rows = await db.execute(sql`
        SELECT launch.scenario_id, launch.id AS launch_id, launch.case_id,
               launch.document_id, launch.event_id, launch.created_at,
               c.status AS case_status, run.id AS run_id, run.status AS run_status
        FROM nexus.demo_launches AS launch
        JOIN nexus.cases AS c
          ON c.sandbox_id = launch.sandbox_id AND c.id = launch.case_id
        LEFT JOIN LATERAL (
          SELECT r.id, r.status
          FROM nexus.workflow_runs AS r
          WHERE r.sandbox_id = launch.sandbox_id AND r.case_id = launch.case_id
          ORDER BY r.created_at DESC, r.id DESC
          LIMIT 1
        ) AS run ON true
        WHERE launch.sandbox_id = ${sandboxId}
          AND launch.scenario_id IN (${scenarioFilter})
        ORDER BY launch.created_at DESC, launch.id DESC
      `);
      for (const row of resultRows(rows)) {
        const scenarioId = String(row['scenario_id']);
        if (!result.has(scenarioId)) {
          result.set(scenarioId, rowToStatus(row));
        }
      }
      return result;
    },
  };
}

function resultRows(result: { rows: unknown[] }): Record<string, unknown>[] {
  return result.rows as Record<string, unknown>[];
}
