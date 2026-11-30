import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  Body,
  Controller,
  Inject,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import {
  EnterpriseSandboxLifecycleReceiptSchema,
  EnterpriseSandboxLifecycleRequestSchema,
  EnterpriseSandboxSeedRequestSchema,
  type EnterpriseSandboxLifecycleReceipt,
  type EnterpriseSandboxStatus,
} from '@nexus/contracts';
import { seedEnterpriseSupply } from '@nexus/enterprise-db/seed';
import {
  ENTERPRISE_DB_POOL,
  EnterpriseLifecycleGuard,
  ProblemException,
} from './auth.js';

interface SandboxRow {
  id: string;
  status: EnterpriseSandboxStatus;
}

function fixturesDirectory(): string {
  const root = process.env['NEXUS_DEMO_ROOT'] ?? process.cwd();
  const directory = path.resolve(root, 'fixtures/company');
  if (!existsSync(directory)) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'The enterprise fixture directory is unavailable',
    );
  }
  return directory;
}

async function currentSandbox(
  pool: Pool | PoolClient,
  sandboxId: string,
): Promise<SandboxRow | null> {
  const result = await pool.query<SandboxRow>(
    'SELECT id, status FROM enterprise.sandboxes WHERE id = $1',
    [sandboxId],
  );
  return result.rows[0] ?? null;
}

function receipt(
  sandboxId: string,
  status: EnterpriseSandboxStatus,
  priorStatus: EnterpriseSandboxStatus | null,
  changed: boolean,
  entityCounts?: Record<string, number>,
): EnterpriseSandboxLifecycleReceipt {
  return EnterpriseSandboxLifecycleReceiptSchema.parse({
    sandboxId,
    status,
    priorStatus,
    changed,
    ...(entityCounts ? { entityCounts } : {}),
  });
}

@Controller('internal/sandboxes')
@UseGuards(EnterpriseLifecycleGuard)
export class SandboxController {
  constructor(@Inject(ENTERPRISE_DB_POOL) private readonly pool: Pool) {}

  /**
   * Seed a fresh inactive generation. Repeating the same sandbox id is a
   * idempotent no-op and never reseeds or overwrites an existing generation.
   */
  @Post('seed')
  async seed(@Body() body: unknown): Promise<EnterpriseSandboxLifecycleReceipt> {
    const parsed = EnterpriseSandboxSeedRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'A valid sandbox seed request is required',
      );
    }
    const existing = await currentSandbox(this.pool, parsed.data.sandboxId);
    if (existing) {
      return receipt(existing.id, existing.status, existing.status, false);
    }
    const client = await this.pool.connect();
    try {
      const summary = await seedEnterpriseSupply(client, {
        fixturesDirectory: fixturesDirectory(),
        sandboxId: parsed.data.sandboxId,
        name: parsed.data.name,
        businessEffectiveAt: parsed.data.businessEffectiveAt,
        status: 'inactive',
      });
      const row = await currentSandbox(client, parsed.data.sandboxId);
      if (!row) {
        throw new ProblemException(
          'DEPENDENCY_UNAVAILABLE',
          'The seeded sandbox is missing',
        );
      }
      return receipt(row.id, row.status, null, true, {
        ...summary.inserted,
      });
    } catch (error) {
      if (error instanceof ProblemException) {
        throw error;
      }
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        `Enterprise seed failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    } finally {
      client.release();
    }
  }

  @Post(':sandboxId/freeze')
  async freeze(
    @Param('sandboxId') sandboxId: string,
    @Body() body: unknown,
  ): Promise<EnterpriseSandboxLifecycleReceipt> {
    return this.transition(sandboxId, body, 'frozen', ['active', 'frozen']);
  }

  @Post(':sandboxId/activate')
  async activate(
    @Param('sandboxId') sandboxId: string,
    @Body() body: unknown,
  ): Promise<EnterpriseSandboxLifecycleReceipt> {
    return this.transition(sandboxId, body, 'active', ['inactive', 'active']);
  }

  @Post(':sandboxId/retire')
  async retire(
    @Param('sandboxId') sandboxId: string,
    @Body() body: unknown,
  ): Promise<EnterpriseSandboxLifecycleReceipt> {
    return this.transition(sandboxId, body, 'retired', [
      'active',
      'inactive',
      'frozen',
      'retired',
    ]);
  }

  private async transition(
    sandboxId: string,
    body: unknown,
    target: EnterpriseSandboxStatus,
    allowedPrior: readonly EnterpriseSandboxStatus[],
  ): Promise<EnterpriseSandboxLifecycleReceipt> {
    const parsed = EnterpriseSandboxLifecycleRequestSchema.safeParse(body);
    if (!parsed.success || parsed.data.sandboxId !== sandboxId) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'A valid sandbox lifecycle request is required',
      );
    }
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      // The same advisory lock as every enterprise command: freeze cannot race
      // an in-flight write, and later commands see the frozen status.
      await client.query(
        `SELECT pg_advisory_xact_lock(
           hashtextextended('enterprise-command:' || $1, 0)
         )`,
        [sandboxId],
      );
      const current = await currentSandbox(client, sandboxId);
      if (!current) {
        throw new ProblemException('NOT_FOUND', 'Enterprise sandbox was not found');
      }
      if (current.status === target) {
        await client.query('COMMIT');
        committed = true;
        return receipt(sandboxId, target, current.status, false);
      }
      if (!allowedPrior.includes(current.status)) {
        throw new ProblemException(
          'STALE_STATE',
          `Enterprise sandbox ${current.status} cannot become ${target}`,
        );
      }
      const result = await client.query<SandboxRow>(
        `UPDATE enterprise.sandboxes
         SET status = $2, version = version + 1, updated_at = clock_timestamp(),
             retired_at = CASE WHEN $2 = 'retired' THEN clock_timestamp() ELSE retired_at END
         WHERE id = $1 AND status = $3
         RETURNING id, status`,
        [sandboxId, target, current.status],
      );
      const row = result.rows[0];
      if (!row) {
        throw new ProblemException(
          'STALE_STATE',
          'The enterprise sandbox changed during the lifecycle operation',
        );
      }
      await client.query('COMMIT');
      committed = true;
      return receipt(row.id, row.status, current.status, true);
    } finally {
      if (!committed) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      client.release();
    }
  }
}
