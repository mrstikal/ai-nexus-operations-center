import {
  Body,
  Controller,
  Get,
  Inject,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import {
  AdminModelsViewSchema,
  MODEL_ROLES,
  ModelRevisionRequestSchema,
  UuidSchema,
  type AdminModelsView,
  type ModelRevisionResponse,
  type ModelRole,
} from '@nexus/contracts';
import {
  availableModels,
  buildModelRevision,
  ModelConfigAdminError,
  type ModelConfigAdminService,
  type ModelConfigValidationRecord,
} from '@nexus/application/admin/model-config';
import type { RuntimeLimitService } from '@nexus/application/admin/limits';
import {
  RuntimeCapabilitiesError,
  type RuntimeCapabilities,
  type RuntimeCapabilitiesService,
} from '@nexus/application/admin/runtime-capabilities';
import type { AdminUsageRoleRow, AdminConfigPin, AdminUsageView, AdminFailure } from '@nexus/contracts';
import type { MetricsRegistry } from '@nexus/observability/metrics';
import type { AdminFailureRetryOutcome } from '@nexus/db/repositories/admin-failures';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_MODEL_ADMIN } from './tokens.js';

export interface AdminUsageStore {
  summary(sandboxId: string): Promise<AdminUsageView>;
  usageByRole(sandboxId: string): Promise<readonly AdminUsageRoleRow[]>;
  recentPins(sandboxId: string, limit: number): Promise<readonly AdminConfigPin[]>;
}

export interface AdminFailureStore {
  list(sandboxId: string): Promise<readonly AdminFailure[]>;
  retryDeadLetter(input: {
    readonly sandboxId: string;
    readonly failureId: string;
    readonly actor: { readonly kind: 'human'; readonly id: string; readonly roles: string[] };
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<AdminFailureRetryOutcome>;
}

export interface ModelAdminBundle {
  readonly capabilities: RuntimeCapabilitiesService;
  readonly admin: ModelConfigAdminService;
  readonly limits: RuntimeLimitService;
  readonly usage: AdminUsageStore;
  readonly failures: AdminFailureStore;
  readonly metrics: MetricsRegistry;
  readonly pricingSnapshot: unknown;
}

const AttestSchema = z
  .object({
    id: z.uuid(),
    expectedVersion: z.number().int().nonnegative(),
    source: z.string().min(1).max(500),
    zdrOnly: z.literal(true),
  })
  .strict();

function requireBundle(bundle: ModelAdminBundle | null): ModelAdminBundle {
  if (!bundle) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'The model configuration admin is not configured',
    );
  }
  return bundle;
}

function headerValue(request: RequestLike, name: string): string | undefined {
  const value = request.headers[name] ?? request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function requireIdempotencyKey(request: RequestLike): void {
  const idempotency = headerValue(request, 'idempotency-key');
  if (idempotency === undefined || !UuidSchema.safeParse(idempotency).success) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'A UUID Idempotency-Key header is required',
    );
  }
}

function summary(record: ModelConfigValidationRecord) {
  return {
    id: record.id,
    configRevision: record.configRevision,
    configHash: record.configHash,
    mode: record.mode,
    status: record.status,
    keyConfigured: record.keyConfigured,
    privacyZdrOnly: record.privacyZdrOnly,
    privacyAttestedAt: record.privacyAttestedAt,
    privacyAttestationSource: record.privacyAttestationSource,
    expiresAt: record.expiresAt,
    validatedAt: record.validatedAt,
    version: record.version,
    routeChecks: record.routeChecks,
  };
}

interface ConfiguredRoute {
  readonly provider: string;
  readonly model: string;
  readonly promptVersion: string;
}

function configuredRoute(content: unknown, role: ModelRole): ConfiguredRoute | null {
  if (typeof content !== 'object' || content === null) {
    return null;
  }
  const roles = (content as { roles?: unknown }).roles;
  if (typeof roles !== 'object' || roles === null) {
    return null;
  }
  const route = (roles as Record<string, unknown>)[role];
  if (typeof route !== 'object' || route === null) {
    return null;
  }
  const record = route as Record<string, unknown>;
  if (
    typeof record['provider'] !== 'string' ||
    typeof record['model'] !== 'string' ||
    typeof record['promptVersion'] !== 'string'
  ) {
    return null;
  }
  return {
    provider: record['provider'],
    model: record['model'],
    promptVersion: record['promptVersion'],
  };
}

function modelError(error: unknown): never {
  if (error instanceof ModelConfigAdminError) {
    if (error.code === 'INVALID_TRANSITION') {
      throw new ProblemException('STALE_STATE', error.message);
    }
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'The model configuration admin is unavailable',
  );
}

@Controller('api/v1/admin')
export class ModelsController {
  constructor(@Inject(NEXUS_MODEL_ADMIN) private readonly bundle: ModelAdminBundle | null) {}

