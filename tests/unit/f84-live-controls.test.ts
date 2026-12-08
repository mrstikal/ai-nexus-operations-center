import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DemoCatalog } from '@nexus/application/demo/catalog';
import {
  DemoCatalogResponseSchema,
  OPERATION_HARD_CAP_MICROUSD,
  SandboxSummarySchema,
} from '@nexus/contracts';
import {
  executionInputHash,
  formatMicrousd,
} from '../../apps/web/src/features/execution/input-hash.js';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

describe('F84 live scenario controls and source identity', () => {
  it('serves per-scenario hard ceilings instead of a global workflow cap', async () => {
    const catalog = await DemoCatalog.load(root);
    const sandbox = SandboxSummarySchema.parse({
      id: '00000000-0000-4000-8000-000000000001',
      name: 'F84 sandbox',
      status: 'active',
      businessEffectiveAt: '2026-11-02T09:00:00.000Z',
    });
    const response = DemoCatalogResponseSchema.parse(
      catalog.toResponse({ sandbox, launches: new Map() }),
    );

    expect(response.cost.operations.map((entry) => entry.operationKind)).toEqual([
      'supply',
      'reconciliation',
      'customer',
    ]);
    for (const operation of response.cost.operations) {
      expect(operation.hardCapMicrousd).toBe(
        OPERATION_HARD_CAP_MICROUSD[operation.operationKind],
      );
    }
    expect(response.cost.live.maximumLabel).not.toMatch(/workflow cap$/i);
    expect(response.cost.live.maximumLabel).toContain('not a workflow');

    for (const scenario of response.scenarios) {
      expect(scenario.operationKind).toBe(scenario.family === 'B' ? 'reconciliation' : 'supply');
      expect(scenario.liveMaximumMicrousd).toBe(
        OPERATION_HARD_CAP_MICROUSD[scenario.operationKind],
      );
      expect(scenario.liveEstimateStatus).toBe('unknown');
      expect(scenario.liveEstimateLabel.length).toBeGreaterThan(0);
    }
  });

  it('derives a stable bounded input identity that changes with the source', async () => {
    const first = await executionInputHash(['demo', 'sandbox', 'scenario-a', 'replay']);
    const same = await executionInputHash(['demo', 'sandbox', 'scenario-a', 'replay']);
    const changed = await executionInputHash(['demo', 'sandbox', 'scenario-a', 'live']);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(same).toBe(first);
    expect(changed).not.toBe(first);
    expect(formatMicrousd('0')).toBe('0 µUSD');
  });
});
