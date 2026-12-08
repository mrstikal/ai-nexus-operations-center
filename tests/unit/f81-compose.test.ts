import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_OPENROUTER_BASE_URL,
  fetchEndpointCatalog,
  resolveOpenRouterBaseUrl,
} from '@nexus/ai/openrouter';
import { generateLocalEnv } from '../../tools/lib/infra.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CANARY = 'f81-compose-synthetic-canary-not-a-real-key';
const FAKE_BASE_URL = 'http://127.0.0.1:18081/api/v1';
const dir = mkdtempSync(path.join(os.tmpdir(), 'nexus-f81-compose-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function composeAvailable(): boolean {
  const result = spawnSync('docker', ['compose', 'version'], {
    cwd: root,
    encoding: 'utf8',
  });
  return !result.error && result.status === 0;
}

interface RenderedService {
  readonly environment?: Record<string, string | null>;
}

function render(overrides: Record<string, string> = {}): {
  readonly services: Record<string, RenderedService>;
  readonly raw: string;
} {
  if (!composeAvailable()) {
    throw new Error(
      'Docker Compose is required to render the packaged F81 configuration; start a Compose-capable Docker environment.',
    );
  }
  const envFile = path.join(dir, 'infra.env');
  const env = {
    ...generateLocalEnv(),
    NEXUS_OWNER: 'test',
    ...overrides,
  };
  writeFileSync(
    envFile,
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n',
    { mode: 0o600 },
  );
  const rendered = spawnSync(
    'docker',
    [
      'compose',
      '--project-name',
      'nexus-f81-config',
      '--env-file',
      envFile,
      '-f',
      'infra/compose.yaml',
      '--profile',
      'app',
      'config',
      '--format',
      'json',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  if (rendered.error) {
    throw rendered.error;
  }
  if (rendered.status !== 0) {
    throw new Error(
      'The packaged Compose configuration could not be rendered (output redacted).',
    );
  }
  return {
    services: (
      JSON.parse(rendered.stdout) as { services: Record<string, RenderedService> }
    ).services,
    raw: rendered.stdout,
  };
}

describe('F81 packaged worker key packaging', () => {
  it('forwards the optional provider key only to the packaged worker', () => {
    const { services, raw } = render({ OPENROUTER_API_KEY: CANARY });
    const worker = services['worker'];
    expect(worker, 'worker service exists').toBeDefined();
    expect(worker?.environment?.['OPENROUTER_API_KEY']).toBe(CANARY);

    for (const name of ['api', 'web', 'extractor', 'enterprise-sim', 'migrate']) {
      const service = services[name];
      expect(service, `${name} service exists`).toBeDefined();
      expect(
        service?.environment?.['OPENROUTER_API_KEY'],
        `${name} must not receive the provider key`,
      ).toBeUndefined();
    }

    // The synthetic canary appears exactly once in the rendered project: the
    // worker environment. Never print the rendered configuration.
    expect(raw.split(CANARY).length - 1).toBe(1);

    const template = readFileSync(path.join(root, '.env.example'), 'utf8');
    expect(template).toContain('# OPENROUTER_API_KEY=');
    expect(template).toContain('# OPENROUTER_BASE_URL=');
  });

  it('treats a blank packaged base URL as the public default and scopes a fake URL to the worker', () => {
    const blank = render();
    const workerBase = blank.services['worker']?.environment?.['OPENROUTER_BASE_URL'];
    expect(workerBase === undefined || workerBase === '').toBe(true);
    // The adapters and the worker preflight resolve a blank value to the
    // public endpoint instead of issuing a relative URL.
    expect(resolveOpenRouterBaseUrl(workerBase)).toBe(DEFAULT_OPENROUTER_BASE_URL);
    expect(resolveOpenRouterBaseUrl('')).toBe(DEFAULT_OPENROUTER_BASE_URL);
    expect(resolveOpenRouterBaseUrl('   ')).toBe(DEFAULT_OPENROUTER_BASE_URL);
    expect(resolveOpenRouterBaseUrl(FAKE_BASE_URL)).toBe(FAKE_BASE_URL);

    const configured = render({ OPENROUTER_BASE_URL: FAKE_BASE_URL });
    expect(configured.services['worker']?.environment?.['OPENROUTER_BASE_URL']).toBe(
      FAKE_BASE_URL,
    );
    for (const name of ['api', 'web', 'extractor', 'enterprise-sim', 'migrate']) {
      expect(
        configured.services[name]?.environment?.['OPENROUTER_BASE_URL'],
        `${name} must not receive the provider base URL`,
      ).toBeUndefined();
    }
    expect(configured.raw.split(FAKE_BASE_URL).length - 1).toBe(1);
  });

  it('normalizes padded and blank base URLs for the worker metadata preflight path', async () => {
    const catalog = {
      data: {
        id: 'anthropic/claude-haiku-5.5',
        endpoints: [
          {
            name: 'Azure-haiku',
            provider_name: 'Azure',
            context_length: 200000,
            pricing: { prompt: '0.0000001', completion: '0.0000005' },
            supported_parameters: ['response_format', 'stream', 'tools', 'vision'],
            architecture: { input_modalities: ['text', 'image'] },
          },
        ],
      },
    };
    const captured: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      captured.push(String(input));
      return new Response(JSON.stringify(catalog), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    await fetchEndpointCatalog({
      model: 'anthropic/claude-haiku-5.5',
      baseUrl: '  http://127.0.0.1:18081/api/v1  ',
      fetchImpl,
    });
    expect(captured[0]).toBe(
      'http://127.0.0.1:18081/api/v1/models/anthropic/claude-haiku-5.5/endpoints',
    );

    captured.length = 0;
    await fetchEndpointCatalog({
      model: 'anthropic/claude-haiku-5.5',
      baseUrl: '   ',
      fetchImpl,
    });
    expect(captured[0]).toBe(
      `${DEFAULT_OPENROUTER_BASE_URL}/models/anthropic/claude-haiku-5.5/endpoints`,
    );
  });
});
