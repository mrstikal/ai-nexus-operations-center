import {
  KnowledgeDocumentDetailSchema,
  KnowledgeIndexBatchLatestResponseSchema,
  KnowledgeIndexBatchResponseSchema,
  KnowledgeIndexStatusSchema,
  KnowledgeIngestResponseSchema,
  KnowledgeListResponseSchema,
  KnowledgePublicationResponseSchema,
  KnowledgeQueryJobResponseSchema,
  KnowledgeSearchResponseSchema,
  type KnowledgeDocument,
  type KnowledgeDocumentDetail,
  type KnowledgeIndexBatch,
  type KnowledgeIndexBatchRequest,
  type KnowledgeIndexStatus,
  type KnowledgeIngestRequest,
  type KnowledgePublicationResponse,
  type KnowledgeQueryJob,
  type KnowledgeQueryJobRequest,
  type KnowledgeRevokeRequest,
  type KnowledgeSearchRequest,
  type KnowledgeSearchResponse,
} from '@nexus/contracts';
import { readProblem } from '../../lib/browser';
import {
  idempotencyKey,
  loadCsrfToken,
  parseCommandResponse,
  sendCommand,
} from '../../lib/commands';

const PAGE_LIMIT = 25;

export class KnowledgeRequestError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = 'KnowledgeRequestError';
    this.code = code;
  }
}

async function failure(response: Response): Promise<KnowledgeRequestError> {
  const problem = await readProblem(response);
  return new KnowledgeRequestError(
    problem.message ?? 'The knowledge request was rejected.',
    problem.code ?? null,
  );
}

