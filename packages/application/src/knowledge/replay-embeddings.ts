import { createHash } from 'node:crypto';
import {
  EMBEDDING_DIMENSIONS,
  REPLAY_EMBEDDING_SPACE,
} from './index-generation.js';
import type {
  KnowledgeEmbedding,
  KnowledgeEmbeddingProvider,
} from '../ports/knowledge.js';

/**
 * Deterministic network-free embedding adapter for explicit replay indexing and
 * replay hybrid queries. Vectors are a stable hash projection in the dedicated
 * replay space, so they never mix with live provider vectors and never spend
 * inference money.
 */
export function replayVectorForText(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  let block = 0;
  while (block * 32 < EMBEDDING_DIMENSIONS) {
    const digest = createHash('sha256')
      .update(`nexus-replay-embedding:${block}:`)
      .update(text)
      .digest();
    for (
      let offset = 0;
      offset < digest.length && block * 32 + offset < EMBEDDING_DIMENSIONS;
      offset += 1
    ) {
      vector[block * 32 + offset] = (digest[offset]! - 127.5) / 127.5;
    }
    block += 1;
  }
  const magnitude = Math.sqrt(
    vector.reduce((total, value) => total + value * value, 0),
  );
  if (magnitude === 0) {
    return vector;
  }
  return vector.map((value) => value / magnitude);
}

export class ReplayKnowledgeEmbedder implements KnowledgeEmbeddingProvider {
  async embed(input: {
    readonly texts: readonly string[];
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
  }): Promise<readonly KnowledgeEmbedding[]> {
    return input.texts.map((text) => ({
      vector: replayVectorForText(text),
      space: REPLAY_EMBEDDING_SPACE,
      model: REPLAY_EMBEDDING_SPACE,
      dimensions: EMBEDDING_DIMENSIONS,
    }));
  }
}
