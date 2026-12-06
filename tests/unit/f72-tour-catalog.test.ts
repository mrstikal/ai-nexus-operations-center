import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DemoCatalog,
  DemoManifestError,
  REQUIRED_DEMO_TOUR_IDS,
} from '@nexus/application/demo/catalog';
import {
  DemoCatalogResponseSchema,
  DemoGuidedPathSchema,
  type DemoTour,
  type DemoTourStep,
} from '@nexus/contracts';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const temporaryRoots: string[] = [];

interface ManifestShape extends Record<string, unknown> {
  tours: DemoTour[];
  scenarios: Array<Record<string, unknown>>;
  cost: { live: Record<string, unknown> };
}

function manifestOf(): ManifestShape {
  return JSON.parse(
    readFileSync(path.join(root, 'fixtures/scenarios/manifest.json'), 'utf8'),
  ) as ManifestShape;
}

function makeTourRoot(
  mutate: (manifest: ManifestShape) => void,
): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'nexus-f72-'));
  temporaryRoots.push(directory);
  const fixtures = path.join(directory, 'fixtures');
  mkdirSync(path.join(fixtures, 'scenarios'), { recursive: true });
  for (const entry of readdirSync(path.join(root, 'fixtures'), {
    withFileTypes: true,
  })) {
    if (entry.name === 'scenarios') {
      for (const scenarioEntry of readdirSync(
        path.join(root, 'fixtures/scenarios'),
        { withFileTypes: true },
      )) {
        if (scenarioEntry.name === 'manifest.json') {
          continue;
        }
        symlinkSync(
          path.join(root, 'fixtures/scenarios', scenarioEntry.name),
          path.join(fixtures, 'scenarios', scenarioEntry.name),
          scenarioEntry.isDirectory() ? 'dir' : 'file',
        );
      }
      continue;
    }
    symlinkSync(
      path.join(root, 'fixtures', entry.name),
      path.join(fixtures, entry.name),
      entry.isDirectory() ? 'dir' : 'file',
    );
  }
  symlinkSync(path.join(root, 'config'), path.join(directory, 'config'), 'dir');
  symlinkSync(path.join(root, 'tests'), path.join(directory, 'tests'), 'dir');
  const manifest = manifestOf();
  mutate(manifest);
  writeFileSync(
    path.join(fixtures, 'scenarios/manifest.json'),
    JSON.stringify(manifest, null, 2),
  );
  return directory;
}

async function expectLoadRejected(
  mutate: (manifest: ManifestShape) => void,
): Promise<void> {
  const directory = makeTourRoot(mutate);
  await expect(DemoCatalog.load(directory)).rejects.toBeInstanceOf(
    DemoManifestError,
  );
}

function tour(steps: readonly DemoTour[], id: string): DemoTour {
  const match = steps.find((entry) => entry.id === id);
  if (!match) {
    throw new Error(`Missing tour ${id}`);
  }
  return match;
}

function stepOf(tourEntry: DemoTour, index: number): DemoTourStep {
  const match = tourEntry.steps[index];
  if (!match) {
    throw new Error(`Missing step ${index} in ${tourEntry.id}`);
  }
  return match;
}

