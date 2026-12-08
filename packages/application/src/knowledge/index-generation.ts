export const EMBEDDING_DIMENSIONS = 1536;
export const REPLAY_EMBEDDING_SPACE = 'replay-fixture-1536-v1';
export const LIVE_EMBEDDING_MODEL = 'openai/text-embedding-3-small';
export const LIVE_EMBEDDING_SPACE = 'openai-text-embedding-3-small-1536-v1';

export interface IndexIdentity {
  readonly space: string;
  readonly model: string;
  readonly dimensions: number;
}

export interface IndexState {
  readonly sandboxId: string;
  /** Null until the first generation has been fully built and activated. */
  readonly activeGeneration: number | null;
  readonly buildingGeneration: number | null;
  readonly active: IndexIdentity | null;
  readonly building: IndexIdentity | null;
}

export interface IndexGenerationStore {
  getState(sandboxId: string): Promise<IndexState | null>;
  startBuilding(input: {
    readonly sandboxId: string;
    readonly generation: number;
    readonly identity: IndexIdentity;
  }): Promise<IndexState>;
  activate(input: {
    readonly sandboxId: string;
    readonly generation: number;
  }): Promise<IndexState | null>;
}

export class IndexGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexGenerationError';
  }
}

export function sameIdentity(left: IndexIdentity, right: IndexIdentity): boolean {
  return (
    left.space === right.space &&
    left.model === right.model &&
    left.dimensions === right.dimensions
  );
}

/**
 * The index space is derived from the pinned embedding model, not from a
 * process-wide default. Selecting another model therefore targets another
 * space and `IndexGenerationManager` starts a fresh generation instead of
 * reusing a misleadingly named space.
 */
export function embeddingSpaceForModel(model: string): string {
  const slug = model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const space = `${slug}-${EMBEDDING_DIMENSIONS}-v1`;
  if (slug === '' || space.length > 100) {
    throw new IndexGenerationError(
      'Embedding model cannot be represented as an index space',
    );
  }
  return space;
}

export function embeddingIdentityForModel(model: string): IndexIdentity {
  return {
    space: embeddingSpaceForModel(model),
    model,
    dimensions: EMBEDDING_DIMENSIONS,
  };
}

/** Replay vectors are deterministic and always live in the replay space. */
export const REPLAY_INDEX_IDENTITY: IndexIdentity = Object.freeze({
  space: REPLAY_EMBEDDING_SPACE,
  model: REPLAY_EMBEDDING_SPACE,
  dimensions: EMBEDDING_DIMENSIONS,
});

export function assertEmbeddingIdentity(identity: IndexIdentity): void {
  if (identity.space.trim() === '' || identity.space.length > 100) {
    throw new IndexGenerationError('Embedding space must be 1-100 characters');
  }
  if (identity.model.trim() === '' || identity.model.length > 200) {
    throw new IndexGenerationError('Embedding model must be 1-200 characters');
  }
  if (identity.dimensions !== EMBEDDING_DIMENSIONS) {
    throw new IndexGenerationError(
      `Embedding dimension ${identity.dimensions} does not match the fixed ${EMBEDDING_DIMENSIONS}`,
    );
  }
}

export function assertEmbeddingVector(
  vector: readonly number[],
  dimensions: number = EMBEDDING_DIMENSIONS,
): void {
  if (vector.length !== dimensions) {
    throw new IndexGenerationError(
      `Embedding has ${vector.length} dimensions; expected ${dimensions}`,
    );
  }
  for (const value of vector) {
    if (!Number.isFinite(value)) {
      throw new IndexGenerationError('Embedding contains a non-finite value');
    }
  }
}

/**
 * Chooses or starts a new index generation. A new space/model/dimension always
 * gets a new generation; the previous active vectors are never overwritten in
 * place, and activation is a separate step after the generation is complete.
 */
export class IndexGenerationManager {
  constructor(private readonly store: IndexGenerationStore) {}

  async ensure(sandboxId: string, identity: IndexIdentity): Promise<IndexState> {
    assertEmbeddingIdentity(identity);
    const state = await this.store.getState(sandboxId);
    if (!state) {
      return this.store.startBuilding({ sandboxId, generation: 1, identity });
    }
    if (
      state.building === null &&
      state.active !== null &&
      sameIdentity(state.active, identity)
    ) {
      return state;
    }
    if (state.building !== null && sameIdentity(state.building, identity)) {
      return state;
    }
    const generation =
      Math.max(state.activeGeneration ?? 0, state.buildingGeneration ?? 0) + 1;
    return this.store.startBuilding({ sandboxId, generation, identity });
  }

  async activate(
    sandboxId: string,
    generation: number,
  ): Promise<IndexState> {
    const state = await this.store.activate({ sandboxId, generation });
    if (!state) {
      throw new IndexGenerationError(
        `Index generation ${generation} is not the building generation`,
      );
    }
    return state;
  }
}
