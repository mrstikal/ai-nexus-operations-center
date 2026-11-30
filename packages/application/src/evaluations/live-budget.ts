import type { EvaluationSplit } from '@nexus/contracts';

/**
 * F54 live-evaluation admission. Every check here runs before the CLI
 * constructs a provider client or creates a ledger reservation, so a missing
 * flag, key, price snapshot or privacy attestation cannot cause a billable
 * request. The hard USD 5 ceiling is a safety constant, not a configuration
 * value; a lower requested cap is always honored.
 */
export const LIVE_EVALUATION_HARD_MAX_MICROUSD = '5000000';
export const LIVE_EVALUATION_MAX_CONFIGS = 2;
export const LIVE_EVALUATION_MIN_CASES = 6;

export type LiveAdmissionErrorCode =
  | 'PAID_FLAG_REQUIRED'
  | 'MAX_USD_REQUIRED'
  | 'MAX_USD_INVALID'
  | 'MAX_USD_ABOVE_HARD_LIMIT'
  | 'DATASET_REQUIRED'
  | 'SPLIT_REQUIRED'
  | 'SPLIT_EMPTY'
  | 'SPLIT_TOO_SMALL'
  | 'CONFIG_REQUIRED'
  | 'TOO_MANY_CONFIGS'
  | 'CONFIG_UNKNOWN'
  | 'BASELINE_CONFIG_REQUIRED'
  | 'DUPLICATE_CONFIG'
  | 'KEY_REQUIRED'
  | 'PRIVACY_NOT_ATTESTED'
  | 'ACTIVE_VALIDATION_REQUIRED'
  | 'VALIDATION_EXPIRED'
  | 'PRICE_SNAPSHOT_EXPIRED'
  | 'MODEL_NOT_PRICED'
  | 'INVALID_OPTION';

export class LiveAdmissionError extends Error {
  constructor(
    readonly code: LiveAdmissionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LiveAdmissionError';
  }
}

export interface LiveCliFlags {
  readonly allowPaid: boolean;
  readonly maxUsdMicrousd: string | null;
  readonly datasetVersion: string | null;
  readonly split: string | null;
  readonly configs: readonly string[];
  readonly humanReviewPath: string | null;
}

const SUPPORTED_FLAGS = new Set([
  '--allow-paid',
  '--dataset',
  '--split',
  '--config',
  '--max-usd',
  '--human-review',
]);

function flagValue(argv: readonly string[], index: number, flag: string): string {
  const argument = argv[index]!;
  const inline = argument.startsWith(`${flag}=`) ? argument.slice(flag.length + 1) : null;
  if (inline !== null) {
    return inline;
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new LiveAdmissionError('MAX_USD_INVALID', `${flag} requires a value`);
  }
  return value;
}

/**
 * Parse the documented live CLI arguments. Unknown flags are rejected rather
 * than ignored so a typo cannot silently drop a safety flag.
 */
export function parseLiveFlags(argv: readonly string[]): LiveCliFlags {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  let allowPaid = false;
  let maxUsd: string | null = null;
  let datasetVersion: string | null = null;
  let split: string | null = null;
  let humanReviewPath: string | null = null;
  const configs: string[] = [];
  const consumed = new Set<number>();

  for (let index = 0; index < args.length; index += 1) {
    if (consumed.has(index)) {
      continue;
    }
    const argument = args[index]!;
    const flag = argument.includes('=') ? argument.slice(0, argument.indexOf('=')) : argument;
    if (!SUPPORTED_FLAGS.has(flag)) {
      throw new LiveAdmissionError(
        'INVALID_OPTION',
        `Unknown evaluation option ${argument.split('=')[0]}`,
      );
    }
    if (flag === '--allow-paid') {
      if (argument !== '--allow-paid') {
        throw new LiveAdmissionError('INVALID_OPTION', '--allow-paid does not take a value');
      }
      allowPaid = true;
      continue;
    }
    const value = flagValue(args, index, flag);
    if (argument === flag) {
      consumed.add(index + 1);
    }
    if (flag === '--dataset') {
      datasetVersion = value;
    } else if (flag === '--split') {
      split = value;
    } else if (flag === '--config') {
      configs.push(value);
    } else if (flag === '--max-usd') {
      maxUsd = value;
    } else {
      humanReviewPath = value;
    }
  }

  return {
    allowPaid,
    maxUsdMicrousd: maxUsd === null ? null : parseUsdToMicrousd(maxUsd),
    datasetVersion,
    split,
    configs,
    humanReviewPath,
  };
}

