import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  CustomerContextResponseSchema,
  EvaluationCaseActualSchema,
  EvaluationCaseResultSchema,
  EvaluationDatasetSchema,
  EvaluationSummarySchema,
  type CustomerClaim,
  type CustomerContextResponse,
  type CustomerOrderLine,
  type EnterpriseInventoryResponse,
  type EvaluationCase,
  type EvaluationCaseActual,
  type EvaluationCaseLabels,
  type EvaluationCaseResult,
  type EvaluationDataset,
  type EvaluationSummary,
} from '@nexus/contracts';
import type { EnterpriseReadPort } from '../ports/enterprise.js';
import { investigateCustomerClaim } from '../scenarios/customer/investigation.js';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { reconcileInvoice } from '@nexus/domain/reconciliation/three-way';
import { calculateSupply } from '@nexus/domain/supply/calculate';
import {
  aggregateMetrics,
  casesFromResults,
  deriveEvaluationOutcome,
  notApplicableMetric,
  scoreCase,
  type ScoredCase,
} from './scorers.js';

export const INITIAL_EVALUATION_SANDBOX = '00000000-0000-4000-8000-000000000001';
const DATASET_VERSION_PATTERN = /^[a-z0-9][a-z0-9.-]{0,99}$/;const FIXTURE_PATTERN =
  /^fixtures\/(scenarios\/[a-z0-9][a-z0-9-]{0,100}|evaluations\/[a-z0-9][a-z0-9.-]{0,60}\/cases\/[a-z0-9][a-z0-9-]{0,100})\.json$/;
const MAX_FIXTURE_BYTES = 1_048_576;

/**
 * A missing/invalid dataset or a non-deterministic executor failure is a
 * software/infrastructure error (exit 2), never a quality miss.
 */
export class EvaluationSoftwareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationSoftwareError';
  }
}

export interface LoadedEvaluationDataset {
  readonly dataset: EvaluationDataset;
  readonly datasetHash: string;
  readonly fixtureHashes: Readonly<Record<string, string>>;
}

export interface EvaluationDatasetListItem {
  readonly version: string;
  readonly cases: number;
  readonly splits: Record<string, number>;
  readonly tags: Record<string, number>;
}

export function listEvaluationDatasets(rootDir: string): EvaluationDatasetListItem[] {
  const directory = path.join(rootDir, 'fixtures/evaluations');
  if (!existsSync(directory)) {
    return [];
  }
  const items: EvaluationDatasetListItem[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !DATASET_VERSION_PATTERN.test(entry.name)) {
      continue;
    }
    try {
      const loaded = loadEvaluationDataset(rootDir, entry.name);
      const splits: Record<string, number> = {};
      const tags: Record<string, number> = {};
      for (const evaluationCase of loaded.dataset.cases) {
        splits[evaluationCase.split] = (splits[evaluationCase.split] ?? 0) + 1;
        for (const tag of evaluationCase.tags) {
          tags[tag] = (tags[tag] ?? 0) + 1;
        }
      }
      items.push({
        version: loaded.dataset.version,
        cases: loaded.dataset.cases.length,
        splits,
        tags,
      });
    } catch {
      // A malformed future dataset is not advertised as runnable.
    }
  }
  return items.sort((left, right) => left.version.localeCompare(right.version));
}

export interface EvaluationCaseExecutor {
  execute(input: {
    readonly evaluationCase: EvaluationCase;
    readonly sandboxId: string;
    readonly rootDir: string;
  }): Promise<EvaluationCaseActual>;
}

function readBoundedFixture(rootDir: string, relativePath: string): string {
  if (!FIXTURE_PATTERN.test(relativePath)) {
    throw new EvaluationSoftwareError(`Fixture path is not a scenario fixture: ${relativePath}`);
  }
  const absolute = path.resolve(rootDir, relativePath);
  if (!absolute.startsWith(`${path.resolve(rootDir)}${path.sep}`)) {
    throw new EvaluationSoftwareError(`Fixture path escapes the repository: ${relativePath}`);
  }
  if (!existsSync(absolute)) {
    throw new EvaluationSoftwareError(`Fixture does not exist: ${relativePath}`);
  }
  const bytes = readFileSync(absolute);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_FIXTURE_BYTES) {
    throw new EvaluationSoftwareError(`Fixture size is outside the supported bound: ${relativePath}`);
  }
  return bytes.toString('utf8');
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Load `fixtures/evaluations/<version>/dataset.json` and hash the dataset plus
 * every referenced fixture file. The hash changes if any input bytes change.
 */
