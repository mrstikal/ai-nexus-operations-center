import { randomUUID } from 'node:crypto';
import {
  KnowledgeChunkLocatorSchema,
  type KnowledgeChunk,
  type KnowledgeDocumentKind,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import {
  KnowledgeValidationError,
} from './errors.js';
import {
  assertEmbeddingVector,
  type IndexIdentity,
} from './index-generation.js';
import type {
  KnowledgeEmbeddingProvider,
  KnowledgeRetriever,
  KnowledgeSearchOutcome,
  KnowledgeSearchQuery,
} from '../ports/knowledge.js';
import type { KnowledgeSearchRow } from './lexical-retriever.js';

export interface ActiveIndexState extends IndexIdentity {
  readonly generation: number;
}

export interface KnowledgeHybridStore {
  currentRetrievalGeneration(sandboxId: string): Promise<number>;
  activeIndexState(sandboxId: string): Promise<ActiveIndexState | null>;
  searchFts(input: {
    readonly sandboxId: string;
    readonly query: string;
    readonly limit: number;
    readonly effectiveAt: string;
    readonly policyId?: string;
    readonly kind?: KnowledgeDocumentKind;
  }): Promise<KnowledgeSearchRow[]>;
  searchVector(input: {
    readonly sandboxId: string;
    readonly vector: readonly number[];
    readonly indexGeneration: number;
    readonly space: string;
    readonly model: string;
    readonly dimensions: number;
    readonly limit: number;
    readonly effectiveAt: string;
    readonly policyId?: string;
    readonly kind?: KnowledgeDocumentKind;
  }): Promise<KnowledgeSearchRow[]>;
  /** Recheck time-sensitive visibility of cached chunks on a cache hit. */
  visibleChunkIds(input: {
    readonly sandboxId: string;
    readonly ids: readonly string[];
    readonly effectiveAt: string;
    readonly now: string;
    readonly policyId?: string;
    readonly kind?: KnowledgeDocumentKind;
  }): Promise<readonly string[]>;
}

export interface RetrievalCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export class InMemoryRetrievalCache implements RetrievalCache {
  readonly #entries = new Map<string, { value: string; expiresAt: number }>();

  async get(key: string): Promise<string | null> {
    const entry = this.#entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      this.#entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.#entries.set(key, {
      value,
      expiresAt: Date.now() + Math.max(1, ttlSeconds) * 1000,
    });
  }
}

const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 6;
const MAX_QUERY_CODE_POINTS = 500;
const RRF_CONSTANT = 60;
const RRF_CANDIDATES = 20;
const CACHE_TTL_SECONDS = 60;

function normaliseScore(score: number): number {
  if (!Number.isFinite(score) || score < 0) {
    return 0;
  }
  return Math.round(score * 1_000_000) / 1_000_000;
}

