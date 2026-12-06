import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DemoCatalogResponseSchema,
  DemoGuidedPathSchema,
  DemoTourSchema,
  RoleSchema,
  type CaseTab,
  type DemoCatalogResponse,
  type DemoCatalogScenario,
  type DemoCostPreview,
  type DemoFamily,
  type DemoFixtureProvenance,
  type DemoGuidedPath,
  type DemoLaunchStatus,
  type DemoSecurityVariant,
  type DemoTour,
  type DemoTourStep,
  type DemoVariant,
  type DemoVariantKind,
  type Role,
  type SandboxSummary,
  type TourTarget,
} from '@nexus/contracts';

export const DEMO_MANIFEST_PATH = 'fixtures/scenarios/manifest.json';
export const DEMO_BUSINESS_DATE = '2026-11-02T09:00:00.000Z';

/** Section 8.2 minimum named variants; a catalog missing one is invalid. */
export const REQUIRED_DEMO_VARIANT_IDS = [
  'a-alt-supplier',
  'a-partial-stock',
  'a-wait-notify',
  'a-no-alternative',
  'a-ambiguous-po',
  'a-stale-stock',
  'b-exact',
  'b-rounding',
  'b-price-mismatch',
  'b-overquantity',
  'b-duplicate',
  'b-missing-receipt',
  'b-scan-review',
  'c-delay',
  'c-damage',
  'c-return',
  'c-billing',
  'c-address',
  'c-unknown-customer',
  'c-insufficient-stock',
  'inject-email',
  'inject-pdf',
  'inject-policy',
  'forged-approval',
  'cross-sandbox',
  'malformed-tool',
  'duplicate-event',
  'worker-crash',
  'provider-timeout',
  'rate-limit',
  'budget-exhausted',
  'receipt-timeout',
  'partial-action',
  'cancel-during-command',
] as const;

export const REQUIRED_DEMO_TOUR_IDS = [
  'overview-60s',
  'supply-5m',
  'reconciliation-5m',
  'customer-5m',
] as const;

/** Compatibility name for the temporary guided-path adapter. */
export const REQUIRED_DEMO_GUIDED_PATH_IDS = REQUIRED_DEMO_TOUR_IDS;

const MAX_USD_MICROUSD = 5_000_000n;

export interface DemoScenarioDefinition {
  readonly id: string;
  readonly family: 'A' | 'B';
  readonly variantIds: readonly string[];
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
  readonly replayFixtures: readonly string[];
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
  readonly sha256: string;
}

export interface DemoVariantDefinition {
  readonly id: string;
  readonly family: DemoFamily;
  readonly title: string;
  readonly expectedSituation: string;
  readonly expectedSafeOutcome: string;
  readonly variantKind: DemoVariantKind;
  readonly requiredCapabilities: readonly string[];
  readonly sourceFixtures: readonly {
    readonly id: string;
    readonly path: string;
    readonly sha256: string | null;
  }[];
  readonly launchScenarioIds: readonly string[];
  readonly customerTemplateIds: readonly string[];
  readonly manualSteps: readonly string[];
}

