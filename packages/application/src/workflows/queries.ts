import {
  CaseStatusSchema,
  ExecutionContextSchema,
  RunDetailSchema,
  RunEventSchema,
  RunEventsPageSchema,
  RunFinalEventDataSchema,
  RunStatusEventDataSchema,
  RunStepEventDataSchema,
  RunTextDeltaEventDataSchema,
  WorkflowStatusSchema,
  WorkflowStepStatusSchema,
  type RunDetail,
  type RunEvent,
  type RunEventsPage,
} from '@nexus/contracts';

export interface TraceEventRow {
  readonly sequence: number;
  readonly event: string;
  readonly data: Record<string, unknown>;
  readonly createdAt: Date;
}

export interface RunUsageRow {
  readonly calls: number;
  readonly liveCalls: number;
  readonly replayCalls: number;
  readonly settledMicrousd: string;
  readonly reservedMicrousd: string;
  readonly uncertainMicrousd: string;
  readonly uncertainCalls: number;
  readonly requestedModels?: readonly string[];
  readonly requestedTransports?: readonly string[];
  readonly upstreamConstraints?: readonly string[];
  readonly reportedProviders?: readonly string[];
  readonly reportedModels?: readonly string[];
  readonly providerRequestIds?: readonly string[];
}

export interface RunDetailRow {
  readonly id: string;
  readonly sandboxId: string;
  readonly caseId: string;
  readonly caseStatus: string;
  readonly caseVersion: number;
  readonly definitionName: string;
  readonly definitionVersion: string;
  readonly status: string;
  readonly waitReason: unknown;
  readonly effectiveAt: Date;
  readonly activeMsLimit: number;
  readonly activeMsUsed: number;
  readonly deadlineAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly executionContext: Record<string, unknown> | null;
  readonly usage: RunUsageRow | null;
  readonly steps: ReadonlyArray<{
    readonly stepKey: string;
    readonly stepKind: string;
    readonly status: string;
    readonly attemptCount: number;
    readonly maxAttempts: number;
    readonly errorClass: string | null;
    readonly startedAt: Date | null;
    readonly finishedAt: Date | null;
  }>;
}

export interface RunEventPageRow {
  readonly rows: readonly TraceEventRow[];
  readonly hasMore: boolean;
}

export interface RunQueryStore {
  getActiveSandboxId(): Promise<string | null>;
  getRunDetail(sandboxId: string, runId: string): Promise<RunDetailRow | null>;
  getLatestRunIdForCase(sandboxId: string, caseId: string): Promise<string | null>;
  listTraceEvents(
    sandboxId: string,
    runId: string,
    after: number,
    limit: number,
  ): Promise<RunEventPageRow>;
}

function stringValue(value: unknown, max = 200): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    ? value
    : null;
}

function numberValue(value: unknown, minimum = 0, maximum = 600_000): number | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= maximum
    ? value
    : null;
}

function eventSuffix(event: string): string {
  const parts = event.split('.');
  return parts[parts.length - 1] ?? event;
}

export function mapTraceEvent(row: TraceEventRow): RunEvent | null {
  const data = row.data;
  const commonStatus = stringValue(data['status'], 100);
  if (row.event.startsWith('workflow.step.')) {
    const step = stringValue(data['step'], 100);
    const status = WorkflowStepStatusSchema.safeParse(data['status']);
    if (!step || !status.success) {
      return null;
    }
    const attempt = numberValue(data['attempt'], 0, 10) ?? 0;
    const durationMs = numberValue(data['durationMs'], 0, 600_000);
    const count = numberValue(data['count'], 0, 1_000) ?? 0;
    const parsed = RunStepEventDataSchema.safeParse({
      step,
      status: status.data,
      attempt,
      durationMs,
      errorClass: stringValue(data['errorClass'], 100),
      count,
    });
    return parsed.success
      ? { id: row.sequence, event: 'step', data: parsed.data }
      : null;
  }
  if (row.event === 'workflow.case.completed') {
    const caseStatus = CaseStatusSchema.safeParse(data['status']);
    const caseVersion = numberValue(data['version'], 1, 2_147_483_647);
    if (!caseStatus.success || caseVersion === null) {
      return null;
    }
    const parsed = RunFinalEventDataSchema.safeParse({
      caseStatus: caseStatus.data,
      caseVersion,
      evidenceCount: numberValue(data['count'], 0, 100) ?? 0,
    });
    return parsed.success
      ? { id: row.sequence, event: 'final', data: parsed.data }
      : null;
  }
  if (
    row.event === 'model.delta' ||
    row.event === 'text.delta' ||
    row.event === 'assistant.delta'
  ) {
    const text = stringValue(data['text'], 2_000);
    if (!text) {
      return null;
    }
    const parsed = RunTextDeltaEventDataSchema.safeParse({
      text,
      provisional: true,
    });
    return parsed.success
      ? { id: row.sequence, event: 'text_delta', data: parsed.data }
      : null;
  }
  if (
    row.event.startsWith('workflow.scheduled') ||
    row.event.startsWith('workflow.run.') ||
    row.event.startsWith('workflow.dependency.')
  ) {
    const status =
      commonStatus ??
      (WorkflowStatusSchema.safeParse(eventSuffix(row.event)).success
        ? eventSuffix(row.event)
        : null);
    if (!status) {
      return null;
    }
    const parsed = RunStatusEventDataSchema.safeParse({
      status,
      caseStatus: CaseStatusSchema.safeParse(data['caseStatus']).success
        ? data['caseStatus']
        : null,
      waitReason: null,
      errorClass: stringValue(data['errorClass'], 100),
      count: numberValue(data['count'], 0, 1_000),
    });
    return parsed.success
      ? { id: row.sequence, event: 'status', data: parsed.data }
      : null;
  }
  if (row.event.startsWith('workflow.')) {
    const status = commonStatus ?? eventSuffix(row.event);
    const parsed = RunStatusEventDataSchema.safeParse({
      status,
      caseStatus: null,
      waitReason: null,
      errorClass: stringValue(data['errorClass'], 100),
      count: numberValue(data['count'], 0, 1_000),
    });
    return parsed.success
      ? { id: row.sequence, event: 'status', data: parsed.data }
      : null;
  }
  return null;
}

