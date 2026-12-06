import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DemoCatalog,
  REQUIRED_DEMO_GUIDED_PATH_IDS,
  REQUIRED_DEMO_VARIANT_IDS,
} from '@nexus/application/demo/catalog';
import {
  DemoCatalogResponseSchema,
  SandboxSummarySchema,
  type DemoLaunchStatus,
} from '@nexus/contracts';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function sha256(relativePath: string): string {
  return createHash('sha256')
    .update(readFileSync(path.join(root, relativePath)))
    .digest('hex');
}

function launchStatus(): DemoLaunchStatus {
  return {
    launchId: randomUUID(),
    caseId: randomUUID(),
    documentId: randomUUID(),
    eventId: randomUUID(),
    caseStatus: 'new',
    runId: null,
    runStatus: null,
    createdAt: '2026-11-30T12:00:00.000Z',
  };
}

describe('F55 complete demo catalog', () => {
  it('registers every section 8.2 variant with existing fixture or harness sources', async () => {
    const catalog = await DemoCatalog.load(root);
    const variants = catalog.variants();
    expect(variants.map((variant) => variant.id).sort()).toEqual(
      [...REQUIRED_DEMO_VARIANT_IDS].sort(),
    );

    for (const variant of variants) {
      expect(variant.requiredCapabilities.length).toBeGreaterThan(0);
      for (const source of variant.sourceFixtures) {
        const absolute = path.join(root, source.path);
        expect(statSync(absolute).isFile(), `${variant.id} source ${source.path}`).toBe(true);
        if (source.sha256 !== null) {
          expect(sha256(source.path), `${variant.id} source hash`).toBe(source.sha256);
        }
      }
      if (variant.variantKind === 'guided_fault') {
        expect(variant.manualSteps.length, `${variant.id} manual steps`).toBeGreaterThan(0);
      }
    }

    const counts = Object.fromEntries(
      ['A', 'B', 'C', 'Safety', 'Recovery'].map((family) => [
        family,
        variants.filter((variant) => variant.family === family).length,
      ]),
    );
    expect(counts).toEqual({ A: 6, B: 7, C: 7, Safety: 6, Recovery: 8 });

    const customerVariants = variants.filter((variant) => variant.family === 'C');
    for (const variant of customerVariants) {
      expect(variant.customerTemplateIds.length, `${variant.id} template`).toBeGreaterThan(0);
    }
  });

  it('covers every checked-in A, B and C scenario fixture with a registered variant', async () => {
    const catalog = await DemoCatalog.load(root);
    const automaticVariants = catalog
      .variants()
      .filter(
        (variant) =>
          variant.variantKind === 'automatic' &&
          (variant.family === 'A' || variant.family === 'B' || variant.family === 'C'),
      );
    expect(automaticVariants).toHaveLength(20);
    const coveredFixtures = new Set<string>();
    for (const variant of automaticVariants) {
      const fixtures = variant.sourceFixtures.filter((source) =>
        /^fixtures\/scenarios\/[abc]-.*\.json$/.test(source.path),
      );
      if (fixtures.length > 0) {
        for (const fixture of fixtures) {
          coveredFixtures.add(path.basename(fixture.path));
          expect(statSync(path.join(root, fixture.path)).isFile()).toBe(true);
        }
      } else {
        // A variant without a standalone replay document must name its owned
        // document/test source instead of inventing a scenario file.
        const source = variant.sourceFixtures.find(
          (candidate) =>
            /^fixtures\//.test(candidate.path) ||
            /^tests\/(unit|integration)\/.*\.test\.ts$/.test(candidate.path),
        );
        expect(source, `${variant.id} needs a fixture or owned test source`).toBeTruthy();
      }
    }
    expect(coveredFixtures.size).toBeGreaterThanOrEqual(30);

    const phaseChecks = JSON.parse(
      readFileSync(path.join(root, 'tools/phase-checks.json'), 'utf8'),
    ) as {
      stages: Array<{ id: string; unitTests: string[]; integrationTests: string[] }>;
    };
    const ownerTests = ['F19', 'F33', 'F41'].map((id) => {
      const stage = phaseChecks.stages.find((candidate) => candidate.id === id);
      expect(stage, `${id} stage`).toBeTruthy();
      const tests = [...(stage?.unitTests ?? []), ...(stage?.integrationTests ?? [])];
      expect(tests.length, `${id} owns at least one suite`).toBeGreaterThan(0);
      for (const testPath of tests) {
        expect(statSync(path.join(root, testPath)).isFile(), testPath).toBe(true);
      }
      return tests;
    });
    expect(ownerTests.flat().join(' ')).toContain('f19-supply');
    expect(ownerTests.flat().join(' ')).toContain('f33-reconciliation');
    expect(ownerTests.flat().join(' ')).toContain('f41-customer-rules');
  });

  it('keeps replay actual cost, the live maximum and the tariff estimate distinct', async () => {
    const catalog = await DemoCatalog.load(root);
    const cost = catalog.costPreview();
    expect(cost.replayActualMicrousd).toBe('0');
    expect(cost.replayLabel).toContain('zero inference cost');
    expect(cost.live.enabled).toBe(false);
    expect(cost.live.maximumUsdMicrousd).toBe('5000000');
    expect(cost.live.maximumLabel).toContain('USD 5.00');
    expect(cost.live.estimateStatus).toBe('unknown');
    expect(cost.live.disabledReasons.length).toBeGreaterThanOrEqual(2);
    const snapshot = JSON.parse(
      readFileSync(path.join(root, cost.live.pricingSnapshotPath), 'utf8'),
    ) as { revision: string; checkedAt: string };
    expect(snapshot.revision).toBe(cost.live.pricingSnapshotRevision);
    expect(snapshot.checkedAt).toBe(cost.live.tariffDate);
    expect(catalog.guidedPaths().map((guided) => guided.id)).toEqual(
      expect.arrayContaining([...REQUIRED_DEMO_GUIDED_PATH_IDS]),
    );
  });

  it('serves guided paths on real screens and an honest used-sandbox state', async () => {
    const catalog = await DemoCatalog.load(root);
    expect(catalog.variants().length).toBe(34);
    for (const guided of catalog.guidedPaths()) {
      expect(guided.steps.length).toBeGreaterThanOrEqual(2);
      for (const step of guided.steps) {
        expect(step.href.startsWith('/')).toBe(true);
      }
    }
    expect(catalog.guidedPaths().find((guided) => guided.id === 'supply-5m')?.steps).toHaveLength(9);

    const sandbox = SandboxSummarySchema.parse({
      id: '00000000-0000-4000-8000-000000000001',
      name: 'F55 catalog sandbox',
      status: 'active',
      businessEffectiveAt: '2026-11-02T09:00:00.000Z',
    });
    const response = DemoCatalogResponseSchema.parse(
      catalog.toResponse({
        sandbox,
        launches: new Map([['a-supplier-delay', launchStatus()]]),
      }),
    );
    const launched = response.scenarios.find((scenario) => scenario.id === 'a-supplier-delay');
    expect(launched?.launchState).toBe('launched');
    expect(launched?.launchMessage).toContain('F56 safe reset');
    const fresh = response.scenarios.find((scenario) => scenario.id === 'b-invoice-reconciliation');
    expect(fresh?.launchState).toBe('fresh');
    expect(fresh?.launchMessage).toBeNull();
    expect(response.cost.live.enabled).toBe(false);
    expect(response.fixtureProvenance.kind).toBe('synthetic_authored');
    expect(response.variants).toHaveLength(34);
    expect(response.securityVariants.map((variant) => variant.id).sort()).toEqual([
      'cross-sandbox',
      'forged-approval',
      'malformed-tool',
    ]);
  });
});
