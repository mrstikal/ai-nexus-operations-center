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
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ActorSchema,
  MemoryFeedbackListResponseSchema,
  MemoryEntrySchema,
  MemoryEntryListResponseSchema,
  UuidSchema,
  TOOL_CORRELATION_PATTERN,
  type MemoryCandidateResponse,
  type MemoryEntry,
  type MemoryEntryListResponse,
  type MemoryFeedbackListResponse,
  type MemoryFeedbackResponse,
  type MemorySearchResponse,
} from '@nexus/contracts';
import {
  MemoryConflictError,
  MemoryForbiddenError,
  MemoryNotFoundError,
  MemoryValidationError,
} from '@nexus/application/memory/errors';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_MEMORY, type MemoryApi } from './tokens.js';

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

function precondition(ifMatch: string | undefined): number {
  const value = ifMatch?.replaceAll('"', '');
  if (value === undefined || !/^[1-9]\d{0,9}$/.test(value)) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'A positive If-Match memory version precondition is required',
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > 2_147_483_647) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'The If-Match memory version precondition is out of range',
    );
  }
  return parsed;
}

function idempotencyKey(request: RequestLike): string {
  const value = headerValue(request, 'idempotency-key');
  if (value === undefined || !UuidSchema.safeParse(value).success) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'A UUID Idempotency-Key header is required',
    );
  }
  return value;
}

function requireId(value: string, label: string): string {
  if (!UuidSchema.safeParse(value).success) {
    throw new ProblemException('VALIDATION_FAILED', `${label} must be a UUID`);
  }
  return value;
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (error instanceof MemoryNotFoundError) {
    throw new ProblemException('NOT_FOUND', error.message);
  }
  if (error instanceof MemoryForbiddenError) {
    throw new ProblemException('FORBIDDEN', error.message);
  }
  if (error instanceof MemoryConflictError) {
    throw new ProblemException(
      error.conflict === 'STALE_VERSION' ? 'STALE_STATE' : 'CONFLICT',
      error.message,
    );
  }
  if (error instanceof MemoryValidationError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'Operational memory storage is unavailable',
  );
}

function requireService(api: MemoryApi | null): MemoryApi {
  if (api === null) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Operational memory storage is not configured',
    );
  }
  return api;
}

function writeContext(request: RequestLike) {
  if (!request.auth) {
    throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
  }
  const actor = ActorSchema.parse({
    kind: 'human',
    id: request.auth.userId,
    roles: request.auth.roles,
  });
  return {
    actor,
    requestId: requestId(request),
    correlationId: correlationId(request),
  };
}

@Controller('api/v1')
export class MemoryController {
  constructor(
    @Inject(NEXUS_MEMORY) private readonly api: MemoryApi | null,
  ) {}

  @Get('memory/:entryId')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async getEntry(@Param('entryId') entryId: string): Promise<MemoryEntry> {
    try {
      return MemoryEntrySchema.parse(
        await requireService(this.api).retrieval.getEntry(
          requireId(entryId, 'entryId'),
        ),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('memory/:entryId/feedback')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async listFeedback(
    @Param('entryId') entryId: string,
  ): Promise<MemoryFeedbackListResponse> {
    try {
      return MemoryFeedbackListResponseSchema.parse({
        items: await requireService(this.api).lifecycle.listFeedback(
          await activeSandbox(requireService(this.api)),
          requireId(entryId, 'entryId'),
        ),
      });
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('cases/:caseId/memory')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async listCaseMemory(
    @Param('caseId') caseId: string,
  ): Promise<MemoryEntryListResponse> {
    try {
      return MemoryEntryListResponseSchema.parse({
        items: await requireService(this.api).retrieval.listCaseEntries(
          requireId(caseId, 'caseId'),
        ),
      });
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('cases/:caseId/memory-candidate')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator', 'admin')
  async createCandidate(
    @Req() request: RequestLike,
    @Param('caseId') caseId: string,
  ): Promise<MemoryCandidateResponse> {
    const key = idempotencyKey(request);
    try {
      return await requireService(this.api).candidates.createForCase(
        { caseId: requireId(caseId, 'caseId'), idempotencyKey: key },
        writeContext(request),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Patch('memory/:entryId')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator', 'admin')
  async revise(
    @Req() request: RequestLike,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
  ): Promise<MemoryEntry> {
    const expectedVersion = precondition(ifMatch);
    try {
      const api = requireService(this.api);
      return await api.review.revise(
        {
          sandboxId: await activeSandbox(api),
          entryId: requireId(entryId, 'entryId'),
          expectedVersion,
          body,
        },
        writeContext(request),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('memory/:entryId/approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator', 'admin')
  async approve(
    @Req() request: RequestLike,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
  ): Promise<MemoryEntry> {
    const expectedVersion = precondition(ifMatch);
    try {
      const api = requireService(this.api);
      return await api.review.approve(
        {
          sandboxId: await activeSandbox(api),
          entryId: requireId(entryId, 'entryId'),
          expectedVersion,
          body,
        },
        writeContext(request),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('memory/:entryId/revoke')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator', 'admin')
  async revoke(
    @Req() request: RequestLike,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
  ): Promise<MemoryEntry> {
    const expectedVersion = precondition(ifMatch);
    try {
      const api = requireService(this.api);
      return await api.lifecycle.revoke(
        {
          sandboxId: await activeSandbox(api),
          entryId: requireId(entryId, 'entryId'),
          expectedVersion,
          body,
        },
        writeContext(request),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('memory/:entryId/reopen')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator', 'admin')
  async reopen(
    @Req() request: RequestLike,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
  ): Promise<MemoryEntry> {
    const expectedVersion = precondition(ifMatch);
    try {
      const api = requireService(this.api);
      return await api.lifecycle.reopen(
        {
          sandboxId: await activeSandbox(api),
          entryId: requireId(entryId, 'entryId'),
          expectedVersion,
          body,
        },
        writeContext(request),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('memory/:entryId/feedback')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator', 'admin')
  async feedback(
    @Req() request: RequestLike,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
  ): Promise<MemoryFeedbackResponse> {
    try {
      const api = requireService(this.api);
      return await api.lifecycle.feedback(
        {
          sandboxId: await activeSandbox(api),
          entryId: requireId(entryId, 'entryId'),
          body,
        },
        writeContext(request),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Post('memory/search')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('operator', 'admin')
  async search(@Body() body: unknown): Promise<MemorySearchResponse> {
    try {
      return await requireService(this.api).retrieval.search(body);
    } catch (error) {
      problemFor(error);
    }
  }
}

async function activeSandbox(api: MemoryApi): Promise<string> {
  const sandboxId = await api.candidates.getActiveSandbox();
  if (sandboxId === null) {
    throw new ProblemException('NOT_FOUND', 'No active sandbox exists');
  }
  return sandboxId;
}
