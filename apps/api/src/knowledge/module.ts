import { existsSync } from 'node:fs';
import path from 'node:path';
import { Module } from '@nestjs/common';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import {
  KnowledgeCatalogService,
  KnowledgeIngestService,
} from '@nexus/application/knowledge/ingest';
import { KnowledgeDocumentDetailService } from '@nexus/application/knowledge/detail';
import { KnowledgeIndexStatusService } from '@nexus/application/knowledge/index-status';
import { KnowledgeIndexBatchService } from '@nexus/application/knowledge/index-batches';
import { HybridKnowledgeRetriever } from '@nexus/application/knowledge/hybrid-retriever';
import { KnowledgeSearchService } from '@nexus/application/knowledge/lexical-retriever';
import { KnowledgeQueryJobService } from '@nexus/application/knowledge/query-jobs';
import { KnowledgePublishService } from '@nexus/application/knowledge/publish';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createKnowledgeStore } from '@nexus/db/repositories/knowledge';
import {
  createKnowledgeIndexBatchStore,
  createKnowledgeQueryJobStore,
} from '@nexus/db/repositories/knowledge-index-jobs';
import { createKnowledgeVectorStore } from '@nexus/db/repositories/knowledge-vectors';
import { AuthModule } from '../auth/module.js';
import { KnowledgeController } from './controller.js';
import { NEXUS_KNOWLEDGE, type KnowledgeApi } from './tokens.js';

/**
 * The API starts with cwd `apps/api` under the workspace start script, while
 * registered knowledge sources live at the repository root. Resolve the root
 * the same explicit way the policy source does (ancestor search plus an
 * environment override) instead of relying on the process cwd.
 */
export function knowledgeRoot(): string | undefined {
  const configured = process.env['NEXUS_KNOWLEDGE_ROOT'];
  if (typeof configured === 'string' && configured.trim() !== '') {
    return path.resolve(configured.trim());
  }
  let candidate = process.cwd();
  for (let depth = 0; depth < 4; depth += 1) {
    if (existsSync(path.join(candidate, 'fixtures', 'knowledge'))) {
      return candidate;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      break;
    }
    candidate = parent;
  }
  return undefined;
}

@Module({
  imports: [AuthModule],
  controllers: [KnowledgeController],
  providers: [
    {
      provide: NEXUS_KNOWLEDGE,
      useFactory: (): KnowledgeApi | null => {
        try {
          const db = createNexusDb(createNexusPool());
          const store = createKnowledgeStore(db);
          const vectorStore = createKnowledgeVectorStore(db);
          const policySource = createFilePolicySource();
          const root = knowledgeRoot();
          return {
            ingest: new KnowledgeIngestService(
              store,
              policySource,
              root === undefined ? {} : { root },
            ),
            catalog: new KnowledgeCatalogService(store),
            detail: new KnowledgeDocumentDetailService(store),
            indexStatus: new KnowledgeIndexStatusService(store, 'lexical'),
            publish: new KnowledgePublishService(store, policySource),
            search: new KnowledgeSearchService(
              store,
              new HybridKnowledgeRetriever(
                vectorStore,
                // The API never receives the provider key, so query
                // embedding stays lexical here. Worker-run scenarios and
                // admitted query jobs supply the budgeted pinned embedder and
                // use the same hybrid port.
                null,
                null,
                'api-lexical-fallback',
              ),
            ),
            indexBatches: new KnowledgeIndexBatchService(
              createKnowledgeIndexBatchStore(db),
            ),
            queryJobs: new KnowledgeQueryJobService(
              createKnowledgeQueryJobStore(db),
            ),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class KnowledgeModule {}
