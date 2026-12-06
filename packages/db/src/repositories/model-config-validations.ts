import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type { NexusDb } from '../connection.js';

export type ModelConfigStatus =
  | 'candidate'
  | 'validating'
  | 'ready'
  | 'rejected'
  | 'active'
  | 'retired';

export interface ModelConfigValidationRecord {
  readonly id: string;
  readonly sandboxId: string;
  readonly configRevision: string;
  readonly configHash: string;
  readonly mode: 'replay' | 'live';
  readonly status: ModelConfigStatus;
  readonly keyConfigured: boolean;
  readonly configContent: unknown;
  readonly routeChecks: unknown;
  readonly privacyZdrOnly: boolean;
  readonly privacyAttestedAt: string | null;
  readonly privacyAttestedBy: string | null;
  readonly privacyAttestationSource: string | null;
  readonly expiresAt: string | null;
  readonly validatedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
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

function toRecord(row: Row): ModelConfigValidationRecord {
  return {
    id: String(row['id']),
    sandboxId: String(row['sandbox_id']),
    configRevision: String(row['config_revision']),
    configHash: String(row['config_hash']),
    mode: String(row['mode']) as 'replay' | 'live',
    status: String(row['status']) as ModelConfigStatus,
    keyConfigured: row['key_configured'] === true,
    configContent: row['config_content'],
    routeChecks: row['route_checks'],
    privacyZdrOnly: row['privacy_zdr_only'] === true,
    privacyAttestedAt: iso(row['privacy_attested_at']),
    privacyAttestedBy:
      typeof row['privacy_attested_by'] === 'string' ? row['privacy_attested_by'] : null,
    privacyAttestationSource:
      typeof row['privacy_attestation_source'] === 'string'
        ? row['privacy_attestation_source']
        : null,
    expiresAt: iso(row['expires_at']),
    validatedAt: iso(row['validated_at']),
    createdAt: iso(row['created_at']) ?? '',
    updatedAt: iso(row['updated_at']) ?? '',
    version: Number(row['version']),
  };
}

export interface ModelConfigValidationStore {
  saveCandidate(input: {
    readonly sandboxId: string;
    readonly configRevision: string;
    readonly mode: 'replay' | 'live';
    readonly configContent: unknown;
  }): Promise<ModelConfigValidationRecord>;
  findByIdentity(input: {
    readonly sandboxId: string;
    readonly configRevision: string;
    readonly configHash: string;
  }): Promise<ModelConfigValidationRecord | null>;
  latestForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
  listCandidates(
    sandboxId: string,
    limit: number,
  ): Promise<readonly ModelConfigValidationRecord[]>;
  activeForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
  markValidating(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
  }): Promise<ModelConfigValidationRecord | null>;
  completeValidation(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly status: 'ready' | 'rejected';
    readonly keyConfigured: boolean;
    readonly routeChecks: unknown;
    readonly expiresAt: string | null;
  }): Promise<ModelConfigValidationRecord | null>;
  attestPrivacy(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly actorId: string;
    readonly source: string;
    readonly zdrOnly: boolean;
  }): Promise<ModelConfigValidationRecord | null>;
  activate(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
  }): Promise<ModelConfigValidationRecord | null>;
  retire(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
  }): Promise<ModelConfigValidationRecord | null>;
}

