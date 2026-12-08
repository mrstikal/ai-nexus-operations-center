import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { KnowledgeIndexBatchRunner } from '@nexus/application/knowledge/index-batches';
import { ReplayKnowledgeEmbedder } from '@nexus/application/knowledge/replay-embeddings';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createKnowledgeIndexBatchStore } from '@nexus/db/repositories/knowledge-index-jobs';
import { createKnowledgeVectorStore } from '@nexus/db/repositories/knowledge-vectors';
import { createLiveEmbedderFromContext } from './knowledge-embedding.js';

/**
 * F86 worker-side admitted index/rebuild runtime. It processes only durable
 * batches created from an explicit indexing admission; publication, activation
 * and flag changes never create work and never spend inference money. The
 * embedder is rebuilt from each batch's stored pin, so a configuration
 * activated after worker startup is usable without a restart.
 */
@Injectable()
export class KnowledgeIndexingRuntime implements OnModuleInit, OnModuleDestroy {
  #pool: ReturnType<typeof createNexusPool> | null = null;
  #runner: KnowledgeIndexBatchRunner | null = null;
  #timer: NodeJS.Timeout | null = null;
  #active: Promise<void> | null = null;

  onModuleInit(): void {
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch {
      return;
    }
    try {
      const db = createNexusDb(pool);
      this.#runner = new KnowledgeIndexBatchRunner({
        store: createKnowledgeIndexBatchStore(db),
        vectorStore: createKnowledgeVectorStore(db),
        embedderFor: async (context) =>
          context.mode === 'replay'
            ? new ReplayKnowledgeEmbedder()
            : createLiveEmbedderFromContext(db, context),
        ownerId: `knowledge-index-worker-${process.pid}`,
        leaseMs: 120_000,
        heartbeatMs: 15_000,
      });
      this.#pool = pool;
      this.#timer = setInterval(() => {
        void this.tick();
      }, 500);
      this.#timer.unref();
    } catch {
      void pool.end().catch(() => undefined);
      this.#runner = null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#active?.catch(() => undefined);
    this.#active = null;
    await this.#pool?.end();
    this.#pool = null;
    this.#runner = null;
  }

  private async tick(): Promise<void> {
    if (this.#active !== null || this.#runner === null) {
      return;
    }
    this.#active = this.#runner
      .processNext()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.#active = null;
      });
    await this.#active;
  }
}

@Module({
  providers: [KnowledgeIndexingRuntime],
})
export class KnowledgeIndexingModule {}
