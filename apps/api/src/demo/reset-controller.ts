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
  SandboxResetLatestResponseSchema,
  SandboxResetRequestSchema,
  SandboxResetResponseSchema,
  type SandboxResetLatestResponse,
  type SandboxResetResponse,
} from '@nexus/contracts';
import {
  SandboxResetConflictError,
  SandboxResetIdempotencyMismatchError,
  SandboxResetNotFoundError,
  SandboxResetValidationError,
  type DemoResetService,
} from '@nexus/application/demo/reset';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_DEMO_RESET } from './tokens.js';

function requireService(service: DemoResetService | null): DemoResetService {
  if (!service) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'The sandbox reset service is unavailable');
  }
  return service;
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (error instanceof SandboxResetNotFoundError) {
    throw new ProblemException('NOT_FOUND', error.message);
  }
  if (error instanceof SandboxResetValidationError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  if (error instanceof SandboxResetConflictError) {
    throw new ProblemException('CONFLICT', error.message);
  }
  if (error instanceof SandboxResetIdempotencyMismatchError) {
    throw new ProblemException('IDEMPOTENCY_MISMATCH', error.message);
  }
  throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'The sandbox reset service is unavailable');
}

@Controller('api/v1')
export class DemoResetController {
  constructor(@Inject(NEXUS_DEMO_RESET) private readonly service: DemoResetService | null) {}

  @Post('demo/reset')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async requestReset(
    @Req() request: RequestLike,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ): Promise<SandboxResetResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    const parsed = SandboxResetRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException('VALIDATION_FAILED', 'A bounded reset reason is required');
    }
    try {
      const reset = await requireService(this.service).request({
        idempotencyKey: idempotencyKey ?? '',
        requestedBy: request.auth.userId,
        reason: parsed.data.reason,
      });
      return SandboxResetResponseSchema.parse({ reset });
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('demo/reset')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('admin')
  async latest(): Promise<SandboxResetLatestResponse> {
    try {
      const reset = await requireService(this.service).latest();
      return SandboxResetLatestResponseSchema.parse({ reset });
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('demo/reset/:resetId')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('admin')
  async read(@Param('resetId') resetId: string): Promise<SandboxResetResponse> {
    try {
      const reset = await requireService(this.service).get(resetId);
      return SandboxResetResponseSchema.parse({ reset });
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('demo/reset/:resetId/resume')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async resume(@Param('resetId') resetId: string): Promise<SandboxResetResponse> {
    try {
      const reset = await requireService(this.service).resume(resetId);
      return SandboxResetResponseSchema.parse({ reset });
    } catch (error) {
      problemFor(error);
    }
  }
}
