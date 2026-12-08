import type {
  KnowledgeChunk,
  KnowledgeDocumentKind,
} from '@nexus/contracts';

export interface KnowledgeSearchQuery {
  readonly sandboxId: string;
  readonly query: string;
  readonly limit?: number;
  readonly policyId?: string;
  readonly kind?: KnowledgeDocumentKind;
  readonly effectiveAt?: string;
  /** Budget account for the query embedding; absent means lexical-only. */
  readonly budgetAccountId?: string;
  readonly workflowRunId?: string | null;
}

export interface KnowledgeSearchOutcome {
  readonly mode: 'lexical' | 'hybrid';
  readonly queryId: string;
  readonly chunks: readonly KnowledgeChunk[];
  readonly noEvidence: boolean;
  /**
   * Set when the caller authorized a paid query embedding but the result is
   * the lexical fallback. The reason is disclosed, never silently dropped.
   */
  readonly fallbackReason: string | null;
}

export interface KnowledgeEmbedding {
  readonly vector: readonly number[];
  readonly space: string;
  readonly model: string;
  readonly dimensions: number;
}

export interface KnowledgeEmbeddingProvider {
  embed(input: {
    readonly texts: readonly string[];
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
  }): Promise<readonly KnowledgeEmbedding[]>;
}

export class KnowledgeEmbeddingBudgetError extends Error {
  constructor(message = 'The embedding budget is exhausted') {
    super(message);
    this.name = 'KnowledgeEmbeddingBudgetError';
  }
}

/**
 * The pinned live embedding identity is no longer usable: the admission or
 * configuration expired, was retired, lost its privacy attestation or the
 * worker key was removed. No mode substitution is allowed.
 */
export class KnowledgeEmbeddingAuthorityError extends Error {
  constructor(message = 'The embedding execution authority is no longer valid') {
    super(message);
    this.name = 'KnowledgeEmbeddingAuthorityError';
  }
}

/**
 * Stable retrieval port. F18 implements deterministic lexical FTS; F27 adds a
 * hybrid implementation behind the same interface without changing callers.
 */
export interface KnowledgeRetriever {
  search(input: KnowledgeSearchQuery): Promise<KnowledgeSearchOutcome>;
}
