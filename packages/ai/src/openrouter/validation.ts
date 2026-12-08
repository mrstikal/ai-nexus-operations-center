import type { ModelRole } from '@nexus/contracts';
import type { GatewayLimits } from '../budgets.js';
import type { ModelConfig, ModelRoute } from '../router.js';
import { REQUIRED_CAPABILITIES } from '../router.js';
import {
  assertEndpointSupports,
  parseEndpointCatalog,
  selectEndpoint,
  SUPPORTED_EMBEDDING_DIMENSIONS,
  type OpenRouterEndpointCatalog,
} from './capabilities.js';
import {
  assertRoutePricing,
  assertSnapshotCurrent,
  snapshotProviderConstraints,
  type PricingSnapshot,
} from './pricing.js';

export interface ModelConfigRouteCheck {
  readonly role: ModelRole | 'fallback';
  readonly kind: 'primary' | 'fallback';
  readonly model: string;
  /** Transport identity (openrouter). */
  readonly provider: string;
  /** Upstream provider constraint actually selected for this route. */
  readonly upstreamProvider: string;
  readonly status: 'ok' | 'error';
  readonly code: string | null;
  readonly message: string | null;
  readonly contextTokens: number | null;
  readonly embeddingDimensions: number | null;
  /** Whether a reviewed image price backs this vision route. */
  readonly imagePriceKnown: boolean | null;
}

export interface ModelConfigValidationResult {
  readonly ok: boolean;
  readonly checks: readonly ModelConfigRouteCheck[];
  readonly expiresAt: string;
  readonly snapshotRevision: string;
  readonly snapshotCheckedAt: string;
  readonly providerConstraints: readonly string[];
  readonly privacyZdrOnly: boolean;
}

function parsedCatalog(
  value: OpenRouterEndpointCatalog | unknown,
  model: string,
): OpenRouterEndpointCatalog {
  if (typeof (value as OpenRouterEndpointCatalog).endpoints !== 'undefined') {
    return value as OpenRouterEndpointCatalog;
  }
  if (value === undefined || value === null) {
    throw new Error(`No endpoint catalog was fetched for ${model}`);
  }
  return parseEndpointCatalog(value);
}

function failedCheck(input: {
  readonly role: ModelRole | 'fallback';
  readonly kind: 'primary' | 'fallback';
  readonly model: string;
  readonly provider: string;
  readonly upstreamProvider: string;
  readonly error: unknown;
}): ModelConfigRouteCheck {
  return {
    role: input.role,
    kind: input.kind,
    model: input.model,
    provider: input.provider,
    upstreamProvider: input.upstreamProvider,
    status: 'error',
    code:
      input.error instanceof Error &&
      typeof (input.error as unknown as { code?: unknown }).code === 'string'
        ? (input.error as unknown as { code: string }).code
        : input.error instanceof Error && input.error.name === 'PricingSnapshotError'
          ? 'SNAPSHOT_STALE'
          : input.error instanceof Error
            ? input.error.name
            : 'VALIDATION_ERROR',
    message:
      input.error instanceof Error
        ? input.error.message.slice(0, 500)
        : String(input.error).slice(0, 500),
    contextTokens: null,
    embeddingDimensions: null,
    imagePriceKnown: input.role === 'vision' ? false : null,
  };
}

/**
 * Validate every selected primary route and the explicitly configured fallback
 * against fetched endpoint metadata. The transport identity stays separate from
 * the reviewed upstream provider constraint. Validation never proves model
 * availability; it rejects stale metadata, missing prices, wrong provider
 * routes, incomplete context/output bounds, missing capabilities and an
 * incompatible fallback.
 */
