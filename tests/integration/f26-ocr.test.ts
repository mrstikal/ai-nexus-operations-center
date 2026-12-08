import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DocumentExtractionResultSchema,
  EXTRACTOR_JOB_TOKEN_HEADER,
  EXTRACTOR_MEDIA_TYPE_HEADER,
  type DocumentMediaType,
  type GatewayRequest,
  type GatewayResult,
  type ModelGateway,
} from '@nexus/contracts';
import {
  ExtractorUnavailableError,
  HttpDocumentExtractor,
} from '@nexus/application/documents/extractor-client';
import {
  VisionFallbackService,
  type VisionCropProvider,
  type VisionFallbackInput,
} from '@nexus/application/documents/vision-fallback';
import { loadReplayManifest } from '@nexus/ai/replay';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const extractorEntry = path.join(root, 'apps/document-extractor/dist/main.js');

interface SpawnedExtractor {
  readonly url: string;
  readonly child: ChildProcess;
  stop(): Promise<void>;
}

const FAKE_TESSERACT = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const directory = path.dirname(fileURLToPath(import.meta.url));
let mode = 'good';
try {
  mode = readFileSync(path.join(directory, 'mode.txt'), 'utf8').trim() || 'good';
} catch {}
appendFileSync(path.join(directory, 'calls.log'), 'called\\n');
const header = ['level','page_num','block_num','par_num','line_num','word_num','left','top','width','height','conf','text'];
const row = (level, block, paragraph, line, word, left, top, width, height, confidence, text) =>
  [level, '1', block, paragraph, line, word, left, top, width, height, confidence, text];
const words = (confidence) => [
  row('1','0','0','0','0','0','0','0','0','-1',''),
  row('2','1','0','0','0','0','0','0','0','-1',''),
  row('3','1','1','0','0','0','0','0','0','-1',''),
  row('4','1','1','1','0','0','0','0','0','-1',''),
  row('5','1','1','1','1','90','100','120','30',confidence,'SUPPLIER'),
  row('5','1','1','1','2','220','100','160','30',confidence,'INVOICE'),
  row('5','1','1','1','3','400','100','140','30',confidence,'INV-2026-0042'),
  row('4','1','1','2','0','0','0','0','0','-1',''),
  row('5','1','1','2','1','90','170','150','30',confidence,'Purchase'),
  row('5','1','1','2','2','250','170','80','30',confidence,'order:'),
  row('5','1','1','2','3','340','170','180','30',confidence,'PO-2026-1001'),
];
const dense = () => {
  const rows = [];
  for (let index = 0; index < 5001; index += 1) {
    rows.push(row('5','1','1',String(index + 1),'1','10','10','20','10','95','w' + index));
  }
  return rows;
};
const print = (rows) => process.stdout.write(header.join('\\t') + '\\n' + rows.map((r) => r.join('\\t')).join('\\n') + '\\n');
if (mode === 'hang') {
  setTimeout(() => print(words('95')), 5000);
} else if (mode === 'slow') {
  setTimeout(() => print(words('95')), 1500);
} else if (mode === 'brief') {
  setTimeout(() => print(words('95')), 300);
} else if (mode === 'dense') {
  print(dense());
} else if (mode === 'longword') {
  print([row('5','1','1','1','1','10','10','20','10','95','x'.repeat(201))]);
} else if (mode === 'empty') {
  process.stdout.write(header.join('\\t') + '\\n');
} else if (mode === 'low') {
  print(words('40'));
} else {
  print(words('95'));
}
`;

let fakeDirectory = '';
let fakeBin = '';
let fakeCalls = '';
let mainExtractor: SpawnedExtractor | null = null;

function setFakeMode(mode: string): void {
  writeFileSync(path.join(fakeDirectory, 'mode.txt'), `${mode}\n`);
  rmSync(fakeCalls, { force: true });
}

async function startExtractor(
  env: Record<string, string> = {},
): Promise<SpawnedExtractor> {
  if (!existsSync(extractorEntry)) {
    throw new Error('Compiled extractor is missing; run pnpm build first');
  }
  const child = spawn(process.execPath, [extractorEntry], {
    cwd: root,
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: tmpdir(),
      NODE_ENV: 'test',
      PORT: '0',
      NEXUS_TESSERACT_BIN: fakeBin,
      NEXUS_OCR_LANG: 'eng',
      NEXUS_OCR_TIMEOUT_MS: '60000',
      NEXUS_EXTRACTOR_TIMEOUT_MS: '120000',
      NEXUS_EXTRACTOR_CONCURRENCY: '1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const url = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Extractor did not start: ${stderr.slice(0, 500)}`));
      }
    }, 20_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const match = /NEXUS_EXTRACTOR_READY port=(\d+)/.exec(stdout);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Extractor exited with ${code}: ${stderr.slice(0, 500)}`));
      }
    });
  });
  return {
    url,
    child,
    async stop() {
      if (child.exitCode !== null) {
        return;
      }
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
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

async function postExtract(
  url: string,
  mediaType: DocumentMediaType,
  bytes: Buffer,
  jobToken = randomUUID(),
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${url}/v1/extract`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      [EXTRACTOR_JOB_TOKEN_HEADER]: jobToken,
      [EXTRACTOR_MEDIA_TYPE_HEADER]: mediaType,
    },
    body: new Uint8Array(bytes),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === '' ? null : (JSON.parse(text) as unknown),
  };
}

