import path from 'node:path';
import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadReplayManifest } from '@nexus/ai/replay';
import { loadGatewayLimits } from '@nexus/ai/router';
import { AssistantService } from '@nexus/application/assistant/service';
import type { ModelGatewayPort } from '@nexus/application/ports/model-gateway';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createAssistantStore } from '@nexus/db/repositories/assistant';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import {
  RefreshingWorkerGateway,
  selectWorkerModelConfig,
} from './model-runtime.js';

@Injectable()
export class AssistantRuntime implements OnModuleInit, OnModuleDestroy {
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

  async onModuleInit(): Promise<void> {
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch {
      return;
    }
    try {
      const limits = loadGatewayLimits(path.resolve('config/limits.json'));
      const db = createNexusDb(pool);
      const model = await selectWorkerModelConfig(db, { purpose: 'chat' });
      const ledger = createModelCallLedger(db);
      const replay = loadReplayManifest(
        path.resolve('fixtures/replay/v1/manifest.json'),
      ).adapter;
      const gateway = new RefreshingWorkerGateway(db, {
        purpose: 'chat',
        initialSelection: model,
        limits,
        ledger,
        replay,
        caps: new RunModelCaps({
          maxPhysicalAttempts: 2,
          maxToolRounds: 1,
          maxToolCalls: 3,
        }),
      });
      const createGateway = () => gateway;
      const service = new AssistantService(
        createAssistantStore(db),
        null,
        () => (gateway.isLive() ? 'live' : 'replay'),
      );
      this.#pool = pool;
      this.#running = true;
      this.#loop = this.#run(service, createGateway);
    } catch {
      this.#pool = pool;
      this.#running = false;
    }
  }

  async #run(
    service: AssistantService,
    createGateway: () => ModelGatewayPort,
  ): Promise<void> {
    while (this.#running) {
      try {
        const processed = await service.processNext(createGateway);
        if (!processed) {
          await Promise.race([
            new Promise<void>((resolve) => setTimeout(resolve, 500)),
            this.#stopSignal,
          ]);
        }
      } catch {
        await Promise.race([
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
          this.#stopSignal,
        ]);
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.#running = false;
    this.#stopResolve?.();
    await this.#loop?.catch(() => undefined);
    await this.#pool?.end().catch(() => undefined);
  }
}

@Module({
  providers: [AssistantRuntime],
})
export class AssistantModule {}
