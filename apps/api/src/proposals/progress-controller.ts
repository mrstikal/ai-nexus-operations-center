import {
  Controller,
  Get,
  Header,
  Inject,
  Param,
  UseGuards,
} from '@nestjs/common';
import {
  ActionProposalProgressSchema,
  type ActionProposalProgress,
} from '@nexus/contracts';
import {
  ActionProgressNotFoundError,
  ActionProgressValidationError,
  type ActionProgressService,
} from '@nexus/application/actions/progress';
import { SandboxUnavailableError } from '@nexus/application/cases/context';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
} from '../auth/guards.js';
import { NEXUS_ACTION_PROGRESS } from './tokens.js';

function requireService(
  service: ActionProgressService | null,
): ActionProgressService {
  if (!service) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Proposal progress storage is not configured',
    );
  }
  return service;
}

function problemFor(error: unknown): never {
  if (error instanceof ProblemException) {
    throw error;
  }
  if (error instanceof ActionProgressValidationError) {
    throw new ProblemException('VALIDATION_FAILED', error.message);
  }
  if (error instanceof ActionProgressNotFoundError) {
    throw new ProblemException('NOT_FOUND', error.message);
  }
  if (error instanceof SandboxUnavailableError) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', error.message);
  }
  throw new ProblemException(
    'DEPENDENCY_UNAVAILABLE',
    'Proposal progress is unavailable',
  );
}

@Controller('api/v1')
export class ProposalProgressController {
  constructor(
    @Inject(NEXUS_ACTION_PROGRESS)
    private readonly service: ActionProgressService | null,
  ) {}

  @Get('proposals/:proposalId/progress')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('viewer')
  async read(
    @Param('proposalId') proposalId: string,
  ): Promise<ActionProposalProgress> {
    try {
      return ActionProposalProgressSchema.parse(
        await requireService(this.service).get(proposalId),
      );
    } catch (error) {
      problemFor(error);
    }
  }
}
