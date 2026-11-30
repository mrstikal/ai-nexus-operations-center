import { Module } from '@nestjs/common';
import { AssistantModeSchema } from '@nexus/contracts';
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
          const store = createAssistantStore(
            createNexusDb(createNexusPool()),
          );
          const mode = AssistantModeSchema.safeParse(
            process.env['NEXUS_ASSISTANT_MODE'],
          );
          return {
            service: new AssistantService(
              store,
              null,
              mode.success ? mode.data : 'replay',
            ),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class AssistantModule {}
