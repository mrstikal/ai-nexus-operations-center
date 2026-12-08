import { createHash, randomUUID } from 'node:crypto';
import type { ExecutionContext } from '@nexus/contracts';
import {
  OpenRouterEmbeddingsClient,
  pricingForModel,
} from '@nexus/ai/openrouter';
import type { ModelCallLedger } from '@nexus/ai/budgets';
import { BudgetAdmissionError } from '@nexus/ai/errors';
import {
  KnowledgeEmbeddingBudgetError,
  type KnowledgeEmbedding,
  type KnowledgeEmbeddingProvider,
} from '@nexus/application/ports/knowledge';
import {
  EMBEDDING_DIMENSIONS,
  embeddingSpaceForModel,
} from '@nexus/application/knowledge/index-generation';
import { ReplayKnowledgeEmbedder } from '@nexus/application/knowledge/replay-embeddings';
import { parseModelConfig } from '@nexus/ai/router';
import { createOperationAdmissionStore } from '@nexus/db/repositories/operation-admissions';
import type { NexusDb } from '@nexus/db/connection';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { openRouterBaseUrlOption } from './openrouter-env.js';
import { loadEffectivePricingSnapshot } from './effective-pricing.js';

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export interface LedgeredEmbeddingOptions {
  readonly sandboxId: string;
  readonly client: OpenRouterEmbeddingsClient;
  readonly ledger: ModelCallLedger;
  readonly model: string;
  readonly configRevision: string;
  readonly inputMicrousdPerToken: string;
  readonly space: string;
  readonly dimensions: number;
}

/**
 * Budget-admitted embedding adapter. Every live query/index embedding reserves
 * against the supplied account and settles the provider-reported or estimated
 * cost, so hybrid retrieval cannot bypass the shared spending boundary.
 */
export class LedgeredKnowledgeEmbedder implements KnowledgeEmbeddingProvider {
  constructor(private readonly options: LedgeredEmbeddingOptions) {}

  async embed(input: {
    readonly texts: readonly string[];
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
  }): Promise<readonly KnowledgeEmbedding[]> {
    const tokens = input.texts.reduce(
      (total, text) => total + Buffer.byteLength(text, 'utf8'),
      0,
    );
    const reserved =
      BigInt(Math.max(1, tokens)) *
      BigInt(this.options.inputMicrousdPerToken);
    let reservation;
    try {
      reservation = await this.options.ledger.reserveCall({
        sandboxId: this.options.sandboxId,
        accountId: input.budgetAccountId,
        gatewayInvocationId: randomUUID(),
        physicalAttempt: 1,
        workflowRunId: input.workflowRunId,
        role: 'embed',
        outputSchemaId: 'knowledge.embedding.v1',
        schemaVersion: 1,
        promptVersion: hash({ kind: 'nexus.knowledge.embedding.prompt.v1' }),
        configRevision: this.options.configRevision,
        provider: 'openrouter',
        model: this.options.model,
        mode: 'live',
        replayKey: hash(input.texts),
        requestHash: hash(input.texts),
        reservedMicrousd: reserved.toString(),
        maxDepth: 3,
      });
    } catch (error) {
      if (error instanceof BudgetAdmissionError) {
        throw new KnowledgeEmbeddingBudgetError(
          error instanceof Error ? error.message : 'The embedding budget is exhausted',
        );
      }
      throw error;
    }
    try {
      const result = await this.options.client.embed({
        texts: input.texts,
      });
      const estimated =
        BigInt(result.inputTokens) *
        BigInt(this.options.inputMicrousdPerToken);
      const actual =
        result.actualCostMicrousd === null
          ? result.inputTokens > 0
            ? estimated
            : reserved
          : BigInt(result.actualCostMicrousd);
      await this.options.ledger.settleCall({
        sandboxId: this.options.sandboxId,
        callId: reservation.callId,
        outcome: 'succeeded',
        actualMicrousd: actual.toString(),
        usage:
          result.inputTokens > 0
            ? { inputTokens: result.inputTokens, outputTokens: 0 }
            : null,
        failureCode: null,
        diagnostics: [],
        latencyMs: 0,
        traceEvent: 'model.call.settled',
        traceLevel: 'info',
        traceData: {
          mode: 'live',
          provider: 'openrouter',
          model: this.options.model,
          modelRole: 'embed',
        },
        costBasis:
          result.actualCostMicrousd === null ? 'estimated' : 'reported',
      });
      return result.vectors.map((vector) => ({
        vector,
        space: this.options.space,
        model: this.options.model,
        dimensions: this.options.dimensions,
      }));
    } catch (error) {
      await this.options.ledger
        .settleCall({
          sandboxId: this.options.sandboxId,
          callId: reservation.callId,
          outcome: 'failed',
          actualMicrousd: '0',
          usage: null,
          failureCode: 'UNAVAILABLE',
          diagnostics: [
            error instanceof Error ? error.message.slice(0, 200) : 'embedding_failed',
          ],
          latencyMs: 0,
          traceEvent: 'model.call.failed',
          traceLevel: 'warn',
          traceData: {
            mode: 'live',
            provider: 'openrouter',
            model: this.options.model,
            modelRole: 'embed',
          },
        })
        .catch(() => undefined);
      throw error;
    }
  }
}

