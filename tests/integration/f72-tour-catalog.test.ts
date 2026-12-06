import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DemoCatalogResponseSchema } from '@nexus/contracts';
import {
  applySecurityMigrations,
  loginSecurity,
  securityRequest,
  seedSecurityUsers,
  startSecurityApi,
  type ApiSession,
  type SpawnedSecurityApi,
} from '../helpers/security-harness.js';

const apiEntry = path.join(process.cwd(), 'apps/api/dist/main.js');

const USERS = [
  { username: 'f72.viewer', displayName: 'F72 Viewer', roles: ['viewer'] },
] as const;

let api: SpawnedSecurityApi;
let viewer: ApiSession;

beforeAll(async () => {
  await applySecurityMigrations();
  await seedSecurityUsers(USERS);
  api = await startSecurityApi(apiEntry);
  viewer = await loginSecurity(api.baseUrl, 'f72.viewer');
}, 180_000);

afterAll(async () => {
  await api?.stop();
});

describe('F72 demo catalog API tour response', () => {
  it('returns the four validated tours and the unchanged launch and cost fields', async () => {
    const response = await securityRequest(
      api.baseUrl,
      '/api/v1/demo/scenarios',
      { headers: { Cookie: viewer.cookie } },
    );
    expect(response.status).toBe(200);
    const catalog = DemoCatalogResponseSchema.parse(response.body);

    expect(catalog.tours.map((tour) => tour.id)).toEqual([
      'overview-60s',
      'supply-5m',
      'reconciliation-5m',
      'customer-5m',
    ]);
    expect(
      Object.fromEntries(
        catalog.tours.map((tour) => [tour.id, tour.steps.length]),
      ),
    ).toEqual({
      'overview-60s': 3,
      'supply-5m': 9,
      'reconciliation-5m': 7,
      'customer-5m': 8,
    });
    expect(catalog.guidedPaths.map((guided) => guided.id)).toEqual([
      'overview-60s',
      'supply-5m',
      'reconciliation-5m',
      'customer-5m',
    ]);
    expect(
      catalog.guidedPaths.find((guided) => guided.id === 'supply-5m')
        ?.steps,
    ).toHaveLength(9);

    expect(catalog.scenarios).toHaveLength(4);
    expect(catalog.scenarios.map((scenario) => scenario.id).sort()).toEqual([
      'a-supplier-delay',
      'a-supplier-delay-rhine',
      'b-invoice-reconciliation',
      'b-scan-invoice-reconciliation',
    ]);
    expect(catalog.cost.replayActualMicrousd).toBe('0');
    expect(catalog.cost.live.enabled).toBe(false);
    expect(catalog.cost.live.maximumUsdMicrousd).toBe('5000000');
    expect(catalog.cost.live.pricingSnapshotRevision).toBe(
      'pricing-snapshot-2026-11-26',
    );
    expect(catalog.fixtureProvenance.kind).toBe('synthetic_authored');
  });
});
