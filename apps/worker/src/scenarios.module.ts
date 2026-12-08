import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import path from 'node:path';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadReplayManifest } from '@nexus/ai/replay';
import { loadGatewayLimits } from '@nexus/ai/router';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { ProposalService } from '@nexus/application/actions/proposals';
import { ActionExecutor } from '@nexus/application/actions/executor';
import { DocumentExtractionService } from '@nexus/application/documents/extract';
import { HybridKnowledgeRetriever } from '@nexus/application/knowledge/hybrid-retriever';
import { IndependentReviewService } from '@nexus/application/verification/independent-review';
import { CustomerReviewService } from '@nexus/application/verification/customer-review';
import { ReconciliationReviewService } from '@nexus/application/verification/reconciliation-review';
import {
  createSupplyTriggerMap,
  createSupplyWorkflowDefinition,
  type SupplyWorkflowDependencies,
} from '@nexus/application/scenarios/supply/steps';
import {
  createReconciliationTriggerMap,
  createReconciliationWorkflowDefinition,
  type ReconciliationWorkflowDependencies,
} from '@nexus/application/scenarios/reconciliation/steps';
import {
  createCustomerTriggerMap,
  createCustomerWorkflowDefinition,
  type CustomerWorkflowDependencies,
} from '@nexus/application/scenarios/customer/steps';
import type {
  WorkflowDefinition,
  WorkflowTrigger,
  WorkflowTriggerMap,
} from '@nexus/application/workflows/definitions';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import {
  PinnedWorkerGateway,
  selectWorkerModelConfig,
} from './model-runtime.js';
import { createPinnedKnowledgeEmbedder } from './knowledge-embedding.js';
import { createActionProposalStore } from '@nexus/db/repositories/actions';
import { createCustomerWorkflowStore } from '@nexus/db/repositories/customer-workflow';
import { createLinkedCaseStore } from '@nexus/db/repositories/linked-cases';
import { LinkedCaseCoordinator } from '@nexus/application/scenarios/customer/linked-case-coordinator';
import { createDocumentExtractionStore } from '@nexus/db/repositories/document-extraction';
import { createExecutionStore } from '@nexus/db/repositories/executions';
import { createKnowledgeVectorStore } from '@nexus/db/repositories/knowledge-vectors';
import { createOperationAdmissionStore } from '@nexus/db/repositories/operation-admissions';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { createSupplyWorkflowStore } from '@nexus/db/repositories/supply-workflow';
import { EnterpriseReadHttpClient } from '@nexus/integrations/enterprise/client';
import { createEnterpriseCommandPort } from '@nexus/integrations/enterprise/commands';
import { createToolRegistry } from '@nexus/integrations/tools/registry';
import { createEnterpriseReadToolDefinitions } from '@nexus/integrations/tools/enterprise-reads';
import { createFinanceReadToolDefinitions } from '@nexus/integrations/tools/finance-reads';
import { createCustomerContextToolDefinitions } from '@nexus/integrations/tools/customer-context';
import { createRegistryNativeToolDispatcher } from '@nexus/integrations/tools/native-dispatcher';
import type { Pool } from 'pg';

export interface SupplyScenarioRuntimeValue {
  readonly definition: WorkflowDefinition;
  readonly reconciliationDefinition: WorkflowDefinition;
  readonly customerDefinition: WorkflowDefinition;
  readonly triggerMap: WorkflowTriggerMap;
}

function mergeTriggerMaps(
  ...maps: ReadonlyArray<Record<string, readonly WorkflowTrigger[]>>
): WorkflowTriggerMap {
  const merged: Record<string, WorkflowTrigger[]> = {};
  for (const map of maps) {
    for (const [eventType, triggers] of Object.entries(map)) {
      merged[eventType] = [...(merged[eventType] ?? []), ...triggers];
    }
  }
  return merged;
}

