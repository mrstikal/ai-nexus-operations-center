import { createHash, randomUUID } from 'node:crypto';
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
import { EMBEDDING_DIMENSIONS, LIVE_EMBEDDING_SPACE } from '@nexus/application/knowledge/index-generation';
import { loadFeatures } from '@nexus/application/admin/runtime-capabilities';
import { parseModelConfig } from '@nexus/ai/router';
import {
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
} from '@nexus/db/repositories/model-config-validations';
import type { NexusDb } from '@nexus/db/connection';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import path from 'node:path';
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
        promptVersion: 'v1',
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
          role: 'embed',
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
            role: 'embed',
          },
        })
        .catch(() => undefined);
      throw error;
    }
  }
}

export interface QueryEmbedder {
  readonly embedder: KnowledgeEmbeddingProvider;
  readonly model: string;
}

/**
 * Build the live query-embedder used by hybrid retrieval. It is deliberately
 * null unless an active worker-recorded live configuration, a provider key and
 * the liveEmbeddings feature all agree; otherwise retrieval stays lexical.
 */
export async function createLiveQueryEmbedder(
  db: NexusDb,
  options: {
    readonly pricingPath?: string;
    readonly featuresPath?: string;
  } = {},
): Promise<QueryEmbedder | null> {
  try {
    const features = loadFeatures(
      options.featuresPath ?? path.resolve('config/features.json'),
    );
    if (!features.liveEmbeddings) {
      return null;
    }
    const apiKey = process.env['OPENROUTER_API_KEY'];
    if (typeof apiKey !== 'string' || apiKey === '') {
      return null;
    }
    const capabilities = createRuntimeCapabilitiesStore(db);
    const sandbox = await capabilities.activeSandbox();
    if (sandbox === null) {
      return null;
    }
    const validation = await createModelConfigValidationStore(db).activeForSandbox(
      sandbox.id,
    );
    if (
      validation === null ||
      validation.mode !== 'live' ||
      validation.status !== 'active' ||
      !validation.keyConfigured ||
      !validation.privacyZdrOnly ||
      (validation.expiresAt !== null &&
        new Date(validation.expiresAt).getTime() <= Date.now())
    ) {
      return null;
    }
    const config = parseModelConfig(validation.configContent);
    const route = config.roles.embed;
    if (route === undefined || route.provider !== 'openrouter') {
      return null;
    }
    const pricing = await loadEffectivePricingSnapshot(
      db,
      sandbox.id,
      options.pricingPath,
    );
    const entry = pricing.models[route.model];
    if (entry === undefined) {
      return null;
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
    return {
      embedder: new LedgeredKnowledgeEmbedder({
        sandboxId: sandbox.id,
        client,
        ledger: createModelCallLedger(db),
        model: route.model,
        configRevision: validation.configRevision,
        inputMicrousdPerToken: pricingForModel(
          pricing,
          route.model,
        ).inputMicrousdPerToken,
        space: LIVE_EMBEDDING_SPACE,
        dimensions: EMBEDDING_DIMENSIONS,
      }),
      model: route.model,
    };
  } catch {
    return null;
  }
}
