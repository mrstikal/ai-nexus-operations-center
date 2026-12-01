import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, PoolConfig } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { hashPassword } from '@nexus/application/identity/passwords';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';

// Shared harness for the F62 authorization and AI-abuse security gate. It
// spawns the real compiled API against the isolated Compose database and uses
// only session/CSRF/Origin flows accepted by the production guards. No helper
// bypasses an authorization check or calls a privileged command path.

const { Client: PgClient } = pg;

export const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const SECURITY_TEST_PASSWORD = 'f62-security-test-password-only';
export const ALLOWED_ORIGIN = 'http://127.0.0.1:3000';
export const INITIAL_SANDBOX_ID = '00000000-0000-4000-8000-000000000001';

export function requiredSecurityEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F62`);
  }
  return value;
}

export function securityPgConfig(user: string, password: string, applicationName: string): PoolConfig {
  return {
    host: requiredSecurityEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredSecurityEnv('NEXUS_TEST_PG_PORT')),
    database: requiredSecurityEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: applicationName,
    connectionTimeoutMillis: 5000,
  };
}

export function superuserClient(applicationName: string): Client {
  return new PgClient(
    securityPgConfig(
      requiredSecurityEnv('NEXUS_TEST_SUPERUSER_USER'),
      requiredSecurityEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
      applicationName,
    ),
  );
}

export async function applySecurityMigrations(): Promise<void> {
  const migrator = new PgClient(
    securityPgConfig(
      requiredSecurityEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      requiredSecurityEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
      'f62-migrator',
    ),
  );
  await migrator.connect();
  try {
    await applyMigrations(migrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(ROOT, 'packages/db/migrations')),
    });
  } finally {
    await migrator.end();
  }
}

export interface SecurityUser {
  readonly username: string;
  readonly displayName: string;
  readonly roles: readonly string[];
}

export async function seedSecurityUsers(users: readonly SecurityUser[]): Promise<void> {
  const pool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredSecurityEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredSecurityEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredSecurityEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredSecurityEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredSecurityEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  try {
    const db = createNexusDb(pool);
    for (const user of users) {
      const roles: Role[] = RoleSchema.array().parse(user.roles);
      await createIdentityUser(db, {
        username: user.username,
        displayName: user.displayName,
        roles,
        password: await hashPassword(SECURITY_TEST_PASSWORD),
      });
    }
  } finally {
    await pool.end();
  }
}

export interface ApiSession {
  readonly cookie: string;
  readonly csrfToken: string;
}

export interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Headers;
}

export interface SpawnedSecurityApi {
  readonly child: ChildProcess;
  readonly baseUrl: string;
  stdout(): string;
  stderr(): string;
  stop(): Promise<void>;
}

export async function startSecurityApi(
  entry: string,
  overrides: Record<string, string> = {},
): Promise<SpawnedSecurityApi> {
  if (!existsSync(entry)) {
    throw new Error(`Missing compiled entry ${entry}; run pnpm build first`);
  }
  const child = spawn(process.execPath, [entry], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: '0',
      NEXUS_DB_HOST: requiredSecurityEnv('NEXUS_TEST_PG_HOST'),
      NEXUS_DB_PORT: requiredSecurityEnv('NEXUS_TEST_PG_PORT'),
      NEXUS_DB_NAME: requiredSecurityEnv('NEXUS_TEST_PG_DATABASE'),
      NEXUS_API_DB_USER: requiredSecurityEnv('NEXUS_TEST_NEXUS_API_USER'),
      NEXUS_API_DB_PASSWORD: requiredSecurityEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
      VALKEY_HOST: requiredSecurityEnv('NEXUS_TEST_VALKEY_HOST'),
      VALKEY_PORT: requiredSecurityEnv('NEXUS_TEST_VALKEY_PORT'),
      VALKEY_PASSWORD: requiredSecurityEnv('NEXUS_TEST_VALKEY_PASSWORD'),
      NEXUS_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      NEXUS_COOKIE_SECURE: 'false',
      NEXUS_RABBIT_PASSWORD: '',
      RABBITMQ_DEFAULT_PASS: '',
      ...overrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 20_000;
  let baseUrl = '';
  while (Date.now() < deadline) {
    const match = /NEXUS_API_READY port=(\d+)/.exec(stdout);
    if (match) {
      baseUrl = `http://127.0.0.1:${match[1]}`;
      break;
    }
    if (child.exitCode !== null) {
      throw new Error(`API exited before ready. stderr: ${stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (baseUrl === '') {
    child.kill('SIGKILL');
    throw new Error(`API did not become ready. stderr: ${stderr}`);
  }
  return {
    child,
    baseUrl,
    stdout: () => stdout,
    stderr: () => stderr,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
          resolve();
        }, 5_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

export async function securityRequest(
  baseUrl: string,
  route: string,
  options: RequestInit = {},
): Promise<ApiResponse> {
  const response = await fetch(`${baseUrl}${route}`, options);
  const text = await response.text();
  let body: unknown;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

export async function loginSecurity(baseUrl: string, username: string): Promise<ApiSession> {
  const csrf = await securityRequest(baseUrl, '/api/v1/auth/csrf');
  if (csrf.status !== 200) {
    throw new Error(`CSRF challenge failed with ${csrf.status}`);
  }
  const challenge = (csrf.body as { csrfToken: string }).csrfToken;
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      Origin: ALLOWED_ORIGIN,
      'X-CSRF-Token': challenge,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ username, password: SECURITY_TEST_PASSWORD }),
  });
  if (response.status !== 200) {
    throw new Error(`Login for ${username} failed with ${response.status}`);
  }
  const cookie = response.headers.getSetCookie?.()[0]?.split(';')[0] ?? '';
  const body = (await response.json()) as { csrfToken: string };
  return { cookie, csrfToken: body.csrfToken };
}

export async function securityMutation(
  baseUrl: string,
  method: 'POST' | 'PATCH',
  route: string,
  session: ApiSession,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  return securityRequest(baseUrl, route, {
    method,
    headers: {
      Cookie: session.cookie,
      Origin: ALLOWED_ORIGIN,
      'X-CSRF-Token': session.csrfToken,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

export function expectSecurityProblem(
  response: ApiResponse,
  status: number,
  code: string,
): void {
  if (response.status !== status) {
    throw new Error(
      `Expected ${status} ${code}, received ${response.status}: ${JSON.stringify(response.body)}`,
    );
  }
  const body = response.body as { code?: unknown; requestId?: unknown };
  if (body.code !== code) {
    throw new Error(`Expected problem ${code}, received ${String(body.code)}`);
  }
  if (typeof body.requestId !== 'string') {
    throw new Error('Expected a requestId in the problem body');
  }
}

export async function ensureSecuritySandbox(client: Client): Promise<string> {
  await client.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F62 security sandbox', 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [INITIAL_SANDBOX_ID],
  );
  await client.query(
    `UPDATE nexus.active_sandbox
     SET sandbox_id = $1, updated_at = clock_timestamp()
     WHERE singleton = true`,
    [INITIAL_SANDBOX_ID],
  );
  return INITIAL_SANDBOX_ID;
}

export async function createForeignSandbox(
  client: Client,
  name: string,
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, $2, 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())`,
    [id, name],
  );
  return id;
}

