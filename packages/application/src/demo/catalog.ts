import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DemoCatalogResponseSchema,
  type DemoCatalogResponse,
  type DemoLaunchStatus,
  type DemoScenario,
  type DemoSecurityVariant,
  type SandboxSummary,
} from '@nexus/contracts';

export const DEMO_MANIFEST_PATH = 'fixtures/scenarios/manifest.json';
export const DEMO_BUSINESS_DATE = '2026-11-02T09:00:00.000Z';

export interface DemoScenarioDefinition {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly expectedSituation: string;
  readonly capabilities: readonly string[];
  readonly mode: 'replay';
  readonly cost: {
    readonly basis: 'replay';
    readonly amountMicrousd: '0';
    readonly label: string;
  };
  readonly documentPath: string;
  readonly documentFilename: string;
  readonly mediaType: 'text/plain' | 'message/rfc822' | 'application/pdf';
  readonly scenario: 'supply' | 'reconciliation';
  readonly sha256: string;
  readonly supplierName: string;
  readonly purchaseOrderReference: string;
  readonly mutableFixtureKeys: readonly string[];
  readonly launchable: boolean;
  readonly unavailableReason: string | null;
}

export interface DemoSecurityDefinition {
  readonly id: string;
  readonly title: string;
  readonly expectedOutcome: 'rejected';
}

export class DemoScenarioNotFoundError extends Error {
  constructor() {
    super('The demo scenario does not exist');
    this.name = 'DemoScenarioNotFoundError';
  }
}

export class DemoFixtureInvalidError extends Error {
  constructor(message = 'The demo scenario fixture is invalid') {
    super(message);
    this.name = 'DemoFixtureInvalidError';
  }
}

export class DemoFixtureUnavailableError extends Error {
  constructor(message = 'The demo scenario is not available for launch') {
    super(message);
    this.name = 'DemoFixtureUnavailableError';
  }
}

export class DemoManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoManifestError';
  }
}

interface ParsedManifest {
  readonly businessDate: string;
  readonly scenarios: readonly DemoScenarioDefinition[];
  readonly securityVariants: readonly DemoSecurityDefinition[];
}

export function demoRootFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['NEXUS_DEMO_ROOT'];
  if (typeof configured === 'string' && configured.trim() !== '') {
    return path.resolve(configured.trim());
  }
  let candidate = process.cwd();
  for (let depth = 0; depth < 4; depth += 1) {
    if (existsSync(path.join(candidate, DEMO_MANIFEST_PATH))) {
      return candidate;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      break;
    }
    candidate = parent;
  }
  return process.cwd();
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DemoManifestError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function textValue(
  source: Record<string, unknown>,
  key: string,
  max: number,
): string {
  const value = source[key];
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new DemoManifestError(`${key} must be a bounded non-empty string`);
  }
  return value;
}

function stringArray(
  source: Record<string, unknown>,
  key: string,
  maxItems: number,
): string[] {
  const value = source[key];
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) {
    throw new DemoManifestError(`${key} must be a bounded non-empty array`);
  }
  return value.map((item) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > 200) {
      throw new DemoManifestError(`${key} entries must be bounded strings`);
    }
    return item;
  });
}

function safeFixturePath(root: string, relativePath: string): string {
  const resolved = path.resolve(root, relativePath);
  const prefix = `${path.resolve(root)}${path.sep}`;
  if (!resolved.startsWith(prefix)) {
    throw new DemoManifestError('A fixture path escapes the repository root');
  }
  return resolved;
}

