import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { MODEL_CAPABILITIES, MODEL_ROLES, type ModelRole } from '@nexus/contracts';
import type { ModelConfig } from '../router.js';
import { REQUIRED_CAPABILITIES } from '../router.js';

const DecimalUsdSchema = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/, 'Expected a non-negative USD amount');

export const PricingModelSchema = z
  .object({
    inputUsdPerMillion: DecimalUsdSchema,
    outputUsdPerMillion: DecimalUsdSchema,
    /**
     * Reviewed maximum provider price for one image input. A vision route
     * without this evidence cannot be preflighted or reserved conservatively.
     */
    imageUsdPerImage: DecimalUsdSchema.optional(),
    contextTokens: z.number().int().positive().max(2_000_000),
    capabilities: z.array(z.enum(MODEL_CAPABILITIES)).min(1).max(5),
    embeddingDimensions: z.number().int().positive().max(4096).nullable(),
  })
  .strict();

export const PricingSnapshotSchema = z
  .object({
    revision: z.string().min(1).max(100),
    checkedAt: z.iso.date(),
    expiresAt: z.iso.date(),
    providerConstraint: z.string().min(1).max(100),
    providerConstraints: z.array(z.string().min(1).max(100)).min(1).max(5).optional(),
    currency: z.literal('USD').optional(),
    roleModels: z.record(z.enum(MODEL_ROLES), z.string().min(1).max(200)),
    models: z.record(z.string().min(1).max(200), PricingModelSchema),
  })
  .strict();
export type PricingSnapshot = z.infer<typeof PricingSnapshotSchema>;

export class PricingSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PricingSnapshotError';
  }
}

export class RoutePricingError extends PricingSnapshotError {
  constructor(message: string) {
    super(message);
    this.name = 'RoutePricingError';
  }
}

export function parsePricingSnapshot(value: unknown): PricingSnapshot {
  const parsed = PricingSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    throw new PricingSnapshotError(
      `Invalid pricing snapshot: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  for (const [role, model] of Object.entries(parsed.data.roleModels)) {
    if (!parsed.data.models[model]) {
      throw new PricingSnapshotError(
        `Pricing snapshot routes ${role} to unknown model ${model}`,
      );
    }
  }
  return parsed.data;
}

/** Provider constraints reviewed in the snapshot; the singular field stays the default. */
export function snapshotProviderConstraints(snapshot: PricingSnapshot): readonly string[] {
  const constraints = snapshot.providerConstraints ?? [snapshot.providerConstraint];
  return constraints.includes(snapshot.providerConstraint)
    ? constraints
    : [snapshot.providerConstraint, ...constraints];
}

export function loadPricingSnapshot(path: string): PricingSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new PricingSnapshotError(
      `Cannot read pricing snapshot at ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return parsePricingSnapshot(raw);
}

/**
 * Conservative per-token micro-USD price. A price expressed in USD per million
 * tokens has the same numeric value in micro-USD per token (0.10 USD/M = 0.1
 * micro-USD/token); fractional micro-units are rounded up so reservations never
 * under-estimate.
 */
export function conservativeMicrousdPerToken(value: string): string {
  if (!DecimalUsdSchema.safeParse(value).success) {
    throw new PricingSnapshotError(`Invalid USD price ${value}`);
  }
  const [whole, fraction = ''] = value.split('.');
  const base = BigInt(whole ?? '0');
  const hasFraction = fraction.split('').some((digit) => digit !== '0');
  return (base + (hasFraction ? 1n : 0n)).toString();
}

export function pricingForModel(snapshot: PricingSnapshot, model: string): {
  readonly inputMicrousdPerToken: string;
  readonly outputMicrousdPerToken: string;
  readonly imageMicrousdPerImage: string | null;
} {
  const entry = snapshot.models[model];
  if (!entry) {
    throw new PricingSnapshotError(`Pricing snapshot has no model ${model}`);
  }
  return {
    inputMicrousdPerToken: conservativeMicrousdPerToken(entry.inputUsdPerMillion),
    outputMicrousdPerToken: conservativeMicrousdPerToken(entry.outputUsdPerMillion),
    imageMicrousdPerImage:
      entry.imageUsdPerImage === undefined
        ? null
        : usdToMicrousdExact(entry.imageUsdPerImage),
  };
}

/** USD per image to whole micro-USD, rejecting fractional micro-units. */
function usdToMicrousdExact(value: string): string {
  const [whole, fraction = ''] = value.split('.');
  const padded = (fraction + '000000').slice(0, 6);
  const micro = BigInt(whole ?? '0') * 1_000_000n + BigInt(padded);
  if (fraction.length > 6 && [...fraction.slice(6)].some((digit) => digit !== '0')) {
    return (micro + 1n).toString();
  }
  return micro.toString();
}

export function assertSnapshotCurrent(
  snapshot: PricingSnapshot,
  now: Date = new Date(),
): void {
  const checked = new Date(snapshot.checkedAt).getTime();
  const expires = new Date(snapshot.expiresAt).getTime();
  if (!Number.isFinite(checked) || checked > now.getTime() + 86_400_000) {
    throw new PricingSnapshotError(
      `Pricing snapshot ${snapshot.revision} has an invalid or future checkedAt date`,
    );
  }
  if (now.getTime() - checked > MAX_SNAPSHOT_AGE_MS) {
    throw new PricingSnapshotError(
      `Pricing snapshot ${snapshot.revision} is older than ${MAX_SNAPSHOT_AGE_DAYS} days`,
    );
  }
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    throw new PricingSnapshotError(
      `Pricing snapshot ${snapshot.revision} expired at ${snapshot.expiresAt}`,
    );
  }
  if (expires - checked > MAX_SNAPSHOT_SPAN_MS) {
    throw new PricingSnapshotError(
      `Pricing snapshot ${snapshot.revision} claims a span longer than ${MAX_SNAPSHOT_SPAN_DAYS} days`,
    );
  }
}