export function createModelConfigValidationStore(
  db: NexusDb,
): ModelConfigValidationStore {  return {
    async saveCandidate(input) {
      const configHash = canonicalJsonSha256(input.configContent);
      const existing = await db.execute(sql`
        SELECT * FROM nexus.model_config_validations
        WHERE sandbox_id = ${input.sandboxId}
          AND config_revision = ${input.configRevision}
          AND config_hash = ${configHash}
        LIMIT 1
      `);
      const existingRow = (existing.rows as Row[])[0];
      if (existingRow) {
        return toRecord(existingRow);
      }
      const id = randomUUID();
      const result = await db.execute(sql`
        INSERT INTO nexus.model_config_validations (
          id, sandbox_id, config_revision, config_hash, mode, status,
          config_content, route_checks, privacy_zdr_only, version,
          created_at, updated_at
        ) VALUES (
          ${id}, ${input.sandboxId}, ${input.configRevision}, ${configHash},
          ${input.mode}, 'candidate', ${JSON.stringify(input.configContent)}::jsonb,
          '[]'::jsonb, false, 1, clock_timestamp(), clock_timestamp()
        )
        RETURNING *
      `);
      return toRecord((result.rows as Row[])[0]!);
    },

    async findByIdentity(input) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_config_validations
        WHERE sandbox_id = ${input.sandboxId}
          AND config_revision = ${input.configRevision}
          AND config_hash = ${input.configHash}
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async latestForSandbox(sandboxId) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_config_validations
        WHERE sandbox_id = ${sandboxId}
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async listCandidates(sandboxId, limit) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_config_validations
        WHERE sandbox_id = ${sandboxId}
          AND (
            status = 'candidate'
            OR (
              status = 'validating'
              AND updated_at < clock_timestamp() - interval '2 minutes'
            )
          )
        ORDER BY created_at ASC, id ASC
        LIMIT ${limit}
      `);
      return (result.rows as Row[]).map(toRecord);
    },

    async activeForSandbox(sandboxId) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_config_validations
        WHERE sandbox_id = ${sandboxId} AND status = 'active'
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async markValidating(input) {
      const result = await db.execute(sql`
        UPDATE nexus.model_config_validations
        SET status = 'validating',
            version = version + 1,
            updated_at = clock_timestamp()
        WHERE id = ${input.id}
          AND sandbox_id = ${input.sandboxId}
          AND status = 'candidate'
          AND version = ${input.expectedVersion}
        RETURNING *
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async completeValidation(input) {
      const result = await db.execute(sql`
        UPDATE nexus.model_config_validations
        SET status = ${input.status},
            key_configured = ${input.keyConfigured},
            route_checks = ${JSON.stringify(input.routeChecks)}::jsonb,
            expires_at = ${input.expiresAt},
            validated_at = clock_timestamp(),
            version = version + 1,
            updated_at = clock_timestamp()
        WHERE id = ${input.id}
          AND sandbox_id = ${input.sandboxId}
          AND status = 'validating'
          AND version = ${input.expectedVersion}
        RETURNING *
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async attestPrivacy(input) {
      const result = await db.execute(sql`
        UPDATE nexus.model_config_validations
        SET privacy_zdr_only = ${input.zdrOnly},
            privacy_attested_at = clock_timestamp(),
            privacy_attested_by = ${input.actorId},
            privacy_attestation_source = ${input.source},
            version = version + 1,
            updated_at = clock_timestamp()
        WHERE id = ${input.id}
          AND sandbox_id = ${input.sandboxId}
          AND version = ${input.expectedVersion}
          AND status IN ('candidate', 'validating', 'ready', 'rejected')
        RETURNING *
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async activate(input) {
      const result = await db.execute(sql`
        UPDATE nexus.model_config_validations
        SET status = 'active',
            version = version + 1,
            updated_at = clock_timestamp()
        WHERE id = ${input.id}
          AND sandbox_id = ${input.sandboxId}
          AND status = 'ready'
          AND version = ${input.expectedVersion}
          AND privacy_zdr_only = true
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
          AND NOT EXISTS (
            SELECT 1 FROM nexus.model_config_validations AS active
            WHERE active.sandbox_id = ${input.sandboxId}
              AND active.status = 'active'
              AND active.id <> ${input.id}
          )
        RETURNING *
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },

    async retire(input) {
      const result = await db.execute(sql`
        UPDATE nexus.model_config_validations
        SET status = 'retired',
            version = version + 1,
            updated_at = clock_timestamp()
        WHERE id = ${input.id}
          AND sandbox_id = ${input.sandboxId}
          AND status = 'active'
          AND version = ${input.expectedVersion}
        RETURNING *
      `);
      const row = (result.rows as Row[])[0];
      return row ? toRecord(row) : null;
    },
  };
}

/**
 * F50 admin candidate creation. The API role has no direct INSERT and no UPDATE
 * of the lifecycle/key/route/expiry columns on the validation table (it keeps
 * only the migration-0019 privacy-attestation column UPDATE); this store calls
 * the narrow SECURITY DEFINER function that fixes the status to `candidate`,
 * clears key/privacy/route/expiry metadata and ignores an identical identity.
 */
export function createAdminModelCandidateStore(
  db: NexusDb,
): Pick<ModelConfigValidationStore, 'saveCandidate'> {
  return {
    async saveCandidate(input) {
      const configHash = canonicalJsonSha256(input.configContent);
      await db.execute(sql`
        SELECT nexus.f50_store_model_candidate(
          ${randomUUID()}::uuid,
          ${input.sandboxId}::uuid,
          ${input.configRevision}::text,
          ${configHash}::text,
          ${input.mode}::text,
          ${JSON.stringify(input.configContent)}::jsonb,
          '[]'::jsonb
        )
      `);
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_config_validations
        WHERE sandbox_id = ${input.sandboxId}
          AND config_revision = ${input.configRevision}
          AND config_hash = ${configHash}
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      if (!row) {
        throw new Error('The model candidate was not stored');
      }
      return toRecord(row);
    },
  };
}

export interface RuntimeCapabilitiesSource {
  activeSandbox(): Promise<{ readonly id: string; readonly businessDate: string } | null>;
  latestValidation(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
}

export function createRuntimeCapabilitiesStore(
  db: NexusDb,
): RuntimeCapabilitiesSource {
  const validations = createModelConfigValidationStore(db);
  return {
    async activeSandbox() {
      const result = await db.execute(sql`
        SELECT sandbox.id, sandbox.business_effective_at
        FROM nexus.active_sandbox AS active
        JOIN nexus.sandboxes AS sandbox ON sandbox.id = active.sandbox_id
        WHERE active.singleton = true AND sandbox.status = 'active'
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      if (!row) {
        return null;
      }
      return {
        id: String(row['id']),
        businessDate: iso(row['business_effective_at']) ?? '',
      };
    },
    async latestValidation(sandboxId) {
      // Runtime readiness must reflect the active revision, not a newer
      // candidate. Fall back to the newest row only when nothing is active so
      // the UI can still explain a pending/rejected preflight.
      return (
        (await validations.activeForSandbox(sandboxId)) ??
        validations.latestForSandbox(sandboxId)
      );
    },
  };
}
