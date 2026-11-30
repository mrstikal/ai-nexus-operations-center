import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  DemoResetRunner,
  type SandboxLifecyclePort,
  type SandboxResetReconcilePort,
  type SandboxResetRunPort,
} from '@nexus/application/demo/reset';
import { demoRootFromEnv } from '@nexus/application/demo/catalog';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { ReconcileService } from '@nexus/application/actions/reconcile';
import { CancellationService } from '@nexus/application/workflows/cancellation';
import { parseHistoricalCases } from '@nexus/application/memory/historical';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createReconciliationStore } from '@nexus/db/repositories/recovery';
import { createSandboxResetStore } from '@nexus/db/repositories/sandbox-reset';
import { createWorkflowControlStore } from '@nexus/db/repositories/workflow-control';
import { createEnterpriseCommandPort } from '@nexus/integrations/enterprise/commands';
import { createSandboxLifecyclePort } from '@nexus/integrations/enterprise/lifecycle';

@Injectable()
export class ResetRuntime implements OnModuleInit, OnModuleDestroy {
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
    let lifecycle: SandboxLifecyclePort;
    try {
      pool = createNexusPool('worker');
      lifecycle = createSandboxLifecyclePort(process.env);
    } catch {
      return;
    }
    const db = createNexusDb(pool);
    const store = createSandboxResetStore(db);
    const control = createWorkflowControlStore(db);
    const cancellation = new CancellationService(control);
    const runs: SandboxResetRunPort = {
      async cancelNonTerminal(sandboxId) {
        const ids = await store.listNonTerminalRunIds(sandboxId);
        let cancelled = 0;
        let remaining = 0;
        for (const runId of ids) {
          try {
            await cancellation.cancel({
              sandboxId,
              runId,
              request: { cause: 'operator_request' },
              actor: { kind: 'service', id: 'demo-reset', roles: [] },
              requestId: randomUUID(),
              correlationId: randomUUID(),
            });
            cancelled += 1;
          } catch (error) {
            const code = (error as { code?: string }).code;
            if (code === 'DUPLICATE_CANCELLATION' || code === 'RUN_TERMINAL') {
              cancelled += 1;
            } else {
              remaining += 1;
            }
          }
        }
        return { cancelled, remaining };
      },
    };
    const reconcile: SandboxResetReconcilePort = new ReconcileService(
      createReconciliationStore(db),
      createEnterpriseCommandPort(process.env),
      createFilePolicySource({ cache: false }),
    );
    const runner = new DemoResetRunner(store, lifecycle, runs, reconcile, {
      ownerId: `reset-worker-${process.pid}`,
      leaseMs: 30_000,
      loadHistoricalCases: async () => {
        const raw = JSON.parse(
          await readFile(
            path.join(demoRootFromEnv(), 'fixtures/company/historical-cases.json'),
            'utf8',
          ),
        ) as unknown;
        return parseHistoricalCases(raw);
      },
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

  async #run(runner: DemoResetRunner): Promise<void> {
    while (this.#running) {
      try {
        await runner.processOnce();
      } catch {
        // The persisted step remains the resume point for the next tick.
      }
      await Promise.race([
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        this.#stopSignal,
      ]);
    }
  }
}

@Module({
  providers: [ResetRuntime],
})
export class LifecycleModule {}