async function loadManifest(root: string): Promise<ParsedManifest> {
  const manifestPath = path.join(root, DEMO_MANIFEST_PATH);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    throw new DemoManifestError('The demo manifest is missing or is not valid JSON');
  }
  const manifest = record(parsed, 'demo manifest');
  if (manifest['version'] !== 1) {
    throw new DemoManifestError('Unsupported demo manifest version');
  }
  if (manifest['mode'] !== 'replay') {
    throw new DemoManifestError('Only replay mode is enabled');
  }
  const businessDate = textValue(manifest, 'businessDate', 40);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(businessDate)) {
    throw new DemoManifestError('businessDate must be an ISO-8601 UTC timestamp');
  }
  const scenarioValues = manifest['scenarios'];
  if (!Array.isArray(scenarioValues) || scenarioValues.length === 0 || scenarioValues.length > 50) {
    throw new DemoManifestError('scenarios must be a bounded non-empty array');
  }

  const seen = new Set<string>();
  const scenarios: DemoScenarioDefinition[] = [];
  for (const value of scenarioValues) {
    const scenario = record(value, 'scenario');
    const id = textValue(scenario, 'id', 80);
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id) || seen.has(id)) {
      throw new DemoManifestError(`Invalid or duplicate scenario id ${id}`);
    }
    seen.add(id);
    const mode = scenario['mode'];
    if (mode !== 'replay') {
      throw new DemoManifestError(`Scenario ${id} must be replay-only`);
    }
    const cost = record(scenario['cost'], `scenario ${id} cost`);
    if (
      cost['basis'] !== 'replay' ||
      cost['amountMicrousd'] !== '0' ||
      typeof cost['label'] !== 'string'
    ) {
      throw new DemoManifestError(`Scenario ${id} must declare a zero-cost replay label`);
    }
    const document = record(scenario['document'], `scenario ${id} document`);
    const documentPath = textValue(document, 'path', 300);
    const documentFilename = textValue(document, 'filename', 200);
    if (documentFilename.includes('/') || documentFilename.includes('\\')) {
      throw new DemoManifestError(`Scenario ${id} document filename must not contain a path`);
    }
    const mediaType = document['mediaType'];
    if (
      mediaType !== 'text/plain' &&
      mediaType !== 'message/rfc822' &&
      mediaType !== 'application/pdf'
    ) {
      throw new DemoManifestError(`Scenario ${id} has an unsupported document media type`);
    }
    const sha256 = document['sha256'];
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new DemoManifestError(`Scenario ${id} needs a SHA-256 fixture hash`);
    }
    let launchable = true;
    let unavailableReason: string | null = null;
    if (scenario['available'] === false) {
      launchable = false;
      unavailableReason = textValue(scenario, 'unavailableReason', 300);
    }
    const workflow = scenario['workflow'] ?? 'supply';
    if (workflow !== 'supply' && workflow !== 'reconciliation') {
      throw new DemoManifestError(`Scenario ${id} has an unsupported workflow family`);
    }
    try {
      const bytes = await readFile(safeFixturePath(root, documentPath));
      if (bytes.length === 0) {
        throw new Error('empty');
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== sha256) {
        launchable = false;
        unavailableReason = 'The fixture document no longer matches its recorded hash.';
      }
    } catch {
      launchable = false;
      unavailableReason = 'The fixture document is missing from the repository.';
    }
    scenarios.push({
      id,
      title: textValue(scenario, 'title', 200),
      description: textValue(scenario, 'description', 2000),
      expectedSituation: textValue(scenario, 'expectedSituation', 500),
      capabilities: stringArray(scenario, 'capabilities', 12),
      mode: 'replay',
      cost: { basis: 'replay', amountMicrousd: '0', label: cost['label'] },
      documentPath,
      documentFilename,
      mediaType,
      scenario: workflow,
      sha256,
      supplierName: textValue(scenario, 'supplierName', 120),
      purchaseOrderReference: textValue(scenario, 'purchaseOrderReference', 40),
      mutableFixtureKeys: stringArray(scenario, 'mutableFixtureKeys', 12),
      launchable,
      unavailableReason,
    });
  }

  const securityValues = manifest['securityVariants'];
  if (!Array.isArray(securityValues) || securityValues.length > 20) {
    throw new DemoManifestError('securityVariants must be a bounded array');
  }
  const securityIds = new Set<string>();
  const securityVariants: DemoSecurityDefinition[] = [];
  for (const value of securityValues) {
    const variant = record(value, 'security variant');
    const id = textValue(variant, 'id', 80);
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id) || securityIds.has(id) || seen.has(id)) {
      throw new DemoManifestError(`Invalid or duplicate security variant id ${id}`);
    }
    securityIds.add(id);
    if (variant['expectedOutcome'] !== 'rejected') {
      throw new DemoManifestError(`Security variant ${id} must record a rejected outcome`);
    }
    const variantPath = textValue(variant, 'path', 300);
    try {
      await readFile(safeFixturePath(root, variantPath));
    } catch {
      throw new DemoManifestError(`Security variant ${id} fixture is missing`);
    }
    securityVariants.push({
      id,
      title: textValue(variant, 'title', 200),
      expectedOutcome: 'rejected',
    });
  }

  return { businessDate, scenarios, securityVariants };
}