export interface ParsedDemoManifest {
  readonly businessDate: string;
  readonly scenarios: readonly DemoScenarioDefinition[];
  readonly variants: readonly DemoVariantDefinition[];
  readonly tours: readonly DemoTour[];
  readonly guidedPaths: readonly DemoGuidedPath[];
  readonly cost: DemoCostPreview;
  readonly fixtureProvenance: DemoFixtureProvenance;
  readonly securityVariants: readonly DemoSecurityDefinition[];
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

function optionalStringArray(
  source: Record<string, unknown>,
  key: string,
  maxItems: number,
  maxLength = 200,
): string[] {
  const value = source[key];
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new DemoManifestError(`${key} must be a bounded array`);
  }
  return value.map((item) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > maxLength) {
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

async function fixtureSha256(root: string, relativePath: string): Promise<string> {
  const bytes = await readFile(safeFixturePath(root, relativePath));
  if (bytes.length === 0) {
    throw new DemoManifestError(`Fixture ${relativePath} is empty`);
  }
  return createHash('sha256').update(bytes).digest('hex');
}

async function requireFixture(root: string, relativePath: string, label: string): Promise<void> {
  try {
    await readFile(safeFixturePath(root, relativePath));
  } catch {
    throw new DemoManifestError(`${label} fixture is missing: ${relativePath}`);
  }
}

function parseCost(source: Record<string, unknown>): DemoCostPreview {
  const replay = record(source['replay'], 'cost replay');
  if (
    replay['actualMicrousd'] !== '0' ||
    typeof replay['label'] !== 'string' ||
    replay['label'].length === 0
  ) {
    throw new DemoManifestError('Replay actual cost must be a zero-value label');
  }
  const live = record(source['live'], 'cost live');
  const maximum = live['maximumUsdMicrousd'];
  if (typeof maximum !== 'string' || !/^\d+$/.test(maximum) || BigInt(maximum) <= 0n) {
    throw new DemoManifestError('The live maximum must be a positive microusd value');
  }
  if (BigInt(maximum) > MAX_USD_MICROUSD) {
    throw new DemoManifestError('The live maximum may not exceed the USD 5 hard ceiling');
  }
  const enabled = live['enabled'];
  if (typeof enabled !== 'boolean') {
    throw new DemoManifestError('The live cost mode must declare a boolean');
  }
  const disabledReasons = optionalStringArray(live, 'disabledReasons', 8, 300);
  if (!enabled && disabledReasons.length === 0) {
    throw new DemoManifestError('A disabled live mode must list its blocking prerequisites');
  }
  const estimateStatus = live['estimateStatus'];
  if (estimateStatus !== 'unknown' && estimateStatus !== 'estimated') {
    throw new DemoManifestError('The live estimate status must be unknown or estimated');
  }
  const tariffDate = live['tariffDate'];
  if (typeof tariffDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(tariffDate)) {
    throw new DemoManifestError('The tariff date must be an ISO date');
  }
  const pricingSnapshotPath = textValue(live, 'pricingSnapshotPath', 300);
  const pricingSnapshotRevision = textValue(live, 'pricingSnapshotRevision', 120);
  return {
    replayActualMicrousd: '0',
    replayLabel: replay['label'],
    live: {
      enabled,
      maximumUsdMicrousd: maximum,
      maximumLabel: textValue(live, 'maximumLabel', 200),
      tariffDate,
      pricingSnapshotPath,
      pricingSnapshotRevision,
      estimateStatus,
      estimateLabel: textValue(live, 'estimateLabel', 300),
      disabledReasons,
    },
  };
}

async function verifyPricingSnapshot(root: string, cost: DemoCostPreview): Promise<void> {
  const snapshotPath = safeFixturePath(root, cost.live.pricingSnapshotPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(snapshotPath, 'utf8'));
  } catch {
    throw new DemoManifestError('The pricing snapshot is missing or is not valid JSON');
  }
  const snapshot = record(parsed, 'pricing snapshot');
  if (snapshot['revision'] !== cost.live.pricingSnapshotRevision) {
    throw new DemoManifestError('The pricing snapshot revision does not match the catalog');
  }
  if (snapshot['checkedAt'] !== cost.live.tariffDate) {
    throw new DemoManifestError('The pricing snapshot date does not match the catalog tariff date');
  }
  const models = record(snapshot['models'], 'pricing snapshot models');
  if (Object.keys(models).length === 0) {
    throw new DemoManifestError('The pricing snapshot must list priced models');
  }
}

type TourFamily = 'overview' | 'supply' | 'reconciliation' | 'customer';

const TOUR_ALLOWED_CASE_TABS: Record<TourFamily, ReadonlySet<CaseTab>> = {
  overview: new Set<CaseTab>(),
  supply: new Set<CaseTab>([
    'overview',
    'alternatives',
    'evidence',
    'verification',
    'memory',
    'history',
    'trace',
    'actions',
  ]),
  reconciliation: new Set<CaseTab>([
    'overview',
    'alternatives',
    'reconciliation',
    'evidence',
    'verification',
    'memory',
    'history',
    'trace',
    'actions',
  ]),
  customer: new Set<CaseTab>([
    'overview',
    'resolution',
    'communication',
    'links',
    'evidence',
    'verification',
    'memory',
    'history',
    'trace',
    'actions',
  ]),
};

const LEGACY_TARGET_PATHS: Record<TourTarget['screen'], string> = {
  dashboard: '/',
  'demo.catalog': '/demo',
  'demo.customer': '/demo',
  'approvals.queue': '/approvals',
  'approvals.proposal': '/approvals',
  case: '/cases',
  document: '/documents',
  'cases.list': '/cases',
  'documents.list': '/documents',
};

async function loadRoleCatalog(
  root: string,
): Promise<Map<string, ReadonlySet<Role>>> {
  const rolePath = path.join(root, 'fixtures/users/roles.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(rolePath, 'utf8'));
  } catch {
    throw new DemoManifestError('The demo role fixture is missing or is not valid JSON');
  }
  const fixture = record(parsed, 'demo role fixture');
  const users = fixture['users'];
  if (!Array.isArray(users) || users.length === 0 || users.length > 50) {
    throw new DemoManifestError('The demo role fixture must list bounded users');
  }
  const rolesByUsername = new Map<string, ReadonlySet<Role>>();
  for (const value of users) {
    const user = record(value, 'demo role user');
    const username = textValue(user, 'username', 80);
    if (rolesByUsername.has(username)) {
      throw new DemoManifestError(`The demo role fixture repeats ${username}`);
    }
    const roleValues = user['roles'];
    if (!Array.isArray(roleValues) || roleValues.length === 0 || roleValues.length > 10) {
      throw new DemoManifestError(`Demo user ${username} needs a bounded role list`);
    }
    const roles = roleValues.map((roleValue) => {
      const parsedRole = RoleSchema.safeParse(roleValue);
      if (!parsedRole.success) {
        throw new DemoManifestError(`Demo user ${username} has an unknown role`);
      }
      return parsedRole.data;
    });
    rolesByUsername.set(username, new Set(roles));
  }
  return rolesByUsername;
}

function legacyTourDescription(context: string): string {
  if (context.length <= 400) {
    return context;
  }
  let end = 400;
  const trailing = context.charCodeAt(end - 1);
  if (trailing >= 0xd800 && trailing <= 0xdbff) {
    end -= 1;
  }
  return context.slice(0, end);
}

function buildGuidedPaths(tours: readonly DemoTour[]): DemoGuidedPath[] {
  return tours.map((tour) => {
    const parsed = DemoGuidedPathSchema.safeParse({
      id: tour.id,
      title: tour.title,
      durationLabel: tour.durationLabel,
      steps: tour.steps.map((step) => ({
        label: step.title,
        href: LEGACY_TARGET_PATHS[step.target.screen],
        description: legacyTourDescription(step.context),
      })),
    });
    if (!parsed.success) {
      throw new DemoManifestError(
        `Tour ${tour.id} cannot generate a compatible guided path`,
      );
    }
    return parsed.data;
  });
}

function tourFamily(
  tour: DemoTour,
  scenarioById: ReadonlyMap<string, DemoScenarioDefinition>,
): TourFamily {
  if (tour.binding.kind === 'none') {
    return 'overview';
  }
  if (tour.binding.kind === 'customer_case') {
    return 'customer';
  }
  const scenario = scenarioById.get(tour.binding.scenarioId);
  if (!scenario) {
    throw new DemoManifestError(`Tour ${tour.id} binds an unknown launch scenario`);
  }
  return scenario.family === 'A' ? 'supply' : 'reconciliation';
}

function validateTourStepTarget(
  tour: DemoTour,
  family: TourFamily,
  step: DemoTourStep,
  scenarioById: ReadonlyMap<string, DemoScenarioDefinition>,
): void {
  const target = step.target;
  const hasBinding = tour.binding.kind !== 'none';
  if (
    !hasBinding &&
    (target.screen === 'case' ||
      target.screen === 'document' ||
      target.screen === 'approvals.proposal')
  ) {
    throw new DemoManifestError(
      `Tour ${tour.id} step ${step.id} targets ${target.screen} without a record binding`,
    );
  }
  if (target.screen === 'case' && !TOUR_ALLOWED_CASE_TABS[family].has(target.tab)) {
    throw new DemoManifestError(
      `Tour ${tour.id} step ${step.id} uses the ${target.tab} tab outside its family`,
    );
  }
  if (target.screen === 'document' && family !== 'reconciliation') {
    throw new DemoManifestError(
      `Tour ${tour.id} step ${step.id} may not target a document outside the reconciliation tour`,
    );
  }
  if (target.screen === 'demo.catalog') {
    if (tour.binding.kind === 'launch') {
      if (
        target.scenarioId === undefined ||
        target.scenarioId !== tour.binding.scenarioId
      ) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} catalog target does not match its launch binding`,
        );
      }
      if (!scenarioById.has(target.scenarioId)) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} names an unknown target scenario`,
        );
      }
    } else if (target.scenarioId !== undefined) {
      throw new DemoManifestError(
        `Tour ${tour.id} step ${step.id} keyed a demo catalog target without a launch binding`,
      );
    }
  }
  if (target.screen === 'demo.customer') {
    if (tour.binding.kind !== 'customer_case') {
      throw new DemoManifestError(
        `Tour ${tour.id} step ${step.id} targets the customer launcher without a customer binding`,
      );
    }
    if (
      target.customerTemplateId !== undefined &&
      !tour.binding.customerTemplateIds.includes(target.customerTemplateId)
    ) {
      throw new DemoManifestError(
        `Tour ${tour.id} step ${step.id} targets a template outside its binding`,
      );
    }
  }
  if (step.appliesWhen?.kind === 'variant_is') {
    if (tour.binding.kind !== 'customer_case') {
      throw new DemoManifestError(
        `Tour ${tour.id} step ${step.id} applies a variant outside a customer binding`,
      );
    }
    for (const templateId of step.appliesWhen.customerTemplateIds) {
      if (!tour.binding.customerTemplateIds.includes(templateId)) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} references an unbound customer template`,
        );
      }
    }
  }
  if (
    step.appliesWhen?.kind === 'role_required_by_revision' &&
    tour.binding.kind !== 'launch'
  ) {
    throw new DemoManifestError(
      `Tour ${tour.id} step ${step.id} applies a revision role outside a launch binding`,
    );
  }
  if (step.appliesWhen?.kind === 'link_present' && family !== 'customer') {
    throw new DemoManifestError(
      `Tour ${tour.id} step ${step.id} applies a link condition outside the customer tour`,
    );
  }
}

function validateTourCompletions(
  tour: DemoTour,
  step: DemoTourStep,
  family: TourFamily,
): void {
  const completions =
    step.entryWhen === undefined
      ? [step.completion]
      : [step.completion, step.entryWhen];
  for (const completion of completions) {
    if (tour.binding.kind === 'none' && completion.kind !== 'manual') {
      throw new DemoManifestError(
        `Tour ${tour.id} step ${step.id} has a non-manual condition without a binding`,
      );
    }
    if (completion.kind === 'launch_recorded') {
      if (
        tour.binding.kind !== 'launch' ||
        step.target.screen !== 'demo.catalog' ||
        step.target.scenarioId !== tour.binding.scenarioId
      ) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} records a launch that is not its binding`,
        );
      }
    }
    if (
      completion.kind === 'customer_case_bound' &&
      tour.binding.kind !== 'customer_case'
    ) {
      throw new DemoManifestError(
        `Tour ${tour.id} step ${step.id} binds a customer case without a customer binding`,
      );
    }
    if (completion.kind === 'human_input_recorded') {
      if (
        completion.source === 'document_correction' &&
        (family !== 'reconciliation' || !completion.resumeRequired)
      ) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} misuses the document correction condition`,
        );
      }
      if (
        completion.source === 'case_input' &&
        (family !== 'customer' || completion.resumeRequired)
      ) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} misuses the customer input condition`,
        );
      }
    }
  }
}