afterAll(() => {
  for (const directory of temporaryRoots) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('F72 tour manifest and catalog response', () => {
  it('loads the four tours with their stable step counts and generated legacy paths', async () => {
    const catalog = await DemoCatalog.load(root);
    const tours = catalog.tours();
    expect(tours.map((entry) => entry.id)).toEqual([
      ...REQUIRED_DEMO_TOUR_IDS,
    ]);
    expect(
      Object.fromEntries(
        tours.map((entry) => [entry.id, entry.steps.length]),
      ),
    ).toEqual({
      'overview-60s': 3,
      'supply-5m': 9,
      'reconciliation-5m': 7,
      'customer-5m': 8,
    });

    const response = catalog.toResponse({ sandbox: null, launches: new Map() });
    expect(DemoCatalogResponseSchema.safeParse(response).success).toBe(true);
    expect(response.tours).toHaveLength(4);
    expect(response.scenarios).toHaveLength(4);
    expect(response.variants).toHaveLength(34);
    expect(response.cost.replayActualMicrousd).toBe('0');
    expect(response.cost.live.enabled).toBe(false);
    expect(response.cost.live.maximumUsdMicrousd).toBe('5000000');
    expect(response.cost.live.pricingSnapshotRevision).toBe(
      'pricing-snapshot-2026-11-26',
    );

    const guidedIds = response.guidedPaths.map((guided) => guided.id);
    expect(guidedIds).toEqual([...REQUIRED_DEMO_TOUR_IDS]);
    for (const guided of response.guidedPaths) {
      expect(DemoGuidedPathSchema.safeParse(guided).success).toBe(true);
    }
    const supplyTour = tour(tours, 'supply-5m');
    const supplyGuided = response.guidedPaths.find(
      (guided) => guided.id === 'supply-5m',
    );
    expect(supplyGuided?.steps.map((step) => step.label)).toEqual(
      supplyTour.steps.map((step) => step.title),
    );
    expect(supplyGuided?.steps[0]?.href).toBe('/demo');
    expect(supplyGuided?.steps[1]?.href).toBe('/cases');
    expect(supplyGuided?.steps[8]?.href).toBe('/cases');
    expect(
      response.guidedPaths.find((guided) => guided.id === 'reconciliation-5m')
        ?.steps[2]?.href,
    ).toBe('/documents');
  });

  it('rejects missing, duplicate or structurally invalid tour content', async () => {
    await expectLoadRejected((manifest) => {
      manifest.tours = manifest.tours.slice(0, 3);
    });
    await expectLoadRejected((manifest) => {
      manifest.tours[1] = { ...manifest.tours[1]!, id: 'overview-60s' };
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[1] = { ...supply.steps[1]!, id: supply.steps[0]!.id };
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[0] = {
        ...supply.steps[0]!,
        href: '/demo',
      } as DemoTourStep;
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[0] = {
        ...supply.steps[0]!,
        title: 'x'.repeat(81),
      };
    });
  });

  it('rejects unsafe tour text and invalid wait bounds', async () => {
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[2] = {
        ...supply.steps[2]!,
        context: 'Open [the case](https://example.test)',
      };
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[1] = {
        ...supply.steps[1]!,
        waitHint: {
          text: 'Waiting.',
          slowAfterSeconds: 180,
          maxWaitSeconds: 180,
          ifStuck: ['Check the worker.'],
        },
      };
    });
  });

  it('rejects unknown, unavailable or mismatched launch bindings', async () => {
    await expectLoadRejected((manifest) => {
      tour(manifest.tours, 'supply-5m').binding = {
        kind: 'launch',
        scenarioId: 'inject-email',
      } as DemoTour['binding'];
    });
    await expectLoadRejected((manifest) => {
      tour(manifest.tours, 'supply-5m').binding = {
        kind: 'launch',
        scenarioId: 'worker-crash',
      } as DemoTour['binding'];
    });
    await expectLoadRejected((manifest) => {
      tour(manifest.tours, 'supply-5m').binding = {
        kind: 'launch',
        scenarioId: 'b-scan-invoice-reconciliation',
      } as DemoTour['binding'];
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      const launch = stepOf(supply, 0);
      supply.steps[0] = {
        ...launch,
        target: { screen: 'demo.catalog', scenarioId: 'b-invoice-reconciliation' },
      };
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[1] = {
        ...stepOf(supply, 1),
        target: { screen: 'demo.catalog' },
        anchors: ['demo.catalog'],
      };
    });
    await expectLoadRejected((manifest) => {
      const overview = tour(manifest.tours, 'overview-60s');
      overview.steps[1] = {
        ...stepOf(overview, 1),
        target: { screen: 'demo.catalog', scenarioId: 'a-supplier-delay' },
      };
    });
  });

  it('rejects unknown customer templates and binding mismatches', async () => {
    await expectLoadRejected((manifest) => {
      const customer = tour(manifest.tours, 'customer-5m');
      customer.binding = {
        kind: 'customer_case',
        customerTemplateIds: ['refund'],
      } as unknown as DemoTour['binding'];
    });
    await expectLoadRejected((manifest) => {
      const customer = tour(manifest.tours, 'customer-5m');
      if (customer.binding.kind !== 'customer_case') {
        throw new Error('Expected a customer binding');
      }
      customer.binding = {
        kind: 'customer_case',
        customerTemplateIds: customer.binding.customerTemplateIds.filter(
          (templateId) => templateId !== 'return',
        ),
      };
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[4] = {
        ...stepOf(supply, 4),
        appliesWhen: {
          kind: 'variant_is',
          customerTemplateIds: ['return'],
        },
      };
    });
  });

  it('rejects case, document and proposal targets without a binding', async () => {
    await expectLoadRejected((manifest) => {
      const overview = tour(manifest.tours, 'overview-60s');
      overview.steps[0] = {
        ...stepOf(overview, 0),
        target: { screen: 'case', tab: 'overview' },
        anchors: ['case.tab'],
      };
    });
    await expectLoadRejected((manifest) => {
      const overview = tour(manifest.tours, 'overview-60s');
      overview.steps[1] = {
        ...stepOf(overview, 1),
        target: { screen: 'document' },
        anchors: ['document.correction'],
      };
    });
    await expectLoadRejected((manifest) => {
      const overview = tour(manifest.tours, 'overview-60s');
      overview.steps[2] = {
        ...stepOf(overview, 2),
        target: { screen: 'approvals.proposal' },
        anchors: ['approvals.decision'],
      };
    });
    await expectLoadRejected((manifest) => {
      const overview = tour(manifest.tours, 'overview-60s');
      overview.steps[1] = {
        ...stepOf(overview, 1),
        target: { screen: 'demo.customer' },
        anchors: ['demo.customer.template'],
      };
    });
  });

  it('rejects wrong-family tabs and document targets', async () => {
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[2] = {
        ...stepOf(supply, 2),
        target: { screen: 'case', tab: 'reconciliation' },
        anchors: ['case.tab'],
      };
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[2] = {
        ...stepOf(supply, 2),
        target: { screen: 'document' },
        anchors: ['document.correction'],
      };
    });
    await expectLoadRejected((manifest) => {
      const customer = tour(manifest.tours, 'customer-5m');
      customer.steps[3] = {
        ...stepOf(customer, 3),
        target: { screen: 'case', tab: 'alternatives' },
        anchors: ['case.tab'],
      };
    });
  });

  it('rejects anchors outside the target or without their key', async () => {
    await expectLoadRejected((manifest) => {
      const overview = tour(manifest.tours, 'overview-60s');
      overview.steps[1] = {
        ...stepOf(overview, 1),
        anchors: ['demo.scenario.launch'],
      };
    });
    await expectLoadRejected((manifest) => {
      const customer = tour(manifest.tours, 'customer-5m');
      customer.steps[0] = {
        ...stepOf(customer, 0),
        anchors: ['demo.scenario.launch'],
      };
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[2] = {
        ...stepOf(supply, 2),
        anchors: ['approvals.decision'],
      };
    });
  });

  it('rejects invalid or incomplete account declarations', async () => {
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.accounts = supply.accounts.filter(
        (account) => account.role !== 'approver_finance',
      );
    });
    await expectLoadRejected((manifest) => {
      const customer = tour(manifest.tours, 'customer-5m');
      customer.accounts = customer.accounts.filter(
        (account) => account.role !== 'approver_finance',
      );
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.accounts = supply.accounts.map((account) =>
        account.role === 'approver_ops'
          ? { username: 'operator', role: 'approver_ops' }
          : account,
      );
    });
    await expectLoadRejected((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.accounts = [
        ...supply.accounts,
        { username: 'ops.approver', role: 'approver_ops' },
      ];
    });
    await expectLoadRejected((manifest) => {
      const overview = tour(manifest.tours, 'overview-60s');
      overview.accounts = [];
    });
  });

  it('still rejects a corrupted pricing coupling', async () => {
    await expectLoadRejected((manifest) => {
      manifest.cost.live['pricingSnapshotRevision'] = 'stale-snapshot';
    });
    await expectLoadRejected((manifest) => {
      manifest.cost.live['tariffDate'] = '2025-01-01';
    });
  });

  it('bounds the compatibility description without splitting surrogate pairs', async () => {
    const longContext = 'a'.repeat(399) + '😀' + 'b'.repeat(100);
    const directory = makeTourRoot((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[2] = {
        ...stepOf(supply, 2),
        context: longContext,
      };
    });
    const catalog = await DemoCatalog.load(directory);
    const response = catalog.toResponse({ sandbox: null, launches: new Map() });
    const description = response.guidedPaths.find(
      (guided) => guided.id === 'supply-5m',
    )?.steps[2]?.description;
    expect(description).toBe('a'.repeat(399));
    expect((description ?? '').length).toBeLessThanOrEqual(400);

    const plainDirectory = makeTourRoot((manifest) => {
      const supply = tour(manifest.tours, 'supply-5m');
      supply.steps[2] = {
        ...stepOf(supply, 2),
        context: 'c'.repeat(500),
      };
    });
    const plainCatalog = await DemoCatalog.load(plainDirectory);
    const plainResponse = plainCatalog.toResponse({
      sandbox: null,
      launches: new Map(),
    });
    expect(
      plainResponse.guidedPaths.find((guided) => guided.id === 'supply-5m')
        ?.steps[2]?.description,
    ).toBe('c'.repeat(400));
  });
});