/** Convert a positive USD decimal string to integer micro-USD. */
export function parseUsdToMicrousd(value: string): string {
  if (!/^(?:0|[1-9]\d{0,5})(?:\.\d{1,6})?$/.test(value)) {
    throw new LiveAdmissionError(
      'MAX_USD_INVALID',
      '--max-usd must be a positive decimal with at most six fractional digits',
    );
  }
  const [whole = '0', fraction = ''] = value.split('.');
  const microusd = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  if (microusd <= 0n) {
    throw new LiveAdmissionError('MAX_USD_INVALID', '--max-usd must be greater than zero');
  }
  return microusd.toString();
}

export interface LiveAdmissionEnvironment {
  readonly keyPresent: boolean;
  readonly privacyZdrOnly: boolean;
  readonly activeValidation: {
    readonly status: string;
    readonly keyConfigured: boolean;
    readonly expiresAt: string | null;
  } | null;
  readonly priceSnapshot: {
    readonly revision: string;
    readonly expiresAt: string;
  };
  readonly pricedModels: readonly string[];
}

export interface LiveAdmissionRequest {
  readonly flags: LiveCliFlags;
  readonly environment: LiveAdmissionEnvironment;
  readonly datasetVersion: string;
  readonly split: EvaluationSplit;
  readonly cases: readonly { readonly scenario: string }[];
  readonly configs: readonly string[];
  readonly configModels: readonly string[];
  readonly now?: Date;
}

export interface LiveAdmission {
  readonly maxUsdMicrousd: string;
  readonly configs: readonly string[];
  readonly datasetVersion: string;
  readonly split: EvaluationSplit;
  readonly cases: number;
}

function requireAtLeastTwoPerScenario(
  cases: readonly { readonly scenario: string }[],
): string | null {
  for (const scenario of ['supply', 'reconciliation', 'customer']) {
    if (cases.filter((entry) => entry.scenario === scenario).length < 2) {
      return `The live split needs at least two ${scenario} cases for the six-case human review`;
    }
  }
  return null;
}

/**
 * Pure fail-closed admission. A zero-request guarantee holds because the
 * caller evaluates this before constructing any provider or budget resource.
 */
