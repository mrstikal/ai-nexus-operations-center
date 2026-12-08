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
  readonly privacyAttestedConfigHash: string | null;
  readonly expiresAt: string | null;
  readonly validatedAt: string | null;
  readonly activatedAt: string | null;
  readonly retiredAt: string | null;
  readonly catalogRevision: string | null;
  readonly catalogHash: string | null;
  readonly catalogCheckedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export type ModelValidationAttemptOutcome = 'validating' | 'ready' | 'rejected' | 'abandoned';

export interface ModelValidationAttemptRecord {
  readonly id: string;
  readonly validationId: string;
  readonly sandboxId: string;
  readonly attempt: number;
  readonly configRevision: string;
  readonly configHash: string;
  readonly workerId: string;
  readonly outcome: ModelValidationAttemptOutcome;
  readonly keyConfigured: boolean;
  readonly routeChecks: unknown;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface ModelRuntimeSignalRecord {
  readonly sandboxId: string;
  readonly workerAvailable: boolean;
  readonly keyConfigured: boolean;
  readonly liveReady: boolean;
  readonly configRevision: string | null;
  readonly configHash: string | null;
  readonly observedAt: string;
}

export type ModelLifecycleAction = 'attest' | 'activate' | 'retire' | 'retry';

export interface ModelLifecycleOperationRecord {
  readonly action: ModelLifecycleAction;
  readonly status: ModelConfigStatus;
  readonly version: number;
  readonly appliedAt: string;
  readonly idempotent: boolean;
}

export interface ModelLifecycleCommandResult {
  readonly idempotent: boolean;
  readonly operation: ModelLifecycleOperationRecord;
  readonly validation: ModelConfigValidationRecord;
}

export class ModelLifecycleCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ModelLifecycleCommandError';
  }
}

function lifecycleError(error: unknown): never {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const message = current instanceof Error ? current.message : '';
    const match = /F81:([A-Z_]+):(.*)$/.exec(message);
    if (match) {
      throw new ModelLifecycleCommandError(match[1]!, match[2] ?? message);
    }
    current = (current as { cause?: unknown }).cause;
  }
  throw error;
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
    privacyAttestedConfigHash:
      typeof row['privacy_attested_config_hash'] === 'string'
        ? row['privacy_attested_config_hash']
        : null,
    expiresAt: iso(row['expires_at']),
    validatedAt: iso(row['validated_at']),
    activatedAt: iso(row['activated_at']),
    retiredAt: iso(row['retired_at']),
    catalogRevision:
      typeof row['catalog_revision'] === 'string' ? row['catalog_revision'] : null,
    catalogHash: typeof row['catalog_hash'] === 'string' ? row['catalog_hash'] : null,
    catalogCheckedAt: iso(row['catalog_checked_at']),
    createdAt: iso(row['created_at']) ?? '',
    updatedAt: iso(row['updated_at']) ?? '',
    version: Number(row['version']),
  };
}

