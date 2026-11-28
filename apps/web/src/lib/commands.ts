import { readProblem, type BrowserProblem } from './browser';

export interface CsrfTokenResult {
  readonly token: string | null;
  readonly message: string | null;
}

export async function loadCsrfToken(): Promise<CsrfTokenResult> {
  try {
    const response = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (!response.ok) {
      const problem = await readProblem(response);
      return {
        token: null,
        message: problem.message ?? 'The security token could not be loaded.',
      };
    }
    const payload: unknown = await response.json();
    const token =
      payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>)['csrfToken']
        : undefined;
    if (typeof token !== 'string' || token.length < 16) {
      return { token: null, message: 'The security challenge was invalid. Reload and retry.' };
    }
    return { token, message: null };
  } catch {
    return { token: null, message: 'The security token could not reach the server.' };
  }
}

export function idempotencyKey(): string {
  return crypto.randomUUID();
}

export interface CommandRequest {
  readonly method: 'POST' | 'PATCH';
  readonly body?: unknown;
  readonly ifMatch?: string;
  readonly key?: string;
}

export async function sendCommand(
  path: string,
  request: CommandRequest,
  token: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-csrf-token': token,
  };
  if (request.key !== undefined) {
    headers['idempotency-key'] = request.key;
  }
  if (request.ifMatch !== undefined) {
    headers['if-match'] = request.ifMatch;
  }
  return fetch(path, {
    method: request.method,
    cache: 'no-store',
    credentials: 'same-origin',
    headers,
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  });
}

export type CommandOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly problem: BrowserProblem;
      readonly conflict: boolean;
    };

export async function parseCommandResponse<T>(
  response: Response,
  parse: (value: unknown) => T | null,
): Promise<CommandOutcome<T>> {
  if (!response.ok) {
    const problem = await readProblem(response);
    return {
      ok: false,
      status: response.status,
      problem,
      conflict: response.status === 409,
    };
  }
  try {
    const data = parse(await response.json());
    if (data === null) {
      return {
        ok: false,
        status: response.status,
        problem: { code: 'INVALID_RESPONSE', message: 'The server response was not valid.' },
        conflict: false,
      };
    }
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      status: response.status,
      problem: { code: 'INVALID_RESPONSE', message: 'The server response was not valid.' },
      conflict: false,
    };
  }
}
