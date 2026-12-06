import { existsSync } from 'node:fs';
import path from 'node:path';
import { Module } from '@nestjs/common';
import { AssistantService } from '@nexus/application/assistant/service';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createAssistantStore } from '@nexus/db/repositories/assistant';
import { loadFeatures, RuntimeCapabilitiesService } from '@nexus/application/admin/runtime-capabilities';
import { createRuntimeCapabilitiesStore } from '@nexus/db/repositories/model-config-validations';
import { AuthModule } from '../auth/module.js';
import { AssistantController } from './controller.js';
import { NEXUS_ASSISTANT, type AssistantApi } from './tokens.js';

function apiConfigPath(name: string): string {
  let candidate = process.cwd();
  for (let depth = 0; depth < 4; depth += 1) {
    const file = path.join(candidate, 'config', name);
    if (existsSync(file)) {
      return file;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      break;
    }
    candidate = parent;
  }
  return path.resolve('config', name);
}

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
          const features = loadFeatures(apiConfigPath('features.json'));
          const capabilities = new RuntimeCapabilitiesService(
            createRuntimeCapabilitiesStore(db),
            features,
            { adapterInstalled: true },
          );
          return {
            service: new AssistantService(
              store,
              null,
              async () => (await capabilities.get()).mode,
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
