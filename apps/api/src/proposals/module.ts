import { Module } from '@nestjs/common';
import { ProposalService } from '@nexus/application/actions/proposals';
import { ActionProgressService } from '@nexus/application/actions/progress';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createActionProgressStore } from '@nexus/db/repositories/action-progress';
import { createActionProposalStore } from '@nexus/db/repositories/actions';
import { createExecutionStore } from '@nexus/db/repositories/executions';
import { AuthModule } from '../auth/module.js';
import { ProposalsController } from './controller.js';
import { ProposalProgressController } from './progress-controller.js';
import { NEXUS_ACTION_PROGRESS, NEXUS_PROPOSALS } from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [ProposalsController, ProposalProgressController],
  providers: [
    {
      provide: NEXUS_PROPOSALS,
      useFactory: (): ProposalService | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          const store = createActionProposalStore(db);
          const executions = createExecutionStore(db);
          return new ProposalService(store, createFilePolicySource(), {
            successfulAdditionalProcurementMinor: (input) =>
              executions.priorSuccessfulAdditionalProcurementMinor(input),
          });
        } catch {
          return null;
        }
      },
    },
    {
      provide: NEXUS_ACTION_PROGRESS,
      useFactory: (): ActionProgressService | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          return new ActionProgressService(createActionProgressStore(db));
        } catch {
          return null;
        }
      },
    },
  ],
})
export class ProposalsModule {}
