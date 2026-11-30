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
import { z } from 'zod';
import {
  AdminLimitsViewSchema,
  AdminUsageViewSchema,
  RuntimeLimitRevisionRequestSchema,
  UuidSchema,
  type AdminLimitsView,
  type AdminUsageView,
  type RuntimeLimitRevision,
} from '@nexus/contracts';
import {
  RuntimeLimitError,
  type RuntimeLimitService,
} from '@nexus/application/admin/limits';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_MODEL_ADMIN } from './tokens.js';
import type { AdminUsageStore, ModelAdminBundle } from './models-controller.js';

const IfMatchSchema = z.string().regex(/^(?:0|[1-9]\d{0,8})$/);

function requireBundle(bundle: ModelAdminBundle | null): ModelAdminBundle {
  if (!bundle) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'The administration backend is not configured',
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

function requireIfMatch(request: RequestLike): number {
  const value = headerValue(request, 'if-match');
  if (value === undefined || !IfMatchSchema.safeParse(value).success) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'An integer If-Match revision version is required',
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ProblemException('VALIDATION_FAILED', 'If-Match must be a non-negative integer');
  }
  return parsed;
}

function limitError(error: unknown): never {
  if (error instanceof RuntimeLimitError) {
    if (error.code === 'REVISION_CONFLICT') {
      throw new ProblemException('CONFLICT', error.message);
    }
    if (error.code === 'INVALID_TRANSITION') {
      throw new ProblemException('STALE_STATE', error.message);
    }
    if (error.code === 'NOT_FOUND') {
      throw new ProblemException('NOT_FOUND', error.message);
    }
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'The administration backend is unavailable',
  );
}

async function activeSandboxId(bundle: ModelAdminBundle): Promise<string> {
  const capabilities = await bundle.capabilities.get();
  if (!capabilities.sandboxId) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
  }
  return capabilities.sandboxId;
}

@Controller('api/v1/admin')
export class LimitsController {
  constructor(@Inject(NEXUS_MODEL_ADMIN) private readonly bundle: ModelAdminBundle | null) {}

  private get limits(): RuntimeLimitService {
    return requireBundle(this.bundle).limits;
  }

  private get usage(): AdminUsageStore {
    return requireBundle(this.bundle).usage;
  }

  @Get('limits')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('admin')
  async limitsView(): Promise<AdminLimitsView> {
    const bundle = requireBundle(this.bundle);
    const sandboxId = await activeSandboxId(bundle);
    return AdminLimitsViewSchema.parse(await bundle.limits.view(sandboxId));
  }

  @Post('limits/revisions')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async createRevision(
    @Body() body: unknown,
    @Req() request: RequestLike,
  ): Promise<RuntimeLimitRevision> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    requireIdempotencyKey(request);
    const parsed = RuntimeLimitRevisionRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        `Invalid runtime limit revision: ${parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const sandboxId = await activeSandboxId(requireBundle(this.bundle));
    try {
      return await this.limits.create({
        sandboxId,
        revision: parsed.data.revision,
        config: parsed.data.config,
        actorId: request.auth.userId,
      });
    } catch (error) {
      limitError(error);
    }
  }

  @Post('limits/revisions/:revisionId/activate')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async activateRevision(
    @Param('revisionId') revisionId: string,
    @Req() request: RequestLike,
  ): Promise<RuntimeLimitRevision> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    if (!UuidSchema.safeParse(revisionId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'revisionId must be a UUID');
    }
    const expectedVersion = requireIfMatch(request);
    const sandboxId = await activeSandboxId(requireBundle(this.bundle));
    try {
      return await this.limits.activate({
        id: revisionId,
        sandboxId,
        expectedVersion,
      });
    } catch (error) {
      limitError(error);
    }
  }

  @Get('usage')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('admin')
  async usageView(): Promise<AdminUsageView> {
    const bundle = requireBundle(this.bundle);
    const sandboxId = await activeSandboxId(bundle);
    try {
      const view = await bundle.usage.summary(sandboxId);
      return AdminUsageViewSchema.parse(view);
    } catch (error) {
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        error instanceof Error ? error.message : 'Usage storage is unavailable',
      );
    }
  }
}
