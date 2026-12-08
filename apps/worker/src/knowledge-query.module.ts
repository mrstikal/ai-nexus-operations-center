import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InMemoryRetrievalCache } from '@nexus/application/knowledge/hybrid-retriever';
import { KnowledgeQueryJobRunner } from '@nexus/application/knowledge/query-jobs';
import { ReplayKnowledgeEmbedder } from '@nexus/application/knowledge/replay-embeddings';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createKnowledgeQueryJobStore } from '@nexus/db/repositories/knowledge-index-jobs';
import { createKnowledgeVectorStore } from '@nexus/db/repositories/knowledge-vectors';
import { createLiveEmbedderFromContext } from './knowledge-embedding.js';

/**
 * F86 worker-backed admitted query embedding/hybrid retrieval for the knowledge
 * UI. The API holds no provider key: it only queues a durable job from an
 * explicit indexing admission, and this runtime resolves the embedder from the
 * job's stored pin and spends from the job's own bounded indexing account.
 */
@Injectable()
export class KnowledgeQueryRuntime implements OnModuleInit, OnModuleDestroy {
  #pool: ReturnType<typeof createNexusPool> | null = null;
  #runner: KnowledgeQueryJobRunner | null = null;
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
      this.#runner = new KnowledgeQueryJobRunner({
        store: createKnowledgeQueryJobStore(db),
        vectorStore: createKnowledgeVectorStore(db),
        embedderFor: async (context) =>
          context.mode === 'replay'
            ? new ReplayKnowledgeEmbedder()
            : createLiveEmbedderFromContext(db, context),
        cache: new InMemoryRetrievalCache(),
        ownerId: `knowledge-query-worker-${process.pid}`,
        leaseMs: 60_000,
        heartbeatMs: 10_000,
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
  providers: [KnowledgeQueryRuntime],
})
export class KnowledgeQueryModule {}
