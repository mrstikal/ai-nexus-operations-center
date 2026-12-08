import { and, desc, eq, gt, sql } from 'drizzle-orm';
import type {
  RunDetailRow,
  RunEventPageRow,
  RunQueryStore,
  RunUsageRow,
  TraceEventRow,
} from '@nexus/application/workflows/queries';
import type { NexusDb } from '../connection.js';
import { activeSandbox, cases, sandboxes } from '../schema/cases.js';
import { modelCalls } from '../schema/model-calls.js';
import { traceEvents } from '../schema/trace.js';
import { workflowRuns, workflowSteps } from '../schema/workflows.js';

export function createRunQueryStore(db: NexusDb): RunQueryStore {
  return {
    async getActiveSandboxId(): Promise<string | null> {
      const rows = await db
        .select({ id: sandboxes.id })
        .from(activeSandbox)
        .innerJoin(sandboxes, eq(sandboxes.id, activeSandbox.sandboxId))
        .where(eq(sandboxes.status, 'active'))
        .limit(1);
      return rows[0]?.id ?? null;
    },

    async getRunDetail(
      sandboxId: string,
      runId: string,
    ): Promise<RunDetailRow | null> {
      const rows = await db
        .select({
          run: workflowRuns,
          caseStatus: cases.status,
          caseVersion: cases.version,
        })
        .from(workflowRuns)
        .innerJoin(
          cases,
          and(
            eq(cases.sandboxId, workflowRuns.sandboxId),
            eq(cases.id, workflowRuns.caseId),
          ),
        )
        .where(
          and(
            eq(workflowRuns.sandboxId, sandboxId),
            eq(workflowRuns.id, runId),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (!row) {
        return null;
      }
      const steps = await db
        .select()
        .from(workflowSteps)
        .where(eq(workflowSteps.runId, runId))
        .orderBy(workflowSteps.stepKey);
      const usageRows = await db
        .select({
          calls: sql<number>`count(*)::int`,
          liveCalls: sql<number>`count(*) FILTER (WHERE ${modelCalls.mode} = 'live')::int`,
          replayCalls: sql<number>`count(*) FILTER (WHERE ${modelCalls.mode} = 'replay')::int`,
          settledMicrousd: sql<string>`coalesce(sum(${modelCalls.settledMicrousd}), 0)::text`,
          reservedMicrousd: sql<string>`coalesce(sum(${modelCalls.reservedMicrousd}) FILTER (WHERE ${modelCalls.state} = 'reserved'), 0)::text`,
          uncertainMicrousd: sql<string>`coalesce(sum(${modelCalls.reservedMicrousd}) FILTER (WHERE ${modelCalls.state} = 'uncertain'), 0)::text`,
          uncertainCalls: sql<number>`count(*) FILTER (WHERE ${modelCalls.state} = 'uncertain')::int`,
          requestedModels: sql<string[]>`coalesce(array_agg(DISTINCT ${modelCalls.requestedModel}) FILTER (WHERE ${modelCalls.requestedModel} IS NOT NULL), '{}'::text[])`,
          requestedTransports: sql<string[]>`coalesce(array_agg(DISTINCT ${modelCalls.requestedTransport}) FILTER (WHERE ${modelCalls.requestedTransport} IS NOT NULL), '{}'::text[])`,
          upstreamConstraints: sql<string[]>`coalesce(array_agg(DISTINCT ${modelCalls.upstreamConstraint}) FILTER (WHERE ${modelCalls.upstreamConstraint} IS NOT NULL), '{}'::text[])`,
          reportedProviders: sql<string[]>`coalesce(array_agg(DISTINCT ${modelCalls.reportedProvider}) FILTER (WHERE ${modelCalls.reportedProvider} IS NOT NULL), '{}'::text[])`,
          reportedModels: sql<string[]>`coalesce(array_agg(DISTINCT ${modelCalls.reportedModel}) FILTER (WHERE ${modelCalls.reportedModel} IS NOT NULL), '{}'::text[])`,
          providerRequestIds: sql<string[]>`coalesce(array_agg(DISTINCT ${modelCalls.providerRequestId}) FILTER (WHERE ${modelCalls.providerRequestId} IS NOT NULL), '{}'::text[])`,
        })
        .from(modelCalls)
        .where(
          and(
            eq(modelCalls.sandboxId, sandboxId),
            eq(modelCalls.workflowRunId, runId),
          ),
        );
      const usage: RunUsageRow | null =
        usageRows[0] === undefined || Number(usageRows[0].calls) === 0
          ? null
          : {
              calls: Number(usageRows[0].calls),
              liveCalls: Number(usageRows[0].liveCalls),
              replayCalls: Number(usageRows[0].replayCalls),
              settledMicrousd: String(usageRows[0].settledMicrousd),
              reservedMicrousd: String(usageRows[0].reservedMicrousd),
              uncertainMicrousd: String(usageRows[0].uncertainMicrousd),
              uncertainCalls: Number(usageRows[0].uncertainCalls),
              requestedModels: usageRows[0].requestedModels,
              requestedTransports: usageRows[0].requestedTransports,
              upstreamConstraints: usageRows[0].upstreamConstraints,
              reportedProviders: usageRows[0].reportedProviders,
              reportedModels: usageRows[0].reportedModels,
              providerRequestIds: usageRows[0].providerRequestIds,
            };
      return {
        id: row.run.id,
        sandboxId: row.run.sandboxId,
        caseId: row.run.caseId,
        caseStatus: row.caseStatus,
        caseVersion: row.caseVersion,
        definitionName: row.run.definitionName,
        definitionVersion: row.run.definitionVersion,
        status: row.run.status,
        waitReason: row.run.waitReason,
        effectiveAt: row.run.effectiveAt,
        activeMsLimit: row.run.activeMsLimit,
        activeMsUsed: row.run.activeMsUsed,
        deadlineAt: row.run.deadlineAt,
        createdAt: row.run.createdAt,
        updatedAt: row.run.updatedAt,
        executionContext: row.run.executionContext,
        usage,
        steps: steps.map((step) => ({
          stepKey: step.stepKey,
          stepKind: step.stepKind,
          status: step.status,
          attemptCount: step.attemptCount,
          maxAttempts: step.maxAttempts,
          errorClass: step.errorClass,
          startedAt: step.startedAt,
          finishedAt: step.finishedAt,
        })),
      };
    },

    async getLatestRunIdForCase(
      sandboxId: string,
      caseId: string,
    ): Promise<string | null> {
      const rows = await db
        .select({ id: workflowRuns.id })
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.sandboxId, sandboxId),
            eq(workflowRuns.caseId, caseId),
          ),
        )
        .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
        .limit(1);
      return rows[0]?.id ?? null;
    },

    async listTraceEvents(
      sandboxId: string,
      runId: string,
      after: number,
      limit: number,
    ): Promise<RunEventPageRow> {
      const rows = await db
        .select({
          sequence: traceEvents.sequence,
          event: traceEvents.event,
          data: traceEvents.data,
          createdAt: traceEvents.createdAt,
        })
        .from(traceEvents)
        .where(
          and(
            eq(traceEvents.sandboxId, sandboxId),
            eq(traceEvents.runId, runId),
            gt(traceEvents.sequence, after),
          ),
        )
        .orderBy(traceEvents.sequence)
        .limit(limit + 1);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      return {
        rows: page.map(
          (row): TraceEventRow => ({
            sequence: Number(row.sequence),
            event: row.event,
            data: row.data,
            createdAt: row.createdAt,
          }),
        ),
        hasMore,
      };
    },
  };
}
