import type { MemoryCandidateService } from '@nexus/application/memory/candidate';
import type { MemoryLifecycleService } from '@nexus/application/memory/lifecycle';
import type { MemoryRetrievalService } from '@nexus/application/memory/retrieve';
import type { MemoryReviewService } from '@nexus/application/memory/review';

export const NEXUS_MEMORY = 'NEXUS_MEMORY';

export interface MemoryApi {
  readonly candidates: MemoryCandidateService;
  readonly review: MemoryReviewService;
  readonly lifecycle: MemoryLifecycleService;
  readonly retrieval: MemoryRetrievalService;
}
