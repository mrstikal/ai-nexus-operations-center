import {
  AdminFailuresViewSchema,
  AdminFailureRetryResultSchema,
  AdminLimitsViewSchema,
  AdminModelCatalogResponseSchema,
  AdminModelsViewSchema,
  AdminUsageViewSchema,
  EvaluationDatasetsViewSchema,
  EvaluationDetailViewSchema,
  ModelRevisionResponseSchema,
  ModelLifecycleResponseSchema,
  RuntimeLimitRevisionSchema,
  type AdminFailureRetryResult,
  type AdminFailuresView,
  type AdminLimitsView,
  type AdminModelCatalogResponse,
  type AdminModelsView,
  type AdminUsageView,
  type ModelCatalogSnapshot,
  type EvaluationDatasetsView,
  type EvaluationDetailView,
  type ModelLifecycleAction,
  type ModelLifecycleResponse,
  type ModelRevisionRequest,
  type ModelRevisionResponse,
  type RuntimeLimitRevision,
} from '@nexus/contracts';
import { readProblem } from '../../lib/browser';
import {
  idempotencyKey,
  loadCsrfToken,
  parseCommandResponse,
  sendCommand,
} from '../../lib/commands';

export class AdminRequestError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = 'AdminRequestError';
    this.code = code;
  }
}

async function failure(response: Response): Promise<AdminRequestError> {
  const problem = await readProblem(response);
  return new AdminRequestError(
    problem.message ?? 'The administration request was rejected.',
    problem.code ?? null,
  );
}

async function readJson<T>(
  path: string,
  parse: (value: unknown) => T | null,
  label: string,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { cache: 'no-store', credentials: 'same-origin' });
  } catch {
    throw new AdminRequestError(`The ${label} could not reach the server.`);
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = parse(await response.json());
  if (parsed === null) {
    throw new AdminRequestError(`The ${label} response was not valid.`);
  }
  return parsed;
}

export function fetchAdminModels(): Promise<AdminModelsView> {
  return readJson(
    '/api/v1/admin/models',
    (value) => {
      const parsed = AdminModelsViewSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
    'model configuration',
  );
}

export function fetchAdminUsage(): Promise<AdminUsageView> {
  return readJson(
    '/api/v1/admin/usage',
    (value) => {
      const parsed = AdminUsageViewSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
    'usage report',
  );
}

export function fetchAdminLimits(): Promise<AdminLimitsView> {
  return readJson(
    '/api/v1/admin/limits',
    (value) => {
      const parsed = AdminLimitsViewSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
    'runtime limits',
  );
}

export function fetchAdminFailures(): Promise<AdminFailuresView> {
  return readJson(
    '/api/v1/admin/failures',
    (value) => {
      const parsed = AdminFailuresViewSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
    'failure report',
  );
}

export function retryFailure(failureId: string): Promise<AdminFailureRetryResult> {
  return mutation(
    `/api/v1/admin/failures/${failureId}/retry`,
    {},
    (value) => {
      const parsed = AdminFailureRetryResultSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );
}

export function fetchEvaluations(): Promise<EvaluationDatasetsView> {
  return readJson(
    '/api/v1/evaluations',
    (value) => {
      const parsed = EvaluationDatasetsViewSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
    'evaluation catalog',
  );
}

export function fetchEvaluationDetail(
  runId: string,
  baselineRunId?: string,
): Promise<EvaluationDetailView> {
  const query =
    baselineRunId === undefined || baselineRunId === ''
      ? ''
      : `?baseline=${encodeURIComponent(baselineRunId)}`;
  return readJson(
    `/api/v1/evaluations/${encodeURIComponent(runId)}${query}`,
    (value) => {
      const parsed = EvaluationDetailViewSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
    'evaluation detail',
  );
}

export function startOfflineEvaluation(
  datasetVersion: string,
): Promise<EvaluationDetailView> {
  return mutation(
    '/api/v1/evaluations',
    { datasetVersion },
    (value) => {
      const parsed = EvaluationDetailViewSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );
}

async function mutation<T>(
  path: string,
  body: unknown,
  parse: (value: unknown) => T | null,
  options: { readonly ifMatch?: string } = {},
): Promise<T> {
  const token = await loadCsrfToken();
  if (token.token === null) {
    throw new AdminRequestError(token.message ?? 'The security token could not be loaded.');
  }
  let response: Response;
  try {
    response = await sendCommand(
      path,
      {
        method: 'POST',
        body,
        key: idempotencyKey(),
        ...(options.ifMatch === undefined ? {} : { ifMatch: options.ifMatch }),
      },
      token.token,
    );
  } catch {
    throw new AdminRequestError('The administration request could not reach the server.');
  }
  const outcome = await parseCommandResponse(response, parse);
  if (!outcome.ok) {
    throw new AdminRequestError(
      outcome.problem.message ?? 'The administration request was rejected.',
      outcome.problem.code ?? null,
    );
  }
  return outcome.data;
}

export function createModelRevision(
  request: ModelRevisionRequest,
): Promise<ModelRevisionResponse> {
  return mutation(
    '/api/v1/admin/models/revisions',
    request,
    (value) => {
      const parsed = ModelRevisionResponseSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );
}

export function importModelCatalog(
  snapshot: ModelCatalogSnapshot,
): Promise<AdminModelCatalogResponse> {
  return mutation(
    '/api/v1/admin/models/catalog',
    { snapshot },
    (value) => {
      const parsed = AdminModelCatalogResponseSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );
}

export function attestModelRevision(input: {
  readonly id: string;
  readonly expectedVersion: number;
  readonly expectedConfigHash: string;
  readonly source: string;
}): Promise<ModelLifecycleResponse> {
  return mutation(
    '/api/v1/admin/models/attest',
    {
      id: input.id,
      expectedVersion: input.expectedVersion,
      expectedConfigHash: input.expectedConfigHash,
      source: input.source,
      zdrOnly: true,
    },
    (value) => {
      const parsed = ModelLifecycleResponseSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );
}

export function lifecycleModelRevision(input: {
  readonly id: string;
  readonly action: Exclude<ModelLifecycleAction, 'attest'>;
  readonly expectedVersion: number;
  readonly expectedConfigHash: string;
}): Promise<ModelLifecycleResponse> {
  return mutation(
    `/api/v1/admin/models/${encodeURIComponent(input.id)}/lifecycle`,
    {
      action: input.action,
      expectedVersion: input.expectedVersion,
      expectedConfigHash: input.expectedConfigHash,
      source: null,
      zdrOnly: null,
    },
    (value) => {
      const parsed = ModelLifecycleResponseSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );
}

export function createRuntimeLimitRevision(input: {
  readonly revision: string;
  readonly config: { readonly maxActiveMs: number; readonly maxStepAttempts: number };
}): Promise<RuntimeLimitRevision> {
  return mutation(
    '/api/v1/admin/limits/revisions',
    input,
    (value) => {
      const parsed = RuntimeLimitRevisionSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );
}

export function activateRuntimeLimitRevision(
  revision: RuntimeLimitRevision,
): Promise<RuntimeLimitRevision> {
  return mutation(
    `/api/v1/admin/limits/revisions/${revision.id}/activate`,
    {},
    (value) => {
      const parsed = RuntimeLimitRevisionSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
    { ifMatch: String(revision.version) },
  );
}
