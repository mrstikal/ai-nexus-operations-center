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
  RetentionHoldCreateSchema,
  RetentionHoldListResponseSchema,
  RetentionHoldResponseSchema,
  RetentionRunRequestSchema,
  RetentionRunResponseSchema,
  StorageStatusResponseSchema,
  type RetentionHoldListResponse,
  type RetentionHoldResponse,
  type RetentionRunResponse,
  type StorageStatusResponse,
} from '@nexus/contracts';
import {
  RetentionHoldNotFoundError,
  RetentionRunNotFoundError,
  RetentionValidationError,
} from '@nexus/contracts';
import type { RetentionHoldService } from '@nexus/application/lifecycle/holds';
import type { RetentionService } from '@nexus/application/lifecycle/retention';
import type { DiskUsageService } from '@nexus/application/lifecycle/disk-usage';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_STORAGE } from './tokens.js';

export interface StorageServiceBundle {
  readonly disk: DiskUsageService;
  readonly retention: RetentionService;
  readonly holds: RetentionHoldService;
}

function requireService(service: StorageServiceBundle | null): StorageServiceBundle {
  if (!service) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Storage administration is unavailable');
  }
  return service;
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (error instanceof RetentionHoldNotFoundError || error instanceof RetentionRunNotFoundError) {
    throw new ProblemException('NOT_FOUND', error.message);
  }
  if (error instanceof RetentionValidationError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Storage administration is unavailable');
}

@Controller('api/v1/admin/storage')
@UseGuards(SessionAuthGuard, RolesGuard)
@Roles('admin')
export class StorageController {
  constructor(@Inject(NEXUS_STORAGE) private readonly service: StorageServiceBundle | null) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async status(): Promise<StorageStatusResponse> {
    try {
      const status = await requireService(this.service).disk.status();
      return StorageStatusResponseSchema.parse({ status });
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('holds')
  @Header('Cache-Control', 'no-store')
  async holds(): Promise<RetentionHoldListResponse> {
    try {
      const holds = await requireService(this.service).holds.list();
      return RetentionHoldListResponseSchema.parse({ holds });
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('holds')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionCsrfGuard)
  async createHold(
    @Req() request: RequestLike,
    @Body() body: unknown,
  ): Promise<RetentionHoldResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    const parsed = RetentionHoldCreateSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException('VALIDATION_FAILED', 'A valid retention hold is required');
    }
    try {
      const hold = await requireService(this.service).holds.create({
        ...parsed.data,
        createdBy: request.auth.userId,
      });
      return RetentionHoldResponseSchema.parse({ hold });
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('holds/:holdId/release')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionCsrfGuard)
  async releaseHold(@Param('holdId') holdId: string): Promise<RetentionHoldResponse> {
    try {
      const hold = await requireService(this.service).holds.release(holdId);
      return RetentionHoldResponseSchema.parse({ hold });
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('retention-runs')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionCsrfGuard)
  async requestRun(
    @Req() request: RequestLike,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ): Promise<RetentionRunResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    const parsed = RetentionRunRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException('VALIDATION_FAILED', 'A valid retention run is required');
    }
    try {
      const run = await requireService(this.service).retention.request({
        idempotencyKey: idempotencyKey ?? '',
        mode: parsed.data.mode,
        batchSize: parsed.data.batchSize,
        actorId: request.auth.userId,
      });
      return RetentionRunResponseSchema.parse({ run });
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('retention-runs/:runId')
  @Header('Cache-Control', 'no-store')
  async readRun(@Param('runId') runId: string): Promise<RetentionRunResponse> {
    try {
      const run = await requireService(this.service).retention.get(runId);
      return RetentionRunResponseSchema.parse({ run });
    } catch (error) {
      problemFor(error);
    }
  }
}
