import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { FileBlobStore } from '@nexus/application/documents/blob-store';
import { retentionPolicyFromEnv } from '@nexus/application/lifecycle/disk-usage';
import {
  RetentionRunner,
  type RetentionBlobPort,
} from '@nexus/application/lifecycle/retention';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createRetentionRunStore } from '@nexus/db/repositories/retention';

@Injectable()
export class RetentionRuntime implements OnModuleInit, OnModuleDestroy {
  #running = false;
  #loop: Promise<void> | null = null;
  #stopSignal: Promise<void>;
  #stopResolve: (() => void) | null = null;
  #pool: ReturnType<typeof createNexusPool> | null = null;

  constructor() {
    this.#stopSignal = new Promise<void>((resolve) => {
      this.#stopResolve = resolve;
    });
  }

  onModuleInit(): void {
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch {
      return;
    }
    const store = createRetentionRunStore(createNexusDb(pool));
    const blobStore = FileBlobStore.fromEnv();
    const blobs: RetentionBlobPort = {
      remove: (storageKey) => blobStore.removeStrict(storageKey),
    };
    const runner = new RetentionRunner(store, blobs, {
      ownerId: `retention-${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`,
      policy: retentionPolicyFromEnv(),
      leaseMs: 30_000,
    });
    this.#pool = pool;
    this.#running = true;
    this.#loop = this.#run(runner);
  }

  async onModuleDestroy(): Promise<void> {
    this.#running = false;
    this.#stopResolve?.();
    await this.#loop?.catch(() => undefined);
    await this.#pool?.end();
    this.#pool = null;
  }

  async #run(runner: RetentionRunner): Promise<void> {
    while (this.#running) {
      try {
        await runner.processOnce();
      } catch {
        // A failed run is persisted; the next tick continues with other work.
      }
      await Promise.race([
        new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
        this.#stopSignal,
      ]);
    }
  }
}

@Module({
  providers: [RetentionRuntime],
})
export class RetentionModule {}
