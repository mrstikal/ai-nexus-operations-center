import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
  Headers,
} from '@nestjs/common';
import {
  ActorSchema,
  TOOL_CORRELATION_PATTERN,
  UuidSchema,
  type VerificationDisagreementResponse,
  type VerificationView,
} from '@nexus/contracts';
import { VerificationControlError } from '@nexus/application/verification/disagreement';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_VERIFICATION, type VerificationApi } from './tokens.js';

function headerValue(
  request: RequestLike,
  name: string,
): string | undefined {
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

function requireService(api: VerificationApi | null): VerificationApi {
  if (api === null) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Verification services are not configured',
    );
  }
  return api;
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (error instanceof VerificationControlError) {
    switch (error.code) {
      case 'INVALID_REQUEST':
        throw new ProblemException('VALIDATION_FAILED', error.message);
      case 'NOT_FOUND':
        throw new ProblemException('NOT_FOUND', error.message);
      case 'CONFLICT':
        throw new ProblemException('CONFLICT', error.message);
      case 'FORBIDDEN':
        throw new ProblemException('FORBIDDEN', error.message);
      case 'IDEMPOTENCY_MISMATCH':
        throw new ProblemException('IDEMPOTENCY_MISMATCH', error.message);
      case 'DEPENDENCY_UNAVAILABLE':
        throw new ProblemException('DEPENDENCY_UNAVAILABLE', error.message);
    }
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'Verification storage is unavailable',
  );
}

@Controller('api/v1')
export class VerificationController {
  constructor(
    @Inject(NEXUS_VERIFICATION)
    private readonly api: VerificationApi | null,
  ) {}

  @Get('cases/:caseId/verification')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async view(@Param('caseId') caseId: string): Promise<VerificationView> {
    if (!UuidSchema.safeParse(caseId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'caseId must be a UUID');
    }
    try {
      return await requireService(this.api).view(caseId);
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('cases/:caseId/verification/disagreement')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async disagree(
    @Req() request: RequestLike,
    @Param('caseId') caseId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<VerificationDisagreementResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    if (!UuidSchema.safeParse(caseId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'caseId must be a UUID');
    }
    if (!UuidSchema.safeParse(idempotencyKey).success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'A valid Idempotency-Key header is required',
      );
    }
    const actor = ActorSchema.parse({
      kind: 'human',
      id: request.auth.userId,
      roles: request.auth.roles,
    });
    try {
      return await requireService(this.api).disagree({
        caseId,
        body,
        idempotencyKey: String(idempotencyKey).toLowerCase(),
        actor,
        requestId: requestId(request),
        correlationId: correlationId(request),
      });
    } catch (error) {
      problemFor(error);
    }
  }
}
