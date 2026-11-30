import {
  Inject,
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  WorkflowDefinitionRegistry,
  createDefaultTriggerMap,
  createTestWorkflowDefinitions,
  testDefinitionsEnabled,
} from '@nexus/application/workflows/definitions';
import { DependencyCoordinator } from '@nexus/application/workflows/dependency-events';
import { WorkflowRunner } from '@nexus/application/workflows/runner';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createWorkflowControlStore } from '@nexus/db/repositories/workflow-control';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';
import { ScenariosModule, SupplyScenarioRuntime } from './scenarios.module.js';

@Injectable()
export class WorkflowRuntime implements OnModuleInit, OnModuleDestroy {
  #runner: WorkflowRunner | null = null;
  #coordinator: DependencyCoordinator | null = null;
  #pool: ReturnType<typeof createNexusPool> | null = null;

  constructor(
    @Inject(SupplyScenarioRuntime) private readonly scenarios: SupplyScenarioRuntime,
  ) {}

  onModuleInit(): void {
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch {
      return;
    }
    const scenario = this.scenarios.get();
    if (!scenario) {
      console.warn(
        'Supply scenario definition is not registered; only default triggers are active.',
      );
    }
    const testEnabled = testDefinitionsEnabled(process.env);
    const registry = new WorkflowDefinitionRegistry([
      ...(testEnabled ? createTestWorkflowDefinitions() : []),
      ...(scenario
        ? [
            scenario.definition,
            scenario.reconciliationDefinition,
            scenario.customerDefinition,
          ]
        : []),
    ]);
    const triggerMap = {
      ...createDefaultTriggerMap(process.env),
      ...(scenario ? scenario.triggerMap : {}),
    };
    const runner = new WorkflowRunner({
      journal: createWorkflowJournal(createNexusDb(pool)),
      registry,
      triggerMap,
      ownerId: `workflow-worker-${process.pid}`,
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxParallel: 4,
    });
    const coordinator = new DependencyCoordinator(
      createWorkflowControlStore(createNexusDb(pool)),
      1_000,
    );
    this.#pool = pool;
    this.#runner = runner;
    this.#coordinator = coordinator;
    runner.start();
    coordinator.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.#coordinator?.stop();
    await this.#runner?.stop();
    await this.#pool?.end();
    this.#coordinator = null;
    this.#runner = null;
    this.#pool = null;
  }
}

@Module({
  imports: [ScenariosModule],
  providers: [WorkflowRuntime],
})
export class WorkflowModule {}
