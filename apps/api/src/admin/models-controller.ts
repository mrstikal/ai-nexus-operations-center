import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AdminModelCatalogResponseSchema,
  AdminModelsViewSchema,
  MODEL_ROLES,
  ModelAttestationRequestSchema,
  ModelCatalogImportRequestSchema,
  ModelLifecycleRequestSchema,
  ModelLifecycleResponseSchema,
  ModelRevisionRequestSchema,
  UuidSchema,
  type AdminModelValidationAttempt,
  type AdminModelsView,
  type ModelLifecycleAction,
  type ModelLifecycleResponse,
  type ModelRevisionResponse,
  type ModelRole,
} from '@nexus/contracts';
import {
  buildModelRevision,
  ModelConfigAdminError,
  type ModelConfigAdminService,
  type ModelConfigValidationRecord,
  type ModelLifecycleCommandResult,
  type ModelValidationAttemptRecord,
} from '@nexus/application/admin/model-config';
import {
  effectiveCatalog,
  importCatalogSnapshot,
  type ModelCatalogStore,
} from '@nexus/application/admin/model-catalog';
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
  readonly catalog: ModelCatalogStore;
}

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

function requireIdempotencyKey(request: RequestLike): string {
  const idempotency = headerValue(request, 'idempotency-key');
  if (idempotency === undefined || !UuidSchema.safeParse(idempotency).success) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'A UUID Idempotency-Key header is required',
    );
  }
  return idempotency;
}

function requestIdFor(request: RequestLike): string {
  const provided = headerValue(request, 'x-request-id');
  return provided !== undefined && provided.length <= 128 ? provided : randomUUID();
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
    privacyAttestedConfigHash: record.privacyAttestedConfigHash,
    privacyAttestationSource: record.privacyAttestationSource,
    expiresAt: record.expiresAt,
    validatedAt: record.validatedAt,
    activatedAt: record.activatedAt,
    retiredAt: record.retiredAt,
    version: record.version,
    routeChecks: record.routeChecks,
    catalogRevision: record.catalogRevision,
    catalogHash: record.catalogHash,
    catalogCheckedAt: record.catalogCheckedAt,
  };
}

function attemptSummary(record: ModelValidationAttemptRecord): AdminModelValidationAttempt {
  return {
    id: record.id,
    validationId: record.validationId,
    attempt: record.attempt,
    configRevision: record.configRevision,
    configHash: record.configHash,
    workerId: record.workerId,
    outcome: record.outcome,
    keyConfigured: record.keyConfigured,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
  };
}

interface ConfiguredRoute {
  readonly provider: string;
  readonly upstreamProvider: string | null;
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
    upstreamProvider:
      typeof record['upstreamProvider'] === 'string' ? record['upstreamProvider'] : null,
    model: record['model'],
    promptVersion: record['promptVersion'],
  };
}

function modelError(error: unknown): never {
  if (error instanceof ModelConfigAdminError) {
    switch (error.code) {
      case 'VALIDATION_NOT_FOUND':
        throw new ProblemException('NOT_FOUND', error.message);
      case 'IDEMPOTENCY_CONFLICT':
        throw new ProblemException('IDEMPOTENCY_MISMATCH', error.message);
      case 'INVALID_CONFIG':
      case 'UNKNOWN_MODEL':
      case 'INCOMPATIBLE_MODEL':
      case 'CATALOG_INVALID':
      case 'PROVIDER_NOT_ALLOWED':
        throw new ProblemException('VALIDATION_FAILED', error.message);
      case 'CATALOG_CONFLICT':
      case 'CATALOG_STALE':
        throw new ProblemException('STALE_STATE', error.message);
      default:
        throw new ProblemException('STALE_STATE', error.message);
    }
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'The model configuration admin is unavailable',
  );
}

