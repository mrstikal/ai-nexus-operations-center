import {
  RuntimeLimitConfigSchema,
  type AdminLimitsView,
  type RuntimeLimitConfig,
  type RuntimeLimitRevision,
} from '@nexus/contracts';

/**
 * F50 runtime workflow limit administration. The hard bounds below are code
 * constants: a revision may only lower a limit within them. Approval, review
 * and security behavior are not configurable here at all, and an unknown JSON
 * field is rejected by the strict schema before any write.
 */
export const HARD_RUNTIME_LIMITS: RuntimeLimitConfig = Object.freeze({
  maxActiveMs: 300_000,
  maxStepAttempts: 3,
});

export const MIN_RUNTIME_LIMITS: RuntimeLimitConfig = Object.freeze({
  maxActiveMs: 1000,
  maxStepAttempts: 1,
});

export type RuntimeLimitErrorCode =
  | 'VALIDATION_FAILED'
  | 'REVISION_CONFLICT'
  | 'INVALID_TRANSITION'
  | 'NOT_FOUND';

export class RuntimeLimitError extends Error {
  constructor(
    readonly code: RuntimeLimitErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RuntimeLimitError';
  }
}

export interface RuntimeLimitStore {
  createCandidate(input: {
    readonly sandboxId: string;
    readonly revision: string;
    readonly config: RuntimeLimitConfig;
    readonly actorId: string;
  }): Promise<{
    readonly revision: RuntimeLimitRevision;
    readonly created: boolean;
    readonly conflict: boolean;
  }>;
  list(sandboxId: string, limit: number): Promise<readonly RuntimeLimitRevision[]>;
  active(sandboxId: string): Promise<RuntimeLimitRevision | null>;
  activate(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
  }): Promise<RuntimeLimitRevision | null>;
}

export interface ResolvedRuntimeLimits {
  readonly revision: string;
  readonly config: RuntimeLimitConfig;
}

/**
 * Validate requested limits against the strict schema and the hard ceilings.
 * A value above a ceiling is rejected; a value below a floor is rejected.
 */
export function validateRuntimeLimitConfig(value: unknown): RuntimeLimitConfig {
  const parsed = RuntimeLimitConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new RuntimeLimitError(
      'VALIDATION_FAILED',
      `Invalid runtime limits: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  const config = parsed.data;
  for (const key of ['maxActiveMs', 'maxStepAttempts'] as const) {
    if (config[key] > HARD_RUNTIME_LIMITS[key]) {
      throw new RuntimeLimitError(
        'VALIDATION_FAILED',
        `${key} cannot exceed the hard ceiling ${HARD_RUNTIME_LIMITS[key]}`,
      );
    }
    if (config[key] < MIN_RUNTIME_LIMITS[key]) {
      throw new RuntimeLimitError(
        'VALIDATION_FAILED',
        `${key} cannot be below the hard floor ${MIN_RUNTIME_LIMITS[key]}`,
      );
    }
  }
  return config;
}

export class RuntimeLimitService {
  constructor(private readonly store: RuntimeLimitStore) {}

  async view(sandboxId: string): Promise<AdminLimitsView> {
    const [active, revisions] = await Promise.all([
      this.store.active(sandboxId),
      this.store.list(sandboxId, 20),
    ]);
    return {
      sandboxId,
      hardBounds: HARD_RUNTIME_LIMITS,
      active,
      revisions: [...revisions],
    };
  }

  async create(input: {
    readonly sandboxId: string;
    readonly revision: string;
    readonly config: unknown;
    readonly actorId: string;
  }): Promise<RuntimeLimitRevision> {
    const revision = input.revision.trim();
    if (revision.length === 0 || revision.length > 100) {
      throw new RuntimeLimitError(
        'VALIDATION_FAILED',
        'A runtime limit revision name of 1-100 characters is required',
      );
    }
    const config = validateRuntimeLimitConfig(input.config);
    const outcome = await this.store.createCandidate({
      sandboxId: input.sandboxId,
      revision,
      config,
      actorId: input.actorId,
    });
    if (outcome.conflict) {
      throw new RuntimeLimitError(
        'REVISION_CONFLICT',
        'A different runtime limit revision with this name already exists',
      );
    }
    return outcome.revision;
  }

  async activate(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
  }): Promise<RuntimeLimitRevision> {
    const updated = await this.store.activate(input);
    if (!updated) {
      throw new RuntimeLimitError(
        'INVALID_TRANSITION',
        'Only a candidate revision at the expected version can be activated',
      );
    }
    return updated;
  }

  /** The active revision for a run that is scheduled now; never rewrites old runs. */
  async resolveForNewRun(sandboxId: string): Promise<ResolvedRuntimeLimits | null> {
    const active = await this.store.active(sandboxId);
    if (!active) {
      return null;
    }
    return { revision: active.revision, config: active.config };
  }
}
