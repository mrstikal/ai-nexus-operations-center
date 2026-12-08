import { Module } from '@nestjs/common';
import { AssistantService } from '@nexus/application/assistant/service';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createAssistantStore } from '@nexus/db/repositories/assistant';
import { AuthModule } from '../auth/module.js';
import { AssistantController } from './controller.js';
import { NEXUS_ASSISTANT, type AssistantApi } from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [AssistantController],
  providers: [
    {
      provide: NEXUS_ASSISTANT,
      useFactory: (): AssistantApi | null => {
        try {
          const db = createNexusDb(createNexusPool());
          const store = createAssistantStore(db);
          return {
            service: new AssistantService(store, null),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class AssistantModule {}
