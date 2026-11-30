import { existsSync } from 'node:fs';
import path from 'node:path';
import { Module } from '@nestjs/common';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createEvaluationStore } from '@nexus/db/repositories/evaluations';
import { AuthModule } from '../auth/module.js';
import { EvaluationsController, type EvaluationsBundle } from './controller.js';
import { NEXUS_EVALUATIONS } from './tokens.js';

/**
 * The API may start from apps/api while the versioned datasets live at the
 * repository root. Resolve the root by ancestor search (or an explicit
 * NEXUS_EVALUATION_ROOT override), the same pattern as config/knowledge.
 */
function evaluationRoot(): string {
  const configured = process.env['NEXUS_EVALUATION_ROOT'];
  if (typeof configured === 'string' && configured.trim() !== '') {
    return path.resolve(configured.trim());
  }
  let candidate = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    if (existsSync(path.join(candidate, 'fixtures', 'evaluations'))) {
      return candidate;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      break;
    }
    candidate = parent;
  }
  return process.cwd();
}

@Module({
  imports: [AuthModule],
  controllers: [EvaluationsController],
  providers: [
    {
      provide: NEXUS_EVALUATIONS,
      useFactory: (): EvaluationsBundle | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          return {
            store: createEvaluationStore(db),
            rootDir: evaluationRoot(),
            softwareRevision:
              process.env['NEXUS_SOFTWARE_REVISION'] ?? 'api-runtime',
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class EvaluationsModule {}