function toAttemptRecord(row: Row): ModelValidationAttemptRecord {
  return {
    id: String(row['id']),
    validationId: String(row['validation_id']),
    sandboxId: String(row['sandbox_id']),
    attempt: Number(row['attempt']),
    configRevision: String(row['config_revision']),
    configHash: String(row['config_hash']),
    workerId: String(row['worker_id']),
    outcome: String(row['outcome']) as ModelValidationAttemptOutcome,
    keyConfigured: row['key_configured'] === true,
    routeChecks: row['route_checks'],
    errorCode: typeof row['error_code'] === 'string' ? row['error_code'] : null,
    errorMessage: typeof row['error_message'] === 'string' ? row['error_message'] : null,
    startedAt: iso(row['started_at']) ?? '',
    finishedAt: iso(row['finished_at']),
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
  recentForSandbox(
    sandboxId: string,
    limit: number,
  ): Promise<readonly ModelConfigValidationRecord[]>;
  activeForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
  claimCandidate(input: {
    readonly sandboxId: string;
    readonly limit: number;
  }): Promise<
    (ModelConfigValidationRecord & { readonly previousStatus: ModelConfigStatus }) | null
  >;
  beginAttempt(input: {
    readonly validationId: string;
    readonly sandboxId: string;
    readonly configRevision: string;
    readonly configHash: string;
    readonly workerId: string;
  }): Promise<ModelValidationAttemptRecord>;
  abandonOpenAttempts(validationId: string): Promise<void>;
  recentAttempts(
    sandboxId: string,
    limit: number,
  ): Promise<readonly ModelValidationAttemptRecord[]>;
  writeSignal(input: {
    readonly sandboxId: string;
    readonly keyConfigured: boolean;
    readonly liveReady: boolean;
    readonly configRevision: string | null;
    readonly configHash: string | null;
  }): Promise<void>;
  signalForSandbox(sandboxId: string): Promise<ModelRuntimeSignalRecord | null>;
  executeLifecycleCommand(input: {
    readonly idempotencyKey: string;
    readonly sandboxId: string;
    readonly validationId: string;
    readonly action: ModelLifecycleAction;
    readonly expectedVersion: number;
    readonly expectedConfigHash: string;
    readonly actorId: string;
    readonly source: string | null;
    readonly zdrOnly: boolean;
    readonly requestId: string;
  }): Promise<ModelLifecycleCommandResult>;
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
    readonly catalogRevision?: string | null;
    readonly catalogHash?: string | null;
    readonly catalogCheckedAt?: string | null;
    readonly attemptId?: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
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

    async recentForSandbox(sandboxId, limit) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_config_validations
        WHERE sandbox_id = ${sandboxId}
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit}
      `);
      return (result.rows as Row[]).map(toRecord);
    },

    async claimCandidate(input) {
      const result = await db.execute(sql`
        WITH candidate AS (
          SELECT id, version, status AS previous_status
          FROM nexus.model_config_validations
          WHERE sandbox_id = ${input.sandboxId}
            AND (
              status = 'candidate'
              OR (
                status = 'validating'
                AND updated_at < clock_timestamp() - interval '2 minutes'
              )
            )
          ORDER BY created_at ASC, id ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        UPDATE nexus.model_config_validations AS validation
        SET status = 'validating',
            version = validation.version + 1,
            updated_at = clock_timestamp()
        FROM candidate
        WHERE validation.id = candidate.id
        RETURNING validation.*, candidate.previous_status
      `);
      const row = (result.rows as Row[])[0];
      if (!row) {
        return null;
      }
      return {
        ...toRecord(row),
        previousStatus: String(row['previous_status']) as ModelConfigStatus,
      };
    },

    async beginAttempt(input) {
      const id = randomUUID();
      const result = await db.execute(sql`
        INSERT INTO nexus.model_validation_attempts (
          id, validation_id, sandbox_id, attempt, config_revision, config_hash,
          worker_id, outcome, started_at
        )
        SELECT ${id}, ${input.validationId}, ${input.sandboxId},
               COALESCE(MAX(attempt), 0) + 1, ${input.configRevision}, ${input.configHash},
               ${input.workerId}, 'validating', clock_timestamp()
        FROM nexus.model_validation_attempts
        WHERE validation_id = ${input.validationId}
        RETURNING *
      `);
      return toAttemptRecord((result.rows as Row[])[0]!);
    },

    async abandonOpenAttempts(validationId) {
      await db.execute(sql`
        UPDATE nexus.model_validation_attempts
        SET outcome = 'abandoned',
            finished_at = clock_timestamp(),
            error_code = COALESCE(error_code, 'WORKER_LOST'),
            error_message = COALESCE(error_message, 'The validating worker did not report a result')
        WHERE validation_id = ${validationId} AND finished_at IS NULL
      `);
    },

    async recentAttempts(sandboxId, limit) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_validation_attempts
        WHERE sandbox_id = ${sandboxId}
        ORDER BY started_at DESC, id DESC
        LIMIT ${limit}
      `);
      return (result.rows as Row[]).map(toAttemptRecord);
    },

    async writeSignal(input) {
      await db.execute(sql`
        INSERT INTO nexus.model_runtime_signals (
          sandbox_id, worker_available, key_configured, live_ready,
          config_revision, config_hash, detail, observed_at
        ) VALUES (
          ${input.sandboxId}, true, ${input.keyConfigured}, ${input.liveReady},
          ${input.configRevision}, ${input.configHash}, '{}'::jsonb, clock_timestamp()
        )
        ON CONFLICT (sandbox_id) DO UPDATE
        SET worker_available = excluded.worker_available,
            key_configured = excluded.key_configured,
            live_ready = excluded.live_ready,
            config_revision = excluded.config_revision,
            config_hash = excluded.config_hash,
            detail = excluded.detail,
            observed_at = excluded.observed_at
      `);
    },

    async signalForSandbox(sandboxId) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.model_runtime_signals
        WHERE sandbox_id = ${sandboxId}
        LIMIT 1
      `);
      const row = (result.rows as Row[])[0];
      if (!row) {
        return null;
      }
      return {
        sandboxId: String(row['sandbox_id']),
        workerAvailable: row['worker_available'] === true,
        keyConfigured: row['key_configured'] === true,
        liveReady: row['live_ready'] === true,
        configRevision:
          typeof row['config_revision'] === 'string' ? row['config_revision'] : null,
        configHash: typeof row['config_hash'] === 'string' ? row['config_hash'] : null,
        observedAt: iso(row['observed_at']) ?? '',
      };
    },

    async executeLifecycleCommand(input) {
      let result: Row;
      try {
        const executed = await db.execute(sql`
          SELECT nexus.f81_model_lifecycle_command(
            ${input.idempotencyKey}::uuid,
            ${input.sandboxId}::uuid,
            ${input.validationId}::uuid,
            ${input.action}::text,
            ${input.expectedVersion}::integer,
            ${input.expectedConfigHash}::text,
            ${input.actorId}::text,
            ${input.source}::text,
            ${input.zdrOnly}::boolean,
            ${input.requestId}::text
          ) AS result
        `);
        result = (executed.rows as Row[])[0] ?? {};
      } catch (error) {
        lifecycleError(error);
      }
      const payload = (result['result'] ?? {}) as {
        idempotent?: unknown;
        operation?: Record<string, unknown>;
        validation?: Row;
      };
      const operation = payload.operation ?? {};
      return {
        idempotent: payload.idempotent === true,
        operation: {
          action: String(operation['action'] ?? input.action) as ModelLifecycleAction,
          status: String(operation['status'] ?? '') as ModelConfigStatus,
          version: Number(operation['version'] ?? 0),
          appliedAt: iso(operation['appliedAt']) ?? '',
          idempotent:
            payload.idempotent === true || operation['idempotent'] === true,
        },
        validation: toRecord(payload.validation ?? {}),
      };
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
      const attemptId = input.attemptId ?? null;
      const result = await db.execute(sql`
        WITH updated AS (
          UPDATE nexus.model_config_validations
          SET status = ${input.status},
              key_configured = ${input.keyConfigured},
              route_checks = ${JSON.stringify(input.routeChecks)}::jsonb,
              expires_at = ${input.expiresAt},
              catalog_revision = COALESCE(${input.catalogRevision ?? null}, catalog_revision),
              catalog_hash = COALESCE(${input.catalogHash ?? null}, catalog_hash),
              catalog_checked_at = COALESCE(
                ${input.catalogCheckedAt ?? null}::date,
                catalog_checked_at
              ),
              validated_at = clock_timestamp(),
              version = version + 1,
              updated_at = clock_timestamp()
          WHERE id = ${input.id}
            AND sandbox_id = ${input.sandboxId}
            AND status = 'validating'
            AND version = ${input.expectedVersion}
          RETURNING *
        ),
        attempt AS (
          UPDATE nexus.model_validation_attempts
          SET outcome = ${input.status},
              key_configured = ${input.keyConfigured},
              route_checks = ${JSON.stringify(input.routeChecks)}::jsonb,
              error_code = ${input.errorCode ?? null},
              error_message = ${input.errorMessage ?? null},
              finished_at = clock_timestamp()
          WHERE id = ${attemptId}::uuid
            AND finished_at IS NULL
            AND EXISTS (SELECT 1 FROM updated)
          RETURNING id
        )
        SELECT * FROM updated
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
  workerSignal(sandboxId: string): Promise<ModelRuntimeSignalRecord | null>;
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
    async workerSignal(sandboxId) {
      return validations.signalForSandbox(sandboxId);
    },
  };
}
