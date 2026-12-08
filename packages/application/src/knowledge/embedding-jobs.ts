import {
  KnowledgeEmbeddingBudgetError,
  type KnowledgeEmbeddingProvider,
} from '../ports/knowledge.js';
import {
  IndexGenerationError,
  IndexGenerationManager,
  assertEmbeddingVector,
  type IndexGenerationStore,
  type IndexIdentity,
} from './index-generation.js';

export interface EmbeddingChunk {
  readonly id: string;
  readonly text: string;
  readonly contentSha256: string;
}

export interface EmbeddingJobStore extends IndexGenerationStore {
  pendingChunks(input: {
    readonly sandboxId: string;
    readonly generation: number;
    readonly space: string;
    readonly model: string;
    readonly dimensions: number;
    readonly limit: number;
    readonly documentIds?: readonly string[];
  }): Promise<EmbeddingChunk[]>;
  countPending(input: {
    readonly sandboxId: string;
    readonly generation: number;
    readonly space: string;
    readonly model: string;
    readonly dimensions: number;
    readonly documentIds?: readonly string[];
  }): Promise<number>;
  saveEmbeddings(input: {
    readonly sandboxId: string;
    readonly generation: number;
    readonly space: string;
    readonly model: string;
    readonly dimensions: number;
    readonly items: ReadonlyArray<{
      readonly chunkId: string;
      readonly contentSha256: string;
      readonly vector: readonly number[];
    }>;
  }): Promise<void>;
}

export interface EmbeddingJobConfig {
  readonly sandboxId: string;
  readonly identity: IndexIdentity;
  readonly budgetAccountId: string;
  readonly workflowRunId: string | null;
  readonly batchSize: number;
  /** Optional admitted source selection; absent means every published chunk. */
  readonly documentIds?: readonly string[];
}

export type EmbeddingJobResult =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'embedded';
      readonly embedded: number;
      readonly activated: boolean;
    }
  | { readonly kind: 'budget_exhausted'; readonly embedded: 0 }
  | { readonly kind: 'identity_mismatch'; readonly message: string };

/**
 * Builds embeddings for the current building generation in bounded batches.
 * A budget failure stops the batch without activating the generation; the
 * previous active generation stays queryable. Activation happens only after
 * every pending chunk for the building generation is stored.
 */
export class EmbeddingJobService {
  constructor(
    private readonly store: EmbeddingJobStore,
    private readonly embedder: KnowledgeEmbeddingProvider,
    private readonly generations: IndexGenerationManager = new IndexGenerationManager(
      store,
    ),
  ) {}

  async processBatch(config: EmbeddingJobConfig): Promise<EmbeddingJobResult> {
    const state = await this.generations.ensure(
      config.sandboxId,
      config.identity,
    );
    // Three paths: a building generation is filled and activated when complete
    // (first build or rebuild); when the identity already matches the active
    // generation and no rebuild runs, newly published chunks are topped up
    // directly into that active generation without rewriting existing rows and
    // the result reports `embedded` without `activated`.
    const generation = state.buildingGeneration ?? state.activeGeneration;
    const identity = state.building ?? state.active;
    if (generation === null || identity === null) {
      throw new IndexGenerationError(
        'Knowledge index state has no active or building generation',
      );
    }
    const pending = await this.store.pendingChunks({
      sandboxId: config.sandboxId,
      generation,
      space: identity.space,
      model: identity.model,
      dimensions: identity.dimensions,
      limit: config.batchSize,
      ...(config.documentIds === undefined
        ? {}
        : { documentIds: config.documentIds }),
    });
    if (pending.length === 0) {
      if (state.buildingGeneration !== null) {
        // The source filter may hide unselected documents. Activation is only
        // allowed when *every* published chunk of the generation is embedded,
        // otherwise a partial selection would expose an incomplete index.
        const remaining = await this.store.countPending({
          sandboxId: config.sandboxId,
          generation,
          space: identity.space,
          model: identity.model,
          dimensions: identity.dimensions,
        });
        if (remaining === 0) {
          await this.generations.activate(config.sandboxId, generation);
          return { kind: 'embedded', embedded: 0, activated: true };
        }
        return { kind: 'embedded', embedded: 0, activated: false };
      }
      return { kind: 'idle' };
    }
    let embeddings;
    try {
      embeddings = await this.embedder.embed({
        texts: pending.map((chunk) => chunk.text),
        budgetAccountId: config.budgetAccountId,
        workflowRunId: config.workflowRunId,
      });
    } catch (error) {
      if (error instanceof KnowledgeEmbeddingBudgetError) {
        return { kind: 'budget_exhausted', embedded: 0 };
      }
      throw error;
    }
    if (embeddings.length !== pending.length) {
      return {
        kind: 'identity_mismatch',
        message: 'Embedding provider returned a different number of vectors',
      };
    }
    for (const embedding of embeddings) {
      if (
        embedding.space !== identity.space ||
        embedding.model !== identity.model ||
        embedding.dimensions !== identity.dimensions
      ) {
        return {
          kind: 'identity_mismatch',
          message: 'Embedding provider returned a different index identity',
        };
      }
      try {
        assertEmbeddingVector(embedding.vector, identity.dimensions);
      } catch (error) {
        return {
          kind: 'identity_mismatch',
          message:
            error instanceof Error
              ? error.message
              : 'Embedding provider returned a malformed vector',
        };
      }
    }
    await this.store.saveEmbeddings({
      sandboxId: config.sandboxId,
      generation,
      space: identity.space,
      model: identity.model,
      dimensions: identity.dimensions,
      items: pending.map((chunk, index) => ({
        chunkId: chunk.id,
        contentSha256: chunk.contentSha256,
        vector: embeddings[index]!.vector,
      })),
    });
    // Activation is judged against the whole published generation, not the
    // admitted source selection, so an incomplete generation is never exposed.
    const remaining = await this.store.countPending({
      sandboxId: config.sandboxId,
      generation,
      space: identity.space,
      model: identity.model,
      dimensions: identity.dimensions,
    });
    const activated = remaining === 0 && state.buildingGeneration !== null;
    if (activated) {
      await this.generations.activate(config.sandboxId, generation);
    }
    return { kind: 'embedded', embedded: pending.length, activated };
  }
}
