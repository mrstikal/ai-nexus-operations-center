import { randomUUID } from 'node:crypto';
import {
  DashboardBriefingSectionSchema,
  type Cost,
  type DashboardBriefing,
  type DashboardBriefingSection,
  type DashboardSnapshot,
  type ExecutionContext,
  type GatewayAttribution,
  type ModelUsage,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import {
  assertAdmissionInput,
  assertOperationAdmission,
  operationExecutionContext,
  OperationAdmissionRejectedError,
  type AdmittedOperationRecord,
} from '../admission/operations.js';
import { DashboardError } from './queries.js';

export interface DashboardBriefingCreateInput {
  readonly snapshot: DashboardSnapshot;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly briefingId: string;
  readonly snapshotHash: string;
  readonly admission: AdmittedOperationRecord;
  readonly executionContext: ExecutionContext;
}

export interface DashboardBriefingStore {
  getActiveSandbox(): Promise<string | null>;
  findAdmission(
    sandboxId: string,
    admissionId: string,
  ): Promise<AdmittedOperationRecord | null>;
  createBriefing(input: DashboardBriefingCreateInput): Promise<DashboardBriefing>;
  getBriefing(
    sandboxId: string,
    briefingId: string,
  ): Promise<DashboardBriefing | null>;
  claimNextBriefing(): Promise<{
    readonly briefing: DashboardBriefing;
    readonly snapshot: DashboardSnapshot;
    readonly executionContext: ExecutionContext | null;
  } | null>;
  ensureBudgetAccount(briefing: DashboardBriefing): Promise<string>;
  finishBriefing(input: {
    readonly sandboxId: string;
    readonly briefingId: string;
    readonly sections: readonly DashboardBriefingSection[];
    readonly usage: ModelUsage | null;
    readonly attribution: GatewayAttribution | null;
    readonly cost: Cost;
  }): Promise<DashboardBriefing>;
  failBriefing(input: {
    readonly sandboxId: string;
    readonly briefingId: string;
    readonly errorCode: string;
  }): Promise<DashboardBriefing>;
}

/** The preview and the briefing request must share this exact input identity. */
export function briefingAdmissionInputParts(): string[] {
  return ['briefing'];
}

export class DashboardBriefingError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT';

  constructor(code: 'NOT_FOUND' | 'CONFLICT', message: string) {
    super(message);
    this.name = 'DashboardBriefingError';
    this.code = code;
  }
}

export class DashboardBriefingService {
  constructor(private readonly store: DashboardBriefingStore) {}

  async create(
    snapshot: DashboardSnapshot,
    actorId: string,
    idempotencyKey: string,
    admissionId: string,
  ): Promise<DashboardBriefing> {
    const sandboxId = await this.store.getActiveSandbox();
    if (sandboxId === null) {
      throw new DashboardBriefingError('NOT_FOUND', 'No active sandbox exists');
    }
    const admission = await this.store.findAdmission(sandboxId, admissionId);
    try {
      assertOperationAdmission(admission, 'briefing');
      assertAdmissionInput(admission, briefingAdmissionInputParts());
    } catch (error) {
      if (error instanceof OperationAdmissionRejectedError) {
        throw new DashboardBriefingError(
          error.code === 'ADMISSION_NOT_FOUND' ? 'NOT_FOUND' : 'CONFLICT',
          error.message,
        );
      }
      throw error;
    }
    const snapshotHash = canonicalJsonSha256(
      snapshot as unknown as Record<string, unknown>,
    );
    return this.store.createBriefing({
      snapshot,
      actorId,
      idempotencyKey,
      briefingId: randomUUID(),
      snapshotHash,
      admission,
      executionContext: operationExecutionContext({
        admission,
        operationKind: 'briefing',
        inputHash: admission.inputHash,
        provenance:
          admission.mode === 'live'
            ? 'explicit-briefing-live'
            : 'explicit-briefing-replay',
      }),
    });
  }