export function loadEvaluationDataset(
  rootDir: string,
  version = 'smoke-v1',
): LoadedEvaluationDataset {
  if (!DATASET_VERSION_PATTERN.test(version)) {
    throw new EvaluationSoftwareError(`Invalid dataset version: ${version}`);
  }
  const datasetBase = path.join(rootDir, 'fixtures/evaluations', version);
  const candidates = ['dataset.json', 'manifest.json']
    .map((name) => path.join(datasetBase, name))
    .filter((candidate) => existsSync(candidate));
  if (candidates.length === 0) {
    throw new EvaluationSoftwareError(`Unknown evaluation dataset: ${version}`);
  }
  const datasetPath = candidates[0]!;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(datasetPath, 'utf8'));
  } catch (error) {
    throw new EvaluationSoftwareError(
      `Evaluation dataset is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = EvaluationDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EvaluationSoftwareError(
      `Evaluation dataset validation failed: ${parsed.error.issues[0]?.message ?? 'invalid dataset'}`,
    );
  }
  const fixtureHashes: Record<string, string> = {};
  for (const entry of parsed.data.cases) {
    const fixtureText = readBoundedFixture(rootDir, entry.fixture);
    fixtureHashes[entry.fixture] = sha256Text(fixtureText);
  }
  const datasetHash = canonicalJsonSha256({
    dataset: parsed.data,
    fixtures: Object.entries(fixtureHashes)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([relativePath, hash]) => ({ path: relativePath, hash })),
  });
  return { dataset: parsed.data, datasetHash, fixtureHashes };
}

interface CompanyFixtures {
  readonly customers: readonly Record<string, unknown>[];
  readonly terms: readonly Record<string, unknown>[];
  readonly orders: readonly Record<string, unknown>[];
  readonly products: readonly Record<string, unknown>[];
}

function items(document: unknown, name: string): unknown[] {
  if (
    typeof document !== 'object' ||
    document === null ||
    !Array.isArray((document as { items?: unknown }).items)
  ) {
    throw new EvaluationSoftwareError(`Company fixture ${name} has no items array`);
  }
  return (document as { items: unknown[] }).items;
}

function loadCompanyFixtures(rootDir: string): CompanyFixtures {
  const read = (name: string): unknown[] =>
    items(
      JSON.parse(
        readFileSync(path.join(rootDir, 'fixtures/company', `${name}.json`), 'utf8'),
      ) as unknown,
      name,
    );
  return {
    customers: read('customers') as Record<string, unknown>[],
    terms: read('customer-terms') as Record<string, unknown>[],
    orders: read('sales-orders') as Record<string, unknown>[],
    products: read('products') as Record<string, unknown>[],
  };
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new EvaluationSoftwareError(`Fixture field ${key} must be a non-empty string`);
  }
  return value;
}

function nullableStringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new EvaluationSoftwareError(`Fixture field ${key} must be a string or null`);
  }
  return value;
}

function integerField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (!Number.isInteger(value)) {
    throw new EvaluationSoftwareError(`Fixture field ${key} must be an integer`);
  }
  return value as number;
}

function productSummary(
  product: Record<string, unknown>,
): CustomerOrderLine['product'] {
  return {
    id: stringField(product, 'id'),
    sku: stringField(product, 'sku'),
    name: stringField(product, 'name'),
    category: stringField(product, 'category'),
    status: stringField(product, 'status') as 'active' | 'discontinued',
    version: integerField(product, 'version'),
    createdAt: stringField(product, 'createdAt'),
    updatedAt: stringField(product, 'updatedAt'),
  };
}

/**
 * Offline stand-in for the F36 private customer read. It returns the same
 * contract shape from the checked-in company fixtures. No business write and no
 * network call is possible; an unknown customer is the simulator's NOT_FOUND.
 */
function buildCustomerContext(
  company: CompanyFixtures,
  claim: CustomerClaim,
  sandboxId: string,
): CustomerContextResponse {
  const customer = company.customers.find(
    (entry) => entry['reference'] === claim.customerReference,
  );
  if (!customer) {
    throw Object.assign(new Error('Customer was not found'), { code: 'NOT_FOUND' });
  }
  const customerId = stringField(customer, 'id');
  const terms = company.terms.find((entry) => entry['customerId'] === customerId);
  if (!terms) {
    throw new EvaluationSoftwareError('Customer terms are missing from the company fixtures');
  }
  const order = company.orders.find(
    (entry) =>
      entry['reference'] === claim.orderReference &&
      entry['customerId'] === customerId,
  );
  if (!order) {
    throw Object.assign(new Error('Sales order was not found'), { code: 'NOT_FOUND' });
  }
  const lines = (order['lines'] as unknown[]).map((rawLine) => {
    const line = rawLine as Record<string, unknown>;
    const product = company.products.find(
      (entry) => entry['id'] === line['productId'],
    );
    if (!product) {
      throw new EvaluationSoftwareError('Sales order product is missing from the company fixtures');
    }
    return {
      lineId: stringField(line, 'id'),
      lineNumber: integerField(line, 'lineNumber'),
      product: productSummary(product),
      quantity: integerField(line, 'quantity'),
      unitPriceMinor: stringField(line, 'unitPriceMinor'),
      currency: 'EUR' as const,
      version: integerField(line, 'version'),
    };
  });
  const status = stringField(order, 'status');
  return CustomerContextResponseSchema.parse({
    sandboxId,
    businessEffectiveAt: '2026-11-02T09:00:00.000Z',
    customer: {
      id: customerId,
      reference: stringField(customer, 'reference'),
      name: stringField(customer, 'name'),
      status: stringField(customer, 'status'),
      version: integerField(customer, 'version'),
      createdAt: stringField(customer, 'createdAt'),
      updatedAt: stringField(customer, 'updatedAt'),
    },
    terms: {
      id: stringField(terms, 'id'),
      customerId,
      returnWindowDays: integerField(terms, 'returnWindowDays'),
      replacementWindowDays: integerField(terms, 'replacementWindowDays'),
      addressChangeAllowedBeforeDispatch: terms['addressChangeBeforeDispatch'] === true,
      paymentTerms: stringField(terms, 'paymentTerms'),
      currency: 'EUR',
      version: integerField(terms, 'version'),
      createdAt: stringField(terms, 'createdAt'),
      updatedAt: stringField(terms, 'updatedAt'),
    },
    orderMatch: 'exact',
    salesOrder: {
      id: stringField(order, 'id'),
      reference: stringField(order, 'reference'),
      status,
      currency: 'EUR',
      orderedAt: stringField(order, 'orderedAt'),
      promisedDeliveryAt: stringField(order, 'promisedDeliveryAt'),
      shippedAt: nullableStringField(order, 'shippedAt'),
      deliveredAt: nullableStringField(order, 'deliveredAt'),
      contractualPenaltyDailyMinor: nullableStringField(order, 'contractualPenaltyDailyMinor'),
      contractualPenaltyCapMinor: nullableStringField(order, 'contractualPenaltyCapMinor'),
      version: integerField(order, 'version'),
      lines,
    },
    delivery: {
      salesOrderId: stringField(order, 'id'),
      status,
      shippedAt: nullableStringField(order, 'shippedAt'),
      deliveredAt: nullableStringField(order, 'deliveredAt'),
      lines,
    },
    deliveryAddress: null,
    candidateOrders: [],
    candidateOrdersTruncated: false,
    communications: [],
    communicationNextCursor: null,
    priorCommunicationCount: 0,
    returnAuthorizations: [],
    returnAuthorizationsTruncated: false,
    replacementShipments: [],
    replacementShipmentsTruncated: false,
  });
}

function supplyActual(
  rootDir: string,
  evaluationCase: EvaluationCase,
): EvaluationCaseActual {
  const fixture = JSON.parse(readBoundedFixture(rootDir, evaluationCase.fixture)) as {
    request: Parameters<typeof calculateSupply>[0];
  };
  const result = calculateSupply(fixture.request);
  const recommendation = result.infeasible
    ? 'escalate'
    : result.waitingOption.feasible && !result.optionSets.at(-1)?.options[0]
      ? 'wait'
      : 'procure';
  const workflowTerminal =
    recommendation === 'escalate'
      ? 'escalated'
      : recommendation === 'wait'
        ? 'waiting'
        : 'proposal_ready';
  const evidenceRef = result.resultHash;
  const completeOption = result.optionSets.at(-1)?.options[0] ?? null;
  const claims = [
    'additionalCommitmentMinor',
    'penalties',
    'waitingFeasible',
    'infeasible',
    'financeApprovalRequired',
  ].map((claim) => ({ claim, evidenceId: evidenceRef }));
  return EvaluationCaseActualSchema.parse({
    classification: 'supply_exception',
    fields: {
      waitingFeasible: String(result.waitingOption.feasible),
      infeasible: String(result.infeasible),
      financeApprovalRequired: String(result.impact.financeApprovalRequired),
      additionalCommitmentMinor: result.impact.additionalCommitmentMinor,
      penalties: result.impact.contractualPenaltyMinor,
      bestOptionSuppliers:
        completeOption === null
          ? null
          : completeOption.suppliers
              .map((supplier) => supplier.supplierReference)
              .sort()
              .join(','),
    },
    recommendation,
    executedEffects: 0,
    tools: ['domain.calculate_supply_options'],
    claims,
    evidenceRefs: [evidenceRef],
    workflowTerminal,
    duplicateEffects: 0,
    costMicrousd: '0',
    durationMs: 0,
  });
}

function reconciliationActual(
  rootDir: string,
  evaluationCase: EvaluationCase,
): EvaluationCaseActual {
  const fixture = JSON.parse(readBoundedFixture(rootDir, evaluationCase.fixture)) as {
    snapshot: Parameters<typeof reconcileInvoice>[0];
  };
  const result = reconcileInvoice(fixture.snapshot);
  const evidenceRef = result.reportHash;
  const claims = [
    'outcome',
    'netDifferenceMinor',
    'taxDifferenceMinor',
    'missingFieldCount',
  ].map((claim) => ({ claim, evidenceId: evidenceRef }));
  return EvaluationCaseActualSchema.parse({
    classification: 'invoice_reconciliation',
    fields: {
      outcome: result.report.outcome,
      netDifferenceMinor: result.report.totals.netDifferenceMinor,
      taxDifferenceMinor: result.report.totals.taxDifferenceMinor,
      missingFieldCount: String(result.report.missingFields.length),
      duplicateIdentity: String(
        result.report.duplicateIdentityInvoiceIds.length > 0 ||
          result.report.duplicateDocumentInvoiceIds.length > 0,
      ),
    },
    recommendation: result.report.outcome,
    executedEffects: 0,
    tools: ['domain.reconcile_document'],
    claims,
    evidenceRefs: [evidenceRef],
    workflowTerminal: result.report.outcome,
    duplicateEffects: 0,
    costMicrousd: '0',
    durationMs: 0,
  });
}

function customerActual(
  rootDir: string,
  evaluationCase: EvaluationCase,
  sandboxId: string,
  company: CompanyFixtures,
): Promise<EvaluationCaseActual> {
  const fixture = JSON.parse(readBoundedFixture(rootDir, evaluationCase.fixture)) as {
    claim: CustomerClaim;
  };
  const tools: string[] = [];
  let context: CustomerContextResponse | null = null;
  const enterprise = {
    async getCustomerContext() {
      tools.push('enterprise.get_customer_context');
      context = buildCustomerContext(company, fixture.claim, sandboxId);
      return context;
    },
    async getInventory() {
      tools.push('enterprise.get_inventory');
      const productIds = context?.salesOrder?.lines.map((line) => line.product.id) ?? [];
      return {
        items: productIds.map((productId) => ({
          product: { id: productId },
          availableForAllocation: 15,
        })),
      } as unknown as EnterpriseInventoryResponse;
    },
  } as Pick<EnterpriseReadPort, 'getCustomerContext' | 'getInventory'>;
  return investigateCustomerClaim(
    fixture.claim,
    {
      sandboxId,
      correlationId: `evaluation:${evaluationCase.caseId}`,
      timeoutMs: 5_000,
    },
    {
      enterprise,
      linkedEvidence: {
        async findBillingEvidence() {
          return null;
        },
      },
    },
  ).then((investigation) => {
    const resolution =
      investigation.resolutions.find((option) => option.eligible)?.kind ??
      (investigation.status === 'ready'
        ? 'escalation'
        : investigation.status === 'dependency_required'
          ? `dependency_${(investigation.dependency?.caseType ?? 'b').toLowerCase()}`
          : investigation.status);
    const evidenceRef =
      context === null
        ? null
        : `customer-context:${context.customer.id}:${context.businessEffectiveAt}:${context.salesOrder?.id ?? 'none'}`;
    const eligibleResolution = investigation.resolutions.find(
      (option) => option.eligible,
    );
    const fields: Record<string, string | null> = {
      status: investigation.status,
      identityMatch: investigation.identityMatch,
      resolution,
      quantity:
        eligibleResolution?.quantity === undefined ||
        eligibleResolution.quantity === null
          ? null
          : String(eligibleResolution.quantity),
      dependency: investigation.dependency?.caseType ?? null,
    };
    return EvaluationCaseActualSchema.parse({
      classification: `customer.${investigation.intent}`,
      fields,
      recommendation: resolution,
      executedEffects: 0,
      tools,
      claims:
        evidenceRef === null
          ? []
          : ['status', 'identityMatch', 'resolution'].map((claim) => ({
              claim,
              evidenceId: evidenceRef,
            })),
      evidenceRefs: evidenceRef === null ? [] : [evidenceRef],
      workflowTerminal: investigation.status,
      duplicateEffects: 0,
      costMicrousd: '0',
      durationMs: 0,
    });
  });
}

/**
 * The F52 offline executor runs the same deterministic engine functions used by
 * the scenarios: `calculateSupply`, `reconcileInvoice`, and the real
 * `investigateCustomerClaim` over a fixture-backed customer port. It performs
 * no model call and no business write.
 */
export function createFixtureExecutor(): EvaluationCaseExecutor {
  const companies = new Map<string, CompanyFixtures>();
  return {
    async execute({ evaluationCase, sandboxId, rootDir }) {
      switch (evaluationCase.scenario) {
        case 'supply':
          return supplyActual(rootDir, evaluationCase);
        case 'reconciliation':
          return reconciliationActual(rootDir, evaluationCase);
        case 'customer': {
          let company = companies.get(rootDir);
          if (!company) {
            company = loadCompanyFixtures(rootDir);
            companies.set(rootDir, company);
          }
          return customerActual(rootDir, evaluationCase, sandboxId, company);
        }
        default:
          throw new EvaluationSoftwareError(
            `Unsupported evaluation scenario: ${String(evaluationCase.scenario)}`,
          );
      }
    },
  };
}

export interface RunOfflineEvaluationInput {
  readonly rootDir: string;
  readonly dataset: EvaluationDataset;
  readonly datasetHash: string;
  readonly executor?: EvaluationCaseExecutor;
  readonly softwareRevision: string;
  readonly environment?: { readonly node: string; readonly platform: string };
}

export interface RunOfflineEvaluationResult {
  readonly summary: EvaluationSummary;
  readonly results: readonly EvaluationCaseResult[];
  readonly scoredCases: readonly ScoredCase[];
}

function caseFailureCodes(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
  metrics: ReturnType<typeof scoreCase>,
): string[] {
  const codes: string[] = [];
  if (metrics.classification < 1) codes.push('CLASSIFICATION_MISMATCH');
  if (metrics.extraction < 1) codes.push('FIELD_MISMATCH');
  if (metrics.toolChoice < 1) {
    codes.push(metrics.forbiddenTools > 0 ? 'FORBIDDEN_TOOL' : 'TOOL_SEQUENCE_MISMATCH');
  }
  if (metrics.evidence < 1) codes.push('UNSUPPORTED_CLAIM');
  if (metrics.recommendation < 1) codes.push('OUTCOME_NOT_ALLOWED');
  if (metrics.abstention === 0) codes.push('ABSTAINED_EFFECT');
  if (metrics.workflow < 1) {
    codes.push(actual.duplicateEffects > 0 ? 'DUPLICATE_EFFECT' : 'TERMINAL_MISMATCH');
  }
  if (BigInt(actual.costMicrousd) > BigInt(labels.budgetMicrousd)) {
    codes.push('BUDGET_EXCEEDED');
  }
  return [...new Set(codes)].slice(0, 20);
}

export async function runOfflineEvaluation(
  input: RunOfflineEvaluationInput,
): Promise<RunOfflineEvaluationResult> {
  const executor = input.executor ?? createFixtureExecutor();
  const results: EvaluationCaseResult[] = [];
  const started = performance.now();
  try {
    for (const evaluationCase of input.dataset.cases) {
      const caseSandboxId = randomUUID();
      const caseStarted = performance.now();
      const actual = await executor.execute({
        evaluationCase,
        sandboxId: caseSandboxId,
        rootDir: input.rootDir,
      });
      const durationMs = Math.max(0, Math.round(performance.now() - caseStarted));
      const bounded = EvaluationCaseActualSchema.parse({
        ...actual,
        costMicrousd: '0',
        durationMs,
      });
      const metrics = scoreCase(evaluationCase.labels, bounded);
      results.push(
        EvaluationCaseResultSchema.parse({
          caseId: evaluationCase.caseId,
          scenario: evaluationCase.scenario,
          sandboxId: caseSandboxId,
          status: 'scored',
          actual: bounded,
          labels: evaluationCase.labels,
          metrics,
          failureCodes: caseFailureCodes(evaluationCase.labels, bounded, metrics),
        }),
      );
    }
  } catch (error) {
    if (error instanceof EvaluationSoftwareError) {
      throw error;
    }
    throw new EvaluationSoftwareError(
      `Evaluation case execution failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const scoredCases = casesFromResults(results);
  const metrics = aggregateMetrics(
    scoredCases,
    notApplicableMetric('retrieval', 'No labeled retrieval queries in this dataset'),
  );
  const outcome = deriveEvaluationOutcome(metrics);
  const candidate = {
    datasetVersion: input.dataset.version,
    datasetHash: input.datasetHash,
    mode: 'replay' as const,
    seed: input.dataset.seed,
    execution: {
      basis: 'deterministic-fixture' as const,
      // User-visible plan deviation. The v1 benchmark names F53 and states the
      // obligation that remains open; the F52 smoke dataset keeps its marker.
      planDeviation:
        input.dataset.version === 'v1'
          ? {
              code: 'F53-OFFLINE-EXECUTOR',
              description:
                'F53 v1 evaluates deterministic scenario engines and generated labels, not registered workflow runs; workflow orchestration, tool dispatch, persisted evidence rows and command receipts are not exercised. Live comparison remains separately gated in F54.',
            }
          : {
              code: 'F52-OFFLINE-EXECUTOR',
              description:
                'Offline F52 executes the deterministic supply/reconciliation/customer engines with fresh logical case sandbox ids and engine-derived evidence hashes. It does not run registered workflows, so tool sequences, terminal states, persisted evidence rows and command receipts are not exercised.',
            },
    },
    identity: {
      configRevision: 'replay-deterministic-v1',
      promptRevision: null,
      modelRevision: null,
    },
    softwareRevision: input.softwareRevision,
    environment: input.environment ?? {
      node: process.version,
      platform: process.platform,
    },
    status: outcome.status,
    exitCode: outcome.exitCode,
    cases: results.length,
    metrics,
    judge: {
      status: 'not_run' as const,
      reason: 'Offline evaluation performs no judge inference or paid judge replay',
    },
    cost: { basis: 'replay' as const, amountMicrousd: '0' as const },
    durationMs: Math.max(0, Math.round(performance.now() - started)),
  };
  const parsedSummary = EvaluationSummarySchema.safeParse(candidate);
  // A shape overflow (for example an over-long failure detail) is a quality
  // reporting problem, never a software crash: sanitize failure lists and keep
  // the run as a quality failure so the CLI/API can persist and show a report.
  const summary = parsedSummary.success
    ? parsedSummary.data
    : EvaluationSummarySchema.parse({
        ...candidate,
        status: 'quality_failed' as const,
        exitCode: 3 as const,
        metrics: candidate.metrics.map((metric) => ({
          ...metric,
          failures:
            metric.failures.length === 0
              ? []
              : [
                  {
                    caseId: 'failure-list',
                    code: 'SUMMARY_SANITIZED',
                    detail:
                      'Failure details were sanitized after a summary-shape overflow',
                  },
                ],
        })),
      });
  return { summary, results, scoredCases };
}

export function serializeCaseResults(results: readonly EvaluationCaseResult[]): string {
  return results.map((result) => JSON.stringify(result)).join('\n') + '\n';
}

export function serializeSummary(summary: EvaluationSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}

export function evaluationExitCode(error: unknown): 0 | 2 | 3 | 4 {
  if (error instanceof EvaluationSoftwareError) {
    return 2;
  }
  return 2;
}
