import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  DashboardBriefingRequestSchema,
  UuidSchema,
  type DashboardBriefing,
  type DashboardSnapshot,
} from '@nexus/contracts';
import { DashboardBriefingError } from '@nexus/application/dashboard/briefing';
import { DashboardError } from '@nexus/application/dashboard/queries';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_DASHBOARD, type DashboardApi } from './tokens.js';

function headerValue(
  request: RequestLike,
  name: string,
): string | undefined {
  const value = request.headers[name] ?? request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function requireService(api: DashboardApi | null): DashboardApi {
  if (api === null) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Dashboard storage is not configured',
    );
  }
  return api;
}

function requireUuid(value: string, label: string): string {
  if (!UuidSchema.safeParse(value).success) {
    throw new ProblemException('VALIDATION_FAILED', `${label} must be a UUID`);
  }
  return value;
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (
    error instanceof DashboardError ||
    error instanceof DashboardBriefingError
  ) {
    throw new ProblemException(
      error.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'CONFLICT',
      error.message,
    );
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'Dashboard storage is unavailable',
  );
}

@Controller('api/v1')
export class DashboardController {
  constructor(
    @Inject(NEXUS_DASHBOARD) private readonly api: DashboardApi | null,
  ) {}

  @Get('dashboard')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async dashboard(): Promise<DashboardSnapshot> {
    try {
      return await requireService(this.api).queries.getSnapshot();
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('briefings')
  @HttpCode(202)
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async createBriefing(
    @Req() request: RequestLike,
    @Body() body: unknown,
  ): Promise<DashboardBriefing> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    const parsed = DashboardBriefingRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'A briefing request requires the admitted briefing operation',
      );
    }
    const idempotency = headerValue(request, 'idempotency-key');
    if (idempotency === undefined || !UuidSchema.safeParse(idempotency).success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'A UUID Idempotency-Key header is required',
      );
    }
    try {
      const snapshot = await requireService(this.api).queries.getSnapshot();
      return await requireService(this.api).briefings.create(
        snapshot,
        request.auth.userId,
        idempotency,
        parsed.data.admissionId,
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('briefings/:briefingId')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('operator')
  async getBriefing(
    @Param('briefingId') briefingId: string,
  ): Promise<DashboardBriefing> {
    try {
      return await requireService(this.api).briefings.get(
        requireUuid(briefingId, 'briefingId'),
      );
    } catch (error) {
      problemFor(error);
    }
  }
}
