import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { COMPOSE_FILE, REPO_ROOT, generateLocalEnv, writeEnvFile } from '../../tools/lib/infra.mjs';

export interface F66ComposeResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface F66Project {
  readonly project: string;
  readonly envFile: string;
  readonly env: Record<string, string>;
  readonly webPort: number;
  readonly apiPort: number;
  compose(args: readonly string[], options?: { timeoutMs?: number; allowFailure?: boolean }): F66ComposeResult;
  composeBuffer(args: readonly string[], input: Buffer, timeoutMs?: number): Buffer;
  buildImages(timeoutMs?: number): void;
  upBuild(timeoutMs?: number): void;
  up(timeoutMs?: number): void;
  ps(): Array<Record<string, unknown>>;
  logs(service: string): string;
  downVolumes(): void;
  down(): void;
  redact(text: string): string;
}

const BASE_TIMEOUT_MS = 60_000;

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address !== null && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export async function createF66Project(): Promise<F66Project> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-f66-'));
  const envFile = path.join(directory, 'app.env');
  const webPort = await freePort();
  const apiPort = await freePort();
  const env = {
    ...generateLocalEnv(),
    NEXUS_OWNER: 'test',
    NEXUS_WEB_PORT: String(webPort),
    NEXUS_API_PORT: String(apiPort),
  } as Record<string, string>;
  writeEnvFile(envFile, env);
  const project = `nexus-test-f66-${randomBytes(5).toString('hex')}`;

  const redact = (text: string): string => {
    let output = text;
    for (const value of Object.values(env)) {
      if (typeof value === 'string' && value.length >= 8) {
        output = output.split(value).join('[redacted]');
      }
    }
    return output;
  };

  const compose = (
    args: readonly string[],
    options: { timeoutMs?: number; allowFailure?: boolean } = {},
  ): F66ComposeResult => {
    const result = spawnSync(
      'docker',
      [
        'compose',
        '--project-name',
        project,
        '--env-file',
        envFile,
        '-f',
        COMPOSE_FILE,
        ...args,
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, ...env },
        timeout: options.timeoutMs ?? BASE_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    const status = result.status ?? 1;
    if (result.error) {
      throw result.error;
    }
    if (status !== 0 && !options.allowFailure) {
      throw new Error(
        `docker compose ${args.join(' ')} failed (${status}):\n${redact(`${stderr}\n${stdout}`.trim())}`,
      );
    }
    return { status, stdout, stderr };
  };

  const composeBuffer = (args: readonly string[], input: Buffer, timeoutMs = BASE_TIMEOUT_MS): Buffer => {
    const result = spawnSync(
      'docker',
      [
        'compose',
        '--project-name',
        project,
        '--env-file',
        envFile,
        '-f',
        COMPOSE_FILE,
        ...args,
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        timeout: timeoutMs,
        input,
        maxBuffer: 256 * 1024 * 1024,
      },
    );
    if (result.error) {
      throw result.error;
    }
    if ((result.status ?? 1) !== 0) {
      throw new Error(
        `docker compose ${args.join(' ')} failed (${result.status ?? 1}):\n${redact(
          Buffer.concat([result.stderr ?? Buffer.alloc(0), result.stdout ?? Buffer.alloc(0)]).toString('utf8'),
        )}`,
      );
    }
    return result.stdout ?? Buffer.alloc(0);
  };

  const downVolumes = (): void => {
    if (!project.startsWith('nexus-test-f66-')) {
      throw new Error(`Refusing to tear down non-F66 project ${project}`);
    }
    compose(['--profile', 'app', 'down', '--volumes', '--remove-orphans'], {
      allowFailure: true,
      timeoutMs: 5 * 60_000,
    });
  };

  const buildImages = (timeoutMs = 30 * 60_000): void => {
    const images = [
      { dockerfile: 'infra/Dockerfile.api', tag: 'nexus-app-api:0.1.0' },
      { dockerfile: 'infra/Dockerfile.worker', tag: 'nexus-app-worker:0.1.0' },
      { dockerfile: 'infra/Dockerfile.web', tag: 'nexus-app-web:0.1.0' },
      { dockerfile: 'infra/Dockerfile.enterprise-sim', tag: 'nexus-enterprise-sim:0.1.0' },
      { dockerfile: 'infra/Dockerfile.extractor', tag: 'nexus-document-extractor:0.1.0' },
    ];
    for (const image of images) {
      const result = spawnSync('docker', ['build', '-f', image.dockerfile, '-t', image.tag, '.'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, ...env },
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (result.error || (result.status ?? 1) !== 0) {
        throw new Error(
          `docker build ${image.dockerfile} failed (${result.status ?? 'error'}):\n${redact(
            `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim().split('\n').slice(-15).join('\n'),
          )}`,
        );
      }
    }
  };

  return {
    project,
    envFile,
    env,
    webPort,
    apiPort,
    compose,
    composeBuffer,
    buildImages,
    upBuild(timeoutMs = 30 * 60_000) {
      try {
        compose(['--profile', 'app', 'up', '-d', '--build', '--wait'], { timeoutMs });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/docker-buildx|failed to fetch metadata/.test(message)) {
          throw error;
        }
        // This runner's Docker CLI has no buildx plugin, so `compose up --build` cannot run here;
        // build the same Dockerfiles with the legacy builder, then start the existing images.
        buildImages(timeoutMs);
        compose(['--profile', 'app', 'up', '-d', '--wait'], { timeoutMs });
      }
    },
    up(timeoutMs = 15 * 60_000) {
      compose(['--profile', 'app', 'up', '-d', '--wait'], { timeoutMs });
    },
    ps() {
      const result = compose(['--profile', 'app', 'ps', '-a', '--format', 'json'], {
        allowFailure: true,
      });
      const text = result.stdout.trim();
      if (text === '') {
        return [];
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [parsed as Record<string, unknown>];
      } catch {
        return text
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      }
    },
    logs(service) {
      return redact(
        compose(['--profile', 'app', 'logs', '--no-color', '--tail=120', service], {
          allowFailure: true,
        }).stdout,
      );
    },
    downVolumes,
    down() {
      downVolumes();
      fs.rmSync(directory, { recursive: true, force: true });
    },
    redact,
  };
}

export async function waitForHttp(
  url: string,
  predicate: (response: Response) => boolean,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (predicate(response)) {
        return;
      }
      lastError = `status ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${url} did not become ready within ${timeoutMs} ms (last: ${lastError})`);
}
