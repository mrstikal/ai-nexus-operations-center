import { Module } from '@nestjs/common';
import { MemoryCandidateService } from '@nexus/application/memory/candidate';
import { MemoryLifecycleService } from '@nexus/application/memory/lifecycle';
import { MemoryRetrievalService } from '@nexus/application/memory/retrieve';
import { MemoryReviewService } from '@nexus/application/memory/review';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createMemoryStore } from '@nexus/db/repositories/memory';
import { AuthModule } from '../auth/module.js';
import { MemoryController } from './controller.js';
import { NEXUS_MEMORY, type MemoryApi } from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [MemoryController],
  providers: [
    {
      provide: NEXUS_MEMORY,
      useFactory: (): MemoryApi | null => {
        try {
          const store = createMemoryStore(
            createNexusDb(createNexusPool()),
          );
          return {
            candidates: new MemoryCandidateService(store),
            review: new MemoryReviewService(store),
            lifecycle: new MemoryLifecycleService(store),
            retrieval: new MemoryRetrievalService(store),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class MemoryModule {}
