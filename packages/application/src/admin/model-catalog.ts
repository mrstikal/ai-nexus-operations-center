import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type {
  AdminModelCatalogView,
  ModelCatalogSnapshot,
} from '@nexus/contracts';
import {
  PricingSnapshotSchema,
  catalogProviderConstraints,
  ModelConfigAdminError,
  availableModels,
  type PricingSnapshot,
} from './model-config.js';

/** The embedding space is fixed at 1,536 dimensions for the current index. */
export const SUPPORTED_EMBEDDING_DIMENSIONS = 1536;
export const MAX_CATALOG_MODELS = 20;
export const MAX_CATALOG_AGE_DAYS = 180;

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

export interface NormalizedCatalog {
  readonly snapshot: PricingSnapshot;
  readonly contentHash: string;
}

function invalid(message: string): never {
  throw new ModelConfigAdminError('CATALOG_INVALID', message);
}

/**
 * Structural validation shared by imports and the read path. Expiry/freshness
 * is deliberately not enforced here: an expired catalog must remain readable so
 * an administrator can see the stale state and renew it.
 */
function parseCatalogStructure(value: unknown): PricingSnapshot {
  const parsed = PricingSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    invalid(
      `Invalid catalog snapshot: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  const snapshot = parsed.data;
  const modelCount = Object.keys(snapshot.models).length;
  if (modelCount < 1 || modelCount > MAX_CATALOG_MODELS) {
    invalid(`A catalog snapshot must contain between 1 and ${MAX_CATALOG_MODELS} models`);
  }
  const constraints = catalogProviderConstraints(snapshot);
  if (constraints.length < 1 || constraints.length > 5) {
    invalid('A catalog snapshot must review between 1 and 5 upstream provider constraints');
  }
  if (new Set(constraints.map((provider) => provider.toLowerCase())).size !== constraints.length) {
    invalid('Catalog upstream provider constraints must be unique');
  }
  for (const [role, model] of Object.entries(snapshot.roleModels)) {
    if (!snapshot.models[model]) {
      invalid(`The catalog routes ${role} to unknown model ${model}`);
    }
  }
  const embed = snapshot.models[snapshot.roleModels.embed];
  if (!embed || embed.embeddingDimensions !== SUPPORTED_EMBEDDING_DIMENSIONS) {
    invalid(
      `The catalog embedding route must use exactly ${SUPPORTED_EMBEDDING_DIMENSIONS} dimensions`,
    );
  }
  return {
    ...snapshot,
    providerConstraints: constraints,
    currency: 'USD',
  };
}

/**
 * Validate a reviewed catalog import. It must be bounded metadata only: no
 * key, URL, prompt or arbitrary destination is accepted, and the same fixed
 * embedding dimension stays required for hybrid indexing. An already expired
 * or over-age snapshot is refused at import time; the read path stays lenient.
 */
export function normalizeCatalogSnapshot(value: unknown, now: Date = new Date()): NormalizedCatalog {
  const snapshot = parseCatalogStructure(value);
  const checked = new Date(snapshot.checkedAt).getTime();
  const expires = new Date(snapshot.expiresAt).getTime();
  if (!Number.isFinite(checked) || checked > now.getTime() + 86_400_000) {
    invalid('The catalog checkedAt date is invalid or in the future');
  }
  if (now.getTime() - checked > MAX_CATALOG_AGE_DAYS * 86_400_000) {
    invalid(`The catalog snapshot is older than ${MAX_CATALOG_AGE_DAYS} days`);
  }
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    invalid('The catalog snapshot has already expired');
  }
  if (expires < checked || expires - checked > 366 * 86_400_000) {
    invalid('The catalog expiry must follow checkedAt by at most 366 days');
  }
  return {
    snapshot,
    contentHash: canonicalJsonSha256(snapshot),
  };
}

function viewFor(input: {
  readonly snapshot: PricingSnapshot;
  readonly contentHash: string;
  readonly source: 'checked-in' | 'admin-import';
  readonly importedAt: string | null;
  readonly importedBy: string | null;
  readonly now: Date;
}): AdminModelCatalogView {
  const constraints = catalogProviderConstraints(input.snapshot);
  const expires = new Date(input.snapshot.expiresAt).getTime();
  const checked = new Date(input.snapshot.checkedAt).getTime();
  const stale =
    !Number.isFinite(expires) ||
    expires <= input.now.getTime() ||
    !Number.isFinite(checked) ||
    input.now.getTime() - checked > MAX_CATALOG_AGE_DAYS * 86_400_000;
  return {
    revision: input.snapshot.revision,
    contentHash: input.contentHash,
    source: input.source,
    providerConstraints: constraints,
    checkedAt: input.snapshot.checkedAt,
    expiresAt: input.snapshot.expiresAt,
    importedAt: input.importedAt,
    importedBy: input.importedBy,
    stale,
    models: availableModels({
      ...input.snapshot,
      providerConstraint: constraints[0] ?? input.snapshot.providerConstraint,
    }),
  };
}

/**
 * Read the effective catalog: the newest reviewed admin import for the sandbox
 * wins; otherwise the checked-in offline snapshot stays the replay/fake-test
 * default. The read is lenient about expiry so the admin screen can show a
 * stale catalog and its renewal form instead of failing with 503. The API reads
 * this on demand, so no restart is required.
 */
export async function effectiveCatalog(input: {
  readonly store: Pick<ModelCatalogStore, 'latestForSandbox'> | null;
  readonly sandboxId: string;
  readonly checkedIn: unknown;
  readonly now?: Date;
}): Promise<{ view: AdminModelCatalogView; snapshot: PricingSnapshot }> {
  const now = input.now ?? new Date();
  const record =
    input.store === null ? null : await input.store.latestForSandbox(input.sandboxId);
  const snapshot =
    record === null ? parseCatalogStructure(input.checkedIn) : parseCatalogStructure(record.payload);
  // The worker hashes the raw checked-in snapshot it loaded from the same file;
  // hash the raw value here too (the stored import already recorded its
  // normalized hash) so both sides pin the exact same catalog identity.
  const contentHash =
    record === null ? canonicalJsonSha256(input.checkedIn) : record.contentHash;
  return {
    snapshot,
    view: viewFor({
      snapshot,
      contentHash,
      source: record === null ? 'checked-in' : 'admin-import',
      importedAt: record?.importedAt ?? null,
      importedBy: record?.importedBy ?? null,
      now,
    }),
  };
}

export async function importCatalogSnapshot(input: {
  readonly store: ModelCatalogStore;
  readonly sandboxId: string;
  readonly actorId: string;
  readonly value: unknown;
  readonly now?: Date;
}): Promise<{ view: AdminModelCatalogView; snapshot: PricingSnapshot; idempotent: boolean }> {
  const normalized = normalizeCatalogSnapshot(input.value, input.now ?? new Date());
  const existing = await input.store.findByHash(input.sandboxId, normalized.contentHash);
  if (existing !== null) {
    return {
      snapshot: normalized.snapshot,
      view: viewFor({
        snapshot: normalized.snapshot,
        contentHash: normalized.contentHash,
        source: 'admin-import',
        importedAt: existing.importedAt,
        importedBy: existing.importedBy,
        now: input.now ?? new Date(),
      }),
      idempotent: true,
    };
  }
  const latest = await input.store.findByRevision(
    input.sandboxId,
    normalized.snapshot.revision,
  );
  if (latest !== null) {
    if (latest.contentHash === normalized.contentHash) {
      return {
        snapshot: normalized.snapshot,
        view: viewFor({
          snapshot: normalized.snapshot,
          contentHash: normalized.contentHash,
          source: 'admin-import',
          importedAt: latest.importedAt,
          importedBy: latest.importedBy,
          now: input.now ?? new Date(),
        }),
        idempotent: true,
      };
    }
    throw new ModelConfigAdminError(
      'CATALOG_CONFLICT',
      `Catalog revision ${normalized.snapshot.revision} already exists with a different content hash`,
    );
  }
  let saved: ModelCatalogSnapshotRecord;
  try {
    saved = await input.store.save({
      sandboxId: input.sandboxId,
      revision: normalized.snapshot.revision,
      contentHash: normalized.contentHash,
      checkedAt: normalized.snapshot.checkedAt,
      expiresAt: normalized.snapshot.expiresAt,
      providerConstraints: catalogProviderConstraints(normalized.snapshot),
      payload: normalized.snapshot,
      source: 'admin-import',
      importedBy: input.actorId,
    });
  } catch (error) {
    // A concurrent import can win the revision-name unique constraint between
    // the check and the insert; map it to the same bounded conflict.
    if ((error as { code?: unknown }).code === '23505') {
      throw new ModelConfigAdminError(
        'CATALOG_CONFLICT',
        `Catalog revision ${normalized.snapshot.revision} already exists with a different content hash`,
      );
    }
    throw error;
  }
  return {
    snapshot: normalized.snapshot,
    view: viewFor({
      snapshot: normalized.snapshot,
      contentHash: saved.contentHash,
      source: 'admin-import',
      importedAt: saved.importedAt,
      importedBy: saved.importedBy,
      now: input.now ?? new Date(),
    }),
    idempotent: false,
  };
}

/** Parse a stored payload back into the strict pricing snapshot shape. */
export function parseStoredCatalog(payload: unknown): PricingSnapshot {
  const parsed = PricingSnapshotSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ModelConfigAdminError('CATALOG_INVALID', 'The stored catalog snapshot is invalid');
  }
  return parsed.data;
}

export type { ModelCatalogSnapshot };
