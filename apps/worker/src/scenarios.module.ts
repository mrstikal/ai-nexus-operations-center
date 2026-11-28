import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import path from 'node:path';
import { SharedModelGateway } from '@nexus/ai/gateway';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadReplayManifest } from '@nexus/ai/replay';
import { loadGatewayLimits, loadModelConfig } from '@nexus/ai/router';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { ProposalService } from '@nexus/application/actions/proposals';
import { ActionExecutor } from '@nexus/application/actions/executor';
import { LexicalKnowledgeRetriever } from '@nexus/application/knowledge/lexical-retriever';
import {
  createSupplyTriggerMap,
  createSupplyWorkflowDefinition,
  type SupplyWorkflowDependencies,
} from '@nexus/application/scenarios/supply/steps';
import type {
  WorkflowDefinition,
  WorkflowTriggerMap,
} from '@nexus/application/workflows/definitions';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createActionProposalStore } from '@nexus/db/repositories/actions';
import { createExecutionStore } from '@nexus/db/repositories/executions';
import { createKnowledgeStore } from '@nexus/db/repositories/knowledge';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { createSupplyWorkflowStore } from '@nexus/db/repositories/supply-workflow';
import { EnterpriseReadHttpClient } from '@nexus/integrations/enterprise/client';
import { createEnterpriseCommandPort } from '@nexus/integrations/enterprise/commands';
import type { Pool } from 'pg';

export interface SupplyScenarioRuntimeValue {
  readonly definition: WorkflowDefinition;
  readonly triggerMap: WorkflowTriggerMap;
}

export function createSupplyScenarioRuntime(
  pool: Pool,
): SupplyScenarioRuntimeValue | null {
  const baseUrl = process.env['ENTERPRISE_SIM_BASE_URL'];
  const readToken = process.env['ENTERPRISE_SIM_READ_TOKEN'];
  if (
    typeof baseUrl !== 'string' ||
    baseUrl === '' ||
    typeof readToken !== 'string' ||
    readToken === ''
  ) {
    return null;
  }
  try {
    const db = createNexusDb(pool);
    const policySource = createFilePolicySource({ cache: false });
    const enterprise = new EnterpriseReadHttpClient({
      baseUrl,
      token: readToken,
      timeoutMs: 5_000,
    });
    const executionStore = createExecutionStore(db);
    const commandPort = createEnterpriseCommandPort(process.env);
    const dependencies: SupplyWorkflowDependencies = {
      store: createSupplyWorkflowStore(db),
      enterprise,
      retriever: new LexicalKnowledgeRetriever(createKnowledgeStore(db)),
      gateway: new SharedModelGateway({
        config: loadModelConfig(path.resolve('config/models.default.json')),
        limits: loadGatewayLimits(path.resolve('config/limits.json')),
        ledger: createModelCallLedger(db),
        replay: loadReplayManifest(
          path.resolve('fixtures/replay/v1/manifest.json'),
        ).adapter,
        provider: null,
        caps: new RunModelCaps({
          maxPhysicalAttempts: 2,
          maxToolRounds: 2,
          maxToolCalls: 12,
        }),
      }),
      policySource,
      proposals: new ProposalService(
        createActionProposalStore(db),
        policySource,
        {
          successfulAdditionalProcurementMinor: (input) =>
            executionStore.priorSuccessfulAdditionalProcurementMinor(input),
        },
      ),
      executor: new ActionExecutor(executionStore, commandPort, policySource),
    };
    return {
      definition: createSupplyWorkflowDefinition(dependencies),
      triggerMap: createSupplyTriggerMap(),
    };
  } catch {
    return null;
  }
}

@Injectable()
export class SupplyScenarioRuntime implements OnModuleInit, OnModuleDestroy {
  #value: SupplyScenarioRuntimeValue | null = null;
  #pool: ReturnType<typeof createNexusPool> | null = null;

  onModuleInit(): void {
    try {
      const pool = createNexusPool('worker');
      this.#pool = pool;
      this.#value = createSupplyScenarioRuntime(pool);
      if (this.#value === null) {
        void pool.end();
        this.#pool = null;
      }
    } catch {
      this.#value = null;
    }
  }

  get(): SupplyScenarioRuntimeValue | null {
    return this.#value;
  }

  async onModuleDestroy(): Promise<void> {
    this.#value = null;
    await this.#pool?.end();
    this.#pool = null;
  }
}

@Module({
  providers: [SupplyScenarioRuntime],
  exports: [SupplyScenarioRuntime],
})
export class ScenariosModule {}
