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

export interface RuntimeValidationSummary {
  readonly configRevision: string;
  readonly status: string;
  readonly keyConfigured: boolean;
  readonly checkedAt: string | null;
  readonly expiresAt: string | null;
  readonly privacyZdrOnly: boolean;
}

export interface RuntimeCapabilities {
  readonly mode: RuntimeMode;
  readonly liveReady: boolean;
  readonly consequentialLive: boolean;
  readonly disabledReason: string | null;
  readonly sandboxId: string;
  readonly businessDate: string;
  readonly features: Features;
  readonly validation: RuntimeValidationSummary | null;
}

export interface RuntimeCapabilitiesStore {
  activeSandbox(): Promise<{ readonly id: string; readonly businessDate: string } | null>;
  latestValidation(sandboxId: string): Promise<{
    readonly configRevision: string;
    readonly status: string;
    readonly keyConfigured: boolean;
    readonly validatedAt: string | null;
    readonly expiresAt: string | null;
    readonly privacyZdrOnly: boolean;
  } | null>;
}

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
        sandboxId: '',
        businessDate: '',
        features: this.features,
        validation: null,
      };
    }
    const validation = await this.store.latestValidation(sandbox.id);
    const now = (this.environment.now ?? (() => new Date()))();
    let disabledReason: string | null = null;
    if (!this.environment.adapterInstalled) {
      disabledReason = 'The live provider adapter is not installed';
    } else if (!validation) {
      disabledReason = 'No live model configuration preflight has been recorded';
    } else if (validation.status === 'rejected') {
      disabledReason = !validation.keyConfigured
        ? 'No OpenRouter key is configured on the server'
        : 'Model configuration validation is rejected';
    } else if (validation.status !== 'active') {
      disabledReason = `Model configuration validation is ${validation.status}`;
    } else if (!validation.keyConfigured) {
      disabledReason = 'No OpenRouter key is configured on the server';
    } else if (!validation.privacyZdrOnly) {
      disabledReason = 'Privacy attestation is missing or not ZDR-only';
    } else if (
      validation.expiresAt !== null &&
      new Date(validation.expiresAt).getTime() <= now.getTime()
    ) {
      disabledReason = `Model configuration validation expired at ${validation.expiresAt}`;
    } else if (!this.features.liveChat) {
      disabledReason = 'Live chat capability is disabled by features';
    }
    const liveReady = disabledReason === null;
    return {
      mode: liveReady ? 'live' : 'replay',
      liveReady,
      consequentialLive: this.features.consequentialLive,
      disabledReason,
      sandboxId: sandbox.id,
      businessDate: sandbox.businessDate,
      features: this.features,
      validation: validation
        ? {
            configRevision: validation.configRevision,
            status: validation.status,
            keyConfigured: validation.keyConfigured,
            checkedAt: validation.validatedAt,
            expiresAt: validation.expiresAt,
            privacyZdrOnly: validation.privacyZdrOnly,
          }
        : null,
    };
  }
}
