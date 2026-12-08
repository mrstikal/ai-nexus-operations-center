import { existsSync } from 'node:fs';
import path from 'node:path';
import { Module } from '@nestjs/common';
import { ModelConfigAdminService } from '@nexus/application/admin/model-config';
import {
  loadFeatures,
  RuntimeCapabilitiesService,
} from '@nexus/application/admin/runtime-capabilities';
import { RuntimeLimitService } from '@nexus/application/admin/limits';
import { DiskUsageService, retentionPolicyFromEnv } from '@nexus/application/lifecycle/disk-usage';
import { RetentionHoldService } from '@nexus/application/lifecycle/holds';
import { RetentionService } from '@nexus/application/lifecycle/retention';
import { blobAdmissionBytesFromEnv } from '@nexus/application/documents/admission';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createAdminFailureStore } from '@nexus/db/repositories/admin-failures';
import { createAdminUsageStore } from '@nexus/db/repositories/admin-usage';
import {
  createRetentionHoldStore,
  createRetentionRunStore,
  createStorageStatusStore,
} from '@nexus/db/repositories/retention';
import { processMetrics } from '@nexus/observability/metrics';
import {
  createAdminModelCandidateStore,
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
} from '@nexus/db/repositories/model-config-validations';
import { createModelCatalogStore } from '@nexus/db/repositories/model-catalog';
import { createRuntimeLimitStore } from '@nexus/db/repositories/runtime-limits';
import { readFileSync } from 'node:fs';
import { AuthModule } from '../auth/module.js';
import { FailuresController } from './failures-controller.js';
import { ModelsController, type ModelAdminBundle } from './models-controller.js';
import { LimitsController } from './limits-controller.js';
import { StorageController, type StorageServiceBundle } from './storage-controller.js';
import { NEXUS_MODEL_ADMIN, NEXUS_STORAGE } from './tokens.js';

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

function loadPricingSnapshot(): unknown {
  try {
    return JSON.parse(readFileSync(resolveConfigPath('pricing.snapshot.json'), 'utf8'));
  } catch {
    return null;
  }
}

@Module({
  imports: [AuthModule],
  controllers: [ModelsController, LimitsController, FailuresController, StorageController],
  providers: [
    {
      provide: NEXUS_MODEL_ADMIN,
      useFactory: (): ModelAdminBundle | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          const features = loadFeatures(resolveConfigPath('features.json'));
          const validations = createModelConfigValidationStore(db);
          const candidates = createAdminModelCandidateStore(db);
          return {
            capabilities: new RuntimeCapabilitiesService(
              createRuntimeCapabilitiesStore(db),
              features,
              {
                adapterInstalled: true,
              },
            ),
            admin: new ModelConfigAdminService({
              saveCandidate: candidates.saveCandidate,
              latestForSandbox: validations.latestForSandbox,
              activeForSandbox: validations.activeForSandbox,
              recentForSandbox: validations.recentForSandbox,
              recentAttempts: validations.recentAttempts,
              signalForSandbox: validations.signalForSandbox,
              executeLifecycleCommand: validations.executeLifecycleCommand,
            }),
            limits: new RuntimeLimitService(createRuntimeLimitStore(db)),
            usage: createAdminUsageStore(db),
            failures: createAdminFailureStore(db),
            metrics: processMetrics,
            pricingSnapshot: loadPricingSnapshot(),
            catalog: createModelCatalogStore(db),
          };
        } catch {
          return null;
        }
      },
    },
    {
      provide: NEXUS_STORAGE,
      useFactory: (): StorageServiceBundle | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          return {
            disk: new DiskUsageService(
              createStorageStatusStore(db),
              retentionPolicyFromEnv(),
              blobAdmissionBytesFromEnv(),
            ),
            retention: new RetentionService(createRetentionRunStore(db)),
            holds: new RetentionHoldService(createRetentionHoldStore(db)),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class AdminModule {}