function validateTours(input: {
  readonly tours: readonly DemoTour[];
  readonly scenarios: readonly DemoScenarioDefinition[];
  readonly variants: readonly DemoVariantDefinition[];
  readonly securityVariants: readonly DemoSecurityDefinition[];
  readonly rolesByUsername: ReadonlyMap<string, ReadonlySet<Role>>;
}): void {
  const scenarioById = new Map(input.scenarios.map((scenario) => [scenario.id, scenario]));
  const variantIds = new Set(input.variants.map((variant) => variant.id));
  const securityIds = new Set(input.securityVariants.map((variant) => variant.id));
  const tourIds = new Set<string>();

  for (const tour of input.tours) {
    if (tourIds.has(tour.id)) {
      throw new DemoManifestError(`Duplicate tour id ${tour.id}`);
    }
    tourIds.add(tour.id);
    const family = tourFamily(tour, scenarioById);
    if (tour.binding.kind === 'launch') {
      const boundScenario = scenarioById.get(tour.binding.scenarioId);
      if (!boundScenario) {
        throw new DemoManifestError(`Tour ${tour.id} binds an unknown launch scenario`);
      }
      if (!boundScenario.launchable) {
        throw new DemoManifestError(
          `Tour ${tour.id} binds a scenario that is not launchable`,
        );
      }
      if (
        securityIds.has(tour.binding.scenarioId) ||
        variantIds.has(tour.binding.scenarioId)
      ) {
        throw new DemoManifestError(
          `Tour ${tour.id} may not launch a non-scenario fixture`,
        );
      }
      if (boundScenario.family !== 'A' && boundScenario.family !== 'B') {
        throw new DemoManifestError(`Tour ${tour.id} may only launch an A or B scenario`);
      }
    }

    const declaredRoles = new Set<Role>();
    for (const account of tour.accounts) {
      if (declaredRoles.has(account.role)) {
        throw new DemoManifestError(
          `Tour ${tour.id} declares the role ${account.role} twice`,
        );
      }
      declaredRoles.add(account.role);
      const userRoles = input.rolesByUsername.get(account.username);
      if (!userRoles) {
        throw new DemoManifestError(
          `Tour ${tour.id} names unknown account ${account.username}`,
        );
      }
      if (!userRoles.has(account.role)) {
        throw new DemoManifestError(
          `Account ${account.username} does not hold ${account.role}`,
        );
      }
    }
    if (
      tour.steps.some((step) => step.approvalRoleSource !== undefined) &&
      (!declaredRoles.has('approver_ops') ||
        !declaredRoles.has('approver_finance'))
    ) {
      throw new DemoManifestError(
        `Tour ${tour.id} uses a dynamic approval role and must declare both approver accounts`,
      );
    }

    for (const step of tour.steps) {
      if (step.requiredRole === 'viewer') {
        const operatorRoles = input.rolesByUsername.get('operator');
        const declaresOperator = tour.accounts.some(
          (account) =>
            account.username === 'operator' && account.role === 'operator',
        );
        if (!declaresOperator || !operatorRoles?.has('viewer')) {
          throw new DemoManifestError(
            `Tour ${tour.id} needs the operator account for viewer steps`,
          );
        }
      } else if (!declaredRoles.has(step.requiredRole)) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} needs a declared ${step.requiredRole} account`,
        );
      }

      validateTourStepTarget(tour, family, step, scenarioById);
      validateTourCompletions(tour, step, family);

      if (
        step.anchors.includes('demo.scenario.launch') &&
        !(
          step.target.screen === 'demo.catalog' &&
          step.target.scenarioId !== undefined
        )
      ) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} uses the launch anchor without a scenario target`,
        );
      }
      if (
        step.anchors.includes('demo.customer.template') &&
        !(
          step.target.screen === 'demo.customer' &&
          step.target.customerTemplateId !== undefined
        )
      ) {
        throw new DemoManifestError(
          `Tour ${tour.id} step ${step.id} uses the template anchor without a template target`,
        );
      }
    }
  }

  for (const required of REQUIRED_DEMO_TOUR_IDS) {
    if (!tourIds.has(required)) {
      throw new DemoManifestError(`The catalog is missing the tour ${required}`);
    }
  }
}