function lifecycleResult(result: ModelLifecycleCommandResult): ModelLifecycleResponse {
  return ModelLifecycleResponseSchema.parse({
    validation: summary(result.validation),
    operation: {
      action: result.operation.action,
      status: result.operation.status,
      version: result.operation.version,
      appliedAt: result.operation.appliedAt,
      idempotent: result.operation.idempotent,
    },
  });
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
    const catalog = await effectiveCatalog({
      store: sandboxId ? bundle.catalog : null,
      sandboxId: sandboxId || '00000000-0000-0000-0000-000000000000',
      checkedIn: bundle.pricingSnapshot,
    });
    if (!sandboxId) {
      return AdminModelsViewSchema.parse({
        validation: null,
        activeRevision: null,
        roles: MODEL_ROLES.map((role) => ({
          role,
          configuredProvider: 'unconfigured',
          configuredUpstreamProvider: null,
          configuredModel: 'unconfigured',
          configuredPromptVersion: 'none',
          usedRoutes: [],
        })),
        revisionPins: [],
        revisions: [],
        validationAttempts: [],
        workerSignal: null,
        availableModels: catalog.view.models,
        catalog: catalog.view,
        operations: [],
        liveStatus: {
          mode: capabilities.mode,
          liveReady: capabilities.liveReady,
          disabledReason: capabilities.disabledReason ?? 'No active sandbox is available',
          blockers: [...capabilities.blockers],
        },
      });
    }
    const latest = await bundle.admin.latest(sandboxId);
    const active = await bundle.admin.active(sandboxId);
    const revisions = await bundle.admin.revisions(sandboxId);
    const attempts = await bundle.admin.attempts(sandboxId);
    const workerSignal = await bundle.admin.workerSignal(sandboxId);
    const used = await bundle.usage.usageByRole(sandboxId);
    const pins = await bundle.usage.recentPins(sandboxId, 10);
    const content = active?.configContent ?? latest?.configContent ?? null;
    const roles = MODEL_ROLES.map((role) => {
      const route = configuredRoute(content, role);
      return {
        role,
        configuredProvider: route?.provider ?? 'unconfigured',
        configuredUpstreamProvider: route?.upstreamProvider ?? null,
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
      revisions: revisions.map(summary),
      validationAttempts: attempts.map(attemptSummary),
      workerSignal:
        workerSignal === null
          ? null
          : {
              observedAt: workerSignal.observedAt,
              workerAvailable: workerSignal.workerAvailable,
              keyConfigured: workerSignal.keyConfigured,
              liveReady: workerSignal.liveReady,
              configRevision: workerSignal.configRevision,
              configHash: workerSignal.configHash,
            },
      availableModels: catalog.view.models,
      catalog: catalog.view,
      operations: [...capabilities.operations],
      liveStatus: {
        mode: capabilities.mode,
        liveReady: capabilities.liveReady,
        disabledReason: capabilities.disabledReason,
        blockers: [...capabilities.blockers],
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
      const catalog = await effectiveCatalog({
        store: bundle.catalog,
        sandboxId: capabilities.sandboxId,
        checkedIn: bundle.pricingSnapshot,
      });
      const content = buildModelRevision(parsed.data, catalog.snapshot);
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

  @Post('models/catalog')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async importCatalog(
    @Body() body: unknown,
    @Req() request: RequestLike,
  ) {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    requireIdempotencyKey(request);
    const parsed = ModelCatalogImportRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        `Invalid catalog snapshot: ${parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const bundle = requireBundle(this.bundle);
    const capabilities = await bundle.capabilities.get();
    const sandboxId = capabilities.sandboxId;
    if (!sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    try {
      const imported = await importCatalogSnapshot({
        store: bundle.catalog,
        sandboxId,
        actorId: request.auth.userId,
        value: parsed.data.snapshot,
      });
      return AdminModelCatalogResponseSchema.parse({ catalog: imported.view });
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
  ): Promise<ModelLifecycleResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    const idempotencyKey = requireIdempotencyKey(request);
    const parsed = ModelAttestationRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        `Invalid privacy attestation: ${parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const bundle = requireBundle(this.bundle);
    const capabilities = await bundle.capabilities.get();
    const sandboxId = capabilities.sandboxId;
    if (!sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    try {
      const result = await bundle.admin.attestPrivacy({
        idempotencyKey,
        id: parsed.data.id,
        sandboxId,
        expectedVersion: parsed.data.expectedVersion,
        expectedConfigHash: parsed.data.expectedConfigHash,
        actorId: request.auth.userId,
        source: parsed.data.source,
        zdrOnly: parsed.data.zdrOnly,
        requestId: requestIdFor(request),
      });
      return lifecycleResult(result);
    } catch (error) {
      modelError(error);
    }
  }

  @Post('models/:validationId/lifecycle')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async lifecycle(
    @Param('validationId') validationId: string,
    @Body() body: unknown,
    @Req() request: RequestLike,
  ): Promise<ModelLifecycleResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    if (!UuidSchema.safeParse(validationId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'The validation id must be a UUID');
    }
    const idempotencyKey = requireIdempotencyKey(request);
    const parsed = ModelLifecycleRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        `Invalid lifecycle command: ${parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const action: ModelLifecycleAction = parsed.data.action;
    if (
      action === 'attest' &&
      (parsed.data.zdrOnly !== true ||
        parsed.data.source === null ||
        parsed.data.source.trim() === '')
    ) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'An attestation requires a source and an explicit ZDR-only confirmation',
      );
    }
    const bundle = requireBundle(this.bundle);
    const capabilities = await bundle.capabilities.get();
    const sandboxId = capabilities.sandboxId;
    if (!sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    try {
      const result = await bundle.admin.command({
        idempotencyKey,
        sandboxId,
        validationId,
        action,
        expectedVersion: parsed.data.expectedVersion,
        expectedConfigHash: parsed.data.expectedConfigHash,
        actorId: request.auth.userId,
        source: parsed.data.source,
        zdrOnly: parsed.data.zdrOnly === true,
        requestId: requestIdFor(request),
      });
      return lifecycleResult(result);
    } catch (error) {
      modelError(error);
    }
  }
}
