import type {
  KnowledgeCatalogService,
  KnowledgeIngestService,
} from '@nexus/application/knowledge/ingest';
import type { KnowledgeDocumentDetailService } from '@nexus/application/knowledge/detail';
import type { KnowledgeIndexStatusService } from '@nexus/application/knowledge/index-status';
import type { KnowledgeSearchService } from '@nexus/application/knowledge/lexical-retriever';
import type { KnowledgePublishService } from '@nexus/application/knowledge/publish';
import type { KnowledgeIndexBatchService } from '@nexus/application/knowledge/index-batches';
import type { KnowledgeQueryJobService } from '@nexus/application/knowledge/query-jobs';

export const NEXUS_KNOWLEDGE = 'NEXUS_KNOWLEDGE';

export interface KnowledgeApi {
  readonly ingest: KnowledgeIngestService;
  readonly catalog: KnowledgeCatalogService;
  readonly detail: KnowledgeDocumentDetailService;
  readonly indexStatus: KnowledgeIndexStatusService;
  readonly publish: KnowledgePublishService;
  readonly search: KnowledgeSearchService;
  readonly indexBatches: KnowledgeIndexBatchService;
  readonly queryJobs: KnowledgeQueryJobService;
}