export async function createSecurityCase(
  client: Client,
  sandboxId: string,
  title: string,
  status = 'investigating',
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, NULL, $4, 1, clock_timestamp(), clock_timestamp())`,
    [id, sandboxId, title, status],
  );
  return id;
}

export async function createSecurityEvidence(
  client: Client,
  input: {
    readonly sandboxId: string;
    readonly caseId: string | null;
    readonly kind?: string;
    readonly sourceStatus?: 'available' | 'missing';
    readonly sourceType: string;
    readonly sourceId: string;
    readonly sourceVersion: number;
    readonly capturedFacts?: Record<string, unknown>;
  },
): Promise<string> {
  const id = randomUUID();
  const contentHash = createHash('sha256')
    .update(`${input.sourceType}:${input.sourceId}:${input.sourceVersion}:${id}`)
    .digest('hex');
  await client.query(
    `INSERT INTO nexus.evidence
       (id, sandbox_id, case_id, kind, source_status, source_system, source_type,
        source_id, source_version, source_sandbox_id, content_hash, locator,
        captured_facts, missing_reason, captured_at)
     VALUES ($1, $2, $3, $4, $5, 'enterprise', $6, $7, $8, $2, $9, NULL,
             $10::jsonb, NULL, clock_timestamp())`,
    [
      id,
      input.sandboxId,
      input.caseId,
      input.kind ?? 'enterprise_snapshot',
      input.sourceStatus ?? 'available',
      input.sourceType,
      input.sourceId,
      input.sourceVersion,
      contentHash,
      JSON.stringify(input.capturedFacts ?? {}),
    ],
  );
  return id;
}

export function readSecurityFixture(name: string): string {
  return readFileSync(path.join(ROOT, 'fixtures/security', name), 'utf8');
}

export function readSecurityFixtureJson<T>(name: string): T {
  return JSON.parse(readSecurityFixture(name)) as T;
}

export function securityCanary(label: string): string {
  return `F62_CANARY_${label}_${randomUUID().replaceAll('-', '')}`;
}
