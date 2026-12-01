import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import {
  composePort,
  pauseService,
  restartService,
  startService,
  stopService,
  unpauseService,
} from '../../tools/lib/infra.mjs';
import { connectTestBroker, type TestBroker } from './event-faults.js';

// Consolidates the owner-stage fault helpers (events, worker journal,
// privileged commands) and the isolated-Compose controls used by the F58+
// recovery gates. Every helper here operates only on the runner-created
// `nexus-test-*` project; nothing reaches the developer stack.
export * from './event-faults.js';
export * from './worker-faults.js';
export * from './command-faults.js';

export interface SpawnedTestApp {
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly stderr: () => string;
  waitForOutput(pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  stop(): Promise<void>;
}

export function spawnTestApp(
  entry: string,
  environment: Record<string, string>,
  options: { readonly readyTimeoutMs?: number } = {},
): SpawnedTestApp {
  if (!existsSync(entry)) {
    throw new Error(`Missing compiled entry ${entry}; run "pnpm build" first`);
  }
  const child = spawn(process.execPath, [entry], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: '0', ...environment },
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
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    async waitForOutput(pattern, timeoutMs = options.readyTimeoutMs ?? 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const match = pattern.exec(stdout);
        if (match) {
          return match;
        }
        if (child.exitCode !== null) {
          throw new Error(
            `Process ${entry} exited early with code ${child.exitCode}. stderr: ${stderr}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`Timed out waiting for ${pattern} from ${entry}. stderr: ${stderr}`);
    },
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

export interface TestComposeContext {
  readonly project: string;
  readonly envFile: string;
  readonly overrides: readonly string[];
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through the phase integration runner`);
  }
  return value;
}

export function testCompose(): TestComposeContext {
  const project = requiredEnv('NEXUS_TEST_COMPOSE_PROJECT');
  if (!project.startsWith('nexus-test-')) {
    throw new Error(`Refusing to fault a non-test Compose project ${project}`);
  }
  return {
    project,
    envFile: requiredEnv('NEXUS_TEST_COMPOSE_ENV_FILE'),
    overrides: [requiredEnv('NEXUS_TEST_COMPOSE_OVERRIDE')],
  };
}

function composeArgs(): {
  project: string;
  envFile: string;
  overrides: string[];
} {
  const context = testCompose();
  return {
    project: context.project,
    envFile: context.envFile,
    overrides: [...context.overrides],
  };
}

export function stopTestService(service: 'rabbitmq' | 'valkey'): void {
  const context = composeArgs();
  stopService(context.project, context.envFile, context.overrides, service, {});
}

export function startTestService(service: 'rabbitmq' | 'valkey'): void {
  const context = composeArgs();
  startService(context.project, context.envFile, context.overrides, service, {});
}

export function restartTestService(service: 'rabbitmq' | 'valkey'): void {
  const context = composeArgs();
  restartService(context.project, context.envFile, context.overrides, service, {});
}

export function pauseTestService(service: 'rabbitmq' | 'valkey'): void {
  const context = composeArgs();
  pauseService(context.project, context.envFile, context.overrides, service, {});
}

export function unpauseTestService(service: 'rabbitmq' | 'valkey'): void {
  const context = composeArgs();
  unpauseService(context.project, context.envFile, context.overrides, service, {});
}

/**
 * Resolves the current loopback host port of a test service. The isolated
 * Compose override publishes ephemeral host ports, so a restart or recreation
 * must re-read the mapping before reconnecting.
 */
export function testServicePort(
  service: 'rabbitmq' | 'valkey',
  containerPort: number,
): number {
  const context = composeArgs();
  return composePort(
    context.project,
    context.envFile,
    context.overrides,
    service,
    containerPort,
    {},
  );
}

export function waitForTcp(
  host: string,
  port: number,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const attempt = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const socket = net.connect({ host, port });
      let settled = false;
      socket.setTimeout(1_000);
      const finish = (error?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        socket.destroy();
        if (error) {
          if (Date.now() >= deadline) {
            reject(error);
            return;
          }
          setTimeout(() => {
            void attempt().then(resolve, reject);
          }, 200);
          return;
        }
        resolve();
      };
      socket.once('connect', () => finish());
      socket.once('timeout', () => finish(new Error(`Timed out connecting to ${host}:${port}`)));
      socket.once('error', (error) =>
        finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
  return attempt();
}

export async function waitForTestBroker(timeoutMs = 60_000): Promise<TestBroker> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      return await connectTestBroker();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(
    `Test broker did not recover within ${timeoutMs} ms: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}