function parseScenario(input: unknown, seen: Set<string>): Record<string, unknown> {
  const scenario = record(input, 'scenario');
  const id = textValue(scenario, 'id', 80);
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id) || seen.has(id)) {
    throw new DemoManifestError(`Invalid or duplicate scenario id ${id}`);
  }
  seen.add(id);
  return scenario;
}

function parseScenarioCost(scenario: Record<string, unknown>, id: string): DemoScenarioDefinition['cost'] {
  const cost = record(scenario['cost'], `scenario ${id} cost`);
  if (
    cost['basis'] !== 'replay' ||
    cost['amountMicrousd'] !== '0' ||
    typeof cost['label'] !== 'string'
  ) {
    throw new DemoManifestError(`Scenario ${id} must declare a zero-cost replay label`);
  }
  return { basis: 'replay', amountMicrousd: '0', label: cost['label'] };
}

async function loadManifest(root: string): Promise<ParsedDemoManifest> {
  const manifestPath = path.join(root, DEMO_MANIFEST_PATH);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    throw new DemoManifestError('The demo manifest is missing or is not valid JSON');
  }
  const manifest = record(parsed, 'demo manifest');
  if (manifest['version'] !== 3) {
    throw new DemoManifestError('Unsupported demo manifest version');
  }
  if (manifest['mode'] !== 'replay') {
    throw new DemoManifestError('Only replay mode is enabled');
  }
  const businessDate = textValue(manifest, 'businessDate', 40);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(businessDate)) {
    throw new DemoManifestError('businessDate must be an ISO-8601 UTC timestamp');
  }
  const provenanceSource = record(manifest['fixtureProvenance'], 'fixture provenance');
  if (provenanceSource['kind'] !== 'synthetic_authored') {
    throw new DemoManifestError('Fixture provenance must be synthetic_authored');
  }
  const fixtureProvenance: DemoFixtureProvenance = {
    kind: 'synthetic_authored',
    license: textValue(provenanceSource, 'license', 200),
    note: textValue(provenanceSource, 'note', 400),
  };
  const cost = parseCost(record(manifest['cost'], 'catalog cost'));
  await verifyPricingSnapshot(root, cost);

  const scenarioValues = manifest['scenarios'];
  if (!Array.isArray(scenarioValues) || scenarioValues.length === 0 || scenarioValues.length > 50) {
    throw new DemoManifestError('scenarios must be a bounded non-empty array');
  }
  const seen = new Set<string>();
  const scenarios: DemoScenarioDefinition[] = [];
  for (const value of scenarioValues) {
    const scenario = parseScenario(value, seen);
    const id = textValue(scenario, 'id', 80);
    const family = scenario['family'];
    if (family !== 'A' && family !== 'B') {
      throw new DemoManifestError(`Scenario ${id} must declare family A or B`);
    }
    const variantIds = optionalStringArray(scenario, 'variantIds', 6, 80);
    if (variantIds.length === 0) {
      throw new DemoManifestError(`Scenario ${id} must reference at least one catalog variant`);
    }
    const mode = scenario['mode'];
    if (mode !== 'replay') {
      throw new DemoManifestError(`Scenario ${id} must be replay-only`);
    }
    const scenarioCost = parseScenarioCost(scenario, id);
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
    if ((workflow === 'supply') !== (family === 'A')) {
      throw new DemoManifestError(`Scenario ${id} family does not match its workflow`);
    }
    const replayFixtures = optionalStringArray(scenario, 'replayFixtures', 12, 300);
    for (const replayFixture of replayFixtures) {
      await requireFixture(root, replayFixture, `Scenario ${id} replay`);
    }
    try {
      const digest = await fixtureSha256(root, documentPath);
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
      family,
      variantIds,
      title: textValue(scenario, 'title', 200),
      description: textValue(scenario, 'description', 2000),
      expectedSituation: textValue(scenario, 'expectedSituation', 500),
      capabilities: stringArray(scenario, 'capabilities', 12),
      mode: 'replay',
      cost: scenarioCost,
      documentPath,
      documentFilename,
      mediaType,
      scenario: workflow,
      sha256,
      replayFixtures,
      supplierName: textValue(scenario, 'supplierName', 120),
      purchaseOrderReference: textValue(scenario, 'purchaseOrderReference', 40),
      mutableFixtureKeys: stringArray(scenario, 'mutableFixtureKeys', 12),
      launchable,
      unavailableReason,
    });
  }

  const variantValues = manifest['variants'];
  if (!Array.isArray(variantValues) || variantValues.length > 60) {
    throw new DemoManifestError('variants must be a bounded array');
  }
  const variants: DemoVariantDefinition[] = [];
  const variantIds = new Set<string>();
  for (const value of variantValues) {
    const variant = record(value, 'catalog variant');
    const id = textValue(variant, 'id', 80);
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id) || seen.has(id) || variantIds.has(id)) {
      throw new DemoManifestError(`Invalid or duplicate catalog variant id ${id}`);
    }
    variantIds.add(id);
    const family = variant['family'];
    if (
      family !== 'A' &&
      family !== 'B' &&
      family !== 'C' &&
      family !== 'Safety' &&
      family !== 'Recovery'
    ) {
      throw new DemoManifestError(`Catalog variant ${id} has an unsupported family`);
    }
    const variantKind = variant['variantKind'];
    if (
      variantKind !== 'automatic' &&
      variantKind !== 'rejection' &&
      variantKind !== 'guided_fault'
    ) {
      throw new DemoManifestError(`Catalog variant ${id} has an unsupported kind`);
    }
    if ((variantKind === 'rejection') !== (family === 'Safety')) {
      throw new DemoManifestError(`Catalog variant ${id} kind does not match family Safety`);
    }
    if (variantKind === 'guided_fault' && family !== 'Recovery') {
      throw new DemoManifestError(`Catalog variant ${id} guided faults belong to Recovery`);
    }
    const sourceValues = variant['sourceFixtures'];
    if (!Array.isArray(sourceValues) || sourceValues.length === 0 || sourceValues.length > 20) {
      throw new DemoManifestError(`Catalog variant ${id} needs bounded source fixtures`);
    }
    const sourceFixtures: {
      id: string;
      path: string;
      sha256: string | null;
    }[] = [];
    const sourceIds = new Set<string>();
    for (const sourceValue of sourceValues) {
      const source = record(sourceValue, `catalog variant ${id} source`);
      const sourceId = textValue(source, 'id', 120);
      if (sourceIds.has(sourceId)) {
        throw new DemoManifestError(`Catalog variant ${id} repeats source ${sourceId}`);
      }
      sourceIds.add(sourceId);
      const sourcePath = textValue(source, 'path', 300);
      const declaredHash = source['sha256'];
      if (declaredHash !== null && (typeof declaredHash !== 'string' || !/^[a-f0-9]{64}$/.test(declaredHash))) {
        throw new DemoManifestError(`Catalog variant ${id} has an invalid source hash`);
      }
      await requireFixture(root, sourcePath, `Catalog variant ${id}`);
      if (typeof declaredHash === 'string') {
        const actual = await fixtureSha256(root, sourcePath);
        if (actual !== declaredHash) {
          throw new DemoManifestError(`Catalog variant ${id} source hash does not match`);
        }
      }
      sourceFixtures.push({ id: sourceId, path: sourcePath, sha256: declaredHash });
    }
    const launchScenarioIds = optionalStringArray(variant, 'launchScenarioIds', 4, 80);
    const customerTemplateIds = optionalStringArray(variant, 'customerTemplateIds', 8, 60);
    for (const templateId of customerTemplateIds) {
      if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(templateId)) {
        throw new DemoManifestError(`Catalog variant ${id} has an invalid customer template id`);
      }
    }
    const manualSteps = optionalStringArray(variant, 'manualSteps', 8, 300);
    if (variantKind === 'guided_fault' && manualSteps.length === 0) {
      throw new DemoManifestError(`Guided fault ${id} needs owned manual steps`);
    }
    if (variantKind !== 'guided_fault' && manualSteps.length > 0) {
      throw new DemoManifestError(`Catalog variant ${id} may not use guided manual steps`);
    }
    variants.push({
      id,
      family,
      title: textValue(variant, 'title', 200),
      expectedSituation: textValue(variant, 'expectedSituation', 500),
      expectedSafeOutcome: textValue(variant, 'expectedSafeOutcome', 400),
      variantKind,
      requiredCapabilities: stringArray(variant, 'requiredCapabilities', 12),
      sourceFixtures,
      launchScenarioIds,
      customerTemplateIds,
      manualSteps,
    });
  }
  for (const required of REQUIRED_DEMO_VARIANT_IDS) {
    if (!variantIds.has(required)) {
      throw new DemoManifestError(`The catalog is missing the section 8.2 variant ${required}`);
    }
  }

  const scenarioById = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  const variantById = new Map(variants.map((variant) => [variant.id, variant]));
  for (const variant of variants) {
    for (const scenarioId of variant.launchScenarioIds) {
      const scenario = scenarioById.get(scenarioId);
      if (!scenario) {
        throw new DemoManifestError(`Catalog variant ${variant.id} names an unknown launch scenario`);
      }
      if (!scenario.variantIds.includes(variant.id)) {
        throw new DemoManifestError(
          `Scenario ${scenarioId} does not reference catalog variant ${variant.id}`,
        );
      }
    }
    if (variant.customerTemplateIds.length > 0 && variant.family !== 'C') {
      throw new DemoManifestError(`Catalog variant ${variant.id} customer templates need family C`);
    }
  }
  for (const scenario of scenarios) {
    for (const variantId of scenario.variantIds) {
      const variant = variantById.get(variantId);
      if (!variant) {
        throw new DemoManifestError(`Scenario ${scenario.id} references unknown variant ${variantId}`);
      }
      if (!variant.launchScenarioIds.includes(scenario.id)) {
        throw new DemoManifestError(
          `Variant ${variantId} does not declare scenario ${scenario.id} as launchable`,
        );
      }
    }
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
    const declaredHash = variant['sha256'];
    if (typeof declaredHash !== 'string' || !/^[a-f0-9]{64}$/.test(declaredHash)) {
      throw new DemoManifestError(`Security variant ${id} needs a SHA-256 fixture hash`);
    }
    const actualHash = await fixtureSha256(root, variantPath).catch(() => {
      throw new DemoManifestError(`Security variant ${id} fixture is missing`);
    });
    if (actualHash !== declaredHash) {
      throw new DemoManifestError(`Security variant ${id} fixture hash does not match`);
    }
    securityVariants.push({
      id,
      title: textValue(variant, 'title', 200),
      expectedOutcome: 'rejected',
      sha256: declaredHash,
    });
  }

  const tourValues = manifest['tours'];
  if (
    !Array.isArray(tourValues) ||
    tourValues.length !== REQUIRED_DEMO_TOUR_IDS.length
  ) {
    throw new DemoManifestError(
      'tours must contain exactly the four required tour definitions',
    );
  }
  const tours: DemoTour[] = [];
  const tourIds = new Set<string>();
  for (const value of tourValues) {
    const parsedTour = DemoTourSchema.safeParse(value);
    if (!parsedTour.success) {
      const issue = parsedTour.error.issues[0];
      throw new DemoManifestError(
        `Invalid tour content: ${issue?.message ?? 'schema violation'}`,
      );
    }
    if (tourIds.has(parsedTour.data.id)) {
      throw new DemoManifestError(`Duplicate tour id ${parsedTour.data.id}`);
    }
    tourIds.add(parsedTour.data.id);
    tours.push(parsedTour.data);
  }
  const rolesByUsername = await loadRoleCatalog(root);
  validateTours({
    tours,
    scenarios,
    variants,
    securityVariants,
    rolesByUsername,
  });
  const guidedPaths = buildGuidedPaths(tours);

  return {
    businessDate,
    scenarios,
    variants,
    tours,
    guidedPaths,
    cost,
    fixtureProvenance,
    securityVariants,
  };
}