export async function fetchKnowledgePage(
  cursor: string | null,
): Promise<{ readonly items: readonly KnowledgeDocument[]; readonly nextCursor: string | null }> {
  const query = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (cursor !== null) {
    query.set('cursor', cursor);
  }
  let response: Response;
  try {
    response = await fetch(`/api/v1/knowledge?${query.toString()}`, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw new KnowledgeRequestError('The knowledge catalog could not reach the server.');
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = KnowledgeListResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new KnowledgeRequestError('The knowledge catalog response was not valid.');
  }
  return { items: parsed.data.items, nextCursor: parsed.data.nextCursor };
}

/**
 * Resolves one document directly. The catalog walk was bounded and could
 * misreport an older document as not visible; the detail read is exact.
 */
export async function fetchKnowledgeDocumentDetail(
  documentId: string,
): Promise<KnowledgeDocumentDetail> {
  let response: Response;
  try {
    response = await fetch(`/api/v1/knowledge/${documentId}`, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw new KnowledgeRequestError('The knowledge document could not reach the server.');
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = KnowledgeDocumentDetailSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new KnowledgeRequestError('The knowledge document response was not valid.');
  }
  return parsed.data;
}

export async function fetchKnowledgeIndexStatus(): Promise<KnowledgeIndexStatus> {
  let response: Response;
  try {
    response = await fetch('/api/v1/knowledge/index-status', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw new KnowledgeRequestError('The knowledge index status could not reach the server.');
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = KnowledgeIndexStatusSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new KnowledgeRequestError('The knowledge index status response was not valid.');
  }
  return parsed.data;
}

async function mutationToken(): Promise<string> {
  const token = await loadCsrfToken();
  if (token.token === null) {
    throw new KnowledgeRequestError(
      token.message ?? 'The security token could not be loaded.',
    );
  }
  return token.token;
}

export async function ingestKnowledge(
  request: KnowledgeIngestRequest,
): Promise<{ readonly document: KnowledgeDocument; readonly deduplicated: boolean }> {
  const token = await mutationToken();
  let response: Response;
  try {
    response = await sendCommand(
      '/api/v1/knowledge',
      { method: 'POST', body: request, key: idempotencyKey() },
      token,
    );
  } catch {
    throw new KnowledgeRequestError('The ingest request could not reach the server.');
  }
  const outcome = await parseCommandResponse(response, (value) => {
    const parsed = KnowledgeIngestResponseSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });
  if (!outcome.ok) {
    throw new KnowledgeRequestError(
      outcome.problem.message ?? 'The knowledge source was not ingested.',
      outcome.problem.code ?? null,
    );
  }
  return outcome.data;
}

export async function publishKnowledge(
  documentId: string,
): Promise<KnowledgePublicationResponse> {
  const token = await mutationToken();
  let response: Response;
  try {
    response = await sendCommand(
      `/api/v1/knowledge/${documentId}/publish`,
      { method: 'POST', key: idempotencyKey() },
      token,
    );
  } catch {
    throw new KnowledgeRequestError('The publication request could not reach the server.');
  }
  const outcome = await parseCommandResponse(response, (value) => {
    const parsed = KnowledgePublicationResponseSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });
  if (!outcome.ok) {
    throw new KnowledgeRequestError(
      outcome.problem.message ?? 'The draft was not published.',
      outcome.problem.code ?? null,
    );
  }
  return outcome.data;
}

export async function revokeKnowledge(
  documentId: string,
  request: KnowledgeRevokeRequest,
): Promise<KnowledgePublicationResponse> {
  const token = await mutationToken();
  let response: Response;
  try {
    response = await sendCommand(
      `/api/v1/knowledge/${documentId}/revoke`,
      { method: 'POST', body: request, key: idempotencyKey() },
      token,
    );
  } catch {
    throw new KnowledgeRequestError('The revocation request could not reach the server.');
  }
  const outcome = await parseCommandResponse(response, (value) => {
    const parsed = KnowledgePublicationResponseSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });
  if (!outcome.ok) {
    throw new KnowledgeRequestError(
      outcome.problem.message ?? 'The published version was not revoked.',
      outcome.problem.code ?? null,
    );
  }
  return outcome.data;
}

export async function searchKnowledge(
  request: KnowledgeSearchRequest,
): Promise<KnowledgeSearchResponse> {
  let response: Response;
  try {
    response = await fetch('/api/v1/knowledge/search', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
  } catch {
    throw new KnowledgeRequestError('The knowledge search could not reach the server.');
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = KnowledgeSearchResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new KnowledgeRequestError('The knowledge search response was not valid.');
  }
  return parsed.data;
}

export async function fetchKnowledgeIndexBatchLatest(): Promise<KnowledgeIndexBatch | null> {
  let response: Response;
  try {
    response = await fetch('/api/v1/knowledge/index-batches/latest', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw new KnowledgeRequestError('The indexing batch status could not reach the server.');
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = KnowledgeIndexBatchLatestResponseSchema.safeParse(
    await response.json(),
  );
  if (!parsed.success) {
    throw new KnowledgeRequestError('The indexing batch status response was not valid.');
  }
  return parsed.data.batch;
}

export async function createKnowledgeIndexBatch(
  request: KnowledgeIndexBatchRequest,
): Promise<KnowledgeIndexBatch> {
  const token = await mutationToken();
  let response: Response;
  try {
    response = await sendCommand(
      '/api/v1/knowledge/index-batches',
      { method: 'POST', body: request, key: idempotencyKey() },
      token,
    );
  } catch {
    throw new KnowledgeRequestError('The indexing request could not reach the server.');
  }
  const outcome = await parseCommandResponse(response, (value) => {
    const parsed = KnowledgeIndexBatchResponseSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });
  if (!outcome.ok) {
    throw new KnowledgeRequestError(
      outcome.problem.message ?? 'The indexing batch was not queued.',
      outcome.problem.code ?? null,
    );
  }
  return outcome.data.batch;
}

export async function createKnowledgeQueryJob(
  request: KnowledgeQueryJobRequest,
): Promise<KnowledgeQueryJob> {
  const token = await mutationToken();
  let response: Response;
  try {
    response = await sendCommand(
      '/api/v1/knowledge/query-jobs',
      { method: 'POST', body: request, key: idempotencyKey() },
      token,
    );
  } catch {
    throw new KnowledgeRequestError('The hybrid query request could not reach the server.');
  }
  const outcome = await parseCommandResponse(response, (value) => {
    const parsed = KnowledgeQueryJobResponseSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });
  if (!outcome.ok) {
    throw new KnowledgeRequestError(
      outcome.problem.message ?? 'The hybrid query was not queued.',
      outcome.problem.code ?? null,
    );
  }
  return outcome.data.job;
}

export async function fetchKnowledgeQueryJob(
  jobId: string,
): Promise<KnowledgeQueryJob> {
  let response: Response;
  try {
    response = await fetch(`/api/v1/knowledge/query-jobs/${jobId}`, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw new KnowledgeRequestError('The hybrid query status could not reach the server.');
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = KnowledgeQueryJobResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new KnowledgeRequestError('The hybrid query status response was not valid.');
  }
  return parsed.data.job;
}
