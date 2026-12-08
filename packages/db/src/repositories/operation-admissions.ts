import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import type {
  Actor,
  ExecutionContext,
  ExecutionMode,
  ExecutionPreview,
  OperationKind,
} from '@nexus/contracts';
import { ExecutionContextSchema } from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { loadModelConfig, parseModelConfig } from '@nexus/ai/router';
import { resolvePrompt } from '@nexus/ai/prompts';
import type {
  ExecutionConfigRecord,
  OperationAdmissionStore,
  StoredAdmission,
} from '@nexus/application/admission/service';
import type { NexusDb } from '../connection.js';

interface AdmissionRow {
  id: string;
  sandbox_id: string;
  operation_kind: string;
  mode: string;
  state: string;
  config_revision_id: string | null;
  config_revision: string;
  config_hash: string;
  config_content: unknown;
  prompt_hashes: unknown;
  price_identity: string;
  config_expires_at: Date | null;
  hard_cap_microusd: string;
  max_microusd: string;
  input_hash: string;
  preview_hash: string;
  provenance: string;
  actor_kind: string;
  actor_id: string;
  actor_roles: unknown;
  consent_at: Date | null;
  idempotency_key: string | null;
  budget_account_id: string | null;
  created_at: Date;
  admitted_at: Date | null;
  expires_at: Date;
  revoked_at: Date | null;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function mapAdmission(row: AdmissionRow): StoredAdmission {
  return {
    admissionId: row.id,
    sandboxId: row.sandbox_id,
    operationKind: row.operation_kind as OperationKind,
    mode: row.mode as ExecutionMode,
    state: row.state as StoredAdmission['state'],
    config: {
      revisionId: row.config_revision_id,
      configRevision: row.config_revision,
      configHash: row.config_hash,
      configContent: record(row.config_content),
      promptHashes: stringArray(row.prompt_hashes),
      priceIdentity: row.price_identity,
      expiresAt: iso(row.config_expires_at),
    },
    hardCapMicrousd: String(row.hard_cap_microusd),
    maxMicrousd: String(row.max_microusd),
    inputHash: row.input_hash,
    previewHash: row.preview_hash,
    provenance: row.provenance,
    actorKind: row.actor_kind,
    actorId: row.actor_id,
    actorRoles: stringArray(row.actor_roles),
    consentAt: iso(row.consent_at),
    idempotencyKey: row.idempotency_key,
    budgetAccountId: row.budget_account_id,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    admittedAt: iso(row.admitted_at),
    expiresAt: iso(row.expires_at) ?? new Date(0).toISOString(),
    revokedAt: iso(row.revoked_at),
  };
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

/** Shared admission lookup for standalone operation owners (F87). */
export async function findOperationAdmission(
  db: NexusDb,
  sandboxId: string,
  admissionId: string,
): Promise<StoredAdmission | null> {
  const rows = asRows<AdmissionRow>(
    await db.execute(sql`
      SELECT * FROM nexus.operation_admissions
      WHERE sandbox_id = ${sandboxId} AND id = ${admissionId}
      LIMIT 1
    `),
  );
  return rows[0] ? mapAdmission(rows[0]) : null;
}

export interface OperationAdmissionStoreOptions {
  readonly replayConfigPath?: string;
  readonly pricingPath?: string;
}

function promptHashesFor(content: Record<string, unknown>): string[] {
  const config = parseModelConfig(content);
  const hashes = new Set<string>();
  for (const [role, route] of Object.entries(config.roles)) {
    const prompt = resolvePrompt(
      role as Parameters<typeof resolvePrompt>[0],
      route.promptVersion,
    );
    if (prompt) {
      hashes.add(prompt.contentHash);
    }
  }
  return [...hashes].sort();
}

function fileHash(filePath: string): string {
  try {
    return canonicalJsonSha256({ file: readFileSync(filePath, 'utf8') });
  } catch {
    return canonicalJsonSha256({ file: path.basename(filePath), missing: true });
  }
}

export function createOperationAdmissionStore(
  db: NexusDb,
  options: OperationAdmissionStoreOptions = {},
): OperationAdmissionStore {
  const replayConfigPath =
    options.replayConfigPath ?? path.resolve('config/models.default.json');
  const pricingPath =
    options.pricingPath ?? path.resolve('config/pricing.snapshot.json');
  const pricingIdentity = `pricing:${fileHash(pricingPath)}`;

  return {
    async resolveActiveSandbox(): Promise<{ id: string } | null> {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          SELECT sandbox.id
          FROM nexus.active_sandbox AS active
          JOIN nexus.sandboxes AS sandbox ON sandbox.id = active.sandbox_id
          WHERE sandbox.status = 'active'
          LIMIT 1
        `),
      );
      return rows[0] ? { id: rows[0].id } : null;
    },

    async configForMode(
      sandboxId: string,
      mode: ExecutionMode,
    ): Promise<ExecutionConfigRecord | null> {
      if (mode === 'replay') {
        const config = loadModelConfig(replayConfigPath);
        const content = config as unknown as Record<string, unknown>;
        return {
          revisionId: null,
          configRevision: config.revision,
          configHash: canonicalJsonSha256(content),
          configContent: content,
          promptHashes: promptHashesFor(content),
          priceIdentity: pricingIdentity,
          expiresAt: null,
        };
      }
      const rows = asRows<{
        id: string;
        config_revision: string;
        config_hash: string;
        config_content: unknown;
        expires_at: Date | null;
        catalog_hash: string | null;
        catalog_revision: string | null;
      }>(
        await db.execute(sql`
          SELECT id, config_revision, config_hash, config_content, expires_at,
                 catalog_hash, catalog_revision
          FROM nexus.model_config_validations
          WHERE sandbox_id = ${sandboxId}
            AND status = 'active'
            AND mode = 'live'
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      const content = record(row.config_content);
      return {
        revisionId: row.id,
        configRevision: row.config_revision,
        configHash: row.config_hash,
        configContent: content,
        promptHashes: promptHashesFor(content),
        priceIdentity:
          row.catalog_hash !== null
            ? `catalog:${row.catalog_revision ?? 'unknown'}:${row.catalog_hash}`
            : pricingIdentity,
        expiresAt: iso(row.expires_at),
      };
    },

    async insertPreview(input: {
      preview: ExecutionPreview;
      config: ExecutionConfigRecord;
      actor: Actor;
    }): Promise<void> {
      await db.execute(sql`
        INSERT INTO nexus.operation_admissions (
          id, sandbox_id, operation_kind, mode, state,
          config_revision_id, config_revision, config_hash, config_content,
          prompt_hashes, price_identity, config_expires_at, hard_cap_microusd, max_microusd,
          input_hash, preview_hash, provenance, actor_kind, actor_id,
          actor_roles, consent_at, idempotency_key, budget_account_id,
          created_at, admitted_at, expires_at, revoked_at
        ) VALUES (
          ${input.preview.previewId}, ${input.preview.sandboxId},
          ${input.preview.operationKind}, ${input.preview.mode}, 'preview',
          ${input.config.revisionId}, ${input.config.configRevision},
          ${input.config.configHash},
          ${JSON.stringify(input.config.configContent)}::jsonb,
          ${JSON.stringify([...input.config.promptHashes])}::jsonb,
          ${input.config.priceIdentity},
          ${input.config.expiresAt}::timestamptz, ${input.preview.hardCapMicrousd}::bigint,
          ${input.preview.maxMicrousd}::bigint, ${input.preview.inputHash},
          ${input.preview.previewHash}, ${input.preview.provenance},
          ${input.actor.kind}, ${input.actor.id},
          ${JSON.stringify([...input.actor.roles])}::jsonb,
          NULL, NULL, NULL, clock_timestamp(), NULL,
          ${input.preview.expiresAt}::timestamptz, NULL
        )
      `);
    },

    async findById(sandboxId: string, admissionId: string): Promise<StoredAdmission | null> {
      return findOperationAdmission(db, sandboxId, admissionId);
    },

    async admit(input: {
      sandboxId: string;
      admissionId: string;
      maxMicrousd: string;
      consent: boolean;
      idempotencyKey: string;
      actor: Actor;
      now: Date;
      expiresAt: Date;
    }): Promise<{ admission: StoredAdmission; idempotent: boolean }> {
      return db.transaction(async (tx) => {
        const rows = asRows<AdmissionRow>(
          await tx.execute(sql`
            SELECT * FROM nexus.operation_admissions
            WHERE sandbox_id = ${input.sandboxId} AND id = ${input.admissionId}
            FOR UPDATE
          `),
        );
        const row = rows[0];
        if (!row) {
          throw new Error('The execution preview disappeared');
        }
        if (row.state === 'admitted') {
          return {
            admission: mapAdmission(row),
            idempotent:
              row.idempotency_key === input.idempotencyKey &&
              String(row.max_microusd) === input.maxMicrousd,
          };
        }
        if (row.state !== 'preview') {
          return { admission: mapAdmission(row), idempotent: false };
        }
        const updated = asRows<AdmissionRow>(
          await tx.execute(sql`
            UPDATE nexus.operation_admissions
            SET state = 'admitted',
                max_microusd = ${input.maxMicrousd}::bigint,
                idempotency_key = ${input.idempotencyKey},
                consent_at = ${input.consent ? sql`clock_timestamp()` : sql`NULL`},
                admitted_at = clock_timestamp(),
                expires_at = ${input.expiresAt.toISOString()}::timestamptz,
                actor_kind = ${input.actor.kind},
                actor_id = ${input.actor.id},
                actor_roles = ${JSON.stringify([...input.actor.roles])}::jsonb
            WHERE sandbox_id = ${input.sandboxId}
              AND id = ${input.admissionId}
              AND state = 'preview'
            RETURNING *
          `),
        );
        if (!updated[0]) {
          throw new Error('The execution preview could not be admitted');
        }
        return { admission: mapAdmission(updated[0]), idempotent: false };
      });
    },

    async attachBudgetAccount(input: {
      sandboxId: string;
      admissionId: string;
      budgetAccountId: string;
    }): Promise<void> {
      const updated = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.operation_admissions AS admission
          SET budget_account_id = COALESCE(admission.budget_account_id, ${input.budgetAccountId})
          WHERE admission.sandbox_id = ${input.sandboxId}
            AND admission.id = ${input.admissionId}
            AND (admission.budget_account_id IS NULL OR admission.budget_account_id = ${input.budgetAccountId})
            AND NOT EXISTS (
              SELECT 1
              FROM nexus.operation_admissions AS other
              WHERE other.sandbox_id = admission.sandbox_id
                AND other.budget_account_id = ${input.budgetAccountId}
                AND other.id <> admission.id
            )
          RETURNING admission.id
        `),
      );
      if (updated.length !== 1) {
        throw new Error('The admission is already bound to another budget account');
      }
    },

    async findAdmissionForBudgetAccount(
      sandboxId: string,
      budgetAccountId: string,
    ): Promise<{ admission: StoredAdmission | null; ambiguous: boolean }> {
      const rows = asRows<AdmissionRow>(
        await db.execute(sql`
          SELECT a.* FROM nexus.operation_admissions AS a
          JOIN nexus.budget_accounts AS account
            ON account.sandbox_id = a.sandbox_id
           AND account.id = a.budget_account_id
          WHERE a.sandbox_id = ${sandboxId}
            AND a.budget_account_id = ${budgetAccountId}
            AND a.state = 'admitted'
          ORDER BY a.admitted_at ASC, a.id ASC
          LIMIT 2
        `),
      );
      return {
        admission: rows[0] ? mapAdmission(rows[0]) : null,
        ambiguous: rows.length > 1,
      };
    },

    async loadAdmissionExecutionContext(admissionId: string): Promise<{
      readonly context: ExecutionContext;
      readonly budgetAccountId: string | null;
    } | null> {
      const rows = asRows<AdmissionRow>(
        await db.execute(sql`
          SELECT * FROM nexus.operation_admissions WHERE id = ${admissionId} LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row || row.state !== 'admitted') {
        return null;
      }
      const stored = mapAdmission(row);
      const parsed = ExecutionContextSchema.safeParse({
        admissionId: stored.admissionId,
        sandboxId: stored.sandboxId,
        operationKind: stored.operationKind,
        mode: stored.mode,
        configRevisionId: stored.config.revisionId,
        configRevision: stored.config.configRevision,
        configHash: stored.config.configHash,
        configContent: stored.config.configContent,
        promptHashes: stored.config.promptHashes,
        priceIdentity: stored.config.priceIdentity,
        maxMicrousd: stored.maxMicrousd,
        inputHash: stored.inputHash,
        provenance: stored.provenance,
        admittedAt: stored.admittedAt,
        expiresAt: stored.expiresAt,
      });
      return parsed.success
        ? { context: parsed.data, budgetAccountId: stored.budgetAccountId }
        : null;
    },

    async operationKind(admissionId: string): Promise<OperationKind | null> {
      const rows = asRows<{ operation_kind: string }>(
        await db.execute(sql`
          SELECT operation_kind FROM nexus.operation_admissions
          WHERE id = ${admissionId}
          LIMIT 1
        `),
      );
      const kind = rows[0]?.operation_kind;
      return kind === undefined ? null : (kind as OperationKind);
    },

    async liveConfigState(
      sandboxId: string,
      revisionId: string,
    ): Promise<{
      status: string;
      privacyZdrOnly: boolean;
      keyConfigured: boolean;
      expiresAt: string | null;
    } | null> {
      const rows = asRows<{
        status: string;
        privacy_zdr_only: boolean;
        key_configured: boolean;
        expires_at: Date | null;
      }>(
        await db.execute(sql`
          SELECT status, privacy_zdr_only, key_configured, expires_at
          FROM nexus.model_config_validations
          WHERE sandbox_id = ${sandboxId} AND id = ${revisionId}
          LIMIT 1
        `),
      );
      const row = rows[0];
      return row
        ? {
            status: row.status,
            privacyZdrOnly: row.privacy_zdr_only,
            keyConfigured: row.key_configured,
            expiresAt: iso(row.expires_at),
          }
        : null;
    },

    async runExecutionState(
      sandboxId: string,
      runId: string,
    ): Promise<{ exists: boolean; context: ExecutionContext | null; invalid: boolean }> {
      const rows = asRows<{ execution_context: unknown }>(
        await db.execute(sql`
          SELECT execution_context
          FROM nexus.workflow_runs
          WHERE sandbox_id = ${sandboxId} AND id = ${runId}
          LIMIT 1
        `),
      );
      if (rows.length === 0) {
        return { exists: false, context: null, invalid: false };
      }
      const value = rows[0]?.execution_context;
      if (value === null || value === undefined) {
        return { exists: true, context: null, invalid: false };
      }
      const parsed = ExecutionContextSchema.safeParse(value);
      return {
        exists: true,
        context: parsed.success ? parsed.data : null,
        invalid: !parsed.success,
      };
    },

    async loadExecutionContextForRun(runId: string): Promise<ExecutionContext | null> {
      const rows = asRows<{ execution_context: unknown }>(
        await db.execute(sql`
          SELECT execution_context FROM nexus.workflow_runs WHERE id = ${runId} LIMIT 1
        `),
      );
      const value = rows[0]?.execution_context;
      if (value === undefined) {
        return null;
      }
      const parsed = ExecutionContextSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },

    async loadExecutionContext(admissionId: string): Promise<ExecutionContext | null> {
      const rows = asRows<AdmissionRow>(
        await db.execute(sql`
          SELECT * FROM nexus.operation_admissions WHERE id = ${admissionId} LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row || row.state !== 'admitted') {
        return null;
      }
      const stored = mapAdmission(row);
      const parsed = ExecutionContextSchema.safeParse({
        admissionId: stored.admissionId,
        sandboxId: stored.sandboxId,
        operationKind: stored.operationKind,
        mode: stored.mode,
        configRevisionId: stored.config.revisionId,
        configRevision: stored.config.configRevision,
        configHash: stored.config.configHash,
        configContent: stored.config.configContent,
        promptHashes: stored.config.promptHashes,
        priceIdentity: stored.config.priceIdentity,
        maxMicrousd: stored.maxMicrousd,
        inputHash: stored.inputHash,
        provenance: stored.provenance,
        admittedAt: stored.admittedAt,
        expiresAt: stored.expiresAt,
      });
      return parsed.success ? parsed.data : null;
    },
  };
}