export interface PinnedEmbeddingOptions {
  readonly pricingPath?: string;
}

/**
 * Build the live embedding adapter from a persisted execution pin. The model,
 * space and config revision come from the admitted context; the currently
 * active revision is never consulted, so R1 work never silently becomes R2.
 * A missing key or price throws a typed, provider-free error instead of
 * downgrading the operation to replay.
 */
export async function createLiveEmbedderFromContext(
  db: NexusDb,
  context: ExecutionContext,
  options: PinnedEmbeddingOptions = {},
): Promise<KnowledgeEmbeddingProvider> {
  if (context.mode !== 'live') {
    throw new Error(
      'A replay execution context never uses the live embedding provider',
    );
  }
  const config = parseModelConfig(context.configContent);
  const route = config.roles.embed;
  if (route === undefined || route.provider !== 'openrouter') {
    throw new Error(
      'The pinned configuration has no OpenRouter embedding route',
    );
  }
  const apiKey = process.env['OPENROUTER_API_KEY'];
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new Error('The worker OpenRouter API key is not configured');
  }
  const pricing = await loadEffectivePricingSnapshot(
    db,
    context.sandboxId,
    options.pricingPath,
  );
  const entry = pricing.models[route.model];
  if (entry === undefined) {
    throw new Error(
      `The pinned embedding model ${route.model} has no pricing entry`,
    );
  }
  const client = new OpenRouterEmbeddingsClient({
    ...openRouterBaseUrlOption(),
    apiKey,
    timeoutMs: 60_000,
    providerConstraint: route.upstreamProvider ?? pricing.providerConstraint,
    model: route.model,
    dimensions: EMBEDDING_DIMENSIONS,
    maxPromptPriceUsdPerMillion: entry.inputUsdPerMillion,
  });
  return new LedgeredKnowledgeEmbedder({
    sandboxId: context.sandboxId,
    client,
    ledger: createModelCallLedger(db),
    model: route.model,
    configRevision: context.configRevision,
    inputMicrousdPerToken: pricingForModel(
      pricing,
      route.model,
    ).inputMicrousdPerToken,
    space: embeddingSpaceForModel(route.model),
    dimensions: EMBEDDING_DIMENSIONS,
  });
}

/**
 * Resolves the query embedder per retrieval call from the owning workflow run's
 * persisted execution context instead of a process-startup snapshot. An
 * unadmitted caller gets the deterministic replay embedder (zero spend); a
 * changed active configuration cannot redirect an existing run.
 */
export function createPinnedKnowledgeEmbedder(
  db: NexusDb,
  options: PinnedEmbeddingOptions = {},
): KnowledgeEmbeddingProvider {
  const replay = new ReplayKnowledgeEmbedder();
  const admissions = createOperationAdmissionStore(db, {
    ...(options.pricingPath === undefined
      ? {}
      : { pricingPath: options.pricingPath }),
  });
  const cache = new Map<string, KnowledgeEmbeddingProvider>();
  return {
    async embed(input) {
      if (input.workflowRunId === null || input.workflowRunId === undefined) {
        return replay.embed(input);
      }
      const context = await admissions.loadExecutionContextForRun(
        input.workflowRunId,
      );
      if (context === null || context.mode === 'replay') {
        return replay.embed(input);
      }
      const key = `${context.configHash}:${context.configRevision}`;
      let embedder = cache.get(key);
      if (embedder === undefined) {
        embedder = await createLiveEmbedderFromContext(db, context, options);
        cache.set(key, embedder);
      }
      return embedder.embed(input);
    },
  };
}