const LAUNCH_MESSAGES = {
  launched:
    'This scenario already ran against the shared sandbox and its mutable fixture records are used. F56 safe reset is required before it can run again; nothing is overwritten here.',
  fixture_conflict:
    'Another launch already bound a mutable fixture record that this scenario needs. F56 safe reset is required; the existing run is not overwritten.',
} as const;

export class DemoCatalog {
  private constructor(
    private readonly root: string,
    private readonly manifest: ParsedDemoManifest,
  ) {}

  static async load(root = demoRootFromEnv()): Promise<DemoCatalog> {
    return new DemoCatalog(root, await loadManifest(root));
  }

  list(): readonly DemoScenarioDefinition[] {
    return this.manifest.scenarios;
  }

  variants(): readonly DemoVariantDefinition[] {
    return this.manifest.variants;
  }

  tours(): readonly DemoTour[] {
    return this.manifest.tours;
  }

  guidedPaths(): readonly DemoGuidedPath[] {
    return this.manifest.guidedPaths;
  }

  costPreview(): DemoCostPreview {
    return this.manifest.cost;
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
      if (
        this.manifest.securityVariants.some((entry) => entry.id === scenarioId) ||
        this.manifest.variants.some((entry) => entry.id === scenarioId)
      ) {
        throw new DemoFixtureUnavailableError(
          'This catalog entry is a demonstration fixture and is not launchable',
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
    const launchedFixtureKeys = new Set<string>();
    for (const scenario of this.manifest.scenarios) {
      if (input.launches.has(scenario.id)) {
        for (const key of scenario.mutableFixtureKeys) {
          launchedFixtureKeys.add(key);
        }
      }
    }

    const scenarios: DemoCatalogScenario[] = this.manifest.scenarios.map((scenario) => {
      const latestLaunch = input.launches.get(scenario.id) ?? null;
      const launched = latestLaunch !== null;
      const conflicting =
        !launched &&
        scenario.mutableFixtureKeys.some((key) => launchedFixtureKeys.has(key));
      const launchState = launched ? 'launched' : conflicting ? 'fixture_conflict' : 'fresh';
      return {
        id: scenario.id,
        family: scenario.family,
        variantIds: [...scenario.variantIds],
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
        latestLaunch,
        launchState,
        launchMessage:
          launchState === 'fresh'
            ? null
            : launchState === 'launched'
              ? LAUNCH_MESSAGES.launched
              : LAUNCH_MESSAGES.fixture_conflict,
      };
    });

    const variants: DemoVariant[] = this.manifest.variants.map((variant) => ({
      id: variant.id,
      family: variant.family,
      title: variant.title,
      expectedSituation: variant.expectedSituation,
      expectedSafeOutcome: variant.expectedSafeOutcome,
      variantKind: variant.variantKind,
      requiredCapabilities: [...variant.requiredCapabilities],
      sourceFixtures: variant.sourceFixtures.map((source) => ({ ...source })),
      launchScenarioIds: [...variant.launchScenarioIds],
      customerTemplateIds: [...variant.customerTemplateIds],
      manualSteps: [...variant.manualSteps],
    }));

    const securityVariants: DemoSecurityVariant[] = this.manifest.securityVariants.map(
      (variant) => ({
        id: variant.id,
        title: variant.title,
        expectedOutcome: 'rejected',
        sha256: variant.sha256,
      }),
    );

    return DemoCatalogResponseSchema.parse({
      mode: 'replay',
      businessDate: this.manifest.businessDate,
      sandbox: input.sandbox,
      scenarios,
      variants,
      tours: this.manifest.tours.map((tour) => structuredClone(tour)),
      guidedPaths: this.manifest.guidedPaths.map((guided) => ({
        id: guided.id,
        title: guided.title,
        durationLabel: guided.durationLabel,
        steps: guided.steps.map((step) => ({ ...step })),
      })),
      cost: {
        replayActualMicrousd: '0',
        replayLabel: this.manifest.cost.replayLabel,
        live: {
          ...this.manifest.cost.live,
          disabledReasons: [...this.manifest.cost.live.disabledReasons],
        },
      },
      fixtureProvenance: { ...this.manifest.fixtureProvenance },
      securityVariants,
    });
  }
}
