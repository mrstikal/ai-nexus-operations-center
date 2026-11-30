import { randomUUID } from 'node:crypto';
import {
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AdminFailuresViewSchema,
  UuidSchema,
  type AdminFailureRetryResult,
  type AdminFailuresView,
} from '@nexus/contracts';
import type { MetricsRegistry } from '@nexus/observability/metrics';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_MODEL_ADMIN } from './tokens.js';
import type { ModelAdminBundle } from './models-controller.js';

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

function requestId(request: RequestLike): string {
  const value = headerValue(request, 'x-request-id');
  return value !== undefined && value.length > 0 && value.length <= 128
    ? value
    : randomUUID();
}

function correlationId(request: RequestLike): string {
  const value = headerValue(request, 'x-correlation-id') ?? headerValue(request, 'x-nexus-correlation-id');
  return value !== undefined && value.length > 0 && value.length <= 128
    ? value
    : requestId(request);
}

function refreshMetrics(metrics: MetricsRegistry, failures: AdminFailuresView): void {
  const dead = failures.failures.filter((failure) => failure.kind === 'dead_letter').length;
  const unknown = failures.failures.filter(
    (failure) => failure.kind === 'unknown_execution',
  ).length;
  metrics.set('nexus.failures.dead_letters', {}, dead);
  metrics.set('nexus.failures.unknown_executions', {}, unknown);
}

@Controller('api/v1/admin')
export class FailuresController {
  constructor(@Inject(NEXUS_MODEL_ADMIN) private readonly bundle: ModelAdminBundle | null) {}

  @Get('failures')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('admin')
  async list(): Promise<AdminFailuresView> {
    const bundle = requireBundle(this.bundle);
    const capabilities = await bundle.capabilities.get();
    if (!capabilities.sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    try {
      const failures = await bundle.failures.list(capabilities.sandboxId);
      const view = AdminFailuresViewSchema.parse({
        sandboxId: capabilities.sandboxId,
        asOf: new Date().toISOString(),
        failures: [...failures],
      });
      refreshMetrics(bundle.metrics, view);
      return view;
    } catch (error) {
      if (error instanceof ProblemException) {
        throw error;
      }
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        error instanceof Error ? error.message : 'Failure inspection is unavailable',
      );
    }
  }

  @Post('failures/:failureId/retry')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async retry(
    @Param('failureId') failureId: string,
    @Req() request: RequestLike,
  ): Promise<AdminFailureRetryResult> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    requireIdempotencyKey(request);
    if (!UuidSchema.safeParse(failureId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'failureId must be a UUID');
    }
    const bundle = requireBundle(this.bundle);
    const capabilities = await bundle.capabilities.get();
    if (!capabilities.sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    let outcome;
    try {
      outcome = await bundle.failures.retryDeadLetter({
        sandboxId: capabilities.sandboxId,
        failureId,
        actor: { kind: 'human', id: request.auth.userId, roles: request.auth.roles },
        requestId: requestId(request),
        correlationId: correlationId(request),
      });
    } catch (error) {
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        error instanceof Error ? error.message : 'Failure retry is unavailable',
      );
    }
    if (outcome.kind === 'not_found') {
      throw new ProblemException('NOT_FOUND', 'The failure does not exist in this sandbox');
    }
    if (outcome.kind === 'unknown_execution') {
      throw new ProblemException('CONFLICT', outcome.message);
    }
    if (outcome.kind === 'not_retryable') {
      throw new ProblemException('CONFLICT', outcome.reason);
    }
    return {
      failureId,
      action: outcome.kind,
      eventId: outcome.eventId,
      message:
        outcome.kind === 'retried'
          ? 'The original inbox event is pending again; normal authorization, revision and consumer rules apply'
          : 'The original inbox event was already retried and is no longer in the dead state',
    };
  }
}