function waitReasonFrom(value: unknown): unknown {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value
    : null;
}

export class RunQueryService {
  constructor(private readonly store: RunQueryStore) {}

  async getActiveSandboxId(): Promise<string | null> {
    return this.store.getActiveSandboxId();
  }

  async getDetail(sandboxId: string, runId: string): Promise<RunDetail | null> {
    const row = await this.store.getRunDetail(sandboxId, runId);
    if (!row) {
      return null;
    }
    return this.#mapDetail(row);
  }

  async getLatestForCase(
    sandboxId: string,
    caseId: string,
  ): Promise<RunDetail | null> {
    const runId = await this.store.getLatestRunIdForCase(sandboxId, caseId);
    if (!runId) {
      return null;
    }
    return this.getDetail(sandboxId, runId);
  }

  #mapDetail(row: RunDetailRow): RunDetail {
    const execution = row.executionContext
      ? ExecutionContextSchema.safeParse(row.executionContext)
      : null;
    return RunDetailSchema.parse({
      id: row.id,
      sandboxId: row.sandboxId,
      caseId: row.caseId,
      caseStatus: row.caseStatus,
      caseVersion: row.caseVersion,
      definitionName: row.definitionName,
      definitionVersion: row.definitionVersion,
      status: row.status,
      waitReason: waitReasonFrom(row.waitReason),
      effectiveAt: row.effectiveAt.toISOString(),
      activeMsLimit: row.activeMsLimit,
      activeMsUsed: row.activeMsUsed,
      deadlineAt: row.deadlineAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      execution:
        execution?.success === true
          ? {
              admissionId: execution.data.admissionId,
              mode: execution.data.mode,
              operationKind: execution.data.operationKind,
              configRevisionId: execution.data.configRevisionId,
              configRevision: execution.data.configRevision,
              configHash: execution.data.configHash,
              priceIdentity: execution.data.priceIdentity,
              maxMicrousd: execution.data.maxMicrousd,
              provenance: execution.data.provenance,
            }
          : null,
      usage: row.usage === null ? null : {
        calls: row.usage.calls,
        liveCalls: row.usage.liveCalls,
        replayCalls: row.usage.replayCalls,
        settledMicrousd: row.usage.settledMicrousd,
        reservedMicrousd: row.usage.reservedMicrousd,
        uncertainMicrousd: row.usage.uncertainMicrousd,
        uncertainCalls: row.usage.uncertainCalls,
        ...(row.usage.requestedModels === undefined
          ? {}
          : { requestedModels: [...row.usage.requestedModels] }),
        ...(row.usage.requestedTransports === undefined
          ? {}
          : { requestedTransports: [...row.usage.requestedTransports] }),
        ...(row.usage.upstreamConstraints === undefined
          ? {}
          : { upstreamConstraints: [...row.usage.upstreamConstraints] }),
        ...(row.usage.reportedProviders === undefined
          ? {}
          : { reportedProviders: [...row.usage.reportedProviders] }),
        ...(row.usage.reportedModels === undefined
          ? {}
          : { reportedModels: [...row.usage.reportedModels] }),
        ...(row.usage.providerRequestIds === undefined
          ? {}
          : { providerRequestIds: [...row.usage.providerRequestIds] }),
      },
      steps: row.steps.map((step) => ({
        stepKey: step.stepKey,
        stepKind: step.stepKind,
        status: step.status,
        attemptCount: step.attemptCount,
        maxAttempts: step.maxAttempts,
        errorClass: step.errorClass,
        startedAt: step.startedAt?.toISOString() ?? null,
        finishedAt: step.finishedAt?.toISOString() ?? null,
      })),
    });
  }

  async listEvents(
    sandboxId: string,
    runId: string,
    after: number,
    limit = 100,
  ): Promise<RunEventsPage> {
    const pageSize = Math.min(Math.max(limit, 1), 200);
    const page = await this.store.listTraceEvents(
      sandboxId,
      runId,
      Math.max(after, 0),
      pageSize,
    );
    const items: RunEvent[] = [];
    let nextAfter: number | null = after > 0 ? after : null;
    for (const row of page.rows) {
      nextAfter = row.sequence;
      const event = mapTraceEvent(row);
      if (event) {
        items.push(RunEventSchema.parse(event));
      }
    }
    return RunEventsPageSchema.parse({
      items,
      nextAfter,
      hasMore: page.hasMore,
    });
  }
}
