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
  ModelConfigAdminError,
  type ModelConfigAdminService,
  type ModelConfigValidationRecord,
} from '@nexus/application/admin/model-config';
import {
  RuntimeCapabilitiesError,
  type RuntimeCapabilities,
  type RuntimeCapabilitiesService,
} from '@nexus/application/admin/runtime-capabilities';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_MODEL_ADMIN } from './tokens.js';

export interface ModelAdminBundle {
  readonly capabilities: RuntimeCapabilitiesService;
  readonly admin: ModelConfigAdminService;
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
  async modelConfig(): Promise<{ validation: ReturnType<typeof summary> | null }> {
    const service = requireBundle(this.bundle).admin;
    const capabilities = await requireBundle(this.bundle).capabilities.get();
    const sandboxId = capabilities.sandboxId;
    if (!sandboxId) {
      return { validation: null };
    }
    const latest = await service.latest(sandboxId);
    return { validation: latest ? summary(latest) : null };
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