function compareIds(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

export interface FusedRow {
  readonly row: KnowledgeSearchRow;
  readonly score: number;
}

/**
 * Reciprocal rank fusion `sum(1/(60+rank))` over the FTS and vector lists,
 * with a stable chunk-ID tie-break. Ranks are 1-based.
 */
export function reciprocalRankFusion(
  ftsRows: readonly KnowledgeSearchRow[],
  vectorRows: readonly KnowledgeSearchRow[],
  limit: number,
): FusedRow[] {
  const scores = new Map<string, number>();
  const rows = new Map<string, KnowledgeSearchRow>();
  ftsRows.forEach((row, index) => {
    scores.set(row.id, (scores.get(row.id) ?? 0) + 1 / (RRF_CONSTANT + index + 1));
    rows.set(row.id, row);
  });
  vectorRows.forEach((row, index) => {
    scores.set(row.id, (scores.get(row.id) ?? 0) + 1 / (RRF_CONSTANT + index + 1));
    if (!rows.has(row.id)) {
      rows.set(row.id, row);
    }
  });
  return [...scores.entries()]
    .sort(([leftId, leftScore], [rightId, rightScore]) =>
      rightScore === leftScore
        ? compareIds(leftId, rightId)
        : rightScore - leftScore,
    )
    .slice(0, limit)
    .flatMap(([id, score]) => {
      const row = rows.get(id);
      return row ? [{ row, score }] : [];
    });
}

function chunksFromRows(
  rows: readonly FusedRow[],
): KnowledgeChunk[] {
  const chunks: KnowledgeChunk[] = [];
  for (const { row, score } of rows) {
    const locator = KnowledgeChunkLocatorSchema.safeParse(row.locator);
    if (!locator.success) {
      continue;
    }
    chunks.push({
      id: row.id,
      documentVersionId: row.documentVersionId,
      policyBundleVersion: row.policyBundleVersion,
      text: row.text,
      locator: locator.data,
      score: normaliseScore(score),
      evidenceId: row.evidenceId,
    });
  }
  return chunks;
}

/**
 * Hybrid retrieval behind the stable port. A missing/foreign index generation,
 * a stale/mixed embedding identity, a missing budget account or an embedding
 * budget/failure returns an explicitly labeled lexical result; it never mixes
 * vectors from another space/model/dimension and never invents a citation.
 */
export class HybridKnowledgeRetriever implements KnowledgeRetriever {
  constructor(
    private readonly store: KnowledgeHybridStore,
    private readonly embedder: KnowledgeEmbeddingProvider | null,
    private readonly cache: RetrievalCache | null = null,
    private readonly configRevision = 'f27-hybrid-v1',
  ) {}

  async search(input: KnowledgeSearchQuery): Promise<KnowledgeSearchOutcome> {
    const query = input.query.trim();
    if (query.length === 0) {
      throw new KnowledgeValidationError('Search query must not be empty');
    }
    if ([...query].length > MAX_QUERY_CODE_POINTS) {
      throw new KnowledgeValidationError(
        'Search query exceeds the maximum length',
      );
    }
    const limit = input.limit ?? DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new KnowledgeValidationError(
        'Knowledge search limit must be an integer from 1 to 6',
      );
    }
    const effectiveAt = input.effectiveAt ?? new Date().toISOString();
    // A defaulted effective time must not make the key unique per request, or
    // the cache can never hit on the normal path. The exact timestamp is still
    // used for the SQL visibility filters; correctness across a publish or
    // revoke comes from the committed retrieval generation recheck below.
    const effectiveAtKey = input.effectiveAt ?? 'default-now';
    const hybridEligible =
      this.embedder !== null && input.budgetAccountId !== undefined;
    const retrievalGeneration = await this.store.currentRetrievalGeneration(
      input.sandboxId,
    );
    const indexState = await this.store.activeIndexState(input.sandboxId);
    const cacheKey = canonicalJsonSha256({
      sandboxId: input.sandboxId,
      query,
      limit,
      effectiveAt: effectiveAtKey,
      policyId: input.policyId ?? null,
      kind: input.kind ?? null,
      hybridEligible,
      indexGeneration: indexState?.generation ?? null,
      space: indexState?.space ?? null,
      model: indexState?.model ?? null,
      dimensions: indexState?.dimensions ?? null,
      retrievalGeneration,
      configRevision: this.configRevision,
    });
    if (this.cache) {
      const cached = await this.cache.get(cacheKey);
      if (cached !== null) {
        const current = await this.store.currentRetrievalGeneration(
          input.sandboxId,
        );
        if (current === retrievalGeneration) {
          const payload = JSON.parse(cached) as Omit<
            KnowledgeSearchOutcome,
            'queryId'
          >;
          const visible =
            payload.chunks.length === 0
              ? []
              : await this.store.visibleChunkIds({
                  sandboxId: input.sandboxId,
                  ids: payload.chunks.map((chunk) => chunk.id),
                  effectiveAt,
                  now: new Date().toISOString(),
                  ...(input.policyId === undefined
                    ? {}
                    : { policyId: input.policyId }),
                  ...(input.kind === undefined ? {} : { kind: input.kind }),
                });
          if (visible.length === payload.chunks.length) {
            return { ...payload, queryId: randomUUID() };
          }
        }
      }
    }

    const filters = {
      sandboxId: input.sandboxId,
      effectiveAt,
      ...(input.policyId === undefined ? {} : { policyId: input.policyId }),
      ...(input.kind === undefined ? {} : { kind: input.kind }),
    };
    const ftsRows = await this.store.searchFts({
      ...filters,
      query,
      limit: RRF_CANDIDATES,
    });

    let mode: 'lexical' | 'hybrid' = 'lexical';
    let fallbackReason: string | null = null;
    let vectorRows: KnowledgeSearchRow[] = [];
    if (indexState === null) {
      fallbackReason = 'no-active-index-generation';
    } else if (!this.embedder || input.budgetAccountId === undefined) {
      fallbackReason = 'query-embedding-not-authorized';
    } else {
      try {
        const embeddings = await this.embedder.embed({
          texts: [query],
          budgetAccountId: input.budgetAccountId,
          workflowRunId: input.workflowRunId ?? null,
        });
        const embedding = embeddings[0];
        if (
          embedding &&
          embedding.space === indexState.space &&
          embedding.model === indexState.model &&
          embedding.dimensions === indexState.dimensions
        ) {
          assertEmbeddingVector(embedding.vector, indexState.dimensions);
          vectorRows = await this.store.searchVector({
            ...filters,
            vector: embedding.vector,
            indexGeneration: indexState.generation,
            space: indexState.space,
            model: indexState.model,
            dimensions: indexState.dimensions,
            limit: RRF_CANDIDATES,
          });
          mode = 'hybrid';
        } else {
          fallbackReason = 'embedding-identity-mismatch';
        }
      } catch (error) {
        mode = 'lexical';
        vectorRows = [];
        fallbackReason = `embedding-unavailable: ${
          error instanceof Error ? error.message : 'embedding request failed'
        }`.slice(0, 500);
      }
    }

    const chunks =
      mode === 'hybrid'
        ? chunksFromRows(reciprocalRankFusion(ftsRows, vectorRows, limit))
        : chunksFromRows(
            ftsRows.slice(0, limit).map((row) => ({ row, score: row.score })),
          );
    const outcome = {
      mode,
      chunks,
      noEvidence: chunks.length === 0,
      fallbackReason: mode === 'hybrid' ? null : fallbackReason,
    };
    if (this.cache) {
      await this.cache.set(
        cacheKey,
        JSON.stringify(outcome),
        CACHE_TTL_SECONDS,
      );
    }
    return { ...outcome, queryId: randomUUID() };
  }
}
