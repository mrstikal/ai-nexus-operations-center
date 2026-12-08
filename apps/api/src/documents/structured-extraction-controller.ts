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
  UseGuards,
} from '@nestjs/common';
import {
  IdempotencyKeySchema,
  StructuredExtractionConflictError,
  StructuredExtractionNotFoundError,
  StructuredExtractionUnavailableError,
  StructuredExtractionValidationError,
  UuidSchema,
  type StructuredExtractionLatestResponse,
  type StructuredExtractionResponse,
} from '@nexus/contracts';
import type { StructuredExtractionCommandService } from '@nexus/application/documents/structured-extraction';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
} from '../auth/guards.js';
import { NEXUS_STRUCTURED_EXTRACTION } from './tokens.js';

function requireService(
  service: StructuredExtractionCommandService | null,
): StructuredExtractionCommandService {
  if (service === null) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Structured extraction is not configured',
    );
  }
  return service;
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (error instanceof StructuredExtractionValidationError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  if (error instanceof StructuredExtractionConflictError) {
    throw new ProblemException(
      error.code === 'IDEMPOTENCY_MISMATCH'
        ? 'IDEMPOTENCY_MISMATCH'
        : 'CONFLICT',
      error.message,
    );
  }
  if (error instanceof StructuredExtractionNotFoundError) {
    throw new ProblemException('NOT_FOUND', error.message);
  }
  if (error instanceof StructuredExtractionUnavailableError) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', error.message);
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'Structured extraction is unavailable',
  );
}

@Controller('api/v1/documents')
export class StructuredExtractionController {
  constructor(
    @Inject(NEXUS_STRUCTURED_EXTRACTION)
    private readonly service: StructuredExtractionCommandService | null,
  ) {}

  @Post(':documentId/structured-extractions')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('operator')
  async create(
    @Param('documentId') documentId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ): Promise<StructuredExtractionResponse> {
    if (!UuidSchema.safeParse(documentId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'The document id must be a UUID');
    }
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
      return await requireService(this.service).create({
        documentId,
        body,
        idempotencyKey: key,
      });
    } catch (error) {
      problemFor(error);
    }
  }

  @Get(':documentId/structured-extractions/latest')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async latest(
    @Param('documentId') documentId: string,
  ): Promise<StructuredExtractionLatestResponse> {
    if (!UuidSchema.safeParse(documentId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'The document id must be a UUID');
    }
    try {
      return await requireService(this.service).latest(documentId);
    } catch (error) {
      problemFor(error);
    }
  }
}
