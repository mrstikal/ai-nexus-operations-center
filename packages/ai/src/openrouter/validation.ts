import type { ModelRole } from '@nexus/contracts';
import type { GatewayLimits } from '../budgets.js';
import type { ModelConfig, ModelRoute } from '../router.js';
import { REQUIRED_CAPABILITIES } from '../router.js';
import {
  assertEndpointSupports,
  parseEndpointCatalog,
  selectEndpoint,
  type OpenRouterEndpointCatalog,
} from './capabilities.js';
import {
  assertRoutePricing,
  assertSnapshotCurrent,
  type PricingSnapshot,
} from './pricing.js';

export interface ModelConfigRouteCheck {
  readonly role: ModelRole;
  readonly model: string;
  readonly provider: string;
  readonly status: 'ok' | 'error';
  readonly code: string | null;
  readonly message: string | null;
}

export interface ModelConfigValidationResult {
  readonly ok: boolean;
  readonly checks: readonly ModelConfigRouteCheck[];
  readonly expiresAt: string;
  readonly snapshotRevision: string;
  readonly privacyZdrOnly: boolean;
}

export function validateLiveModelConfig(input: {
  readonly config: ModelConfig;
  readonly snapshot: PricingSnapshot;
  readonly catalogs: Readonly<Record<string, OpenRouterEndpointCatalog | unknown>>;
  readonly limits: GatewayLimits;
  readonly privacyZdrOnly: boolean;
  readonly now?: Date;
}): ModelConfigValidationResult {
  const checks: ModelConfigRouteCheck[] = [];
  try {
    assertSnapshotCurrent(input.snapshot, input.now ?? new Date());
  } catch (error) {
    checks.push({
      role: 'classify',
      model: '',
      provider: '',
      status: 'error',
      code: 'PRICE_SNAPSHOT_EXPIRED',
      message: error instanceof Error ? error.message : String(error),
    });
    return {
      ok: false,
      checks,
      expiresAt: input.snapshot.expiresAt,
      snapshotRevision: input.snapshot.revision,
      privacyZdrOnly: input.privacyZdrOnly,
    };
  }
  if (!input.privacyZdrOnly) {
    checks.push({
      role: 'classify',
      model: '',
      provider: '',
      status: 'error',
      code: 'PRIVACY_NOT_ATTESTED',
      message: 'An admin must attest ZDR-only account/guardrail settings before activation',
    });
  }
  for (const [role, route] of Object.entries(input.config.roles) as Array<
    [ModelRole, ModelRoute]
  >) {
    const model = route.model;
    try {
      const catalog = input.catalogs[model];
      if (!catalog) {
        throw new Error(`No endpoint catalog was fetched for ${model}`);
      }
      const parsed =
        typeof (catalog as OpenRouterEndpointCatalog).endpoints !== 'undefined'
          ? (catalog as OpenRouterEndpointCatalog)
          : parseEndpointCatalog(catalog);
      const endpoint = selectEndpoint(parsed, input.snapshot.providerConstraint);
      assertRoutePricing({
        role,
        model,
        pricing: route.pricing,
        snapshot: input.snapshot,
      });
      assertEndpointSupports({
        role,
        model,
        endpoint,
        capabilities: REQUIRED_CAPABILITIES[role],
        limits: input.limits,
        snapshot: input.snapshot,
      });
      checks.push({
        role,
        model,
        provider: endpoint.provider_name,
        status: 'ok',
        code: null,
        message: null,
      });
    } catch (error) {
      checks.push({
        role,
        model,
        provider: input.snapshot.providerConstraint,
        status: 'error',
        code: error instanceof Error ? error.name : 'VALIDATION_ERROR',
        message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
      });
    }
  }
  return {
    ok: checks.every((check) => check.status === 'ok'),
    checks,
    expiresAt: input.snapshot.expiresAt,
    snapshotRevision: input.snapshot.revision,
    privacyZdrOnly: input.privacyZdrOnly,
  };
}