export const MAX_SNAPSHOT_AGE_DAYS = 180;
export const MAX_SNAPSHOT_SPAN_DAYS = 366;
const MAX_SNAPSHOT_AGE_MS = MAX_SNAPSHOT_AGE_DAYS * 86_400_000;
const MAX_SNAPSHOT_SPAN_MS = MAX_SNAPSHOT_SPAN_DAYS * 86_400_000;

export function assertRoutePricing(input: {
  readonly role: ModelRole | 'fallback';
  readonly model: string;
  readonly pricing: {
    readonly inputMicrousdPerToken: string;
    readonly outputMicrousdPerToken: string;
    readonly imageMicrousdPerImage?: string | undefined;
  };
  readonly snapshot: PricingSnapshot;
}): void {
  const expected = pricingForModel(input.snapshot, input.model);
  if (
    BigInt(input.pricing.inputMicrousdPerToken) < BigInt(expected.inputMicrousdPerToken) ||
    BigInt(input.pricing.outputMicrousdPerToken) < BigInt(expected.outputMicrousdPerToken)
  ) {
    throw new RoutePricingError(
      `Route for ${input.role} reserves less than the checked-in price for ${input.model}`,
    );
  }
  if (input.role === 'vision') {
    if (expected.imageMicrousdPerImage === null) {
      // The route is preflighted for non-vision roles, but vision operation
      // readiness will stay blocked until a reviewed image price exists.
      return;
    }
    if (
      input.pricing.imageMicrousdPerImage === undefined ||
      BigInt(input.pricing.imageMicrousdPerImage) <
        BigInt(expected.imageMicrousdPerImage)
    ) {
      throw new RoutePricingError(
        `Vision route for ${input.model} reserves less than the reviewed image price`,
      );
    }
  }
}

const MAX_OUTPUT_BY_ROLE: Record<ModelRole, number> = {
  classify: 800,
  extract: 2000,
  vision: 1000,
  embed: 1,
  analyse: 4000,
  verify: 1000,
  write: 2000,
};

function routePricingForModel(
  snapshot: PricingSnapshot,
  model: string,
): {
  readonly inputMicrousdPerToken: string;
  readonly outputMicrousdPerToken: string;
  readonly imageMicrousdPerImage?: string;
} {
  const pricing = pricingForModel(snapshot, model);
  return {
    inputMicrousdPerToken: pricing.inputMicrousdPerToken,
    outputMicrousdPerToken: pricing.outputMicrousdPerToken,
    ...(pricing.imageMicrousdPerImage === null
      ? {}
      : { imageMicrousdPerImage: pricing.imageMicrousdPerImage }),
  };
}

export function buildLiveModelConfig(input: {
  readonly snapshot: PricingSnapshot;
  readonly fallbackModel?: string | null;
}): ModelConfig {
  assertSnapshotCurrent(input.snapshot);
  const roles: Record<string, unknown> = {};
  for (const role of MODEL_ROLES) {
    const model = input.snapshot.roleModels[role];
    const entry = input.snapshot.models[model];
    if (!entry) {
      throw new PricingSnapshotError(`No snapshot entry for ${model}`);
    }
    for (const capability of REQUIRED_CAPABILITIES[role]) {
      if (!entry.capabilities.includes(capability)) {
        throw new PricingSnapshotError(
          `Model ${model} lacks capability ${capability} required by ${role}`,
        );
      }
    }
    roles[role] = {
      provider: 'openrouter',
      model,
      capabilities: [...entry.capabilities],
      promptVersion: 'v1',
      maxOutputTokens: MAX_OUTPUT_BY_ROLE[role],
      pricing: routePricingForModel(input.snapshot, model),
    };
  }
  const fallbackModel = input.fallbackModel ?? null;
  const fallback = fallbackModel === null
    ? null
    : (() => {
        const entry = input.snapshot.models[fallbackModel];
        if (!entry) {
          throw new PricingSnapshotError(`No snapshot entry for fallback ${fallbackModel}`);
        }
        return {
          provider: 'openrouter',
          model: fallbackModel,
          capabilities: [...entry.capabilities],
          pricing: routePricingForModel(input.snapshot, fallbackModel),
        };
      })();
  return {
    revision: `live-${input.snapshot.revision}`,
    mode: 'live',
    roles: roles as ModelConfig['roles'],
    fallback,
  };
}