  async get(briefingId: string): Promise<DashboardBriefing> {
    const sandboxId = await this.store.getActiveSandbox();
    if (sandboxId === null) {
      throw new DashboardBriefingError('NOT_FOUND', 'No active sandbox exists');
    }
    const briefing = await this.store.getBriefing(sandboxId, briefingId);
    if (briefing === null) {
      throw new DashboardBriefingError('NOT_FOUND', 'Briefing was not found');
    }
    return briefing;
  }
}

export interface BriefingGenerationResult {
  readonly sections: readonly DashboardBriefingSection[];
  readonly usage: ModelUsage | null;
  readonly attribution?: GatewayAttribution | null;
  readonly cost: Cost;
}

export interface BriefingGeneratorInput {
  readonly briefing: DashboardBriefing;
  readonly snapshot: DashboardSnapshot;
  /** The immutable admission pin; null means legacy explicit replay. */
  readonly executionContext: ExecutionContext | null;
  readonly budgetAccountId: string | null;
}

export interface BriefingGenerator {
  /** Live generators need a worker-owned budget account; replay does not. */
  readonly requiresBudget: boolean;
  generate(input: BriefingGeneratorInput): Promise<BriefingGenerationResult>;
}

export class BriefingValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BriefingValidationError';
    this.code = code;
  }
}

/**
 * The admitted pin decides replay versus live. A legacy briefing without a
 * context is explicit replay; the process-wide runtime mode is never used.
 */
export function briefingGenerationKind(
  executionContext: ExecutionContext | null,
): 'replay' | 'live' {
  return executionContext?.mode === 'live' ? 'live' : 'replay';
}

export class BriefingGenerationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BriefingGenerationError';
    this.code = code;
  }
}

function numericTokens(text: string): string[] {
  return (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((token) =>
    token.replaceAll(',', ''),
  );
}

function allowedNumbers(snapshot: DashboardSnapshot): Set<string> {
  const allowed = new Set<string>(['0']);
  for (const metric of snapshot.metrics) {
    allowed.add(metric.value.replaceAll(',', ''));
  }
  return allowed;
}

/**
 * The sections must reference existing snapshot metrics/cases, and every
 * number in the prose must be a server-formatted metric value. A generated
 * unsupported number fails the briefing instead of reaching the operator.
 */
export function validateBriefingSections(
  snapshot: DashboardSnapshot,
  sections: readonly unknown[],
): DashboardBriefingSection[] {
  const metricKeys = new Set(snapshot.metrics.map((metric) => metric.key));
  const caseIds = new Set(snapshot.caseIds);
  const allowed = allowedNumbers(snapshot);
  const parsed: DashboardBriefingSection[] = [];
  if (sections.length === 0 || sections.length > 8) {
    throw new BriefingValidationError(
      'INVALID_BRIEFING_OUTPUT',
      'A briefing requires one to eight sections',
    );
  }
  for (const candidate of sections) {
    const result = DashboardBriefingSectionSchema.safeParse(candidate);
    if (!result.success) {
      throw new BriefingValidationError(
        'INVALID_BRIEFING_OUTPUT',
        'A briefing section did not match its contract',
      );
    }
    const section = result.data;
    for (const key of section.metricKeys) {
      if (!metricKeys.has(key)) {
        throw new BriefingValidationError(
          'UNSUPPORTED_BRIEFING_SOURCE',
          'A briefing section referenced an unknown metric',
        );
      }
    }
    for (const caseId of section.caseIds) {
      if (!caseIds.has(caseId)) {
        throw new BriefingValidationError(
          'UNSUPPORTED_BRIEFING_SOURCE',
          'A briefing section referenced a case outside the snapshot',
        );
      }
    }
    for (const token of numericTokens(section.text)) {
      if (!allowed.has(token)) {
        throw new BriefingValidationError(
          'UNSUPPORTED_BRIEFING_NUMBER',
          'A briefing section contained a number that is not in the snapshot',
        );
      }
    }
    parsed.push(section);
  }
  return parsed;
}

export class DashboardBriefingProcessor {
  constructor(
    private readonly store: DashboardBriefingStore,
    private readonly timeoutMs = 60_000,
  ) {}

  async processNext(generator: BriefingGenerator): Promise<boolean> {
    const claimed = await this.store.claimNextBriefing();
    if (claimed === null) {
      return false;
    }
    const { briefing, snapshot, executionContext } = claimed;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const budgetAccountId = generator.requiresBudget
        ? await this.store.ensureBudgetAccount(briefing)
        : null;
      const generated = await Promise.race([
        generator.generate({
          briefing,
          snapshot,
          executionContext,
          budgetAccountId,
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new BriefingGenerationError(
                'BRIEFING_TIMEOUT',
                'The briefing job exceeded its wall-clock deadline',
              ),
            );
          }, this.timeoutMs);
        }),
      ]);
      if (timer !== null) {
        clearTimeout(timer);
      }
      const sections = validateBriefingSections(snapshot, generated.sections);
      await this.store.finishBriefing({
        sandboxId: briefing.sandboxId,
        briefingId: briefing.id,
        sections,
        usage: generated.usage,
        attribution: generated.attribution ?? null,
        cost: generated.cost,
      });
    } catch (error) {
      if (timer !== null) {
        clearTimeout(timer);
      }
      await this.store.failBriefing({
        sandboxId: briefing.sandboxId,
        briefingId: briefing.id,
        errorCode:
          error instanceof BriefingValidationError ||
          error instanceof BriefingGenerationError
            ? error.code
            : 'BRIEFING_GENERATION_FAILED',
      });
    }
    return true;
  }
}

