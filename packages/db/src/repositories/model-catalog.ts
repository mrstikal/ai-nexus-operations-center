import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { NexusDb } from '../connection.js';

export interface ModelCatalogSnapshotRecord {
  readonly id: string;
  readonly sandboxId: string;
  readonly revision: string;
  readonly contentHash: string;
  readonly checkedAt: string;
  readonly expiresAt: string;
  readonly providerConstraints: readonly string[];
  readonly payload: unknown;
  readonly source: 'admin-import';
  readonly importedBy: string;
  readonly importedAt: string;
}

export interface ModelCatalogStore {
  latestForSandbox(sandboxId: string): Promise<ModelCatalogSnapshotRecord | null>;
  findByHash(
    sandboxId: string,
    contentHash: string,
  ): Promise<ModelCatalogSnapshotRecord | null>;
  findByRevision(
    sandboxId: string,
    revision: string,
  ): Promise<ModelCatalogSnapshotRecord | null>;
  save(input: {
    readonly sandboxId: string;
    readonly revision: string;
    readonly contentHash: string;
    readonly checkedAt: string;
    readonly expiresAt: string;
    readonly providerConstraints: readonly string[];
    readonly payload: unknown;
    readonly source: 'admin-import';
    readonly importedBy: string;
  }): Promise<ModelCatalogSnapshotRecord>;
}

interface Row {
  [key: string]: unknown;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function toRecord(row: Row): ModelCatalogSnapshotRecord {
  return {
    id: String(row['id']),
    sandboxId: String(row['sandbox_id']),
    revision: String(row['revision']),
    contentHash: String(row['content_hash']),
    checkedAt: iso(row['checked_at']) ?? '',
    expiresAt: iso(row['expires_at']) ?? '',
    providerConstraints: Array.isArray(row['provider_constraints'])
      ? (row['provider_constraints'] as string[])
      : [],
    payload: row['payload'],
    source: 'admin-import',
    importedBy: String(row['imported_by']),
    importedAt: iso(row['imported_at']) ?? '',
  };
}

/** Persistence for reviewed model catalog snapshots (F82). */
export function createModelCatalogStore(db: NexusDb): ModelCatalogStore {
  return {
    async latestForSandbox(sandboxId) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_catalog_snapshots
        WHERE sandbox_id = ${sandboxId}
        ORDER BY imported_at DESC, id DESC
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async findByHash(sandboxId, contentHash) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_catalog_snapshots
        WHERE sandbox_id = ${sandboxId} AND content_hash = ${contentHash}
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async findByRevision(sandboxId, revision) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_catalog_snapshots
        WHERE sandbox_id = ${sandboxId} AND revision = ${revision}
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async save(input) {
      const id = randomUUID();
      const result = await db.execute(sql`
        INSERT INTO nexus.model_catalog_snapshots (
          id, sandbox_id, revision, content_hash, checked_at, expires_at,
          provider_constraints, payload, source, imported_by
        ) VALUES (
          ${id}, ${input.sandboxId}, ${input.revision}, ${input.contentHash},
          ${input.checkedAt}::date, ${input.expiresAt}::date,
          ${JSON.stringify(input.providerConstraints)}::jsonb,
          ${JSON.stringify(input.payload)}::jsonb, ${input.source}, ${input.importedBy}
        )
        ON CONFLICT (sandbox_id, content_hash) DO NOTHING
        RETURNING *
      `);
      const insertRows = result.rows as Row[];
      if (insertRows[0]) {
        return toRecord(insertRows[0]);
      }
      const existing = await db.execute(sql`
        SELECT * FROM nexus.model_catalog_snapshots
        WHERE sandbox_id = ${input.sandboxId} AND content_hash = ${input.contentHash}
        LIMIT 1
      `);
      const row = (existing.rows as Row[])[0];
      if (!row) {
        throw new Error('The model catalog snapshot was not stored');
      }
      return toRecord(row);
    },
  };
}
