import { Module } from '@nestjs/common';
import { CaseService } from '@nexus/application/cases/service';
import { ResumeService } from '@nexus/application/workflows/resume';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createCaseStore } from '@nexus/db/repositories/cases';
import { createSupplyWorkflowStore } from '@nexus/db/repositories/supply-workflow';
import { createWorkflowControlStore } from '@nexus/db/repositories/workflow-control';
import { AuthModule } from '../auth/module.js';
import { CasesController } from './controller.js';
import {
  SupplyInputController,
  type SupplyInputServices,
} from './input-controller.js';
import { NEXUS_CASES, NEXUS_SUPPLY_INPUT } from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [CasesController, SupplyInputController],
  providers: [
    {
      provide: NEXUS_CASES,
      useFactory: (): CaseService | null => {
        try {
          return new CaseService(createCaseStore(createNexusDb(createNexusPool())));
        } catch {
          return null;
        }
      },
    },
    {
      provide: NEXUS_SUPPLY_INPUT,
      useFactory: (): SupplyInputServices | null => {
        try {
          const db = createNexusDb(createNexusPool());
          const control = createWorkflowControlStore(db);
          return {
            store: createSupplyWorkflowStore(db),
            activeSandboxId: () => control.getActiveSandboxId(),
            resume: new ResumeService(control),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class CasesModule {}
