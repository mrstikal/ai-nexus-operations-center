import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type {
  ActiveIndexState,
  KnowledgeHybridStore,
} from '@nexus/application/knowledge/hybrid-retriever';
import type {
  EmbeddingChunk,
  EmbeddingJobStore,
} from '@nexus/application/knowledge/embedding-jobs';
import type {
  IndexState,
} from '@nexus/application/knowledge/index-generation';
import type { KnowledgeSearchRow } from '@nexus/application/knowledge/lexical-retriever';
import type { NexusDb } from '../connection.js';
import { createKnowledgeStore } from './knowledge.js';

interface Row {
  [key: string]: unknown;
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

// The driver serializes a JS array parameter as a bare string for `ANY($1)`,
// so build an explicit Postgres array literal instead. Selection ids are
// UUID-validated before they reach this store.
function uuidArrayLiteral(ids: readonly string[]): string {
  return `{${ids.map((id) => `"${id.replaceAll('"', '')}"`).join(',')}}`;
}

function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

function indexState(row: Row): IndexState {
  const active =
    row['active_generation'] === null || row['active_generation'] === undefined
      ? null
      : {
          space: String(row['active_space']),
          model: String(row['active_model']),
          dimensions: Number(row['active_dimensions']),
        };
  const building =
    row['building_space'] === null || row['building_space'] === undefined
      ? null
      : {
          space: String(row['building_space']),
          model: String(row['building_model']),
          dimensions: Number(row['building_dimensions']),
        };
  return {
    sandboxId: String(row['sandbox_id']),
    activeGeneration:
      row['active_generation'] === null ||
      row['active_generation'] === undefined
        ? null
        : Number(row['active_generation']),
    buildingGeneration:
      row['building_generation'] === null ||
      row['building_generation'] === undefined
        ? null
        : Number(row['building_generation']),
    active,
    building,
  };
}

export interface KnowledgeVectorStore
  extends KnowledgeHybridStore,
    EmbeddingJobStore {}

export function createKnowledgeVectorStore(db: NexusDb): KnowledgeVectorStore {
  const lexical = createKnowledgeStore(db);

  async function getState(sandboxId: string): Promise<IndexState | null> {
    const rows = asRows<Row>(
      await db.execute(sql`
        SELECT sandbox_id, active_generation, building_generation,
               active_space, active_model, active_dimensions,
               building_space, building_model, building_dimensions
        FROM nexus.knowledge_index_state
        WHERE sandbox_id = ${sandboxId}
        LIMIT 1
      `),
    );
    const row = rows[0];
    return row ? indexState(row) : null;
  }

  return {
    async currentRetrievalGeneration(sandboxId) {
      const rows = asRows<{ generation: number }>(
        await db.execute(sql`
          SELECT generation
          FROM nexus.knowledge_retrieval_state
          WHERE sandbox_id = ${sandboxId}
          LIMIT 1
        `),
      );
      return rows[0]?.generation ?? 1;
    },

    async activeIndexState(sandboxId): Promise<ActiveIndexState | null> {
      const state = await getState(sandboxId);
      if (
        !state ||
        state.activeGeneration === null ||
        state.active === null
      ) {
        return null;
      }
      return {
        generation: state.activeGeneration,
        space: state.active.space,
        model: state.active.model,
        dimensions: state.active.dimensions,
      };
    },

    getState,

    async startBuilding(input) {
      const existing = await getState(input.sandboxId);
      if (!existing) {
        const rows = asRows<Row>(
          await db.execute(sql`
            INSERT INTO nexus.knowledge_index_state (
              sandbox_id, active_generation, active_space, active_model,
              active_dimensions, building_generation, building_space,
              building_model, building_dimensions, updated_at
            ) VALUES (
              ${input.sandboxId}, NULL, NULL, NULL, NULL,
              ${input.generation}, ${input.identity.space},
              ${input.identity.model}, ${input.identity.dimensions},
              clock_timestamp()
            )
            ON CONFLICT (sandbox_id) DO NOTHING
            RETURNING *
          `),
        );
        const row = rows[0];
        if (row) {
          return indexState(row);
        }
      }
      const rows = asRows<Row>(
        await db.execute(sql`
          UPDATE nexus.knowledge_index_state
          SET building_generation = ${input.generation},
              building_space = ${input.identity.space},
              building_model = ${input.identity.model},
              building_dimensions = ${input.identity.dimensions},
              updated_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId}
          RETURNING *
        `),
      );
      const row = rows[0];
      if (!row) {
        throw new Error('Knowledge index state could not be started');
      }
      return indexState(row);
    },

    async activate(input) {
      const rows = asRows<Row>(
        await db.execute(sql`
          UPDATE nexus.knowledge_index_state
          SET active_generation = building_generation,
              active_space = building_space,
              active_model = building_model,
              active_dimensions = building_dimensions,
              building_generation = NULL,
              building_space = NULL,
              building_model = NULL,
              building_dimensions = NULL,
              updated_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId}
            AND building_generation = ${input.generation}
          RETURNING *
        `),
      );
      const row = rows[0];
      return row ? indexState(row) : null;
    },

    async pendingChunks(input): Promise<EmbeddingChunk[]> {
      const rows = asRows<{
        id: string;
        text: string;
        content_sha256: string;
      }>(
        await db.execute(sql`
          SELECT c.id, c.text, c.content_sha256
          FROM nexus.knowledge_chunks c
          JOIN nexus.knowledge_versions v
            ON v.sandbox_id = c.sandbox_id
           AND v.id = c.document_version_id
          LEFT JOIN nexus.knowledge_chunk_embeddings e
            ON e.sandbox_id = c.sandbox_id
           AND e.chunk_id = c.id
           AND e.index_generation = ${input.generation}
          WHERE c.sandbox_id = ${input.sandboxId}
            AND v.state = 'published'
            AND c.evidence_id IS NOT NULL
            AND e.id IS NULL
            ${
              input.documentIds === undefined
                ? sql``
                : sql`AND v.document_id = ANY(${uuidArrayLiteral(input.documentIds)}::uuid[])`
            }
          ORDER BY c.id ASC
          LIMIT ${input.limit}
        `),
      );
      return rows.map((row) => ({
        id: row.id,
        text: row.text,
        contentSha256: row.content_sha256,
      }));
    },

    async countPending(input) {
      const rows = asRows<{ count: number }>(
        await db.execute(sql`
          SELECT count(*)::int AS count
          FROM nexus.knowledge_chunks c
          JOIN nexus.knowledge_versions v
            ON v.sandbox_id = c.sandbox_id
           AND v.id = c.document_version_id
          LEFT JOIN nexus.knowledge_chunk_embeddings e
            ON e.sandbox_id = c.sandbox_id
           AND e.chunk_id = c.id
           AND e.index_generation = ${input.generation}
          WHERE c.sandbox_id = ${input.sandboxId}
            AND v.state = 'published'
            AND c.evidence_id IS NOT NULL
            AND e.id IS NULL
            ${
              input.documentIds === undefined
                ? sql``
                : sql`AND v.document_id = ANY(${uuidArrayLiteral(input.documentIds)}::uuid[])`
            }
        `),
      );
      return rows[0]?.count ?? 0;
    },

    async saveEmbeddings(input) {
      for (const item of input.items) {
        await db.execute(sql`
          INSERT INTO nexus.knowledge_chunk_embeddings (
            id, sandbox_id, chunk_id, index_generation, space, model, dimensions,
            embedding, content_sha256, created_at
          ) VALUES (
            ${randomUUID()}, ${input.sandboxId}, ${item.chunkId},
            ${input.generation}, ${input.space}, ${input.model},
            ${input.dimensions}, ${vectorLiteral(item.vector)}::vector,
            ${item.contentSha256}, clock_timestamp()
          )
          ON CONFLICT (sandbox_id, chunk_id, index_generation) DO NOTHING
        `);
      }
    },

    async searchFts(input): Promise<KnowledgeSearchRow[]> {
      return lexical.searchChunks({
        sandboxId: input.sandboxId,
        query: input.query,
        limit: input.limit,
        effectiveAt: input.effectiveAt,
        ...(input.policyId === undefined ? {} : { policyId: input.policyId }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
      });
    },

    async searchVector(input): Promise<KnowledgeSearchRow[]> {
      const effectiveAt = new Date(input.effectiveAt);
      const result = await db.transaction(async (tx) => {
        // HNSW filters are applied after the graph scan, so a selective
        // sandbox/generation filter would otherwise under-fill the candidate
        // list. Iterative scan keeps walking the graph until LIMIT is met.
        await tx.execute(sql`SET LOCAL hnsw.iterative_scan = 'relaxed_order'`);
        return tx.execute(sql`
          SELECT
            c.id,
            c.document_version_id,
            v.policy_bundle_version,
            c.text,
            c.locator,
            c.evidence_id,
            1 - (e.embedding <=> ${vectorLiteral(input.vector)}::vector) AS score
          FROM nexus.knowledge_chunk_embeddings e
          JOIN nexus.knowledge_chunks c
            ON c.sandbox_id = e.sandbox_id
           AND c.id = e.chunk_id
          JOIN nexus.knowledge_versions v
            ON v.sandbox_id = c.sandbox_id
           AND v.id = c.document_version_id
          JOIN nexus.knowledge_documents d
            ON d.sandbox_id = v.sandbox_id
           AND d.id = v.document_id
          WHERE e.sandbox_id = ${input.sandboxId}
            AND e.index_generation = ${input.indexGeneration}
            AND e.space = ${input.space}
            AND e.model = ${input.model}
            AND e.dimensions = ${input.dimensions}
            AND v.state = 'published'
            AND v.effective_from <= ${effectiveAt}
            AND (v.effective_until IS NULL OR v.effective_until > ${effectiveAt})
            AND c.evidence_id IS NOT NULL
            AND (
              v.source_kind = 'canonical'
              OR EXISTS (
                SELECT 1
                FROM nexus.memory_revisions mr
                JOIN nexus.memory_entries me
                  ON me.sandbox_id = mr.sandbox_id
                 AND me.id = mr.entry_id
                WHERE mr.sandbox_id = v.sandbox_id
                  AND mr.id = v.memory_revision_id
                  AND me.state = 'approved'
                  AND me.current_revision_id = mr.id
                  AND me.review_due_at IS NOT NULL
                  AND me.review_due_at > clock_timestamp()
              )
            )
            ${input.kind === undefined ? sql`AND d.kind <> 'memory'` : sql`AND d.kind = ${input.kind}`}
            ${input.policyId === undefined ? sql`` : sql`AND d.policy_id = ${input.policyId}`}
          ORDER BY e.embedding <=> ${vectorLiteral(input.vector)}::vector ASC,
                   c.id ASC
          LIMIT ${input.limit}
        `);
      });
      const rows = asRows<{
        id: string;
        document_version_id: string;
        policy_bundle_version: string | null;
        text: string;
        locator: unknown;
        score: number | string;
        evidence_id: string;
      }>(result);
      return rows.map((row) => ({
        id: row.id,
        documentVersionId: row.document_version_id,
        policyBundleVersion: row.policy_bundle_version,
        text: row.text,
        locator: row.locator,
        score: Number(row.score ?? 0),
        evidenceId: row.evidence_id,
      }));
    },

    async visibleChunkIds(input): Promise<readonly string[]> {
      if (input.ids.length === 0) {
        return [];
      }
      const effectiveAt = new Date(input.effectiveAt);
      const now = new Date(input.now);
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          SELECT c.id
          FROM nexus.knowledge_chunks AS c
          JOIN nexus.knowledge_versions AS v
            ON v.sandbox_id = c.sandbox_id
           AND v.id = c.document_version_id
          JOIN nexus.knowledge_documents AS d
            ON d.sandbox_id = v.sandbox_id
           AND d.id = v.document_id
          WHERE c.sandbox_id = ${input.sandboxId}
            AND c.id = ANY(${uuidArrayLiteral(input.ids)}::uuid[])
            AND v.state = 'published'
            AND v.effective_from <= ${effectiveAt}
            AND (v.effective_until IS NULL OR v.effective_until > ${effectiveAt})
            AND (
              v.source_kind = 'canonical'
              OR EXISTS (
                SELECT 1
                FROM nexus.memory_revisions mr
                JOIN nexus.memory_entries me
                  ON me.sandbox_id = mr.sandbox_id
                 AND me.id = mr.entry_id
                WHERE mr.sandbox_id = v.sandbox_id
                  AND mr.id = v.memory_revision_id
                  AND me.state = 'approved'
                  AND me.current_revision_id = mr.id
                  AND me.review_due_at IS NOT NULL
                  AND me.review_due_at > ${now}
              )
            )
            ${input.kind === undefined ? sql`AND d.kind <> 'memory'` : sql`AND d.kind = ${input.kind}`}
            ${input.policyId === undefined ? sql`` : sql`AND d.policy_id = ${input.policyId}`}
        `),
      );
      return rows.map((row) => row.id);
    },
  };
}
