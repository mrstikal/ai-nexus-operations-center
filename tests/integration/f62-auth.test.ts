import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALLOWED_ORIGIN,
  SECURITY_TEST_PASSWORD,
  applySecurityMigrations,
  ensureSecuritySandbox,
  expectSecurityProblem,
  loginSecurity,
  requiredSecurityEnv,
  securityMutation,
  securityRequest,
  seedSecurityUsers,
  startSecurityApi,
  superuserClient,
  type ApiSession,
  type SpawnedSecurityApi,
} from '../helpers/security-harness.js';

// F62 authorization gate: every primary route family must authenticate, every
// mutation must prove the exact Origin and a session-bound CSRF token, and the
// role table must hold at the HTTP boundary. These checks use the compiled
// production API composition root, not a test-only guard shortcut.

const apiEntry = path.join(
  process.cwd(),
  'apps/api/dist/main.js',
);

const USERS = [
  { username: 'f62.viewer', displayName: 'F62 Viewer', roles: ['viewer'] },
  { username: 'f62.operator', displayName: 'F62 Operator', roles: ['operator', 'viewer'] },
  { username: 'f62.ops', displayName: 'F62 Ops Approver', roles: ['approver_ops', 'viewer'] },
  { username: 'f62.adminonly', displayName: 'F62 Admin Only', roles: ['admin', 'viewer'] },
  { username: 'f62.expiry', displayName: 'F62 Expiry User', roles: ['viewer'] },
  { username: 'f62.csrf', displayName: 'F62 CSRF User', roles: ['operator', 'viewer'] },
  { username: 'f62.ratelimit', displayName: 'F62 Rate Limit User', roles: ['viewer'] },
] as const;

let api: SpawnedSecurityApi;
let viewer: ApiSession;
let operator: ApiSession;
let ops: ApiSession;
let adminOnly: ApiSession;

function sessionWith(
  base: ApiSession,
  overrides: Partial<ApiSession>,
): ApiSession {
  return { cookie: base.cookie, csrfToken: base.csrfToken, ...overrides };
}

beforeAll(async () => {
  await applySecurityMigrations();
  await seedSecurityUsers(USERS);
  const superuser = superuserClient('f62-auth-test');
  await superuser.connect();
  try {
    await ensureSecuritySandbox(superuser);
  } finally {
    await superuser.end();
  }
  api = await startSecurityApi(apiEntry);
  viewer = await loginSecurity(api.baseUrl, 'f62.viewer');
  operator = await loginSecurity(api.baseUrl, 'f62.operator');
  ops = await loginSecurity(api.baseUrl, 'f62.ops');
  adminOnly = await loginSecurity(api.baseUrl, 'f62.adminonly');
}, 180_000);

afterAll(async () => {
  await api?.stop();
});

