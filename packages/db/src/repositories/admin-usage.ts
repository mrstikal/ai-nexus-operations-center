import { sql } from 'drizzle-orm';
import {
  AdminUsageViewSchema,
  type AdminMode,
  type AdminUsageRoleRow,
  type AdminUsageView,
  type AdminConfigPin,
  type ModelRole,
} from '@nexus/contracts';
import type { NexusDb } from '../connection.js';

interface Row {
  [key: string]: unknown;
}

function text(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return String(value ?? '0');
}

function count(value: unknown): number {
  return Number(value ?? 0);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * F50 admin usage read. It aggregates the immutable model-call ledger for one
 * sandbox: replay spend is zero, provider-reported and tariff-estimated live
 * settlements are separate, and open or uncertain reservations are not spend.
 */
export function createAdminUsageStore(db: NexusDb): {
  summary(sandboxId: string): Promise<AdminUsageView>;
  usageByRole(sandboxId: string): Promise<readonly AdminUsageRoleRow[]>;
  recentPins(sandboxId: string, limit: number): Promise<readonly AdminConfigPin[]>;
} {
  return {
    async usageByRole(sandboxId) {
      const result = await db.execute(sql`
        SELECT
          role, mode, provider, model,
          count(*)::int AS calls,
          COALESCE(SUM(settled_microusd), 0)::text AS settled
        FROM nexus.model_calls
        WHERE sandbox_id = ${sandboxId}
        GROUP BY role, mode, provider, model
        ORDER BY count(*) DESC, role ASC, model ASC
        LIMIT 50
      `);
      return (result.rows as Row[]).map((row) => ({
        role: String(row['role']) as ModelRole,
        mode: String(row['mode']) as AdminMode,
        provider: String(row['provider']),
        model: String(row['model']),
        calls: count(row['calls']),
        settledMicrousd: text(row['settled']),
      }));
    },

    async recentPins(sandboxId, limit) {
      const result = await db.execute(sql`
        SELECT id, definition_name, status, model_revision, config_revision, created_at
        FROM nexus.workflow_runs
        WHERE sandbox_id = ${sandboxId}
        ORDER BY created_at DESC, id DESC
        LIMIT ${Math.max(1, Math.min(limit, 10))}
      `);
      return (result.rows as Row[]).map((row) => ({
        runId: String(row['id']),
        definitionName: String(row['definition_name']),
        status: String(row['status']),
        modelRevision: String(row['model_revision']),
        configRevision: String(row['config_revision']),
        createdAt:
          row['created_at'] instanceof Date
            ? row['created_at'].toISOString()
            : new Date(String(row['created_at'])).toISOString(),
      }));
    },

    async summary(sandboxId) {
      const totalsResult = await db.execute(sql`
        SELECT
          count(*)::int AS calls,
          count(*) FILTER (WHERE mode = 'replay')::int AS replay_calls,
          count(*) FILTER (WHERE mode = 'live')::int AS live_calls,
          count(*) FILTER (WHERE state = 'reserved')::int AS reserved_calls,
          count(*) FILTER (WHERE state = 'settled')::int AS settled_calls,
          count(*) FILTER (WHERE state = 'failed')::int AS failed_calls,
          count(*) FILTER (WHERE state = 'uncertain')::int AS uncertain_calls,
          COALESCE(SUM(settled_microusd) FILTER (WHERE mode = 'replay'), 0)::text
            AS replay_actual,
          COALESCE(
            SUM(settled_microusd) FILTER (
              WHERE mode = 'live' AND settled_basis = 'reported'
            ),
            0
          )::text AS reported,
          COALESCE(
            SUM(settled_microusd) FILTER (
              WHERE mode = 'live'
                AND (settled_basis = 'estimated' OR settled_basis IS NULL)
            ),
            0
          )::text AS estimated,
          COALESCE(SUM(reserved_microusd) FILTER (WHERE state = 'reserved'), 0)::text
            AS reserved,
          COALESCE(SUM(reserved_microusd) FILTER (WHERE state = 'uncertain'), 0)::text
            AS uncertain
        FROM nexus.model_calls
        WHERE sandbox_id = ${sandboxId}
      `);
      const totalsRow = (totalsResult.rows as Row[])[0] ?? {};

      const roleResult = await db.execute(sql`
        SELECT
          role, mode, provider, model,
          count(*)::int AS calls,
          COALESCE(SUM(settled_microusd), 0)::text AS settled
        FROM nexus.model_calls
        WHERE sandbox_id = ${sandboxId}
        GROUP BY role, mode, provider, model
        ORDER BY count(*) DESC, role ASC, model ASC
        LIMIT 50
      `);

      const providerResult = await db.execute(sql`
        SELECT
          provider, model,
          count(*)::int AS calls,
          COALESCE(
            SUM(settled_microusd) FILTER (WHERE settled_basis = 'reported'),
            0
          )::text AS reported,
          COALESCE(
            SUM(settled_microusd) FILTER (
              WHERE settled_basis = 'estimated' OR settled_basis IS NULL
            ),
            0
          )::text AS estimated,
          COALESCE(array_agg(DISTINCT requested_transport)
            FILTER (WHERE requested_transport IS NOT NULL), '{}'::text[]) AS requested_transports,
          COALESCE(array_agg(DISTINCT upstream_constraint)
            FILTER (WHERE upstream_constraint IS NOT NULL), '{}'::text[]) AS upstream_constraints,
          COALESCE(array_agg(DISTINCT reported_provider)
            FILTER (WHERE reported_provider IS NOT NULL), '{}'::text[]) AS reported_providers,
          COALESCE(array_agg(DISTINCT provider_request_id)
            FILTER (WHERE provider_request_id IS NOT NULL), '{}'::text[]) AS provider_request_ids
        FROM nexus.model_calls
        WHERE sandbox_id = ${sandboxId} AND mode = 'live'
        GROUP BY provider, model
        ORDER BY count(*) DESC, provider ASC, model ASC
        LIMIT 50
      `);

      const uncertainResult = await db.execute(sql`
        SELECT id, role, provider, model, reserved_microusd, started_at
        FROM nexus.model_calls
        WHERE sandbox_id = ${sandboxId} AND state = 'uncertain'
        ORDER BY started_at ASC, id ASC
        LIMIT 10
      `);

      const byRole = (roleResult.rows as Row[]).map((row) => ({
        role: String(row['role']) as ModelRole,
        mode: String(row['mode']) as AdminMode,
        provider: String(row['provider']),
        model: String(row['model']),
        calls: count(row['calls']),
        settledMicrousd: text(row['settled']),
      }));
      const byProvider = (providerResult.rows as Row[]).map((row) => ({
        provider: String(row['provider']),
        model: String(row['model']),
        calls: count(row['calls']),
        reportedMicrousd: text(row['reported']),
        estimatedMicrousd: text(row['estimated']),
        requestedTransports: stringArray(row['requested_transports']).slice(0, 10),
        upstreamConstraints: stringArray(row['upstream_constraints']).slice(0, 10),
        reportedProviders: stringArray(row['reported_providers']).slice(0, 10),
        providerRequestIds: stringArray(row['provider_request_ids']).slice(0, 10),
      }));
      const uncertain = (uncertainResult.rows as Row[]).map((row) => ({
        callId: String(row['id']),
        role: String(row['role']) as ModelRole,
        provider: String(row['provider']),
        model: String(row['model']),
        reservedMicrousd: text(row['reserved_microusd']),
        startedAt:
          row['started_at'] instanceof Date
            ? row['started_at'].toISOString()
            : new Date(String(row['started_at'])).toISOString(),
      }));

      return AdminUsageViewSchema.parse({
        sandboxId,
        asOf: new Date().toISOString(),
        totals: {
          calls: count(totalsRow['calls']),
          replayCalls: count(totalsRow['replay_calls']),
          liveCalls: count(totalsRow['live_calls']),
          reservedCalls: count(totalsRow['reserved_calls']),
          settledCalls: count(totalsRow['settled_calls']),
          failedCalls: count(totalsRow['failed_calls']),
          uncertainCalls: count(totalsRow['uncertain_calls']),
          replayActualMicrousd: text(totalsRow['replay_actual']),
          reportedMicrousd: text(totalsRow['reported']),
          estimatedMicrousd: text(totalsRow['estimated']),
          reservedMicrousd: text(totalsRow['reserved']),
          uncertainMicrousd: text(totalsRow['uncertain']),
        },
        byRole,
        byProvider,
        uncertain,
      });
    },
  };
}