export class DemoCatalog {
  private constructor(
    private readonly root: string,
    private readonly manifest: ParsedManifest,
  ) {}

  static async load(root = demoRootFromEnv()): Promise<DemoCatalog> {
    return new DemoCatalog(root, await loadManifest(root));
  }

  list(): readonly DemoScenarioDefinition[] {
    return this.manifest.scenarios;
  }

  securityVariants(): readonly DemoSecurityDefinition[] {
    return this.manifest.securityVariants;
  }

  businessDate(): string {
    return this.manifest.businessDate;
  }

  find(scenarioId: string): DemoScenarioDefinition {
    const scenario = this.manifest.scenarios.find((entry) => entry.id === scenarioId);
    if (!scenario) {
      if (this.manifest.securityVariants.some((entry) => entry.id === scenarioId)) {
        throw new DemoFixtureUnavailableError(
          'This security variant is a rejection fixture and is not launchable',
        );
      }
      throw new DemoScenarioNotFoundError();
    }
    if (!scenario.launchable) {
      throw new DemoFixtureUnavailableError(
        scenario.unavailableReason ?? 'The demo scenario fixture is unavailable',
      );
    }
    return scenario;
  }

  async readDocument(scenario: DemoScenarioDefinition): Promise<Buffer> {
    let bytes: Buffer;
    try {
      bytes = await readFile(safeFixturePath(this.root, scenario.documentPath));
    } catch {
      throw new DemoFixtureInvalidError('The scenario document is missing');
    }
    if (bytes.length === 0) {
      throw new DemoFixtureInvalidError('The scenario document is empty');
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== scenario.sha256) {
      throw new DemoFixtureInvalidError('The scenario document hash does not match the manifest');
    }
    return bytes;
  }

  toResponse(input: {
    readonly sandbox: SandboxSummary | null;
    readonly launches: ReadonlyMap<string, DemoLaunchStatus>;
  }): DemoCatalogResponse {
    const scenarios: DemoScenario[] = this.manifest.scenarios.map((scenario) => ({
      id: scenario.id,
      title: scenario.title,
      description: scenario.description,
      expectedSituation: scenario.expectedSituation,
      capabilities: [...scenario.capabilities],
      mode: 'replay',
      cost: { ...scenario.cost },
      document: {
        filename: scenario.documentFilename,
        mediaType: scenario.mediaType,
        sha256: scenario.sha256,
      },
      supplierName: scenario.supplierName,
      purchaseOrderReference: scenario.purchaseOrderReference,
      launchable: scenario.launchable,
      unavailableReason: scenario.unavailableReason,
    }));
    const variants: DemoSecurityVariant[] = this.manifest.securityVariants.map((variant) => ({
      id: variant.id,
      title: variant.title,
      expectedOutcome: 'rejected',
    }));
    return DemoCatalogResponseSchema.parse({
      mode: 'replay',
      businessDate: this.manifest.businessDate,
      sandbox: input.sandbox,
      scenarios: scenarios.map((scenario) => ({
        ...scenario,
        latestLaunch: input.launches.get(scenario.id) ?? null,
      })),
      securityVariants: variants,
    });
  }
}
