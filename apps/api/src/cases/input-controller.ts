import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ActorSchema,
  SupplyHumanInputRequestSchema,
  TOOL_CORRELATION_PATTERN,
  UuidSchema,
  type SupplyHumanInputResponse,
} from '@nexus/contracts';
import type { ResumeService } from '@nexus/application/workflows/resume';
import { RunControlError } from '@nexus/application/workflows/waits';
import type { SupplyWorkflowStore } from '@nexus/application/scenarios/supply/steps';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_SUPPLY_INPUT } from './tokens.js';

export interface SupplyInputServices {
  readonly store: Pick<SupplyWorkflowStore, 'findWaitingRun' | 'saveArtifact'>;
  readonly activeSandboxId: () => Promise<string | null>;
  readonly resume: ResumeService;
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

@Controller('api/v1')
export class SupplyInputController {
  constructor(
    @Inject(NEXUS_SUPPLY_INPUT)
    private readonly services: SupplyInputServices | null,
  ) {}

  @Post('cases/:caseId/input')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async input(
    @Req() request: RequestLike,
    @Param('caseId') caseId: string,
    @Body() body: unknown,
  ): Promise<SupplyHumanInputResponse> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    if (this.services === null) {
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        'Case input is not configured',
      );
    }
    if (!UuidSchema.safeParse(caseId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'caseId must be a UUID');
    }
    const parsed = SupplyHumanInputRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'Case input does not match its contract',
        { issues: parsed.error.issues },
      );
    }
    const sandboxId = await this.services.activeSandboxId();
    if (sandboxId === null) {
      throw new ProblemException('NOT_FOUND', 'No active sandbox exists');
    }
    const waiting = await this.services.store.findWaitingRun(sandboxId, caseId);
    if (!waiting) {
      throw new ProblemException(
        'CONFLICT',
        'The case has no run waiting for human input',
      );
    }
    const actor = ActorSchema.parse({
      kind: 'human',
      id: request.auth.userId,
      roles: request.auth.roles,
    });
    const fields: Record<string, string> = {};
    for (const field of parsed.data.fields) {
      fields[field.field] = field.value;
    }
    await this.services.store.saveArtifact({
      sandboxId,
      caseId,
      runId: waiting.runId,
      kind: 'human_input',
      capturedFacts: {
        artifact: 'supply_human_input',
        fields,
        reason: parsed.data.reason,
      },
      sourceRef: null,
      requestId: requestId(request),
      correlationId: correlationId(request),
      actor,
    });
    try {
      await this.services.resume.resume({
        sandboxId,
        runId: waiting.runId,
        request: { cause: 'human_input' },
        actor,
        requestId: requestId(request),
        correlationId: correlationId(request),
      });
    } catch (error) {
      if (error instanceof RunControlError) {
        throw new ProblemException(
          error.code === 'RUN_NOT_FOUND' ? 'NOT_FOUND' : 'CONFLICT',
          error.message,
        );
      }
      throw error;
    }
    return {
      caseId,
      runId: waiting.runId,
      fields: parsed.data.fields.map((field) => field.field),
      status: 'queued',
      deduplicated: false,
    };
  }
}
