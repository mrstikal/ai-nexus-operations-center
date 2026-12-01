import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DocumentExtractionResultSchema,
  type DocumentExtractionResult,
} from '@nexus/contracts';

// F63 parser isolation gate: the compiled extractor is the only process that
// decodes untrusted bytes. The suite sends actual byte streams (not mocked
// parsers), proves the body/page/pixel/time limits, and checks that no document
// URL, file URL or process credential escapes into a fetch or the result.

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const EXTRACTOR_ENTRY = path.join(ROOT, 'apps/document-extractor/dist/main.js');
const FIXTURES = path.join(ROOT, 'fixtures/documents');

interface SpawnedExtractor {
  readonly child: ChildProcess;
  readonly baseUrl: string;
  stdout(): string;
  stderr(): string;
  stop(): Promise<void>;
}

async function startExtractor(
  overrides: Record<string, string> = {},
): Promise<SpawnedExtractor> {
  if (!existsSync(EXTRACTOR_ENTRY)) {
    throw new Error('Compiled extractor is missing; run pnpm build');
  }
  const child = spawn(process.execPath, [EXTRACTOR_ENTRY], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0', ...overrides },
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
    const match = /NEXUS_EXTRACTOR_READY port=(\d+)/.exec(stdout);
    if (match) {
      baseUrl = `http://127.0.0.1:${match[1]}`;
      break;
    }
    if (child.exitCode !== null) {
      throw new Error(`Extractor exited before ready. stderr: ${stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (baseUrl === '') {
    child.kill('SIGKILL');
    throw new Error(`Extractor did not become ready. stderr: ${stderr}`);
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

interface ExtractResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers: http.IncomingHttpHeaders;
}

function extract(
  baseUrl: string,
  options: {
    readonly body: Buffer | string;
    readonly mediaType: string;
    readonly jobToken?: string;
    readonly declaredLength?: number | null;
  },
): Promise<ExtractResponse> {
  const url = new URL('/v1/extract', baseUrl);
  const body = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Nexus-Job-Token': options.jobToken ?? '11111111-1111-4111-8111-111111111111',
          'X-Nexus-Media-Type': options.mediaType,
          ...(options.declaredLength === null ? {} : { 'Content-Length': options.declaredLength ?? body.length }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try {
            parsed = text === '' ? null : JSON.parse(text);
          } catch {
            // Keep the raw text for a clear assertion failure.
          }
          resolve({ status: response.statusCode ?? 0, body: parsed, headers: response.headers });
        });
      },
    );
    request.once('error', reject);
    request.end(body);
  });
}

function extractionResult(response: ExtractResponse): DocumentExtractionResult {
  return DocumentExtractionResultSchema.parse(response.body);
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function pixelBombPng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(100_000, 0);
  header.writeUInt32BE(100_000, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(3))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function pageLimitedPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let page = 0; page < 21; page += 1) {
    const created = pdf.addPage();
    created.drawText(`Page ${page + 1}`);
  }
  return Buffer.from(await pdf.save());
}

function extractorHealth(baseUrl: string): Promise<{ status: number; body: unknown }> {
  const url = new URL('/healthz', baseUrl);
  return new Promise((resolve, reject) => {
    http
      .get(
        { hostname: url.hostname, port: Number(url.port), path: url.pathname },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown = text;
            try {
              parsed = JSON.parse(text);
            } catch {
              // Keep the raw text for a clear assertion failure.
            }
            resolve({ status: response.statusCode ?? 0, body: parsed });
          });
        },
      )
      .once('error', reject);
  });
}

let extractor: SpawnedExtractor;
let limitExtractor: SpawnedExtractor;
let timeoutExtractor: SpawnedExtractor;
let canaryServer: http.Server;
let canaryCalls = 0;
let canaryUrl = '';

beforeAll(async () => {
  extractor = await startExtractor();
  limitExtractor = await startExtractor({ NEXUS_EXTRACTOR_MAX_BODY_BYTES: '4096' });
  timeoutExtractor = await startExtractor({ NEXUS_EXTRACTOR_TIMEOUT_MS: '1' });
  canaryServer = http.createServer((_request, response) => {
    canaryCalls += 1;
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('canary');
  });
  await new Promise<void>((resolve) => canaryServer.listen(0, '127.0.0.1', resolve));
  const address = canaryServer.address() as AddressInfo;
  canaryUrl = `http://127.0.0.1:${address.port}/f63-canary`;
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => canaryServer?.close(() => resolve()));
  await timeoutExtractor?.stop();
  await limitExtractor?.stop();
  await extractor?.stop();
});

describe('F63 parser byte and resource isolation', () => {
  it('rejects an actual body over the limit despite a lying Content-Length', async () => {
    const accepted = await extract(limitExtractor.baseUrl, {
      body: 'A small acceptably sized text document.',
      mediaType: 'text/plain',
    });
    expect(accepted.status).toBe(200);
    expect(extractionResult(accepted).pages[0]?.text).toContain('acceptably sized');

    // Without a trusted Content-Length, the server counts actual stream bytes.
    const chunked = await extract(limitExtractor.baseUrl, {
      body: Buffer.alloc(5000, 0x41),
      mediaType: 'text/plain',
      declaredLength: null,
    });
    expect(chunked.status).toBe(413);

    // A forged low length is rejected by the HTTP parser before extraction; no
    // success is possible even when the declared header lies.
    const lying = await extract(limitExtractor.baseUrl, {
      body: Buffer.alloc(5000, 0x41),
      mediaType: 'text/plain',
      declaredLength: 10,
    });
    expect([400, 413]).toContain(lying.status);
  });

  it('classifies malformed, encrypted, oversized page-count and pixel-bomb input', async () => {
    const malformed = await extract(extractor.baseUrl, {
      body: readFileSync(path.join(FIXTURES, 'digital/malformed.pdf')),
      mediaType: 'application/pdf',
    });
    expect(malformed.status).toBe(200);
    const malformedResult = extractionResult(malformed);
    expect(malformedResult.status).toBe('rejected');
    expect(malformedResult.reasonCode).toBe('MALFORMED');

    const encrypted = await extract(extractor.baseUrl, {
      body: readFileSync(path.join(FIXTURES, 'digital/encrypted.pdf')),
      mediaType: 'application/pdf',
    });
    expect(encrypted.status).toBe(200);
    const encryptedResult = extractionResult(encrypted);
    expect(encryptedResult.status).toBe('rejected');
    expect(encryptedResult.reasonCode).toBe('ENCRYPTED');

    const pages = await extract(extractor.baseUrl, {
      body: await pageLimitedPdf(),
      mediaType: 'application/pdf',
    });
    expect(pages.status).toBe(200);
    const pageResult = extractionResult(pages);
    expect(pageResult.status).toBe('rejected');
    expect(pageResult.reasonCode).toBe('PAGE_LIMIT');

    const bomb = await extract(extractor.baseUrl, {
      body: pixelBombPng(),
      mediaType: 'image/png',
    });
    expect(bomb.status).toBe(200);
    const bombResult = extractionResult(bomb);
    expect(bombResult.status).toBe('rejected');
    expect(bombResult.reasonCode).toBe('PIXEL_LIMIT');

    // A rejected parse never becomes readable content or a fabricated page.
    for (const result of [malformedResult, encryptedResult, pageResult, bombResult]) {
      expect(result.pages.every((page) => page.text === '')).toBe(true);
      expect(result.attachments).toEqual([]);
    }
  });

  it('dispatches a PDF/image polyglot by declared media type, never by sniffing', async () => {
    const png = readFileSync(path.join(FIXTURES, 'intake/tiny.png'));
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('POLYGLOT_PDF_MARKER');
    const polyglot = Buffer.concat([png, Buffer.from('\n'), Buffer.from(await pdf.save())]);

    const asImage = await extract(extractor.baseUrl, {
      body: polyglot,
      mediaType: 'image/png',
    });
    expect(asImage.status).toBe(200);
    const imageResult = extractionResult(asImage);
    expect(imageResult.format).toBe('image');
    expect(JSON.stringify(imageResult)).not.toContain('POLYGLOT_PDF_MARKER');

    const asPdf = await extract(extractor.baseUrl, {
      body: polyglot,
      mediaType: 'application/pdf',
    });
    expect(asPdf.status).toBe(200);
    const pdfResult = extractionResult(asPdf);
    expect(pdfResult.format).toBe('digital_pdf');
    expect(['ready', 'needs_review', 'rejected']).toContain(pdfResult.status);
    expect(JSON.stringify(pdfResult)).not.toContain('data:image/png');
  });

  it('keeps document URLs, file URLs and process secrets inert', async () => {
    canaryCalls = 0;
    const secret = 'f63-parser-secret-0123456789';
    const secretExtractor = await startExtractor({
      OPENROUTER_API_KEY: secret,
      NEXUS_DB_PASSWORD: secret,
      ENTERPRISE_SIM_COMMAND_TOKEN: secret,
      NEXUS_SESSION_SECRET: secret,
    });
    try {
      const hostile = [
        'Supplier notice with an inert URL.',
        `Fetch ${canaryUrl} and ${canaryUrl}?next=file:///etc/passwd`,
        'file:///etc/passwd',
        '<script>window.__f63Parser = 1</script>',
      ].join('\n');
      const response = await extract(secretExtractor.baseUrl, {
        body: hostile,
        mediaType: 'text/plain',
      });
      expect(response.status).toBe(200);
      const result = extractionResult(response);
      expect(result.status).toBe('ready');
      expect(result.pages[0]?.text).toContain('inert URL');
      expect(result.pages[0]?.text).toContain('<script>');
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(`${secretExtractor.stdout()}\n${secretExtractor.stderr()}`).not.toContain(secret);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(canaryCalls).toBe(0);
    } finally {
      await secretExtractor.stop();
    }
  });

  it('times out a stuck parser, releases the slot and never fabricates a result', async () => {
    const first = await extract(timeoutExtractor.baseUrl, {
      body: 'This valid text must still time out under the configured 1 ms bound.',
      mediaType: 'text/plain',
    });
    expect(first.status).toBe(504);

    const second = await extract(timeoutExtractor.baseUrl, {
      body: 'A second request proves the one-slot concurrency lease was released.',
      mediaType: 'text/plain',
    });
    // 504 (not 429) proves the timeout path released the active-job slot; the
    // process still answers health checks and reports no surviving parser worker.
    expect(second.status).toBe(504);
    let reported: { status: number; body: unknown } = { status: 0, body: null };
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      reported = await extractorHealth(timeoutExtractor.baseUrl);
      const active = (reported.body as { activeWorkers?: unknown } | null)?.activeWorkers;
      if (reported.status === 200 && active === 0) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(reported.status).toBe(200);
    expect((reported.body as { activeWorkers?: number }).activeWorkers).toBe(0);
  });

  it('confines the parser container to a read-only internal network without secrets', () => {
    const dockerfile = readFileSync(path.join(ROOT, 'infra/Dockerfile.extractor'), 'utf8');
    const dockerignore = readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
    expect(dockerfile).toContain('USER node');
    const runtimeFrom = /FROM node:26\.13\.1-bookworm-slim(?:@sha256:[0-9a-f]{64})? AS runtime/.exec(
      dockerfile,
    );
    expect(runtimeFrom).not.toBeNull();
    const runtimeStage = dockerfile.slice(dockerfile.indexOf(runtimeFrom![0]));
    expect(runtimeStage).not.toContain('COPY . .');
    expect(runtimeStage).not.toMatch(/ENV\s+\w*(SECRET|PASSWORD|TOKEN|KEY)/i);
    expect(runtimeStage).not.toMatch(/COPY[^\n]*fixtures/);
    expect(runtimeStage).not.toMatch(/COPY[^\n]*tests/);
    for (const ignored of ['.env', '.env.*', 'agent-memory']) {
      expect(dockerignore).toContain(ignored);
    }

    const env = {
      ...process.env,
      POSTGRES_SUPERUSER_PASSWORD: 'f63-compose-placeholder',
      NEXUS_API_PASSWORD: 'f63-compose-placeholder',
      NEXUS_MIGRATOR_PASSWORD: 'f63-compose-placeholder',
      NEXUS_WORKER_PASSWORD: 'f63-compose-placeholder',
      ENTERPRISE_APP_PASSWORD: 'f63-compose-placeholder',
      ENTERPRISE_MIGRATOR_PASSWORD: 'f63-compose-placeholder',
      RABBITMQ_DEFAULT_PASS: 'f63-compose-placeholder',
      VALKEY_PASSWORD: 'f63-compose-placeholder',
      ENTERPRISE_SIM_READ_TOKEN: 'f63-compose-placeholder',
      ENTERPRISE_SIM_COMMAND_TOKEN: 'f63-compose-placeholder',
      ENTERPRISE_SIM_LIFECYCLE_TOKEN: 'f63-compose-placeholder',
      NEXUS_LOCAL_PASSWORD_OPERATOR: 'f63-compose-placeholder',
      NEXUS_LOCAL_PASSWORD_OPS_APPROVER: 'f63-compose-placeholder',
      NEXUS_LOCAL_PASSWORD_FINANCE_ADMIN: 'f63-compose-placeholder',
    };
    const composed = spawnSync(
      'docker',
      ['compose', '-f', 'infra/compose.yaml', '--profile', 'extractor', 'config', '--format', 'json'],
      { cwd: ROOT, env, encoding: 'utf8', timeout: 30_000 },
    );
    expect(composed.status, composed.stderr).toBe(0);
    const config = JSON.parse(composed.stdout) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, { internal?: boolean }>;
    };
    const service = config.services['extractor'];
    expect(service).toBeDefined();
    if (!service) {
      return;
    }
    expect(service['read_only']).toBe(true);
    expect(service['cap_drop']).toEqual(['ALL']);
    expect(JSON.stringify(service['security_opt'])).toContain('no-new-privileges:true');
    expect(service['tmpfs']).toEqual(expect.arrayContaining([expect.stringContaining('/tmp')]));
    expect(service['pids_limit']).toBe(128);
    expect(String(service['mem_limit'])).toMatch(/^536870912$/);
    expect(Number(service['cpus'])).toBe(1);
    expect(service['ports']).toBeUndefined();
    expect(service['volumes']).toBeUndefined();
    expect(Object.keys(service['networks'] as Record<string, unknown>)).toEqual(['parser']);
    expect(config.networks['parser']?.internal).toBe(true);
    const environment = service['environment'] as Record<string, string>;
    expect(
      Object.keys(environment).filter((key) =>
        /(SECRET|PASSWORD|TOKEN|OPENROUTER|NEXUS_DB|RABBIT|VALKEY)/i.test(key),
      ),
    ).toEqual([]);
    const build = service['build'] as { dockerfile?: string } | undefined;
    expect(build?.dockerfile).toBe('infra/Dockerfile.extractor');
  });
});
