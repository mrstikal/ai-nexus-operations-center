import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const FeaturesSchema = z
  .object({
    revision: z.string().min(1).max(100),
    consequentialLive: z.boolean(),
    liveChat: z.boolean(),
    liveVision: z.boolean(),
    liveEmbeddings: z.boolean(),
    liveReviewer: z.boolean(),
  })
  .strict();
export type Features = z.infer<typeof FeaturesSchema>;

export class RuntimeCapabilitiesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeCapabilitiesError';
  }
}

export function loadFeatures(path: string): Features {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new RuntimeCapabilitiesError(
      `Cannot read feature configuration at ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const parsed = FeaturesSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RuntimeCapabilitiesError(
      `Invalid feature configuration: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

export type RuntimeMode = 'replay' | 'live';

/** A typed, non-secret reason why live mode is currently unavailable. */
export type RuntimeBlockerCode =
  | 'NO_SANDBOX'
  | 'ADAPTER_MISSING'
  | 'NO_VALIDATION'
  | 'REJECTED_CONFIGURATION'
  | 'NOT_ACTIVE'
  | 'REPLAY_CONFIGURATION'
  | 'KEY_MISSING'
  | 'PRIVACY_MISSING'
  | 'EXPIRED'
  | 'FEATURE_DISABLED'
  | 'WORKER_UNAVAILABLE'
  | 'WORKER_CONFIG_MISMATCH'
  | 'WORKER_NOT_READY'
  | 'ROUTE_CHECK_FAILED'
  | 'CAPABILITY_ROUTE_MISSING'
  | 'EMBEDDING_DIMENSION';

export type RuntimeOperationName =
  | 'consequential_workflow'
  | 'assistant'
  | 'briefing'
  | 'vision'
  | 'indexing'
  | 'hybrid_query';

export interface RuntimeOperationReadiness {
  readonly operation: RuntimeOperationName;
  readonly ready: boolean;
  readonly blockers: readonly RuntimeBlocker[];
}

export interface RuntimeBlocker {
  readonly code: RuntimeBlockerCode;
  readonly message: string;
}

export interface RuntimeWorkerSignal {
  readonly observedAt: string;
  readonly workerAvailable: boolean;
  readonly keyConfigured: boolean;
  readonly liveReady: boolean;
  readonly configRevision: string | null;
  readonly configHash: string | null;
}

export interface RuntimeValidationSummary {
  readonly id: string;
  readonly configRevision: string;
  readonly configHash: string;
  readonly mode: RuntimeMode;
  readonly status: string;
  readonly keyConfigured: boolean;
  readonly checkedAt: string | null;
  readonly expiresAt: string | null;
  readonly privacyZdrOnly: boolean;
  readonly privacyAttestedAt: string | null;
  readonly privacyAttestedConfigHash: string | null;
  readonly catalogRevision: string | null;
  readonly catalogHash: string | null;
  readonly catalogCheckedAt: string | null;
}

export interface RuntimeCapabilities {
  readonly mode: RuntimeMode;
  readonly liveReady: boolean;
  readonly consequentialLive: boolean;
  readonly disabledReason: string | null;
  readonly blockers: readonly RuntimeBlocker[];
  readonly operations: readonly RuntimeOperationReadiness[];
  readonly sandboxId: string;
  readonly businessDate: string;
  readonly features: Features;
  readonly validation: RuntimeValidationSummary | null;
  readonly workerSignal: RuntimeWorkerSignal | null;
}

export interface RuntimeValidationRow {
  readonly id?: string;
  readonly configRevision: string;
  readonly configHash?: string;
  readonly mode?: 'replay' | 'live';
  readonly status: string;
  readonly keyConfigured: boolean;
  readonly validatedAt: string | null;
  readonly expiresAt: string | null;
  readonly privacyZdrOnly: boolean;
  readonly privacyAttestedAt?: string | null;
  readonly privacyAttestedConfigHash?: string | null;
  readonly activatedAt?: string | null;
  readonly routeChecks?: unknown;
  readonly catalogRevision?: string | null;
  readonly catalogHash?: string | null;
  readonly catalogCheckedAt?: string | null;
}

export interface RuntimeWorkerSignalRow {
  readonly observedAt: string;
  readonly workerAvailable: boolean;
  readonly keyConfigured: boolean;
  readonly liveReady: boolean;
  readonly configRevision: string | null;
  readonly configHash: string | null;
}

export interface RuntimeCapabilitiesStore {
  activeSandbox(): Promise<{ readonly id: string; readonly businessDate: string } | null>;
  latestValidation(sandboxId: string): Promise<RuntimeValidationRow | null>;
  workerSignal?(sandboxId: string): Promise<RuntimeWorkerSignalRow | null>;
}

const WORKER_SIGNAL_MAX_AGE_MS = 5 * 60_000;

export class RuntimeCapabilitiesService {
  constructor(
    private readonly store: RuntimeCapabilitiesStore,
    private readonly features: Features,
    private readonly environment: {
      readonly adapterInstalled: boolean;
      readonly now?: () => Date;
    },
  ) {}

  async get(): Promise<RuntimeCapabilities> {
    const sandbox = await this.store.activeSandbox();
    if (!sandbox) {
      return {
        mode: 'replay',
        liveReady: false,
        consequentialLive: this.features.consequentialLive,
        disabledReason: 'No active sandbox is available',
        blockers: [
          { code: 'NO_SANDBOX', message: 'No active sandbox is available' },
        ],
        operations: [],
        sandboxId: '',
        businessDate: '',
        features: this.features,
        validation: null,
        workerSignal: null,
      };
    }
    const validation = await this.store.latestValidation(sandbox.id);
    const signal = this.store.workerSignal
      ? await this.store.workerSignal(sandbox.id)
      : null;
    const now = (this.environment.now ?? (() => new Date()))();
    const baseBlockers: RuntimeBlocker[] = [];
    const blockOn = (list: RuntimeBlocker[], code: RuntimeBlockerCode, message: string): void => {
      list.push({ code, message });
    };

    if (!this.environment.adapterInstalled) {
      blockOn(baseBlockers, 'ADAPTER_MISSING', 'The live provider adapter is not installed');
    } else if (!validation) {
      blockOn(baseBlockers, 'NO_VALIDATION', 'No live model configuration preflight has been recorded');
    } else if (validation.status === 'rejected') {
      if (!validation.keyConfigured) {
        blockOn(baseBlockers, 'KEY_MISSING', 'No OpenRouter key is configured on the server');
      } else {
        blockOn(baseBlockers, 'REJECTED_CONFIGURATION', 'Model configuration validation is rejected');
      }
    } else if (validation.status !== 'active') {
      blockOn(
        baseBlockers,
        'NOT_ACTIVE',
        `Model configuration validation is ${validation.status}`,
      );
    } else if (validation.mode !== undefined && validation.mode !== 'live') {
      // A legacy or mislabelled active replay row is never live-ready, even
      // when its historical key/privacy metadata claims otherwise.
      blockOn(
        baseBlockers,
        'REPLAY_CONFIGURATION',
        'The active model configuration is a replay configuration',
      );
    } else if (!validation.keyConfigured) {
      blockOn(baseBlockers, 'KEY_MISSING', 'No OpenRouter key is configured on the server');
    } else if (!validation.privacyZdrOnly) {
      blockOn(baseBlockers, 'PRIVACY_MISSING', 'Privacy attestation is missing or not ZDR-only');
    } else if (
      validation.expiresAt !== null &&
      new Date(validation.expiresAt).getTime() <= now.getTime()
    ) {
      blockOn(baseBlockers, 'EXPIRED', `Model configuration validation expired at ${validation.expiresAt}`);
    } else if (
      signal !== null &&
      (!signal.workerAvailable ||
        now.getTime() - new Date(signal.observedAt).getTime() > WORKER_SIGNAL_MAX_AGE_MS)
    ) {
      blockOn(
        baseBlockers,
        'WORKER_UNAVAILABLE',
        'No recent worker availability signal has been observed',
      );
    } else if (signal !== null && !signal.keyConfigured) {
      // The worker's current observation wins over the validation row's
      // historical key presence. Removing the worker key must block admission.
      blockOn(
        baseBlockers,
        'KEY_MISSING',
        'The worker reports that no OpenRouter key is configured',
      );
    } else if (
      signal !== null &&
      validation !== null &&
      (signal.configRevision !== validation.configRevision ||
        signal.configHash !== validation.configHash)
    ) {
      blockOn(
        baseBlockers,
        'WORKER_CONFIG_MISMATCH',
        'The worker signal does not match the selected model configuration identity',
      );
    } else if (
      signal !== null &&
      validation !== null &&
      validation.activatedAt !== null &&
      validation.activatedAt !== undefined &&
      new Date(signal.observedAt).getTime() >=
        new Date(validation.activatedAt).getTime() &&
      !signal.liveReady
    ) {
      blockOn(
        baseBlockers,
        'WORKER_NOT_READY',
        'The worker reports that the configured live execution is not ready',
      );
    }

    const routeChecks = parseRouteChecks(validation?.routeChecks);
    const roleStatus = (role: string): RouteCheckView | null =>
      routeChecks.find((check) => check.role === role && check.kind === 'primary') ?? null;
    const featureBlockers = (): RuntimeBlocker[] => {
      const blockers: RuntimeBlocker[] = [];
      if (!this.features.liveChat) {
        blockOn(blockers, 'FEATURE_DISABLED', 'Live chat capability is disabled by features');
      }
      return blockers;
    };
    const operation = (
      name: RuntimeOperationName,
      extra: readonly RuntimeBlocker[],
    ): RuntimeOperationReadiness => {
      const blockers = [...baseBlockers, ...extra];
      return { operation: name, ready: blockers.length === 0, blockers };
    };
    const routeBlocker = (
      role: string,
      message: string,
    ): RuntimeBlocker => {
      const check = roleStatus(role);
      if (check === null) {
        return {
          code: 'CAPABILITY_ROUTE_MISSING',
          message: `The ${role} route has no successful preflight check`,
        };
      }
      return {
        code: 'ROUTE_CHECK_FAILED',
        message:
          check.message ??
          (check.code === null ? message : `${message} (${check.code})`),
      };
    };
    const chatBlockers = featureBlockers();
    const verify = roleStatus('verify');
    const vision = roleStatus('vision');
    const embed = roleStatus('embed');
    const consequentialBlockers = [...chatBlockers];
    if (!this.features.consequentialLive) {
      blockOn(
        consequentialBlockers,
        'FEATURE_DISABLED',
        'Consequential live execution is disabled by features',
      );
    }
    if (verify === null || verify.status !== 'ok') {
      consequentialBlockers.push(
        routeBlocker('verify', 'The required reviewer route is not validated'),
      );
    }
    const visionBlockers = [...baseBlockers];
    if (!this.features.liveVision) {
      blockOn(visionBlockers, 'FEATURE_DISABLED', 'Live vision capability is disabled by features');
    }
    if (vision === null || vision.status !== 'ok') {
      visionBlockers.push(
        routeBlocker('vision', 'The vision route has no known image price'),
      );
    } else if (vision.imagePriceKnown !== true) {
      visionBlockers.push({
        code: 'ROUTE_CHECK_FAILED',
        message: 'The vision route has no reviewed image price',
      });
    }
    const embeddingBlockers = [...baseBlockers];
    if (!this.features.liveEmbeddings) {
      blockOn(
        embeddingBlockers,
        'FEATURE_DISABLED',
        'Live embeddings capability is disabled by features',
      );
    }
    if (embed === null || embed.status !== 'ok') {
      embeddingBlockers.push(routeBlocker('embed', 'The embedding route is not validated'));
    } else if (embed.embeddingDimensions !== 1536) {
      embeddingBlockers.push({
        code: 'EMBEDDING_DIMENSION',
        message: `The embedding route does not declare the supported 1536 dimensions${
          embed.embeddingDimensions === null
            ? ''
            : ` (found ${embed.embeddingDimensions})`
        }`,
      });
    }
    const operations: RuntimeOperationReadiness[] = [
      operation('consequential_workflow', consequentialBlockers),
      operation('assistant', chatBlockers),
      operation('briefing', chatBlockers),
      operation('vision', visionBlockers),
      operation('indexing', embeddingBlockers),
      operation('hybrid_query', embeddingBlockers),
    ];
    const blockers = [...baseBlockers, ...chatBlockers];
    const liveReady = blockers.length === 0;
    return {
      mode: liveReady ? 'live' : 'replay',
      liveReady,
      consequentialLive: this.features.consequentialLive,
      disabledReason: blockers[0]?.message ?? null,
      blockers,
      operations,
      sandboxId: sandbox.id,
      businessDate: sandbox.businessDate,
      features: this.features,
      validation: validation
        ? {
            id: validation.id ?? '',
            configRevision: validation.configRevision,
            configHash: validation.configHash ?? '',
            mode: validation.mode ?? 'live',
            status: validation.status,
            keyConfigured: validation.keyConfigured,
            checkedAt: validation.validatedAt,
            expiresAt: validation.expiresAt,
            privacyZdrOnly: validation.privacyZdrOnly,
            privacyAttestedAt: validation.privacyAttestedAt ?? null,
            privacyAttestedConfigHash: validation.privacyAttestedConfigHash ?? null,
            catalogRevision: validation.catalogRevision ?? null,
            catalogHash: validation.catalogHash ?? null,
            catalogCheckedAt: validation.catalogCheckedAt ?? null,
          }
        : null,
      workerSignal: signal
        ? {
            observedAt: signal.observedAt,
            workerAvailable: signal.workerAvailable,
            keyConfigured: signal.keyConfigured,
            liveReady: signal.liveReady,
            configRevision: signal.configRevision,
            configHash: signal.configHash,
          }
        : null,
    };
  }
}

interface RouteCheckView {
  readonly role: string;
  readonly kind: string;
  readonly status: string;
  readonly code: string | null;
  readonly message: string | null;
  readonly embeddingDimensions: number | null;
  readonly imagePriceKnown: boolean | null;
}

function parseRouteChecks(value: unknown): RouteCheckView[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      return [];
    }
    const record = entry as Record<string, unknown>;
    if (typeof record['role'] !== 'string' || typeof record['status'] !== 'string') {
      return [];
    }
    return [
      {
        role: record['role'],
        kind: typeof record['kind'] === 'string' ? record['kind'] : 'primary',
        status: record['status'],
        code: typeof record['code'] === 'string' ? record['code'] : null,
        message: typeof record['message'] === 'string' ? record['message'] : null,
        embeddingDimensions:
          typeof record['embeddingDimensions'] === 'number'
            ? record['embeddingDimensions']
            : null,
        imagePriceKnown:
          typeof record['imagePriceKnown'] === 'boolean'
            ? record['imagePriceKnown']
            : null,
      },
    ];
  });
}
