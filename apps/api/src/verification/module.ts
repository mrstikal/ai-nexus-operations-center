import { Module } from '@nestjs/common';
import { VerificationControlService } from '@nexus/application/verification/disagreement';
import { ResumeService } from '@nexus/application/workflows/resume';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createSupplyWorkflowStore } from '@nexus/db/repositories/supply-workflow';
import { createWorkflowControlStore } from '@nexus/db/repositories/workflow-control';
import { AuthModule } from '../auth/module.js';
import { VerificationController } from './controller.js';
import { NEXUS_VERIFICATION, type VerificationApi } from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [VerificationController],
  providers: [
    {
      provide: NEXUS_VERIFICATION,
      useFactory: (): VerificationApi | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          return new VerificationControlService(
            createSupplyWorkflowStore(db),
            new ResumeService(createWorkflowControlStore(db)),
          );
        } catch {
          return null;
        }
      },
    },
  ],
})
export class VerificationModule {}
