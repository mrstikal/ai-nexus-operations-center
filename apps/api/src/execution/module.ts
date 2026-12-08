import { existsSync } from 'node:fs';
import path from 'node:path';
import { Module } from '@nestjs/common';
import {
  OperationAdmissionService,
} from '@nexus/application/admission/service';
import {
  loadFeatures,
  RuntimeCapabilitiesService,
} from '@nexus/application/admin/runtime-capabilities';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createOperationAdmissionStore } from '@nexus/db/repositories/operation-admissions';
import { createRuntimeCapabilitiesStore } from '@nexus/db/repositories/model-config-validations';
import { AuthModule } from '../auth/module.js';
import { ExecutionController } from './controller.js';
import { NEXUS_EXECUTION_ADMISSION } from './tokens.js';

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
  controllers: [ExecutionController],
  providers: [
    {
      provide: NEXUS_EXECUTION_ADMISSION,
      useFactory: (): OperationAdmissionService | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          const features = loadFeatures(resolveConfigPath('features.json'));
          const capabilities = new RuntimeCapabilitiesService(
            createRuntimeCapabilitiesStore(db),
            features,
            { adapterInstalled: true },
          );
          return new OperationAdmissionService(
            createOperationAdmissionStore(db, {
              replayConfigPath: resolveConfigPath('models.default.json'),
              pricingPath: resolveConfigPath('pricing.snapshot.json'),
            }),
            () => capabilities.get(),
          );
        } catch {
          return null;
        }
      },
    },
  ],
})
export class ExecutionModule {}