export function assertLiveAdmission(input: LiveAdmissionRequest): LiveAdmission {
  if (!input.flags.allowPaid) {
    throw new LiveAdmissionError(
      'PAID_FLAG_REQUIRED',
      'Live evaluation requires the explicit --allow-paid opt-in',
    );
  }
  if (input.flags.maxUsdMicrousd === null) {
    throw new LiveAdmissionError('MAX_USD_REQUIRED', 'Live evaluation requires --max-usd');
  }
  if (BigInt(input.flags.maxUsdMicrousd) > BigInt(LIVE_EVALUATION_HARD_MAX_MICROUSD)) {
    throw new LiveAdmissionError(
      'MAX_USD_ABOVE_HARD_LIMIT',
      'The global evaluation budget cannot exceed the hard USD 5 per-invocation ceiling',
    );
  }
  if (input.datasetVersion === '') {
    throw new LiveAdmissionError('DATASET_REQUIRED', 'Live evaluation requires --dataset');
  }
  if (input.cases.length === 0) {
    throw new LiveAdmissionError('SPLIT_EMPTY', 'The selected dataset split has no cases');
  }
  if (input.cases.length < LIVE_EVALUATION_MIN_CASES) {
    throw new LiveAdmissionError(
      'SPLIT_TOO_SMALL',
      `The live split needs at least ${LIVE_EVALUATION_MIN_CASES} cases`,
    );
  }
  const scenarioProblem = requireAtLeastTwoPerScenario(input.cases);
  if (scenarioProblem !== null) {
    throw new LiveAdmissionError('SPLIT_TOO_SMALL', scenarioProblem);
  }
  if (input.configs.length === 0) {
    throw new LiveAdmissionError('CONFIG_REQUIRED', 'Live evaluation requires --config');
  }
  if (input.configs.length > LIVE_EVALUATION_MAX_CONFIGS) {
    throw new LiveAdmissionError(
      'TOO_MANY_CONFIGS',
      `At most ${LIVE_EVALUATION_MAX_CONFIGS} configurations may be compared per invocation`,
    );
  }
  if (new Set(input.configs).size !== input.configs.length) {
    throw new LiveAdmissionError('DUPLICATE_CONFIG', 'Each compared configuration must be unique');
  }
  if (input.configs.length === 2 && input.configs[0] !== 'baseline') {
    throw new LiveAdmissionError(
      'BASELINE_CONFIG_REQUIRED',
      'A two-config comparison must include the baseline configuration first',
    );
  }
  if (!input.environment.keyPresent) {
    throw new LiveAdmissionError(
      'KEY_REQUIRED',
      'No OpenRouter server key is configured for the live worker',
    );
  }
  const validation = input.environment.activeValidation;
  if (
    validation === null ||
    validation.status !== 'active' ||
    !validation.keyConfigured
  ) {
    throw new LiveAdmissionError(
      'ACTIVE_VALIDATION_REQUIRED',
      'An active worker-recorded model validation with a configured key is required',
    );
  }
  const now = input.now ?? new Date();
  if (
    validation.expiresAt !== null &&
    new Date(validation.expiresAt).getTime() <= now.getTime()
  ) {
    throw new LiveAdmissionError(
      'VALIDATION_EXPIRED',
      `The active model validation expired at ${validation.expiresAt}`,
    );
  }
  if (!input.environment.privacyZdrOnly) {
    throw new LiveAdmissionError(
      'PRIVACY_NOT_ATTESTED',
      'A ZDR-only privacy attestation is required before any paid request',
    );
  }
  if (new Date(input.environment.priceSnapshot.expiresAt).getTime() <= now.getTime()) {
    throw new LiveAdmissionError(
      'PRICE_SNAPSHOT_EXPIRED',
      `Pricing snapshot ${input.environment.priceSnapshot.revision} has expired`,
    );
  }
  const priced = new Set(input.environment.pricedModels);
  for (const model of input.configModels) {
    if (!priced.has(model)) {
      throw new LiveAdmissionError(
        'MODEL_NOT_PRICED',
        `Every compared configuration must reference priced models (${model})`,
      );
    }
  }
  return {
    maxUsdMicrousd: input.flags.maxUsdMicrousd,
    configs: [...input.configs],
    datasetVersion: input.datasetVersion,
    split: input.split,
    cases: input.cases.length,
  };
}

export interface BudgetAccountLike {
  readonly id: string;
  readonly capMicrousd: string;
}

export interface LiveBudgetLedger {
  createAccount(input: {
    readonly sandboxId: string;
    readonly ownerKind: 'evaluation';
    readonly ownerId: string;
    readonly parentAccountId: string | null;
    readonly capMicrousd: string;
    readonly maxDepth: number;
  }): Promise<BudgetAccountLike>;
}

export interface LiveEvaluationBudget {
  readonly globalAccountId: string;
  readonly maxUsdMicrousd: string;
  readonly configAccounts: Readonly<Record<string, string>>;
}

/**
 * One global evaluation account is the enforcement point for every compared
 * model. Each config gets a child account so per-workflow reservations are
 * observable, but the child cap can never exceed the global parent: the
 * ledger's ancestor-first lock makes the hierarchy atomic.
 */
export async function createLiveEvaluationBudget(
  ledger: LiveBudgetLedger,
  input: {
    readonly sandboxId: string;
    readonly runId: string;
    readonly maxUsdMicrousd: string;
    readonly configIds: readonly string[];
    readonly maxDepth: number;
  },
): Promise<LiveEvaluationBudget> {
  const globalAccount = await ledger.createAccount({
    sandboxId: input.sandboxId,
    ownerKind: 'evaluation',
    ownerId: `evaluation:${input.runId}`,
    parentAccountId: null,
    capMicrousd: input.maxUsdMicrousd,
    maxDepth: input.maxDepth,
  });
  const configAccounts: Record<string, string> = {};
  for (const configId of input.configIds) {
    const child = await ledger.createAccount({
      sandboxId: input.sandboxId,
      ownerKind: 'evaluation',
      ownerId: `evaluation:${input.runId}:${configId}`,
      parentAccountId: globalAccount.id,
      capMicrousd: input.maxUsdMicrousd,
      maxDepth: input.maxDepth,
    });
    configAccounts[configId] = child.id;
  }
  return {
    globalAccountId: globalAccount.id,
    maxUsdMicrousd: input.maxUsdMicrousd,
    configAccounts,
  };
}
