import { sql } from 'drizzle-orm';
import {
  check,
  customType,
  foreignKey,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sandboxes } from './cases.js';
import { knowledgeChunks } from './knowledge.js';

export const nexusSchema = pgSchema('nexus');

/** pgvector column; the extension is installed in the nexus schema. */
export const vector1536 = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'vector(1536)';
  },
});

export const knowledgeIndexState = nexusSchema.table(
  'knowledge_index_state',
  {
    sandboxId: uuid('sandbox_id')
      .primaryKey()
      .references(() => sandboxes.id),
    activeGeneration: integer('active_generation'),
    activeSpace: text('active_space'),
    activeModel: text('active_model'),
    activeDimensions: integer('active_dimensions'),
    buildingGeneration: integer('building_generation'),
    buildingSpace: text('building_space'),
    buildingModel: text('building_model'),
    buildingDimensions: integer('building_dimensions'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      'knowledge_index_state_active_identity_check',
      sql`(${table.activeGeneration} IS NULL
          AND ${table.activeSpace} IS NULL
          AND ${table.activeModel} IS NULL
          AND ${table.activeDimensions} IS NULL)
        OR (${table.activeGeneration} BETWEEN 1 AND 2147483647
          AND length(${table.activeSpace}) BETWEEN 1 AND 100
          AND length(${table.activeModel}) BETWEEN 1 AND 200
          AND ${table.activeDimensions} = 1536)`,
    ),
    check(
      'knowledge_index_state_building_identity_check',
      sql`(${table.buildingGeneration} IS NULL
          AND ${table.buildingSpace} IS NULL
          AND ${table.buildingModel} IS NULL
          AND ${table.buildingDimensions} IS NULL)
        OR (${table.buildingGeneration} BETWEEN 1 AND 2147483647
          AND length(${table.buildingSpace}) BETWEEN 1 AND 100
          AND length(${table.buildingModel}) BETWEEN 1 AND 200
          AND ${table.buildingDimensions} = 1536)`,
    ),
    check(
      'knowledge_index_state_building_order_check',
      sql`${table.buildingGeneration} IS NULL
        OR ${table.activeGeneration} IS NULL
        OR ${table.buildingGeneration} > ${table.activeGeneration}`,
    ),
    check(
      'knowledge_index_state_present_check',
      sql`${table.activeGeneration} IS NOT NULL
        OR ${table.buildingGeneration} IS NOT NULL`,
    ),
  ],
);

export const knowledgeChunkEmbeddings = nexusSchema.table(
  'knowledge_chunk_embeddings',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    chunkId: uuid('chunk_id').notNull(),
    indexGeneration: integer('index_generation').notNull(),
    space: text('space').notNull(),
    model: text('model').notNull(),
    dimensions: integer('dimensions').notNull(),
    embedding: vector1536('embedding').notNull(),
    contentSha256: text('content_sha256').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('knowledge_chunk_embeddings_chunk_key').on(
      table.sandboxId,
      table.chunkId,
      table.indexGeneration,
    ),
    index('knowledge_chunk_embeddings_hnsw_idx').using(
      'hnsw',
      sql`${table.embedding} vector_cosine_ops`,
    ),
    index('knowledge_chunk_embeddings_lookup_idx').on(
      table.sandboxId,
      table.indexGeneration,
      table.space,
      table.model,
      table.dimensions,
    ),
    foreignKey({
      columns: [table.sandboxId, table.chunkId],
      foreignColumns: [knowledgeChunks.sandboxId, knowledgeChunks.id],
    }),
    check(
      'knowledge_chunk_embeddings_generation_check',
      sql`${table.indexGeneration} BETWEEN 1 AND 2147483647`,
    ),
    check(
      'knowledge_chunk_embeddings_identity_check',
      sql`length(${table.space}) BETWEEN 1 AND 100
        AND length(${table.model}) BETWEEN 1 AND 200
        AND ${table.dimensions} = 1536`,
    ),
    check(
      'knowledge_chunk_embeddings_hash_check',
      sql`${table.contentSha256} ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);