  @Get('runtime-capabilities')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async runtimeCapabilities(): Promise<RuntimeCapabilities> {
    try {
      return await requireBundle(this.bundle).capabilities.get();
    } catch (error) {
      if (error instanceof RuntimeCapabilitiesError) {
        throw new ProblemException('DEPENDENCY_UNAVAILABLE', error.message);
      }
      throw error;
    }
  }

  @Get('models')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('admin')
  async modelConfig(): Promise<AdminModelsView> {
    try {
      return await this.buildModelsView();
    } catch (error) {
      if (error instanceof ProblemException) {
        throw error;
      }
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        error instanceof Error
          ? `Model configuration storage is unavailable: ${error.message}`
          : 'Model configuration storage is unavailable',
      );
    }
  }

  private async buildModelsView(): Promise<AdminModelsView> {
    const bundle = requireBundle(this.bundle);
    const capabilities = await bundle.capabilities.get();
    const sandboxId = capabilities.sandboxId;
    if (!sandboxId) {
      return AdminModelsViewSchema.parse({
        validation: null,
        activeRevision: null,
        roles: MODEL_ROLES.map((role) => ({
          role,
          configuredProvider: 'unconfigured',
          configuredModel: 'unconfigured',
          configuredPromptVersion: 'none',
          usedRoutes: [],
        })),
        revisionPins: [],
        availableModels: safeAvailableModels(bundle.pricingSnapshot),
        liveStatus: {
          mode: capabilities.mode,
          liveReady: capabilities.liveReady,
          disabledReason: capabilities.disabledReason ?? 'No active sandbox is available',
        },
      });
    }
    const latest = await bundle.admin.latest(sandboxId);
    const active = await bundle.admin.active(sandboxId);
    const used = await bundle.usage.usageByRole(sandboxId);
    const pins = await bundle.usage.recentPins(sandboxId, 10);
    const content = active?.configContent ?? latest?.configContent ?? null;
    const roles = MODEL_ROLES.map((role) => {
      const route = configuredRoute(content, role);
      return {
        role,
        configuredProvider: route?.provider ?? 'unconfigured',
        configuredModel: route?.model ?? 'unconfigured',
        configuredPromptVersion: route?.promptVersion ?? 'none',
        usedRoutes: used
          .filter((row) => row.role === role)
          .slice(0, 10)
          .map((row) => ({
            provider: row.provider,
            model: row.model,
            mode: row.mode,
            calls: row.calls,
            settledMicrousd: row.settledMicrousd,
          })),
      };
    });
    return AdminModelsViewSchema.parse({
      validation: latest ? summary(latest) : null,
      activeRevision: active?.configRevision ?? capabilities.validation?.configRevision ?? null,
      roles,
      revisionPins: [...pins],
      availableModels: safeAvailableModels(bundle.pricingSnapshot),
      liveStatus: {
        mode: capabilities.mode,
        liveReady: capabilities.liveReady,
        disabledReason: capabilities.disabledReason,
      },
    });
  }

  @Post('models/revisions')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async createModelRevision(
    @Body() body: unknown,
    @Req() request: RequestLike,
  ): Promise<ModelRevisionResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    requireIdempotencyKey(request);
    const parsed = ModelRevisionRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        `Invalid model revision selection: ${parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const bundle = requireBundle(this.bundle);
    const capabilities = await bundle.capabilities.get();
    if (!capabilities.sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    try {
      const content = buildModelRevision(parsed.data, bundle.pricingSnapshot);
      const record = await bundle.admin.queueCandidate({
        sandboxId: capabilities.sandboxId,
        configRevision: parsed.data.configRevision,
        mode: parsed.data.mode,
        configContent: content,
      });
      return { validation: summary(record) };
    } catch (error) {
      modelError(error);
    }
  }

  @Post('models/attest')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async attest(
    @Body() body: unknown,
    @Req() request: RequestLike,
  ): Promise<{ validation: ReturnType<typeof summary> }> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    const parsed = AttestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException('VALIDATION_FAILED', 'Invalid privacy attestation');
    }
    const bundle = requireBundle(this.bundle);
    const capabilities = await bundle.capabilities.get();
    const sandboxId = capabilities.sandboxId;
    if (!sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    try {
      const updated = await bundle.admin.attestPrivacy({
        id: parsed.data.id,
        sandboxId,
        expectedVersion: parsed.data.expectedVersion,
        actorId: request.auth.userId,
        source: parsed.data.source,
        zdrOnly: parsed.data.zdrOnly,
      });
      return { validation: summary(updated) };
    } catch (error) {
      if (error instanceof ModelConfigAdminError) {
        throw new ProblemException(
          error.code === 'INVALID_TRANSITION' ? 'STALE_STATE' : 'VALIDATION_FAILED',
          error.message,
        );
      }
      throw error;
    }
  }
}

function safeAvailableModels(snapshot: unknown) {
  try {
    return availableModels(snapshot);
  } catch {
    return [];
  }
}