export function validateLiveModelConfig(input: {
  readonly config: ModelConfig;
  readonly snapshot: PricingSnapshot;
  readonly catalogs: Readonly<Record<string, OpenRouterEndpointCatalog | unknown>>;
  readonly limits: GatewayLimits;
  readonly privacyZdrOnly: boolean;
  readonly now?: Date;
}): ModelConfigValidationResult {
  const checks: ModelConfigRouteCheck[] = [];
  const providerConstraints = snapshotProviderConstraints(input.snapshot);
  try {
    assertSnapshotCurrent(input.snapshot, input.now ?? new Date());
  } catch (error) {
    checks.push(
      failedCheck({
        role: 'fallback',
        kind: 'fallback',
        model: '',
        provider: 'openrouter',
        upstreamProvider: '',
        error,
      }),
    );
    return {
      ok: false,
      checks,
      expiresAt: input.snapshot.expiresAt,
      snapshotRevision: input.snapshot.revision,
      snapshotCheckedAt: input.snapshot.checkedAt,
      providerConstraints,
      privacyZdrOnly: input.privacyZdrOnly,
    };
  }
  if (!input.privacyZdrOnly) {
    checks.push(
      failedCheck({
        role: 'fallback',
        kind: 'fallback',
        model: '',
        provider: 'openrouter',
        upstreamProvider: '',
        error: Object.assign(
          new Error(
            'An admin must attest ZDR-only account/guardrail settings before activation',
          ),
          { name: 'PRIVACY_NOT_ATTESTED' },
        ),
      }),
    );
  }
  for (const [role, route] of Object.entries(input.config.roles) as Array<
    [ModelRole, ModelRoute]
  >) {
    const upstreamProvider = route.upstreamProvider ?? input.snapshot.providerConstraint;
    try {
      assertRoutePricing({
        role,
        model: route.model,
        pricing: route.pricing,
        snapshot: input.snapshot,
      });
      const endpoint = selectEndpoint(
        parsedCatalog(input.catalogs[route.model], route.model),
        upstreamProvider,
      );
      const report = assertEndpointSupports({
        role,
        model: route.model,
        endpoint,
        capabilities: REQUIRED_CAPABILITIES[role],
        limits: input.limits,
        snapshot: input.snapshot,
        maxOutputTokens: route.maxOutputTokens,
        upstreamProvider,
        providerConstraints,
      });
      checks.push({
        role,
        kind: 'primary',
        model: route.model,
        provider: route.provider,
        upstreamProvider: endpoint.provider_name,
        status: 'ok',
        code: null,
        message: null,
        contextTokens: report.contextTokens,
        embeddingDimensions:
          role === 'embed'
            ? (report.embeddingDimensions ?? SUPPORTED_EMBEDDING_DIMENSIONS)
            : null,
        imagePriceKnown:
          role === 'vision' ? report.imageUsdPerImage !== null : null,
      });
    } catch (error) {
      checks.push(
        failedCheck({
          role,
          kind: 'primary',
          model: route.model,
          provider: route.provider,
          upstreamProvider,
          error,
        }),
      );
    }
  }
  const fallback = input.config.fallback;
  if (fallback !== null) {
    const upstreamProvider =
      fallback.upstreamProvider ?? input.snapshot.providerConstraint;
    try {
      assertRoutePricing({
        role: 'fallback',
        model: fallback.model,
        pricing: fallback.pricing,
        snapshot: input.snapshot,
      });
      const endpoint = selectEndpoint(
        parsedCatalog(input.catalogs[fallback.model], fallback.model),
        upstreamProvider,
      );
      const required = new Set(
        Object.keys(input.config.roles).flatMap((role) =>
          REQUIRED_CAPABILITIES[role as ModelRole].map((capability) => capability),
        ),
      );
      const report = assertEndpointSupports({
        role: 'write',
        model: fallback.model,
        endpoint,
        capabilities: [...required],
        limits: input.limits,
        snapshot: input.snapshot,
        maxOutputTokens: input.limits.maxOutputTokens,
        upstreamProvider,
        providerConstraints,
      });
      checks.push({
        role: 'fallback',
        kind: 'fallback',
        model: fallback.model,
        provider: fallback.provider,
        upstreamProvider: endpoint.provider_name,
        status: 'ok',
        code: null,
        message: null,
        contextTokens: report.contextTokens,
        embeddingDimensions: report.embeddingDimensions,
        imagePriceKnown: null,
      });
    } catch (error) {
      checks.push(
        failedCheck({
          role: 'fallback',
          kind: 'fallback',
          model: fallback.model,
          provider: fallback.provider,
          upstreamProvider,
          error,
        }),
      );
    }
  }
  return {
    ok: checks.every((check) => check.status === 'ok'),
    checks,
    expiresAt: input.snapshot.expiresAt,
    snapshotRevision: input.snapshot.revision,
    snapshotCheckedAt: input.snapshot.checkedAt,
    providerConstraints,
    privacyZdrOnly: input.privacyZdrOnly,
  };
}
