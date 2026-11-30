import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { RuntimeLimitConfig, RuntimeLimitRevision } from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type { RuntimeLimitStore } from '@nexus/application/admin/limits';
import type { NexusDb } from '../connection.js';

interface Row {
  [key: string]: unknown;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function parseConfig(value: unknown): RuntimeLimitConfig {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Stored runtime limit configuration is invalid');
  }
  const record = value as Record<string, unknown>;
  return {
    maxActiveMs: Number(record['maxActiveMs']),
    maxStepAttempts: Number(record['maxStepAttempts']),
  };
}

function toRevision(row: Row): RuntimeLimitRevision {
  return {
    id: String(row['id']),
    revision: String(row['revision']),
    status: String(row['status']) as RuntimeLimitRevision['status'],
    config: parseConfig(row['config']),
    createdBy: String(row['created_by']),
    createdAt: iso(row['created_at']) ?? '',
    activatedAt: iso(row['activated_at']),
    retiredAt: iso(row['retired_at']),
    version: Number(row['version']),
  };
}

export function createRuntimeLimitStore(db: NexusDb): RuntimeLimitStore {
  return {
    async createCandidate(input) {
      const hash = canonicalJsonSha256(input.config);
      const existing = await db.execute(sql`
        SELECT * FROM nexus.runtime_limit_revisions
        WHERE sandbox_id = ${input.sandboxId} AND revision = ${input.revision}
        LIMIT 1
      `);
      const existingRow = (existing.rows as Row[])[0];
      if (existingRow) {
        return {
          revision: toRevision(existingRow),
          created: false,
          conflict: String(existingRow['config_hash']) !== hash,
        };
      }
      const id = randomUUID();
      try {
        const result = await db.execute(sql`
          INSERT INTO nexus.runtime_limit_revisions (
            id, sandbox_id, revision, config, config_hash, status, created_by,
            created_at, updated_at, version
          ) VALUES (
            ${id}, ${input.sandboxId}, ${input.revision}, ${JSON.stringify(input.config)}::jsonb,
            ${hash}, 'candidate', ${input.actorId},
            clock_timestamp(), clock_timestamp(), 1
          )
          RETURNING *
        `);
        return {
          revision: toRevision((result.rows as Row[])[0]!),
          created: true,
          conflict: false,
        };
      } catch (error) {
        const raced = await db.execute(sql`
          SELECT * FROM nexus.runtime_limit_revisions
          WHERE sandbox_id = ${input.sandboxId} AND revision = ${input.revision}
          LIMIT 1
        `);
        const racedRow = (raced.rows as Row[])[0];
        if (!racedRow) {
          throw error;
        }
        return {
          revision: toRevision(racedRow),
          created: false,
          conflict: String(racedRow['config_hash']) !== hash,
        };
      }
    },

    async list(sandboxId, limit) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.runtime_limit_revisions
        WHERE sandbox_id = ${sandboxId}
        ORDER BY created_at DESC, id DESC
        LIMIT ${Math.max(1, Math.min(limit, 20))}
      `);
      return (result.rows as Row[]).map(toRevision);
    },

    async active(sandboxId) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.runtime_limit_revisions
        WHERE sandbox_id = ${sandboxId} AND status = 'active'
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRevision(row) : null;
    },

    async activate(input) {
      return db.transaction(async (tx) => {
        // Serialize activations for one sandbox without requiring a lock on the
        // sandbox table, which the API role does not own.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${input.sandboxId}))`);
        const candidate = await tx.execute(sql`
          SELECT * FROM nexus.runtime_limit_revisions
          WHERE id = ${input.id}
            AND sandbox_id = ${input.sandboxId}
            AND status = 'candidate'
            AND version = ${input.expectedVersion}
          LIMIT 1
        `);
        const candidateRow = (candidate.rows as Row[])[0];
        if (!candidateRow) {
          return null;
        }
        await tx.execute(sql`
          UPDATE nexus.runtime_limit_revisions
          SET status = 'retired',
              retired_at = clock_timestamp(),
              updated_at = clock_timestamp(),
              version = version + 1
          WHERE sandbox_id = ${input.sandboxId} AND status = 'active'
        `);
        const updated = await tx.execute(sql`
          UPDATE nexus.runtime_limit_revisions
          SET status = 'active',
              activated_at = clock_timestamp(),
              updated_at = clock_timestamp(),
              version = version + 1
          WHERE id = ${input.id}
            AND sandbox_id = ${input.sandboxId}
            AND status = 'candidate'
            AND version = ${input.expectedVersion}
          RETURNING *
        `);
        const row = (updated.rows as Row[])[0];
        return row ? toRevision(row) : null;
      });
    },
  };
}
