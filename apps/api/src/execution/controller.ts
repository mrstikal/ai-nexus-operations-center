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
  UseGuards,
} from '@nestjs/common';
import {
  ActorSchema,
  IdempotencyKeySchema,
  UuidSchema,
  type Actor,
  type ErrorCode,
  type ExecutionAdmission,
  type ExecutionPreview,
} from '@nexus/contracts';
import {
  ExecutionAdmissionError,
  type OperationAdmissionService,
} from '@nexus/application/admission/service';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_EXECUTION_ADMISSION } from './tokens.js';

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

function requiredActor(request: RequestLike): Actor {
  if (!request.auth) {
    throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
  }
  return ActorSchema.parse({
    kind: 'human',
    id: request.auth.userId,
    roles: request.auth.roles,
  });
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (error instanceof ExecutionAdmissionError) {
    const code: ErrorCode = (() => {
      switch (error.code) {
        case 'ABOVE_HARD_CAP':
        case 'ABOVE_PREVIEWED_MAX':
        case 'INVALID_REQUEST':
        case 'CONSENT_REQUIRED':
        case 'OPERATION_NOT_READY':
          return 'VALIDATION_FAILED';
        case 'CONFIG_CHANGED':
        case 'ALREADY_ADMITTED':
        case 'PREVIEW_EXPIRED':
        case 'PREVIEW_INVALID':
        case 'ADMISSION_EXPIRED':
          return 'STALE_STATE';
        case 'PREVIEW_NOT_FOUND':
        case 'ADMISSION_NOT_FOUND':
          return 'NOT_FOUND';
        default:
          return 'DEPENDENCY_UNAVAILABLE';
      }
    })();
    if (error.blockers.length === 0) {
      throw new ProblemException(code, error.message);
    }
    throw new ProblemException(code, error.message, {
      issues: error.blockers.map((blocker) => ({
        path: 'readiness',
        code: blocker.code,
        message: blocker.message,
      })),
    });
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'The execution admission service is unavailable',
  );
}

function requireService(
  service: OperationAdmissionService | null,
): OperationAdmissionService {
  if (service === null) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'The execution admission service is not configured',
    );
  }
  return service;
}

@Controller('api/v1/execution')
export class ExecutionController {
  constructor(
    @Inject(NEXUS_EXECUTION_ADMISSION)
    private readonly service: OperationAdmissionService | null,
  ) {}

  @Post('previews')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async preview(
    @Req() request: RequestLike,
    @Body() body: unknown,
  ): Promise<ExecutionPreview> {
    const admission = requireService(this.service);
    try {
      return await admission.preview(body, requiredActor(request));
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('admissions')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async admit(
    @Req() request: RequestLike,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<ExecutionAdmission> {
    const admission = requireService(this.service);
    let key: string;
    try {
      key = IdempotencyKeySchema.parse(idempotencyKey);
    } catch {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'A valid Idempotency-Key header is required',
      );
    }
    try {
      return await admission.admit(body, {
        actor: requiredActor(request),
        idempotencyKey: key,
      });
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('admissions/:admissionId')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('operator')
  async read(
    @Param('admissionId') admissionId: string,
    @Req() request: RequestLike,
  ): Promise<ExecutionAdmission> {
    // The guard/role check is the only side effect here; the request id is
    // consumed by the problem filter for correlation.
    requestId(request);
    if (!UuidSchema.safeParse(admissionId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'The admission id must be a UUID');
    }
    const admission = requireService(this.service);
    try {
      return await admission.get(admissionId);
    } catch (error) {
      problemFor(error);
    }
  }
}
