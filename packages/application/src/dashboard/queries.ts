import { randomUUID } from 'node:crypto';
import {
  DashboardSnapshotSchema,
  type DashboardCounts,
  type DashboardMetric,
  type DashboardSnapshot,
} from '@nexus/contracts';
import { buildAttentionItems, type DashboardAttentionInput } from './alerts.js';

export interface DashboardStoreData {
  readonly asOf: string;
  readonly counts: DashboardCounts;
  readonly metrics: readonly DashboardMetric[];
  readonly attention: DashboardAttentionInput;
  readonly caseIds: readonly string[];
}

export interface DashboardStore {
  getActiveSandbox(): Promise<string | null>;
  /** Cheap material version used as the cache key; changes on relevant writes. */
  materialVersion(sandboxId: string): Promise<string>;
  loadSnapshot(sandboxId: string): Promise<DashboardStoreData>;
}

export interface DashboardSnapshotCache {
  get(key: string): Promise<DashboardSnapshot | null>;
  set(key: string, snapshot: DashboardSnapshot, ttlSeconds: number): Promise<void>;
}

export const DASHBOARD_CACHE_TTL_SECONDS = 30;

export class DashboardError extends Error {
  readonly code: 'NOT_FOUND' | 'UNAVAILABLE';

  constructor(code: 'NOT_FOUND' | 'UNAVAILABLE', message: string) {
    super(message);
    this.name = 'DashboardError';
    this.code = code;
  }
}

/**
 * Process-local 30-second cache. A cache outage must never block the
 * dashboard: the query service falls back to PostgreSQL on any cache error.
 */
export class InMemoryDashboardSnapshotCache implements DashboardSnapshotCache {
  readonly #entries = new Map<
    string,
    { readonly snapshot: DashboardSnapshot; readonly expiresAt: number }
  >();

  async get(key: string): Promise<DashboardSnapshot | null> {
    const entry = this.#entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      this.#entries.delete(key);
      return null;
    }
    return entry.snapshot;
  }

  async set(
    key: string,
    snapshot: DashboardSnapshot,
    ttlSeconds: number,
  ): Promise<void> {
    this.#entries.set(key, {
      snapshot,
      expiresAt: Date.now() + ttlSeconds * 1_000,
    });
    if (this.#entries.size > 64) {
      const now = Date.now();
      for (const [candidate, entry] of this.#entries) {
        if (entry.expiresAt <= now) {
          this.#entries.delete(candidate);
        }
      }
    }
  }
}

export class DashboardQueryService {
  constructor(
    private readonly store: DashboardStore,
    private readonly cache: DashboardSnapshotCache,
  ) {}

  async getSnapshot(): Promise<DashboardSnapshot> {
    const sandboxId = await this.store.getActiveSandbox();
    if (sandboxId === null) {
      throw new DashboardError('NOT_FOUND', 'No active sandbox exists');
    }
    const version = await this.store.materialVersion(sandboxId);
    const cacheKey = `${sandboxId}:${version}`;
    try {
      const cached = await this.cache.get(cacheKey);
      if (cached !== null) {
        return cached;
      }
    } catch {
      // Cache is ephemeral; fall through to the database.
    }
    const data = await this.store.loadSnapshot(sandboxId);
    const snapshot = DashboardSnapshotSchema.parse({
      snapshotId: randomUUID(),
      sandboxId,
      asOf: data.asOf,
      version,
      counts: data.counts,
      metrics: [...data.metrics],
      attention: buildAttentionItems(data.attention),
      caseIds: [...data.caseIds].slice(0, 100),
    });
    try {
      await this.cache.set(cacheKey, snapshot, DASHBOARD_CACHE_TTL_SECONDS);
    } catch {
      // A cache failure is not a dashboard failure.
    }
    return snapshot;
  }
}