function metricValue(snapshot: DashboardSnapshot, key: string): string {
  return snapshot.metrics.find((metric) => metric.key === key)?.value ?? '0';
}

function sourceCaseIds(snapshot: DashboardSnapshot): string[] {
  const ids: string[] = [];
  for (const item of snapshot.attention) {
    if (item.caseId !== null && !ids.includes(item.caseId)) {
      ids.push(item.caseId);
    }
    if (ids.length === 3) {
      break;
    }
  }
  return ids;
}

/**
 * Replay briefing: deterministic prose over the same snapshot and validation
 * as the live path. Replay is a fixture equivalent with zero actual spend.
 */
export class ReplayBriefingGenerator implements BriefingGenerator {
  readonly requiresBudget = false;

  async generate(input: BriefingGeneratorInput): Promise<BriefingGenerationResult> {
    const { snapshot } = input;
    const cases = sourceCaseIds(snapshot);
    return {
      usage: null,
      cost: { amountMicrousd: '0', basis: 'replay' },
      sections: [
        {
          title: 'Operational state',
          text: `Open cases ${metricValue(snapshot, 'cases.open')}, needs input ${metricValue(snapshot, 'cases.needs_input')}, awaiting approval ${metricValue(snapshot, 'cases.needs_approval')}, resolved ${metricValue(snapshot, 'cases.resolved')}.`,
          metricKeys: [
            'cases.open',
            'cases.needs_input',
            'cases.needs_approval',
            'cases.resolved',
          ],
          caseIds: cases,
        },
        {
          title: 'Attention and recovery',
          text: `Blocked runs ${metricValue(snapshot, 'runs.blocked')}, budget exhausted ${metricValue(snapshot, 'runs.budget_exhausted')}, dead letters ${metricValue(snapshot, 'events.dead_letters')}, unknown actions ${metricValue(snapshot, 'actions.unknown')}.`,
          metricKeys: [
            'runs.blocked',
            'runs.budget_exhausted',
            'events.dead_letters',
            'actions.unknown',
          ],
          caseIds: cases,
        },
        {
          title: 'AI activity and cost basis',
          text: `Model calls ${metricValue(snapshot, 'ai.calls')}: replay ${metricValue(snapshot, 'ai.replay_calls')}, live ${metricValue(snapshot, 'ai.live_calls')}. Settled micro-USD ${metricValue(snapshot, 'ai.settled_microusd')} and reserved micro-USD ${metricValue(snapshot, 'ai.reserved_microusd')}; replay calls have zero actual spend.`,
          metricKeys: [
            'ai.calls',
            'ai.replay_calls',
            'ai.live_calls',
            'ai.settled_microusd',
            'ai.reserved_microusd',
          ],
          caseIds: [],
        },
      ],
    };
  }
}

export { DashboardError };