function fixture(...parts: string[]): Buffer {
  return readFileSync(path.join(root, 'fixtures/documents', ...parts));
}

type RasterizerModule = {
  rasterizePdfPages: (input: {
    bytes: Buffer;
    pageNumbers: readonly number[];
  }) => AsyncIterable<{
    page: number;
    png: Buffer;
    width: number;
    height: number;
  }>;
};

async function loadRasterizer(): Promise<RasterizerModule> {
  return (await import(
    pathToFileURL(
      path.join(root, 'apps/document-extractor/dist/rasterize.js'),
    ).href
  )) as RasterizerModule;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function hugePng(): Buffer {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const patched = Buffer.from(png);
  patched.writeUInt32BE(100_000, 16);
  patched.writeUInt32BE(100_000, 20);
  patched.writeUInt32BE(crc32(patched.subarray(12, 29)), 29);
  return patched;
}

function gatewayStub(
  handler: (request: GatewayRequest) => Promise<GatewayResult>,
): ModelGateway {
  return {
    invoke: handler,
    stream: async function* () {
      yield { kind: 'status', status: 'invoking' };
    },
  } as unknown as ModelGateway;
}

const cropProvider: VisionCropProvider = {
  async cropsFor() {
    return [
      { page: 2, mediaType: 'image/png', base64: 'aGVsbG8=', width: 100, height: 50 },
    ];
  },
};

function visionInput(
  overrides: Partial<VisionFallbackInput> = {},
): VisionFallbackInput {
  return {
    enabled: true,
    priceKnown: true,
    sandboxId: '00000000-0000-4000-8000-000000000001',
    documentVersionId: '11111111-1111-4111-8111-111111111111',
    pageNumbers: [2],
    fields: ['invoice_number'],
    budgetAccountId: '22222222-2222-4222-8222-222222222222',
    workflowRunId: null,
    requestId: 'f26-request',
    correlationId: 'f26-correlation',
    ...overrides,
  };
}

beforeAll(() => {
  fakeDirectory = mkdtempSync(path.join(tmpdir(), 'nexus-f26-ocr-'));
  fakeBin = path.join(fakeDirectory, 'tesseract.mjs');
  fakeCalls = path.join(fakeDirectory, 'calls.log');
  writeFileSync(fakeBin, FAKE_TESSERACT);
  chmodSync(fakeBin, 0o755);
  setFakeMode('good');
});

afterAll(async () => {
  await mainExtractor?.stop();
  rmSync(fakeDirectory, { recursive: true, force: true });
});

describe('F26 OCR, rasterization and bounded vision fallback', () => {
  beforeAll(async () => {
    mainExtractor = await startExtractor();
  }, 30_000);

  it('does not invoke OCR for a digital PDF with sufficient text', async () => {
    setFakeMode('good');
    const result = await postExtract(
      mainExtractor!.url,
      'application/pdf',
      fixture('digital', 'supplier-notice.pdf'),
    );
    expect(result.status).toBe(200);
    const parsed = DocumentExtractionResultSchema.parse(result.body);
    expect(parsed.status).toBe('ready');
    expect(parsed.pages.every((page) => page.words === undefined)).toBe(true);
    expect(existsSync(fakeCalls)).toBe(false);
  });

  it('OCRs a scanned PDF and returns engine word boxes that match the page text', async () => {
    setFakeMode('good');
    const result = await postExtract(
      mainExtractor!.url,
      'application/pdf',
      fixture('scans', 'scan-invoice.pdf'),
    );
    expect(result.status).toBe(200);
    const parsed = DocumentExtractionResultSchema.parse(result.body);
    expect(parsed.status).toBe('ready');
    const page = parsed.pages[0]!;
    expect(page.words?.length).toBe(6);
    expect(page.text).toContain('SUPPLIER INVOICE INV-2026-0042');
    for (const word of page.words ?? []) {
      expect(Array.from(page.text).slice(word.start, word.end).join('')).toBe(
        word.text,
      );
      expect(word.bbox.width).toBeGreaterThan(0);
      expect(word.bbox.height).toBeGreaterThan(0);
    }
    expect(existsSync(fakeCalls)).toBe(true);
  });

  it('normalizes a rotated image to the portrait orientation before OCR', async () => {
    const module = (await import(
      pathToFileURL(
        path.join(root, 'apps/document-extractor/dist/normalize.js'),
      ).href
    )) as {
      normalizeImage: (
        bytes: Buffer,
      ) => Promise<{ png: Buffer; width: number; height: number }>;
    };
    const normalized = await module.normalizeImage(
      fixture('images', 'rotated-invoice.jpg'),
    );
    expect(normalized.height).toBeGreaterThan(normalized.width);
    expect(normalized.png.length).toBeGreaterThan(0);
  });

  it('marks a low-confidence OCR page as needs_review instead of ready', async () => {
    setFakeMode('low');
    const result = await postExtract(
      mainExtractor!.url,
      'application/pdf',
      fixture('scans', 'scan-invoice.pdf'),
    );
    expect(result.status).toBe(200);
    const parsed = DocumentExtractionResultSchema.parse(result.body);
    expect(parsed.status).toBe('needs_review');
    expect(parsed.reasonCode).toBe('LOW_OCR_CONFIDENCE');
  });

  it('rejects an image bomb at the decoded pixel cap', async () => {
    const result = await postExtract(
      mainExtractor!.url,
      'image/png',
      hugePng(),
    );
    expect(result.status).toBe(200);
    const parsed = DocumentExtractionResultSchema.parse(result.body);
    expect(parsed.status).toBe('rejected');
    expect(parsed.reasonCode).toBe('PIXEL_LIMIT');
  });

  it('rejects a PDF above the page cap before any OCR', async () => {
    const document = await PDFDocument.create();
    for (let index = 0; index < 21; index += 1) {
      document.addPage();
    }
    const bytes = Buffer.from(await document.save());
    const result = await postExtract(mainExtractor!.url, 'application/pdf', bytes);
    expect(result.status).toBe(200);
    const parsed = DocumentExtractionResultSchema.parse(result.body);
    expect(parsed.status).toBe('rejected');
    expect(parsed.reasonCode).toBe('PAGE_LIMIT');
  });

  it('reports an OCR timeout as an actionable review state, never a success', async () => {
    const extractor = await startExtractor({ NEXUS_OCR_TIMEOUT_MS: '300' });
    try {
      setFakeMode('hang');
      const result = await postExtract(
        extractor.url,
        'application/pdf',
        fixture('scans', 'scan-invoice.pdf'),
      );
      expect(result.status).toBe(200);
      const parsed = DocumentExtractionResultSchema.parse(result.body);
      expect(parsed.status).toBe('needs_review');
      expect(parsed.reasonCode).toBe('OCR_TIMEOUT');
    } finally {
      await extractor.stop();
    }
  }, 30_000);

  it('rejects a page above the OCR word cap instead of returning a 500', async () => {
    setFakeMode('dense');
    const result = await postExtract(
      mainExtractor!.url,
      'application/pdf',
      fixture('scans', 'scan-invoice.pdf'),
    );
    expect(result.status).toBe(200);
    const parsed = DocumentExtractionResultSchema.parse(result.body);
    expect(parsed.status).toBe('rejected');
    expect(parsed.reasonCode).toBe('TEXT_LIMIT');
  });

  it('rejects a single OCR word above the contract length bound', async () => {
    setFakeMode('longword');
    const result = await postExtract(
      mainExtractor!.url,
      'application/pdf',
      fixture('scans', 'scan-invoice.pdf'),
    );
    expect(result.status).toBe(200);
    const parsed = DocumentExtractionResultSchema.parse(result.body);
    expect(parsed.status).toBe('rejected');
    expect(parsed.reasonCode).toBe('TEXT_LIMIT');
  });

  it('stops a multi-page OCR run at the cumulative budget and returns OCR_TIMEOUT', async () => {
    const extractor = await startExtractor({
      NEXUS_OCR_TIMEOUT_MS: '5000',
      NEXUS_OCR_TOTAL_BUDGET_MS: '400',
    });
    try {
      setFakeMode('brief');
      const document = await PDFDocument.create();
      const image = await document.embedPng(
        fixture('scans', 'scan-invoice.png'),
      );
      for (let index = 0; index < 2; index += 1) {
        const page = document.addPage([595, 842]);
        page.drawImage(image, { x: 40, y: 40, width: 515, height: 760 });
      }
      const bytes = Buffer.from(await document.save());
      const result = await postExtract(extractor.url, 'application/pdf', bytes);
      expect(result.status).toBe(200);
      const parsed = DocumentExtractionResultSchema.parse(result.body);
      expect(parsed.status).toBe('needs_review');
      expect(parsed.reasonCode).toBe('OCR_TIMEOUT');
    } finally {
      await extractor.stop();
    }
  }, 30_000);

  it('bounds image OCR by the cumulative budget and returns OCR_TIMEOUT', async () => {
    const extractor = await startExtractor({
      NEXUS_OCR_TIMEOUT_MS: '100000',
      NEXUS_OCR_TOTAL_BUDGET_MS: '300',
    });
    try {
      setFakeMode('hang');
      const result = await postExtract(
        extractor.url,
        'image/png',
        fixture('intake', 'tiny.png'),
      );
      expect(result.status).toBe(200);
      const parsed = DocumentExtractionResultSchema.parse(result.body);
      expect(parsed.status).toBe('needs_review');
      expect(parsed.reasonCode).toBe('OCR_TIMEOUT');
    } finally {
      await extractor.stop();
    }
  }, 30_000);

  it('derives the OCR budget from a lowered request timeout', async () => {
    const extractor = await startExtractor({
      NEXUS_EXTRACTOR_TIMEOUT_MS: '5000',
      NEXUS_OCR_TIMEOUT_MS: '100000',
      NEXUS_OCR_TOTAL_BUDGET_MS: '100000',
    });
    try {
      setFakeMode('hang');
      const result = await postExtract(
        extractor.url,
        'image/png',
        fixture('intake', 'tiny.png'),
      );
      expect(result.status).toBe(200);
      const parsed = DocumentExtractionResultSchema.parse(result.body);
      expect(parsed.status).toBe('needs_review');
      expect(parsed.reasonCode).toBe('OCR_TIMEOUT');
    } finally {
      await extractor.stop();
    }
  }, 30_000);

  it('enforces one concurrent extraction per extractor', async () => {
    const extractor = await startExtractor({ NEXUS_EXTRACTOR_CONCURRENCY: '1' });
    try {
      setFakeMode('slow');
      const first = postExtract(
        extractor.url,
        'application/pdf',
        fixture('scans', 'scan-invoice.pdf'),
      );
      const deadline = Date.now() + 5_000;
      while (!existsSync(fakeCalls) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const second = await postExtract(
        extractor.url,
        'application/pdf',
        fixture('scans', 'scan-invoice.pdf'),
      );
      expect(second.status).toBe(429);
      expect((await first).status).toBe(200);
    } finally {
      await extractor.stop();
    }
  }, 30_000);

  it('classifies a killed parser as a retryable extractor outage', async () => {
    const extractor = await startExtractor();
    const url = extractor.url;
    setFakeMode('slow');
    const pending = postExtract(
      url,
      'application/pdf',
      fixture('scans', 'scan-invoice.pdf'),
    ).catch(() => null);
    extractor.child.kill('SIGKILL');
    await pending;
    const client = new HttpDocumentExtractor(url, 1_000);
    await expect(
      client.extract({
        jobToken: randomUUID(),
        mediaType: 'application/pdf',
        bytes: fixture('scans', 'scan-invoice.pdf'),
      }),
    ).rejects.toBeInstanceOf(ExtractorUnavailableError);
    await extractor.stop();
  }, 30_000);

  it('renders the same scan reproducibly within the pixel cap', async () => {
    const module = await loadRasterizer();
    const bytes = fixture('scans', 'scan-invoice.pdf');
    const collect = async () => {
      const pages: Array<{ page: number; png: Buffer; width: number; height: number }> = [];
      for await (const page of module.rasterizePdfPages({
        bytes,
        pageNumbers: [1],
      })) {
        pages.push(page);
      }
      return pages;
    };
    const first = await collect();
    const second = await collect();
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]!.width * first[0]!.height).toBeLessThanOrEqual(40_000_000);
    expect(createHash('sha256').update(first[0]!.png).digest('hex')).toBe(
      createHash('sha256').update(second[0]!.png).digest('hex'),
    );
  });

  it('reduces the raster scale for a page above the 300-DPI pixel cap', async () => {
    const document = await PDFDocument.create();
    const image = await document.embedPng(
      fixture('scans', 'scan-invoice.png'),
    );
    const page = document.addPage([2384, 1684]);
    page.drawImage(image, { x: 20, y: 20, width: 2344, height: 1644 });
    const bytes = Buffer.from(await document.save());
    const module = await loadRasterizer();
    const pages: Array<{ width: number; height: number }> = [];
    for await (const rendered of module.rasterizePdfPages({
      bytes,
      pageNumbers: [1],
    })) {
      pages.push(rendered);
    }
    expect(pages).toHaveLength(1);
    expect(pages[0]!.width * pages[0]!.height).toBeLessThanOrEqual(40_000_000);
    expect(pages[0]!.width).toBeGreaterThan(1000);
    expect(pages[0]!.height).toBeGreaterThan(1000);
  });

  it('keeps the extractor container free of egress and application secrets', () => {
    const compose = readFileSync(path.join(root, 'infra/compose.yaml'), 'utf8');
    const dockerfile = readFileSync(
      path.join(root, 'infra/Dockerfile.extractor'),
      'utf8',
    );
    const lines = compose.split('\n');
    const extractorStart = lines.findIndex((line) => line === '  extractor:');
    const extractorEnd = lines.findIndex(
      (line, index) =>
        index > extractorStart && /^ {2}[a-z0-9-]+:$/.test(line),
    );
    const block = lines
      .slice(
        extractorStart,
        extractorEnd === -1 ? undefined : extractorEnd,
      )
      .join('\n');
    expect(block).toContain('- parser');
    expect(block).not.toMatch(/^\s+ports:/m);
    expect(block).toContain('read_only: true');
    expect(block).toContain('cap_drop:');
    expect(block).toContain('no-new-privileges:true');
    expect(block).toContain('tmpfs:');
    expect(compose).toMatch(/networks:\s*\n\s+parser:\s*\n\s+internal: true/);
    for (const secret of [
      'OPENROUTER',
      'POSTGRES',
      'DATABASE_URL',
      'RABBITMQ',
      'VALKEY',
    ]) {
      expect(dockerfile).not.toContain(secret);
      expect(block).not.toContain(secret);
    }
  });

  it('skips vision when disabled and reviews unknown pricing without a call', async () => {
    let calls = 0;
    const gateway = gatewayStub(async () => {
      calls += 1;
      throw new Error('gateway must not be called');
    });
    const service = new VisionFallbackService(gateway, cropProvider);
    const disabled = await service.run(
      visionInput({ enabled: false }),
    );
    expect(disabled).toEqual({ kind: 'skipped', reason: 'disabled' });
    const unknown = await service.run(
      visionInput({ priceKnown: false }),
    );
    expect(unknown).toMatchObject({
      kind: 'review',
      reasonCode: 'VISION_PRICING_UNKNOWN',
    });
    expect(calls).toBe(0);
  });

  it('sends only selected page crops to the vision gateway', async () => {
    const captured: { request: GatewayRequest | null } = { request: null };
    const gateway = gatewayStub(async (request) => {
      captured.request = request;
      return {
        ok: true,
        output: {
          values: [
            {
              field: 'invoice_number',
              value: 'INV-2026-0042',
              confidence: 92,
              reviewReason: null,
            },
          ],
        },
        provider: 'replay',
        model: 'replay-v1',
        attemptIds: ['attempt-1'],
        usage: null,
        cost: { amountMicrousd: '0', basis: 'replay' },
        promptVersion: 'prompt',
        configRevision: 'config',
        diagnostics: [],
      } as unknown as GatewayResult;
    });
    const outcome = await new VisionFallbackService(gateway, cropProvider).run(
      visionInput(),
    );
    expect(outcome.kind).toBe('extracted');
    const content = captured.request?.messages[0]?.content ?? [];
    const images = content.filter((part) => part.kind === 'image_data');
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({
      kind: 'image_data',
      mediaType: 'image/png',
      base64: 'aGVsbG8=',
    });
    expect(captured.request?.outputSchemaId).toBe('document.vision_field.v1');
  });

  it('reviews an oversized crop or a failed vision call without a success', async () => {
    const oversized: VisionCropProvider = {
      async cropsFor() {
        return [
          { page: 1, mediaType: 'image/png', base64: 'aGVsbG8=', width: 5000, height: 5000 },
        ];
      },
    };
    const gateway = gatewayStub(async () => {
      throw new Error('gateway must not be called');
    });
    const tooLarge = await new VisionFallbackService(gateway, oversized).run(
      visionInput(),
    );
    expect(tooLarge).toMatchObject({
      kind: 'review',
      reasonCode: 'VISION_UNAVAILABLE',
    });

    const failing = gatewayStub(async () => ({
      ok: false,
      code: 'UNAVAILABLE',
      message: 'provider down',
      provider: 'replay',
      model: 'replay-v1',
      attemptIds: [],
      retryable: true,
      cost: null,
      promptVersion: null,
      configRevision: null,
      diagnostics: [],
    }) as unknown as GatewayResult);
    const failed = await new VisionFallbackService(failing, cropProvider).run(
      visionInput(),
    );
    expect(failed).toMatchObject({
      kind: 'review',
      reasonCode: 'VISION_UNAVAILABLE',
    });
  });

  it('returns a review outcome instead of throwing for an invalid vision request', async () => {
    const gateway = gatewayStub(async () => {
      throw new Error('gateway must not be called');
    });
    const outcome = await new VisionFallbackService(gateway, cropProvider).run(
      visionInput({ budgetAccountId: 'not-a-uuid' }),
    );
    expect(outcome).toMatchObject({
      kind: 'review',
      reasonCode: 'VISION_UNAVAILABLE',
    });
  });

  it('replays the recorded vision outcome for the selected crop', async () => {
    const captured: { request: GatewayRequest | null } = { request: null };
    const gateway = gatewayStub(async (request) => {
      captured.request = request;
      return {
        ok: true,
        output: {
          values: [
            {
              field: 'invoice_number',
              value: 'INV-2026-0042',
              confidence: 92,
              reviewReason: null,
            },
          ],
        },
        provider: 'replay',
        model: 'replay-v1',
        attemptIds: ['attempt-1'],
        usage: null,
        cost: { amountMicrousd: '0', basis: 'replay' },
        promptVersion: 'prompt',
        configRevision: 'config',
        diagnostics: [],
      } as unknown as GatewayResult;
    });
    await new VisionFallbackService(gateway, cropProvider).run(visionInput());
    const manifest = loadReplayManifest(
      path.join(root, 'fixtures/replay/v1/manifest.json'),
    );
    const record = manifest.records.find(
      (entry) => entry.recordId === 'vision-invoice-number-success',
    );
    expect(record).toBeDefined();
    if (!record || !captured.request) {
      throw new Error('The vision replay record or captured request is missing');
    }
    const lookup = manifest.adapter.lookup(captured.request, {
      promptVersion: record.promptVersion,
      configRevision: record.configRevision,
      schemaVersion: record.schemaVersion,
      route: record.route,
    });
    expect(lookup?.record.recordId).toBe('vision-invoice-number-success');
    expect(lookup?.record.outcome).toMatchObject({
      kind: 'success',
      output: {
        values: [{ field: 'invoice_number', value: 'INV-2026-0042' }],
      },
    });
  });
});