export async function createSupplyScenarioRuntime(
  pool: Pool,
): Promise<SupplyScenarioRuntimeValue | null> {
  const baseUrl = process.env['ENTERPRISE_SIM_BASE_URL'];
  const readToken = process.env['ENTERPRISE_SIM_READ_TOKEN'];
  if (
    typeof baseUrl !== 'string' ||
    baseUrl === '' ||
    typeof readToken !== 'string' ||
    readToken === ''
  ) {
    console.warn(
      'Supply scenario is not configured: ENTERPRISE_SIM_BASE_URL and ENTERPRISE_SIM_READ_TOKEN are required.',
    );
    return null;
  }
  try {
    const db = createNexusDb(pool);
    const model = await selectWorkerModelConfig(db, {
      purpose: 'consequential',
    });
    const policySource = createFilePolicySource({ cache: false });
    const enterprise = new EnterpriseReadHttpClient({
      baseUrl,
      token: readToken,
      timeoutMs: 5_000,
    });
    const executionStore = createExecutionStore(db);
    const commandPort = createEnterpriseCommandPort(process.env);
    const toolDefinitions = [
      ...createEnterpriseReadToolDefinitions(enterprise),
      ...createFinanceReadToolDefinitions(enterprise),
      ...createCustomerContextToolDefinitions(enterprise),
    ];
    const toolDispatcher = createRegistryNativeToolDispatcher({
      definitions: toolDefinitions,
      registry: createToolRegistry(toolDefinitions),
    });
    const gateway = new PinnedWorkerGateway(db, {
      limits: loadGatewayLimits(path.resolve('config/limits.json')),
      ledger: createModelCallLedger(db),
      replay: loadReplayManifest(
        path.resolve('fixtures/replay/v1/manifest.json'),
      ).adapter,
      toolDispatcher,
      caps: new RunModelCaps({
        // A supply run invokes classify + extract + analyse. Each invocation
        // keeps the documented two-attempt ceiling; counters are keyed by
        // workflow run, so this allowance applies to every run the worker serves.
        maxPhysicalAttempts: 6,
        maxToolRounds: 2,
        maxToolCalls: 12,
      }),
    });
    const vectorStore = createKnowledgeVectorStore(db);
    // The embedder is resolved per call from the workflow run's persisted
    // execution pin, never from the process-startup configuration.
    const queryEmbedder = createPinnedKnowledgeEmbedder(db);
    const retriever = new HybridKnowledgeRetriever(
      vectorStore,
      queryEmbedder,
      null,
      model.revision,
    );
    const dependencies: SupplyWorkflowDependencies = {
      store: createSupplyWorkflowStore(db),
      enterprise,
      retriever,
      gateway,
      reviewer: new IndependentReviewService(gateway),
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
      extraction: new DocumentExtractionService(
        createDocumentExtractionStore(db),
        gateway,
      ),
    };
    const operationAdmissions = createOperationAdmissionStore(db);
    const reconciliationDependencies: ReconciliationWorkflowDependencies = {
      store: createSupplyWorkflowStore(db),
      enterprise,
      policySource,
      retriever: dependencies.retriever,
      proposals: dependencies.proposals,
      // The generic supply store exposes the same artifact/proposal/execution
      // surface the reconciliation workflow needs.
      executor: dependencies.executor,
      extraction: dependencies.extraction,
      reviewer: new ReconciliationReviewService(gateway, async (runId) => {
        if (runId === null) {
          return true;
        }
        const context = await operationAdmissions.loadExecutionContextForRun(
          runId,
        );
        return context?.mode === 'live';
      }),
    };
    const customerDependencies: CustomerWorkflowDependencies = {
      store: createCustomerWorkflowStore(db),
      enterprise,
      gateway,
      policySource,
      retriever: dependencies.retriever,
      proposals: dependencies.proposals,
      executor: dependencies.executor,
      // Consequential customer resolutions are reviewed by the independent
      // verifier role; an unavailable reviewer becomes a visible wait.
      reviewer: new CustomerReviewService(gateway),
      // A dependency_required result creates or reuses exactly one ordinary
      // A/B child and enters the shared F11A dependency wait.
      linkedCases: new LinkedCaseCoordinator(createLinkedCaseStore(db)),
    };
    // New runs are pinned by the persisted admission context at scheduling
    // time; the worker never substitutes the currently active revision.
    return {
      definition: createSupplyWorkflowDefinition(dependencies),
      reconciliationDefinition: createReconciliationWorkflowDefinition(
        reconciliationDependencies,
      ),
      customerDefinition: createCustomerWorkflowDefinition(customerDependencies),
      triggerMap: mergeTriggerMaps(
        createSupplyTriggerMap(),
        createReconciliationTriggerMap(),
        createCustomerTriggerMap(),
      ),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Supply scenario composition failed: ${message}`);
    throw new Error(`Supply scenario composition failed: ${message}`, {
      cause: error,
    });
  }
}

@Injectable()
export class SupplyScenarioRuntime implements OnModuleInit, OnModuleDestroy {
  #value: SupplyScenarioRuntimeValue | null = null;
  #pool: ReturnType<typeof createNexusPool> | null = null;

  async onModuleInit(): Promise<void> {
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Supply scenario runtime is disabled: ${message}`);
      return;
    }
    try {
      this.#value = await createSupplyScenarioRuntime(pool);
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw error;
    }
    if (this.#value === null) {
      await pool.end().catch(() => undefined);
      return;
    }
    this.#pool = pool;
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
