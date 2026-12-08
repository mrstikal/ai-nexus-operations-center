import { createHash, randomUUID } from 'node:crypto';
import type { ExecutionContext } from '@nexus/contracts';
import { OpenRouterEmbeddingsClient } from '@nexus/ai/openrouter';
import type { ModelCallLedger } from '@nexus/ai/budgets';
import { BudgetAdmissionError } from '@nexus/ai/errors';
import { GatewayProviderError } from '@nexus/ai/gateway';
import {
  KnowledgeEmbeddingAuthorityError,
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
  /** Rechecked before every provider request, including cached adapters. */
  readonly assertAuthority?: (() => Promise<void>) | undefined;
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
    await this.options.assertAuthority?.();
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
      const providerError = error instanceof GatewayProviderError ? error : null;
      const definitiveFailure =
        providerError !== null &&
        (providerError.code === 'SCHEMA_INVALID' ||
          providerError.code === 'UNAUTHORIZED' ||
          providerError.code === 'RATE_LIMIT' ||
          providerError.code === 'MODERATION' ||
          providerError.code === 'PRIVACY_POLICY' ||
          providerError.code === 'CONTEXT_LENGTH');
      const failureCode = providerError?.code ?? 'UNKNOWN';
      if (definitiveFailure) {
        await this.options.ledger
          .settleCall({
            sandboxId: this.options.sandboxId,
            callId: reservation.callId,
            outcome: 'failed',
            actualMicrousd: '0',
            usage: null,
            failureCode,
            diagnostics: [
              error instanceof Error
                ? error.message.slice(0, 200)
                : 'embedding_failed',
            ],
            latencyMs: 0,
            traceEvent: 'model.call.failed',
            traceLevel: 'warn',
            traceData: {
              mode: 'live',
              provider: 'openrouter',
              model: this.options.model,
              modelRole: 'embed',
              failureCode,
            },
          })
          .catch(() => undefined);
      } else {
        // A timeout, disconnect, malformed response or unknown transport
        // failure may have been processed and billed. Retain the reservation
        // as uncertain instead of releasing possibly spent allowance.
        await this.options.ledger
          .markUncertain({
            sandboxId: this.options.sandboxId,
            callId: reservation.callId,
            failureCode,
            diagnostics: [
              'uncertain_reservation_retained',
              error instanceof Error
                ? error.message.slice(0, 200)
                : 'embedding_failed',
            ],
            traceEvent: 'model.call.failed',
            traceLevel: 'warn',
            traceData: {
              mode: 'live',
              provider: 'openrouter',
              model: this.options.model,
              modelRole: 'embed',
              failureCode,
              uncertain: true,
            },
          })
          .catch(() => undefined);
      }
      throw error;
    }
  }
}

export interface PinnedEmbeddingOptions {
  /** Retained for composition compatibility; pricing comes from the pin. */
  readonly pricingPath?: string;
}

/**
 * Build the live embedding adapter from a persisted execution pin. The model,
 * space, tariff and config revision come from the admitted context; the
 * currently active revision or newest catalog is never consulted, so R1 work
 * never silently becomes R2 and a queued job cannot switch tariffs.
 */
export async function createLiveEmbedderFromContext(
  db: NexusDb,
  context: ExecutionContext,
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
  if (route.upstreamProvider === undefined || route.upstreamProvider === null) {
    throw new Error(
      'The pinned embedding route has no reviewed upstream provider',
    );
  }
  const apiKey = process.env['OPENROUTER_API_KEY'];
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new KnowledgeEmbeddingAuthorityError(
      'The worker OpenRouter API key is not configured',
    );
  }
  const admissions = createOperationAdmissionStore(db);
  const assertAuthority = async (): Promise<void> => {
    if (new Date(context.expiresAt).getTime() <= Date.now()) {
      throw new KnowledgeEmbeddingAuthorityError(
        'The admitted embedding execution context expired',
      );
    }
    if (context.configRevisionId === null) {
      throw new KnowledgeEmbeddingAuthorityError(
        'The admitted embedding route has no pinned configuration revision',
      );
    }
    const state = await admissions.liveConfigState(
      context.sandboxId,
      context.configRevisionId,
    );
    if (state === null) {
      throw new KnowledgeEmbeddingAuthorityError(
        'The admitted embedding configuration no longer exists',
      );
    }
    if (state.status !== 'active') {
      throw new KnowledgeEmbeddingAuthorityError(
        `The admitted embedding configuration is ${state.status}`,
      );
    }
    if (!state.privacyZdrOnly) {
      throw new KnowledgeEmbeddingAuthorityError(
        'The admitted embedding configuration lost its privacy attestation',
      );
    }
    if (!state.keyConfigured) {
      throw new KnowledgeEmbeddingAuthorityError(
        'The admitted embedding configuration no longer has a configured key',
      );
    }
    if (
      state.expiresAt !== null &&
      new Date(state.expiresAt).getTime() <= Date.now()
    ) {
      throw new KnowledgeEmbeddingAuthorityError(
        'The admitted embedding configuration expired',
      );
    }
    if (
      typeof process.env['OPENROUTER_API_KEY'] !== 'string' ||
      process.env['OPENROUTER_API_KEY'] === ''
    ) {
      throw new KnowledgeEmbeddingAuthorityError(
        'The worker OpenRouter API key is not configured',
      );
    }
  };
  await assertAuthority();
  const client = new OpenRouterEmbeddingsClient({
    ...openRouterBaseUrlOption(),
    apiKey,
    timeoutMs: 60_000,
    providerConstraint: route.upstreamProvider,
    model: route.model,
    dimensions: EMBEDDING_DIMENSIONS,
    maxPromptPriceUsdPerMillion: route.pricing.inputMicrousdPerToken,
  });
  return new LedgeredKnowledgeEmbedder({
    sandboxId: context.sandboxId,
    client,
    ledger: createModelCallLedger(db),
    model: route.model,
    configRevision: context.configRevision,
    inputMicrousdPerToken: route.pricing.inputMicrousdPerToken,
    space: embeddingSpaceForModel(route.model),
    dimensions: EMBEDDING_DIMENSIONS,
    assertAuthority,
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
      // The authority closure checks the requesting admission's expiry, so a
      // cached adapter must be keyed by admission identity as well as the
      // immutable configuration identity.
      const key = `${context.configHash}:${context.configRevision}:${
        context.admissionId
      }:${context.expiresAt}`;
      let embedder = cache.get(key);
      if (embedder === undefined) {
        embedder = await createLiveEmbedderFromContext(db, context);
        cache.set(key, embedder);
        if (cache.size > 128) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) {
            cache.delete(oldest);
          }
        }
      }
      try {
        return await embedder.embed(input);
      } catch (error) {
        if (error instanceof KnowledgeEmbeddingAuthorityError) {
          cache.delete(key);
        }
        throw error;
      }
    },
  };
}