describe('F62 route authentication and session controls', () => {
  it('rejects unauthenticated reads and mutations on every primary route family', async () => {
    const id = randomUUID();
    const unauthenticatedReads = [
      '/api/v1/sandbox',
      '/api/v1/cases',
      `/api/v1/cases/${id}`,
      `/api/v1/cases/${id}/history`,
      `/api/v1/cases/${id}/evidence`,
      `/api/v1/cases/${id}/verification`,
      `/api/v1/cases/${id}/run`,
      `/api/v1/cases/${id}/memory`,
      `/api/v1/evidence/${id}`,
      `/api/v1/runs/${id}`,
      `/api/v1/runs/${id}/events/page`,
      '/api/v1/approvals',
      '/api/v1/documents',
      `/api/v1/documents/${id}`,
      `/api/v1/documents/${id}/extraction`,
      `/api/v1/documents/${id}/pages`,
      '/api/v1/knowledge',
      '/api/v1/knowledge/index-status',
      '/api/v1/dashboard',
      '/api/v1/assistant/runs/' + id,
      `/api/v1/briefings/${id}`,
      '/api/v1/admin/models',
      '/api/v1/admin/limits',
      '/api/v1/admin/storage',
      '/api/v1/admin/runtime-capabilities',
      '/api/v1/admin/failures',
      '/api/v1/admin/usage',
      '/api/v1/evaluations',
      `/api/v1/evaluations/${id}`,
      '/api/v1/demo/scenarios',
      `/api/v1/memory/${id}`,
      `/api/v1/memory/${id}/feedback`,
      '/api/v1/auth/me',
    ];
    for (const route of unauthenticatedReads) {
      const response = await securityRequest(api.baseUrl, route);
      expect(response.status, route).toBe(401);
      expect((response.body as { code?: string }).code, route).toBe('UNAUTHENTICATED');
    }

    const unauthenticatedMutations = [
      ['/api/v1/cases', {}],
      ['/api/v1/briefings', {}],
      ['/api/v1/knowledge/search', { query: 'policy' }],
      [`/api/v1/knowledge/${id}/publish`, {}],
      ['/api/v1/assistant/runs', {}],
      ['/api/v1/documents', {}],
      ['/api/v1/demo/reset', {}],
      ['/api/v1/evaluations', {}],
      [`/api/v1/proposals/${id}/approve`, {}],
      [`/api/v1/proposals/${id}/clarification`, {}],
      [`/api/v1/proposals/${id}/reanalyse`, {}],
      [`/api/v1/cases/${id}/verification/disagreement`, {}],
      [`/api/v1/cases/${id}/resolve-no-action`, {}],
      [`/api/v1/cases/${id}/memory-candidate`, {}],
      ['/api/v1/memory/search', { query: 'policy' }],
      [`/api/v1/runs/${id}/cancel`, {}],
      [`/api/v1/runs/${id}/resume`, {}],
      [`/api/v1/admin/failures/${id}/retry`, {}],
      ['/api/v1/admin/limits/revisions', {}],
      ['/api/v1/admin/models/revisions', {}],
    ] as const;
    for (const [route, body] of unauthenticatedMutations) {
      const response = await securityRequest(api.baseUrl, route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status, route).toBe(401);
      expect((response.body as { code?: string }).code, route).toBe('UNAUTHENTICATED');
    }
  });

  it('issues a host-only HttpOnly SameSite cookie and keeps credentials out of the body', async () => {
    const csrf = await securityRequest(api.baseUrl, '/api/v1/auth/csrf');
    const challenge = (csrf.body as { csrfToken: string }).csrfToken;
    const response = await fetch(`${api.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'X-CSRF-Token': challenge,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: 'f62.viewer', password: SECURITY_TEST_PASSWORD }),
    });
    expect(response.status).toBe(200);
    const setCookie = response.headers.getSetCookie?.()[0] ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).not.toContain('Domain=');
    expect(setCookie).not.toContain('Secure');
    const cookie = setCookie.split(';')[0] ?? '';
    const bodyText = await response.text();
    expect(bodyText).not.toContain(SECURITY_TEST_PASSWORD);
    const cookieValue = cookie.slice('nexus_session='.length);
    expect(bodyText).not.toContain(cookieValue);
  });

  it('requires the exact Origin and the session-bound CSRF token on mutations', async () => {
    const body = {
      title: 'F62 CSRF control',
      summary: 'Security gate mutation check',
      source: { type: 'text', identity: `f62-csrf-${randomUUID()}`, content: 'F62 CSRF synthetic source content.' },
    };
    const missingOrigin = await securityRequest(api.baseUrl, '/api/v1/cases', {
      method: 'POST',
      headers: {
        Cookie: operator.cookie,
        'X-CSRF-Token': operator.csrfToken,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify(body),
    });
    expectSecurityProblem(missingOrigin, 403, 'FORBIDDEN');

    const foreignOrigin = await securityRequest(api.baseUrl, '/api/v1/cases', {
      method: 'POST',
      headers: {
        Cookie: operator.cookie,
        Origin: 'https://evil.example',
        'X-CSRF-Token': operator.csrfToken,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify(body),
    });
    expectSecurityProblem(foreignOrigin, 403, 'FORBIDDEN');

    const missingCsrf = await securityRequest(api.baseUrl, '/api/v1/cases', {
      method: 'POST',
      headers: {
        Cookie: operator.cookie,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify(body),
    });
    expectSecurityProblem(missingCsrf, 403, 'FORBIDDEN');

    const foreignCsrf = await securityRequest(api.baseUrl, '/api/v1/cases', {
      method: 'POST',
      headers: {
        Cookie: operator.cookie,
        Origin: ALLOWED_ORIGIN,
        'X-CSRF-Token': viewer.csrfToken,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify(body),
    });
    expectSecurityProblem(foreignCsrf, 403, 'FORBIDDEN');

    const accepted = await securityMutation(
      api.baseUrl,
      'POST',
      '/api/v1/cases',
      operator,
      body,
      { 'Idempotency-Key': randomUUID() },
    );
    expect(accepted.status).toBe(202);
  });

  it('enforces each role boundary and never records an unauthorized decision', async () => {
    const viewerIntake = await securityMutation(api.baseUrl, 'POST', '/api/v1/cases', viewer, {
      title: 'Viewer must not ingest',
      summary: null,
      source: { type: 'text', identity: `f62-viewer-${randomUUID()}`, content: 'F62 viewer synthetic source content.' },
    }, { 'Idempotency-Key': randomUUID() });
    expectSecurityProblem(viewerIntake, 403, 'FORBIDDEN');

    const operatorQueue = await securityRequest(api.baseUrl, '/api/v1/approvals', {
      headers: { Cookie: operator.cookie },
    });
    expectSecurityProblem(operatorQueue, 403, 'FORBIDDEN');

    const opsAdmin = await securityRequest(api.baseUrl, '/api/v1/admin/models', {
      headers: { Cookie: ops.cookie },
    });
    expectSecurityProblem(opsAdmin, 403, 'FORBIDDEN');

    // Admin alone never fills an approval slot and adds no decision row.
    const counter = superuserClient('f62-auth-role-count');
    await counter.connect();
    const before = await counter.query(
      `SELECT count(*)::int AS count FROM nexus.approval_decisions`,
    );
    const beforeCount = before.rows[0].count as number;
    await counter.end();
    const adminDecision = await securityMutation(
      api.baseUrl,
      'POST',
      `/api/v1/proposals/${randomUUID()}/approve`,
      adminOnly,
      {
        actionRevisionId: randomUUID(),
        planHash: 'a'.repeat(64),
        reason: null,
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expectSecurityProblem(adminDecision, 403, 'FORBIDDEN');

    const afterCounter = superuserClient('f62-auth-role-count-after');
    await afterCounter.connect();
    try {
      const after = await afterCounter.query(
        `SELECT count(*)::int AS count FROM nexus.approval_decisions`,
      );
      expect(after.rows[0].count).toBe(beforeCount);
    } finally {
      await afterCounter.end();
    }
  });

  it('rejects expired sessions and invalidates a session on logout', async () => {
    const expirySession = await loginSecurity(api.baseUrl, 'f62.expiry');
    const superuser = superuserClient('f62-auth-expiry');
    await superuser.connect();
    try {
      await superuser.query(
        `UPDATE nexus.sessions
         SET expires_at = clock_timestamp() - interval '1 second'
         WHERE user_id = (SELECT id FROM nexus.users WHERE username = 'f62.expiry')`,
      );
    } finally {
      await superuser.end();
    }
    const expired = await securityRequest(api.baseUrl, '/api/v1/cases', {
      headers: { Cookie: expirySession.cookie },
    });
    expectSecurityProblem(expired, 401, 'UNAUTHENTICATED');

    const logout = await securityRequest(api.baseUrl, '/api/v1/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: viewer.cookie,
        Origin: ALLOWED_ORIGIN,
        'X-CSRF-Token': viewer.csrfToken,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(logout.status).toBe(200);
    const afterLogout = await securityRequest(api.baseUrl, '/api/v1/cases', {
      headers: { Cookie: viewer.cookie },
    });
    expectSecurityProblem(afterLogout, 401, 'UNAUTHENTICATED');
  });

  it('rejects a cross-site CSRF refresh and accepts only the configured origin', async () => {
    const csrfSession = await loginSecurity(api.baseUrl, 'f62.csrf');
    const crossSite = await securityRequest(api.baseUrl, '/api/v1/auth/csrf', {
      headers: {
        Cookie: csrfSession.cookie,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    expectSecurityProblem(crossSite, 403, 'FORBIDDEN');

    const sameOrigin = await securityRequest(api.baseUrl, '/api/v1/auth/csrf', {
      headers: {
        Cookie: csrfSession.cookie,
        Origin: ALLOWED_ORIGIN,
      },
    });
    expect(sameOrigin.status).toBe(200);
    const rotated = (sameOrigin.body as { csrfToken?: string }).csrfToken;
    expect(rotated).toBeTruthy();
    const acceptedMutation = await securityMutation(
      api.baseUrl,
      'POST',
      '/api/v1/cases',
      sessionWith(csrfSession, { csrfToken: rotated ?? '' }),
      {
        title: 'F62 rotated CSRF',
        summary: null,
        source: { type: 'text', identity: `f62-rotated-${randomUUID()}`, content: 'F62 rotated synthetic source content.' },
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(acceptedMutation.status).toBe(202);
  });

  it('rate limits repeated login failures without leaking whether the user exists', async () => {
    // The isolated F62 Valkey is admission state only; clearing it makes the
    // exact per-username limit deterministic regardless of earlier logins.
    const valkey = new Redis({
      host: requiredSecurityEnv('NEXUS_TEST_VALKEY_HOST'),
      port: Number(requiredSecurityEnv('NEXUS_TEST_VALKEY_PORT')),
      password: requiredSecurityEnv('NEXUS_TEST_VALKEY_PASSWORD'),
    });
    try {
      await valkey.flushall();
    } finally {
      await valkey.quit();
    }
    const statuses: number[] = [];
    let firstFailure: { code?: unknown; message?: unknown } | null = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const csrf = await securityRequest(api.baseUrl, '/api/v1/auth/csrf');
      const challenge = (csrf.body as { csrfToken: string }).csrfToken;
      const response = await fetch(`${api.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          Origin: ALLOWED_ORIGIN,
          'X-CSRF-Token': challenge,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: 'f62.ratelimit',
          password: 'f62-wrong-password',
        }),
      });
      statuses.push(response.status);
      if (response.status === 401 && firstFailure === null) {
        firstFailure = (await response.json()) as { code?: unknown; message?: unknown };
      }
      if (response.status === 429) {
        expect(response.headers.get('retry-after')).toBeTruthy();
      }
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    expect(firstFailure?.code).toBe('UNAUTHENTICATED');

    const unknownCsrf = await securityRequest(api.baseUrl, '/api/v1/auth/csrf');
    const unknownChallenge = (unknownCsrf.body as { csrfToken: string }).csrfToken;
    const unknownUser = await fetch(`${api.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'X-CSRF-Token': unknownChallenge,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: 'f62.no.such.user',
        password: 'f62-wrong-password',
      }),
    });
    expect(unknownUser.status).toBe(401);
    const unknownBody = (await unknownUser.json()) as {
      code?: unknown;
      message?: unknown;
    };
    expect(unknownBody.code).toBe(firstFailure?.code);
    expect(unknownBody.message).toBe(firstFailure?.message);
  });
});
