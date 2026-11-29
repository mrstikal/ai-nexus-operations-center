import { existsSync } from 'node:fs';
import path from 'node:path';
import { Module } from '@nestjs/common';
import { ModelConfigAdminService } from '@nexus/application/admin/model-config';
import {
  loadFeatures,
  RuntimeCapabilitiesService,
} from '@nexus/application/admin/runtime-capabilities';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import {
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
} from '@nexus/db/repositories/model-config-validations';
import { AuthModule } from '../auth/module.js';
import { ModelsController, type ModelAdminBundle } from './models-controller.js';
import { NEXUS_MODEL_ADMIN } from './tokens.js';

function resolveConfigPath(filename: string): string {
  const configured = process.env['NEXUS_CONFIG_ROOT'];
  if (typeof configured === 'string' && configured.trim() !== '') {
    return path.resolve(configured, filename);
  }
  let directory = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = path.join(directory, 'config', filename);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  return path.resolve('config', filename);
}

@Module({
  imports: [AuthModule],
  controllers: [ModelsController],
  providers: [
    {
      provide: NEXUS_MODEL_ADMIN,
      useFactory: (): ModelAdminBundle | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          const features = loadFeatures(resolveConfigPath('features.json'));
          return {
            capabilities: new RuntimeCapabilitiesService(
              createRuntimeCapabilitiesStore(db),
              features,
              {
                adapterInstalled: true,
              },
            ),
            admin: new ModelConfigAdminService(createModelConfigValidationStore(db)),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class AdminModule {}
