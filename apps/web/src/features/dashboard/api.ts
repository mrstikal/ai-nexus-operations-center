import {
  DashboardBriefingSchema,
  DashboardSnapshotSchema,
  type DashboardBriefing,
  type DashboardSnapshot,
} from '@nexus/contracts';
import { readProblem } from '../../lib/browser';
import {
  idempotencyKey,
  loadCsrfToken,
  parseCommandResponse,
  sendCommand,
} from '../../lib/commands';

export class DashboardRequestError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = 'DashboardRequestError';
    this.code = code;
  }
}

async function failure(response: Response): Promise<DashboardRequestError> {
  const problem = await readProblem(response);
  return new DashboardRequestError(
    problem.message ?? 'The dashboard request was rejected.',
    problem.code ?? null,
  );
}

export async function fetchDashboardSnapshot(): Promise<DashboardSnapshot> {
  let response: Response;
  try {
    response = await fetch('/api/v1/dashboard', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw new DashboardRequestError('The dashboard could not reach the server.');
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = DashboardSnapshotSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new DashboardRequestError('The dashboard response was not valid.');
  }
  return parsed.data;
}

export async function requestBriefing(
  admissionId: string,
): Promise<DashboardBriefing> {
  const token = await loadCsrfToken();
  if (token.token === null) {
    throw new DashboardRequestError(
      token.message ?? 'The security token could not be loaded.',
    );
  }
  let response: Response;
  try {
    response = await sendCommand(
      '/api/v1/briefings',
      { method: 'POST', body: { admissionId }, key: idempotencyKey() },
      token.token,
    );
  } catch {
    throw new DashboardRequestError('The briefing request could not reach the server.');
  }
  const outcome = await parseCommandResponse(response, (value) => {
    const parsed = DashboardBriefingSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });
  if (!outcome.ok) {
    throw new DashboardRequestError(
      outcome.problem.message ?? 'The briefing request was rejected.',
      outcome.problem.code ?? null,
    );
  }
  return outcome.data;
}

export async function fetchBriefing(briefingId: string): Promise<DashboardBriefing> {
  let response: Response;
  try {
    response = await fetch(`/api/v1/briefings/${briefingId}`, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw new DashboardRequestError('The briefing could not reach the server.');
  }
  if (!response.ok) {
    throw await failure(response);
  }
  const parsed = DashboardBriefingSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new DashboardRequestError('The briefing response was not valid.');
  }
  return parsed.data;
}
