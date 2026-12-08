import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ActorSchema,
  DemoLaunchRequestSchema,
  TOOL_CORRELATION_PATTERN,
  type DemoCatalogResponse,
  type DemoLaunchResponse,
} from '@nexus/contracts';
import {
  DemoFixtureInvalidError,
  DemoFixtureUnavailableError,
  DemoScenarioNotFoundError,
  type DemoCatalog,
} from '@nexus/application/demo/catalog';
import {
  DemoLaunchConflictError,
  DemoLaunchIdempotencyMismatchError,
  DemoLaunchValidationError,
  type DemoLauncher,
  type DemoStore,
} from '@nexus/application/demo/launcher';
import {
  DocumentAlreadyAttachedError,
  DocumentReferenceNotFoundError,
  IngressAdmissionError,
} from '@nexus/application/ingress/service';
import {
  DocumentConflictError,
  DocumentNotFoundError,
  DocumentStorageError,
  DocumentUnsupportedMediaError,
  DocumentValidationError,
} from '@nexus/application/documents/admission';
import {
  SandboxInactiveError,
  SandboxUnavailableError,
} from '@nexus/application/cases/context';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_DEMO } from './tokens.js';

export interface DemoServiceBundle {
  readonly catalog: DemoCatalog;
  readonly store: DemoStore;
  readonly launcher: DemoLauncher;
  readonly ensureReplayPolicy?: () => Promise<void>;
}

function requireService(service: DemoServiceBundle | null): DemoServiceBundle {
  if (!service) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'The demo launcher is not configured');
  }
  return service;
}

function headerValue(request: RequestLike, name: string): string | undefined {
  const value = request.headers[name] ?? request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function requestId(request: RequestLike): string {
  const value = headerValue(request, 'x-request-id');
  return value !== undefined && value.length > 0 && value.length <= 128
    ? value
    : randomUUID();
}

function correlationId(request: RequestLike): string {
  const value = headerValue(request, 'x-correlation-id');
  return value !== undefined && TOOL_CORRELATION_PATTERN.test(value)
    ? value
    : randomUUID();
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (error instanceof DemoScenarioNotFoundError) {
    throw new ProblemException('NOT_FOUND', error.message);
  }
  if (error instanceof DemoFixtureUnavailableError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  if (error instanceof DemoFixtureInvalidError || error instanceof DemoLaunchValidationError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  if (error instanceof IngressAdmissionError) {
    throw new ProblemException('STALE_STATE', error.message);
  }
  if (error instanceof DemoLaunchIdempotencyMismatchError) {
    throw new ProblemException('IDEMPOTENCY_MISMATCH', error.message);
  }
  if (
    error instanceof DemoLaunchConflictError ||
    error instanceof DocumentAlreadyAttachedError ||
    error instanceof DocumentConflictError
  ) {
    throw new ProblemException('CONFLICT', error.message);
  }
  if (
    error instanceof DocumentReferenceNotFoundError ||
    error instanceof DocumentNotFoundError
  ) {
    throw new ProblemException('NOT_FOUND', error.message);
  }
  if (error instanceof DocumentUnsupportedMediaError) {
    throw new ProblemException('UNSUPPORTED_MEDIA', error.message);
  }
  if (error instanceof DocumentValidationError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  if (error instanceof DocumentStorageError) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', error.message);
  }
  if (error instanceof SandboxInactiveError) {
    throw new ProblemException('STALE_STATE', error.message);
  }
  if (error instanceof SandboxUnavailableError) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', error.message);
  }
  throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'The demo launcher is unavailable');
}

@Controller('api/v1')
export class DemoController {
  constructor(@Inject(NEXUS_DEMO) private readonly service: DemoServiceBundle | null) {}

  @Get('demo/scenarios')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async catalog(): Promise<DemoCatalogResponse> {
    const bundle = requireService(this.service);
    try {
      const sandbox = await bundle.store.resolveActiveSandbox();
      if (!('id' in sandbox)) {
        throw new ProblemException(
          sandbox.status === 'sandbox_inactive' ? 'STALE_STATE' : 'DEPENDENCY_UNAVAILABLE',
          sandbox.status === 'sandbox_inactive'
            ? 'The active sandbox is retired'
            : 'No active sandbox is configured',
        );
      }
      const scenarioIds = bundle.catalog.list().map((scenario) => scenario.id);
      const launches = await bundle.store.latestLaunches(sandbox.id, scenarioIds);
      return bundle.catalog.toResponse({ sandbox, launches });
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('demo/scenarios/:scenarioId/launch')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async launch(
    @Req() request: RequestLike,
    @Param('scenarioId') scenarioId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DemoLaunchResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    const launchRequest = DemoLaunchRequestSchema.safeParse(body ?? {});
    if (!launchRequest.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'The demo launch request does not match its contract',
      );
    }
    const actor = ActorSchema.parse({
      kind: 'human',
      id: request.auth.userId,
      roles: request.auth.roles,
    });
    try {
      const bundle = requireService(this.service);
      // A reset switches to a new sandbox generation; seed the packaged replay policy for it
      // before the launcher creates a run that would otherwise fail POLICY_UNAVAILABLE.
      await bundle.ensureReplayPolicy?.();
      const result = await bundle.launcher.launch({
        scenarioId,
        idempotencyKey: idempotencyKey ?? '',
        actor,
        requestId: requestId(request),
        correlationId: correlationId(request),
        admissionId: launchRequest.data.admissionId ?? null,
      });
      if (result.deduplicated) {
        response.status(200);
      }
      return result;
    } catch (error) {
      problemFor(error);
    }
  }
}
