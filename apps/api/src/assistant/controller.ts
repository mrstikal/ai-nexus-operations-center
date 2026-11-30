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
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  UuidSchema,
  type AssistantConversationDetail,
  type AssistantRun,
  type AssistantRunEvent,
} from '@nexus/contracts';
import {
  AssistantConflictError,
  AssistantNotFoundError,
  AssistantValidationError,
} from '@nexus/application/assistant/errors';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_ASSISTANT, type AssistantApi } from './tokens.js';

const MAX_BUFFER_BYTES = 1_048_576;

function headerValue(
  request: RequestLike,
  name: string,
): string | undefined {
  const value = request.headers[name] ?? request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function correlationId(request: RequestLike): string {
  const value = headerValue(request, 'x-correlation-id');
  return value !== undefined && value.length > 0 && value.length <= 128
    ? value
    : randomUUID();
}

function requestId(request: RequestLike): string {
  const value = headerValue(request, 'x-request-id');
  return value !== undefined && value.length > 0 && value.length <= 128
    ? value
    : randomUUID();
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
  if (error instanceof AssistantNotFoundError) {
    throw new ProblemException('NOT_FOUND', error.message);
  }
  if (error instanceof AssistantConflictError) {
    throw new ProblemException('CONFLICT', error.message);
  }
  if (error instanceof AssistantValidationError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'Assistant storage is unavailable',
  );
}

function requireService(api: AssistantApi | null): AssistantApi {
  if (api === null) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Assistant storage is not configured',
    );
  }
  return api;
}

function writeContext(request: RequestLike) {
  if (!request.auth) {
    throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
  }
  const idempotency = headerValue(request, 'idempotency-key');
  if (idempotency === undefined || !UuidSchema.safeParse(idempotency).success) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'A UUID Idempotency-Key header is required',
    );
  }
  return {
    actor: { id: request.auth.userId, roles: request.auth.roles },
    requestId: requestId(request),
    correlationId: correlationId(request),
    idempotencyKey: idempotency,
  };
}

function lastEventId(
  header: string | undefined,
  query: string | undefined,
): number {
  const raw = header ?? query;
  if (raw === undefined || raw === '') {
    return 0;
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw new ProblemException('VALIDATION_FAILED', 'Last-Event-ID is invalid');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProblemException('VALIDATION_FAILED', 'Last-Event-ID is invalid');
  }
  return value;
}

function waitForDrain(
  response: Response,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      response.off('drain', onDrain);
      response.off('close', onClose);
    };
    const onDrain = (): void => {
      cleanup();
      resolve(true);
    };
    const onClose = (): void => {
      cleanup();
      resolve(false);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);
    response.once('drain', onDrain);
    response.once('close', onClose);
  });
}

@Controller('api/v1')
export class AssistantController {
  constructor(
    @Inject(NEXUS_ASSISTANT) private readonly api: AssistantApi | null,
  ) {}

  @Post('assistant/runs')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async createRun(
    @Req() request: RequestLike,
    @Body() body: unknown,
  ): Promise<AssistantRun> {
    try {
      return await requireService(this.api).service.createRun(
        body,
        writeContext(request),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('assistant/runs/:runId')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('operator')
  async getRun(@Param('runId') runId: string): Promise<AssistantRun> {
    try {
      return await requireService(this.api).service.getRun(
        requireId(runId, 'runId'),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('assistant/conversations/:conversationId')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('operator')
  async getConversation(
    @Param('conversationId') conversationId: string,
  ): Promise<AssistantConversationDetail> {
    try {
      return await requireService(this.api).service.getConversation(
        requireId(conversationId, 'conversationId'),
      );
    } catch (error) {
      problemFor(error);
    }
  }

  @Get('assistant/runs/:runId/events')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('operator')
  async events(
    @Req() request: Request,
    @Res() response: Response,
    @Param('runId') runId: string,
    @Headers('last-event-id') lastEventHeader: string | undefined,
    @Query('after') after: string | undefined,
  ): Promise<void> {
    const api = requireService(this.api);
    const id = requireId(runId, 'runId');
    await api.service.getRun(id);
    let lastId = lastEventId(lastEventHeader, after);
    let closed = false;
    let pumpInFlight = false;
    let poll: NodeJS.Timeout | null = null;
    let heartbeat: NodeJS.Timeout | null = null;

    const close = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      if (poll !== null) {
        clearInterval(poll);
      }
      if (heartbeat !== null) {
        clearInterval(heartbeat);
      }
      if (!response.writableEnded) {
        response.end();
      }
    };

    request.on('close', close);
    response.on('close', close);

    const send = async (event: AssistantRunEvent): Promise<boolean> => {
      if (closed) {
        return false;
      }
      if (response.writableLength > MAX_BUFFER_BYTES) {
        close();
        return false;
      }
      const chunk = `id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
      if (response.write(chunk)) {
        return true;
      }
      if (await waitForDrain(response, 5_000)) {
        return true;
      }
      close();
      return false;
    };

    const pump = async (): Promise<boolean> => {
      if (pumpInFlight || closed) {
        return !closed;
      }
      pumpInFlight = true;
      try {
        const events = await api.service.listEvents({
          runId: id,
          after: lastId,
          limit: 200,
        });
        for (const event of events) {
          if (!(await send(event))) {
            return false;
          }
          lastId = event.id;
        }
        const run = await api.service.getRun(id);
        if (
          run.status === 'completed' ||
          run.status === 'failed' ||
          run.status === 'cancelled'
        ) {
          if (events.length === 0) {
            close();
            return false;
          }
        }
        return true;
      } finally {
        pumpInFlight = false;
      }
    };

    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();
    response.write(': connected\n\n');
    let running: boolean;
    try {
      running = await pump();
    } catch {
      close();
      return;
    }
    if (!running || closed) {
      return;
    }
    poll = setInterval(() => {
      if (!closed) {
        void pump().catch(() => close());
      }
    }, 500);
    heartbeat = setInterval(() => {
      if (!closed && response.writableLength <= MAX_BUFFER_BYTES) {
        response.write(': heartbeat\n\n');
      }
    }, 15_000);
  }

  @Post('assistant/runs/:runId/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async cancel(@Param('runId') runId: string): Promise<AssistantRun> {
    try {
      return await requireService(this.api).service.cancel(
        requireId(runId, 'runId'),
      );
    } catch (error) {
      problemFor(error);
    }
  }
}
