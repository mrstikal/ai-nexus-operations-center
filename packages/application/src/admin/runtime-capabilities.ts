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
  | 'WORKER_UNAVAILABLE';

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
}

export interface RuntimeCapabilities {
  readonly mode: RuntimeMode;
  readonly liveReady: boolean;
  readonly consequentialLive: boolean;
  readonly disabledReason: string | null;
  readonly blockers: readonly RuntimeBlocker[];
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
    const blockers: RuntimeBlocker[] = [];
    const block = (code: RuntimeBlockerCode, message: string): void => {
      blockers.push({ code, message });
    };

    if (!this.environment.adapterInstalled) {
      block('ADAPTER_MISSING', 'The live provider adapter is not installed');
    } else if (!validation) {
      block('NO_VALIDATION', 'No live model configuration preflight has been recorded');
    } else if (validation.status === 'rejected') {
      if (!validation.keyConfigured) {
        block('KEY_MISSING', 'No OpenRouter key is configured on the server');
      } else {
        block('REJECTED_CONFIGURATION', 'Model configuration validation is rejected');
      }
    } else if (validation.status !== 'active') {
      block(
        'NOT_ACTIVE',
        `Model configuration validation is ${validation.status}`,
      );
    } else if (validation.mode !== undefined && validation.mode !== 'live') {
      // A legacy or mislabelled active replay row is never live-ready, even
      // when its historical key/privacy metadata claims otherwise.
      block(
        'REPLAY_CONFIGURATION',
        'The active model configuration is a replay configuration',
      );
    } else if (!validation.keyConfigured) {
      block('KEY_MISSING', 'No OpenRouter key is configured on the server');
    } else if (!validation.privacyZdrOnly) {
      block('PRIVACY_MISSING', 'Privacy attestation is missing or not ZDR-only');
    } else if (
      validation.expiresAt !== null &&
      new Date(validation.expiresAt).getTime() <= now.getTime()
    ) {
      block('EXPIRED', `Model configuration validation expired at ${validation.expiresAt}`);
    } else if (!this.features.liveChat) {
      block('FEATURE_DISABLED', 'Live chat capability is disabled by features');
    } else if (
      signal !== null &&
      (!signal.workerAvailable ||
        now.getTime() - new Date(signal.observedAt).getTime() > WORKER_SIGNAL_MAX_AGE_MS)
    ) {
      block(
        'WORKER_UNAVAILABLE',
        'No recent worker availability signal has been observed',
      );
    }

    const liveReady = blockers.length === 0;
    return {
      mode: liveReady ? 'live' : 'replay',
      liveReady,
      consequentialLive: this.features.consequentialLive,
      disabledReason: blockers[0]?.message ?? null,
      blockers,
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
