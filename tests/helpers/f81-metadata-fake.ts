import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  fetchEndpointCatalog,
  loadPricingSnapshot,
  validateLiveModelConfig,
  type OpenRouterEndpointCatalog,
} from '@nexus/ai/openrouter';
import { loadGatewayLimits, parseModelConfig } from '@nexus/ai/router';
import type { ModelPreflightAiPorts } from '@nexus/application/admin/model-preflight';

/**
 * Bind the production adapter functions to the application preflight ports.
 * Tests use the same parsing, metadata fetch and route validation as the worker.
 */
export function metadataAiPorts(): ModelPreflightAiPorts {
  return {
    parseConfig: (content) => parseModelConfig(content),
    loadPricingSnapshot: (pricingPath) => loadPricingSnapshot(pricingPath),
    loadGatewayLimits: (limitsPath) => loadGatewayLimits(limitsPath),
    fetchEndpointCatalog: ({ model, baseUrl }) =>
      fetchEndpointCatalog({
        model,
        ...(baseUrl === undefined ? {} : { baseUrl }),
      }),
    validate: ({ config, snapshot, catalogs, limits, privacyZdrOnly }) => {
      const validation = validateLiveModelConfig({
        config: config as ReturnType<typeof parseModelConfig>,
        snapshot: snapshot as ReturnType<typeof loadPricingSnapshot>,
        catalogs: catalogs as Record<string, OpenRouterEndpointCatalog>,
        limits: limits as ReturnType<typeof loadGatewayLimits>,
        privacyZdrOnly,
      });
      return {
        ok: validation.ok,
        checks: validation.checks,
        expiresAt: validation.expiresAt,
      };
    },
  };
}

/**
 * Reusable controlled OpenRouter-compatible HTTP boundary for F81-F89.
 *
 * It serves metadata (`GET /models/{model}/endpoints`), chat completions
 * (structured JSON, native tool calls and SSE streaming) and embeddings.
 * Deployment selects it through OPENROUTER_BASE_URL, so the production adapter
 * code path is exercised unchanged and only the external provider is fake.
 */
export interface MetadataFakeEndpoint {
  readonly providerName: string;
  readonly contextLength: number;
  readonly promptUsdPerMillion: string;
  readonly completionUsdPerMillion: string;
  /** USD per image input, when the fake serves a vision endpoint. */
  readonly imageUsdPerImage?: string;
  readonly supportedParameters: readonly string[];
  readonly inputModalities: readonly string[];
  readonly outputModalities?: readonly string[];
}

export interface MetadataFakeModel {
  readonly endpoints: readonly MetadataFakeEndpoint[];
}

export interface MetadataFakeOptions {
  readonly models?: Readonly<Record<string, MetadataFakeModel>>;
  readonly pricingSnapshotPath?: string;
}

export interface ChatFakeRequest {
  readonly id: number;
  readonly model: string;
  readonly stream: boolean;
  readonly schemaName: string | null;
  readonly toolNames: readonly string[];
  readonly toolResultRounds: number;
  readonly imageParts: number;
  readonly inputText: string;
  readonly inputSha256: string;
  readonly sentinels: readonly string[];
  readonly usage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly costMicrousd: number;
  } | null;
  readonly at: string;
}

export interface EmbeddingFakeRequest {
  readonly id: number;
  readonly model: string;
  readonly dimensions: number;
  readonly texts: readonly string[];
  readonly at: string;
}

export interface FakeReportedIdentity {
  readonly provider: string | null;
  readonly model: string | null;
}

export interface MetadataFake {
  readonly baseUrl: string;
  readonly requests: ReadonlyArray<{
    readonly method: string;
    readonly path: string;
    readonly at: string;
  }>;
  readonly chatRequests: readonly ChatFakeRequest[];
  readonly embeddingRequests: readonly EmbeddingFakeRequest[];
  setFailure(status: number | null): void;
  setModelStatus(model: string, status: number | null): void;
  setModel(model: string, value: MetadataFakeModel): void;
  setChatError(status: number | null): void;
  queueChatError(status: number): void;
  setEmbeddingError(status: number | null): void;
  queueEmbeddingError(status: number): void;
  setChatDelay(delayMs: number | null): void;
  setMalformedChat(malformed: boolean): void;
  setTruncateStream(truncate: boolean): void;
  setReportedIdentity(identity: FakeReportedIdentity): void;
  setChatOutput(schemaName: string, output: unknown): void;
  armToolCall(call: { readonly name: string; readonly arguments: unknown }): void;
  reset(): void;
  close(): Promise<void>;
}

function snapshotCatalog(pricingPath: string): Record<string, MetadataFakeModel> {
  const snapshot = JSON.parse(readFileSync(pricingPath, 'utf8')) as {
    models: Record<
      string,
      {
        inputUsdPerMillion: string;
        outputUsdPerMillion: string;
        imageUsdPerImage?: string;
        contextTokens: number;
        capabilities: string[];
      }
    >;
  };
  const models: Record<string, MetadataFakeModel> = {};
  for (const [model, entry] of Object.entries(snapshot.models)) {
    const embedding = entry.capabilities.includes('embedding');
    models[model] = {
      endpoints: [
        {
          providerName: 'Azure',
          contextLength: entry.contextTokens,
          promptUsdPerMillion: entry.inputUsdPerMillion,
          completionUsdPerMillion: entry.outputUsdPerMillion,
          ...(entry.imageUsdPerImage === undefined
            ? {}
            : { imageUsdPerImage: entry.imageUsdPerImage }),
          supportedParameters: embedding
            ? ['dimensions', 'encoding_format']
            : ['response_format', 'stream', 'tools', 'vision'],
          inputModalities: embedding ? ['text'] : ['text', 'image'],
          ...(embedding ? { outputModalities: ['embeddings'] } : {}),
        },
      ],
    };
  }
  return models;
}

function usdPerToken(usdPerMillion: string): string {
  return (Number(usdPerMillion) / 1_000_000).toFixed(12);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    request.on('end', () => {
      try {
        resolve(raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function schemaName(body: Record<string, unknown>): string | null {
  const format = body['response_format'] as
    | { json_schema?: { name?: unknown } }
    | undefined;
  return typeof format?.json_schema?.name === 'string' ? format.json_schema.name : null;
}

function messageTexts(body: Record<string, unknown>): string[] {
  const messages = body['messages'];
  if (!Array.isArray(messages)) {
    return [];
  }
  const texts: string[] = [];
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) {
      continue;
    }
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') {
      texts.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (
          typeof part === 'object' &&
          part !== null &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          texts.push((part as { text: string }).text);
        }
      }
    }
  }
  return texts;
}

function allUuids(text: string): string[] {
  const matches = text.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
  );
  return [...new Set((matches ?? []).map((value) => value.toLowerCase()))].slice(0, 10);
}

/**
 * Per-test sentinels are uppercase tokens with a dash (for example
 * `SENTINEL-8f3a`). They are recorded in the provider log so a test can prove
 * that the provider observed its unique input.
 */
function sentinels(text: string): string[] {
  const matches = text.match(/(?:SENTINEL|GATE)-[A-Z0-9]{4,}\b/g);
  return [...new Set(matches ?? [])].slice(0, 10);
}

function pageTexts(text: string): Array<{ page: number; text: string }> {
  const pages: Array<{ page: number; text: string }> = [];
  const pattern = /--- page (\d+) ---\n([\s\S]*?)(?=\n--- page \d+ ---|$)/g;
  let match = pattern.exec(text);
  while (match !== null) {
    pages.push({ page: Number(match[1]), text: match[2] ?? '' });
    match = pattern.exec(text);
  }
  return pages;
}

interface DerivedExtractionField {
  readonly field: string;
  readonly value: string | null;
  readonly source: { readonly page: number; readonly start: number; readonly end: number } | null;
  readonly status: 'extracted' | 'missing' | 'ambiguous';
}

function extractedField(
  field: string,
  value: string,
  page: { page: number; text: string } | undefined,
): DerivedExtractionField {
  if (page !== undefined) {
    const index = page.text.indexOf(value);
    if (index >= 0) {
      const start = Array.from(page.text.slice(0, index)).length;
      return {
        field,
        value,
        source: { page: page.page, start, end: start + [...value].length },
        status: 'extracted',
      };
    }
  }
  return { field, value: null, source: null, status: 'missing' };
}

function firstMatch(text: string, pattern: RegExp): string | null {
  const match = pattern.exec(text);
  return match?.[1]?.trim() ?? null;
}

function extractionOutput(body: Record<string, unknown>): unknown {
  const text = messageTexts(body).join('\n');
  const kind = firstMatch(text, /Document kind:\s*([a-z_]+)/) ?? 'other';
  const pages = pageTexts(text);
  const page = pages[0];
  const fields: DerivedExtractionField[] = [];
  const add = (field: string, pattern: RegExp): void => {
    if (page === undefined) {
      fields.push({ field, value: null, source: null, status: 'missing' });
      return;
    }
    const value = firstMatch(page.text, pattern);
    if (value === null) {
      fields.push({ field, value: null, source: null, status: 'missing' });
      return;
    }
    fields.push(extractedField(field, value, page));
  };

  if (kind === 'supply_exception') {
    add('supplier_name', /Supplier:\s*(.+)/);
    add('purchase_order_number', /Purchase order:\s*(\S+)/);
    add('delivery_date', /(?:Revised promised arrival|Revised delivery):\s*(\d{4}-\d{2}-\d{2})/);
    add('total_quantity', /Revised quantity:\s*(\d+)/);
  } else if (kind === 'invoice') {
    add('supplier_name', /Supplier:\s*(.+)/);
    add('purchase_order_number', /Purchase order:\s*(\S+)/);
    add('invoice_number', /Invoice number:\s*(\S+)/);
    add('document_date', /Invoice date:\s*(\d{4}-\d{2}-\d{2})/);
    add('due_date', /Due date:\s*(\d{4}-\d{2}-\d{2})/);
    add('currency', /Currency:\s*([A-Z]{3})/);
    add('net_amount_minor', /Net amount:\s*(\d+)/);
    add('tax_amount_minor', /Tax amount:\s*(\d+)/);
    add('gross_amount_minor', /(?:Total amount|Gross amount):\s*(\d+)/);
    add('total_quantity', /Quantity:\s*(\d+)/);
    add('unit_price_minor', /Unit price:\s*(\d+)/);
  } else if (kind === 'delivery_note') {
    add('supplier_name', /Supplier:\s*(.+)/);
    add('purchase_order_number', /Purchase order:\s*(\S+)/);
    add('delivery_note_number', /Delivery note(?:\s+number)?:\s*(\S+)/);
    add('delivery_date', /(?:Delivery date|Delivered):\s*(\d{4}-\d{2}-\d{2})/);
    add('total_quantity', /Quantity:\s*(\d+)/);
  } else {
    add('description', /^(.+)$/m);
  }

  return { kind, fields };
}

function analysisOutput(body: Record<string, unknown>): unknown {
  const text = messageTexts(body).join('\n');
  const complete = firstMatch(text, /Complete plan alias:\s*([a-z][a-z0-9_-]*)/);
  const options: Array<{ optionId: string; summary: string; costMinor: string | null; evidenceIds: string[] }> = [];
  const optionPattern = /\b([a-z][a-z0-9_-]*)\|([0-9]+)\|([0-9T:.Z-]+)\|([A-Z+_-]+)/g;
  let match = optionPattern.exec(text);
  while (match !== null && options.length < 6) {
    const alias = match[1];
    if (alias !== undefined) {
      options.push({
        optionId: alias,
        summary: `Procurement plan ${alias}.`,
        costMinor: match[2] ?? null,
        evidenceIds: [],
      });
    }
    match = optionPattern.exec(text);
  }
  if (complete !== null && !options.some((option) => option.optionId === complete)) {
    options.unshift({
      optionId: complete,
      summary: `Procurement plan ${complete}.`,
      costMinor: null,
      evidenceIds: [],
    });
  }
  const evidenceIds = allUuids(text).slice(0, 3);
  return {
    findings: [
      {
        kind: 'interpretation',
        text: 'The complete alternative procurement plan covers the shortage.',
        evidenceIds: [],
      },
    ],
    options: options.slice(0, 6),
    recommendedOptionId: complete,
    draftCommunications: [
      {
        recipientKind: 'customer',
        subject: 'Delivery schedule update',
        body: 'We have secured alternative stock and are updating your delivery schedule.',
        evidenceIds,
      },
    ],
    missingFields: [],
    uncertainties: [],
    evidenceIds: [],
  };
}

function assistantOutput(body: Record<string, unknown>): unknown {
  const text = messageTexts(body).join('\n');
  const scopeMatch = /Allowed evidence ids; cite only these ids:\s*(.+)/.exec(text);
  const scopeIds = (scopeMatch?.[1] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => /^[0-9a-f-]{36}$/i.test(value));
  const evidenceId = scopeIds[0] ?? null;
  const sentinel = sentinels(text)[0];
  const answer =
    sentinel === undefined
      ? 'The available evidence supports this answer.'
      : `The available evidence supports this answer (${sentinel}).`;
  return {
    answer,
    abstained: evidenceId === null,
    citations:
      evidenceId === null ? [] : [{ evidenceId, label: 'Bounded case evidence' }],
    suggestedAction: null,
  };
}

function visionOutput(body: Record<string, unknown>): unknown {
  const text = messageTexts(body).join('\n');
  const list = /Read only these fields from the selected page crops:\s*(.+?)\./.exec(text);
  const names = (list?.[1] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
  const values = names.map((field) => {
    const money = field.endsWith('_minor');
    const date = field.endsWith('_date');
    const quantity = field === 'total_quantity';
    const currency = field === 'currency';
    return {
      field,
      value: money
        ? '110400'
        : date
          ? '2026-10-29'
          : quantity
            ? '10'
            : currency
              ? 'EUR'
              : field === 'purchase_order_number'
                ? 'PO-2026-1001'
                : field === 'supplier_name'
                  ? 'Baltic Components OU'
                  : `SCAN-${field.toUpperCase()}`,
      confidence: 74,
      reviewReason: null,
    };
  });
  return {
    values:
      values.length === 0
        ? [{ field: 'description', value: 'Scanned document', confidence: 60, reviewReason: null }]
        : values,
  };
}

function classificationOutput(body: Record<string, unknown>): unknown {
  const text = messageTexts(body).join('\n');
  const kind = /delivery note/i.test(text)
    ? 'delivery_note'
    : /invoice/i.test(text)
      ? 'invoice'
      : /customer request/i.test(text)
        ? 'customer_request'
        : /knowledge/i.test(text)
          ? 'knowledge_document'
          : /supplier|delay|shortage/i.test(text)
            ? 'supply_exception'
            : 'other';
  return { kind, evidenceIds: [], missingFields: [] };
}

function customerResponseOutput(): unknown {
  return {
    subject: 'Update on your request',
    intro:
      'Thank you for contacting us. We reviewed the available information and can confirm the verified facts below.',
    closing: 'Please let us know if you have further questions.',
    uncertainties: [],
    missingFields: [],
  };
}

function briefingOutput(): unknown {
  return {
    sections: [
      {
        title: 'Operational state',
        text: 'The snapshot reports the current operational state without an estimate.',
        metricKeys: ['cases.open'],
        caseIds: [],
      },
    ],
  };
}

/**
 * Derive a schema-valid payload from the request itself. Business services run
 * the ordinary deterministic validation afterwards, so the fake can only
 * provide model-shaped content, never an approval or an execution.
 */
export function deriveFakeChatOutput(
  schema: string | null,
  body: Record<string, unknown>,
): unknown {
  switch (schema) {
    case 'document.classification.v1':
      return classificationOutput(body);
    case 'document.extraction.v1':
      return extractionOutput(body);
    case 'document.vision_field.v1':
      return visionOutput(body);
    case 'analysis.recommendation.v1':
      return analysisOutput(body);
    case 'verification.review.v1':
      return { verdict: 'supported', findings: [], missingFields: [] };
    case 'evaluation.judge.v1':
      return { helpfulness: 4, grounding: 4, evidenceIds: [], disagreements: [] };
    case 'evaluation.communication_draft.v1':
      return {
        recipientKind: 'supplier',
        subject: 'Delivery update',
        body: 'Please confirm the revised delivery date.',
        evidenceIds: [],
      };
    case 'customer.response_draft.v1':
      return customerResponseOutput();
    case 'assistant.reply.v1':
      return assistantOutput(body);
    case 'dashboard.briefing.v1':
      return briefingOutput();
    default:
      return {
        findings: [],
        missingFields: [],
        uncertainties: [],
      };
  }
}

/** Deterministic embedding vector; the same text always yields the same vector. */
export function fakeEmbedding(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  let seed = 7;
  for (const character of text) {
    seed = (seed * 31 + character.charCodeAt(0)) % 1_000_003;
  }
  for (let index = 0; index < dimensions; index += 1) {
    seed = (seed * 1103515245 + 12345) % 2_147_483_648;
    vector[index] = Number(((seed / 2_147_483_648) * 2 - 1).toFixed(6));
  }
  return vector;
}

export async function startMetadataFake(
  options: MetadataFakeOptions = {},
): Promise<MetadataFake> {
  const pricingPath =
    options.pricingSnapshotPath ?? path.resolve('config/pricing.snapshot.json');
  const models: Record<string, MetadataFakeModel> =
    options.models === undefined
      ? snapshotCatalog(pricingPath)
      : Object.fromEntries(
          Object.entries(options.models).map(([model, value]) => [model, value]),
        );
  const initialModels = JSON.parse(JSON.stringify(models)) as Record<string, MetadataFakeModel>;
  let failureStatus: number | null = null;
  let chatError: number | null = null;
  let embeddingError: number | null = null;
  let chatDelay: number | null = null;
  let malformedChat = false;
  let truncateStream = false;
  let reportedIdentity: FakeReportedIdentity = { provider: 'Azure', model: null };
  let armedToolCall: { readonly name: string; readonly arguments: unknown } | null = null;
  const chatErrorQueue: number[] = [];
  const embeddingErrorQueue: number[] = [];
  const chatOutputs = new Map<string, unknown>();
  const modelStatuses = new Map<string, number>();
  const requests: Array<{ method: string; path: string; at: string }> = [];
  const chatRequests: ChatFakeRequest[] = [];
  const embeddingRequests: EmbeddingFakeRequest[] = [];

  function countImageParts(body: Record<string, unknown>): number {
    const messages = Array.isArray(body['messages']) ? body['messages'] : [];
    let count = 0;
    for (const message of messages) {
      const content =
        typeof message === 'object' && message !== null
          ? (message as { content?: unknown }).content
          : undefined;
      if (!Array.isArray(content)) {
        continue;
      }
      for (const part of content) {
        if (
          typeof part === 'object' &&
          part !== null &&
          ((part as { type?: unknown }).type === 'image_url' ||
            (part as { kind?: unknown }).kind === 'image_data')
        ) {
          count += 1;
        }
      }
    }
    return count;
  }

  function chatBody(body: Record<string, unknown>): {
    record: ChatFakeRequest;
    output: unknown;
  } {
    const text = JSON.stringify(messageTexts(body));
    const toolMessages = Array.isArray(body['messages'])
      ? body['messages'].filter(
          (message) =>
            typeof message === 'object' &&
            message !== null &&
            (message as { role?: unknown }).role === 'tool',
        ).length
      : 0;
    const tools = Array.isArray(body['tools']) ? body['tools'] : [];
    const recordId = chatRequests.length + 1;
    const record: ChatFakeRequest = {
      id: recordId,
      model: typeof body['model'] === 'string' ? body['model'] : 'fake-model',
      stream: body['stream'] === true,
      schemaName: schemaName(body),
      toolNames: tools
        .map((tool) =>
          typeof tool === 'object' && tool !== null
            ? (tool as { function?: { name?: unknown } }).function?.name
            : null,
        )
        .filter((name): name is string => typeof name === 'string'),
      toolResultRounds: toolMessages,
      imageParts: countImageParts(body),
      inputText: text.slice(0, 8000),
      inputSha256: createHash('sha256').update(text).digest('hex'),
      sentinels: sentinels(text),
      usage: {
        promptTokens: 40 + toolMessages * 10,
        completionTokens: 12,
        costMicrousd: 2,
      },
      at: new Date().toISOString(),
    };
    chatRequests.push(record);
    return {
      record,
      output: buildChatOutput(body),
    };
  }

  function buildChatOutput(body: Record<string, unknown>): unknown {
    const schema = schemaName(body);
    const override = schema === null ? undefined : chatOutputs.get(schema);
    if (override !== undefined) {
      return override;
    }
    return deriveFakeChatOutput(schema, body);
  }

  function toolCallFor(body: Record<string, unknown>): unknown | null {
    if (armedToolCall === null) {
      return null;
    }
    const messages = Array.isArray(body['messages']) ? body['messages'] : [];
    if (messages.some((message) => (message as { role?: unknown }).role === 'tool')) {
      return null;
    }
    if (!Array.isArray(body['tools']) || body['tools'].length === 0) {
      return null;
    }
    const call = armedToolCall;
    armedToolCall = null;
    return {
      id: `fake-tool-${Date.now()}`,
      type: 'function',
      function: {
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      },
    };
  }

  function chatResponse(body: Record<string, unknown>, requestId: number): unknown {
    const { record, output } = chatBody(body);
    const toolCall = toolCallFor(body);
    return {
      id: `fake-chat-${requestId}`,
      provider: reportedIdentity.provider ?? undefined,
      model: reportedIdentity.model ?? record.model,
      choices: [
        toolCall === null
          ? { message: { content: JSON.stringify(output) }, finish_reason: 'stop' }
          : { message: { content: null, tool_calls: [toolCall] }, finish_reason: 'tool_calls' },
      ],
      usage: {
        prompt_tokens: record.usage?.promptTokens ?? 40,
        completion_tokens: record.usage?.completionTokens ?? 12,
        cost: record.usage === null || record.usage === undefined ? 0.000002 : record.usage.costMicrousd / 1_000_000,
      },
    };
  }

  async function handleChat(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readBody(request);
    const queued = chatErrorQueue.shift();
    if (queued !== undefined || chatError !== null) {
      json(response, queued ?? chatError ?? 500, {
        error: { message: 'controlled chat failure' },
      });
      return;
    }
    if (chatDelay !== null) {
      await sleep(chatDelay);
    }
    const requestId = chatRequests.length + 1;
    if (malformedChat) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{not-json');
      return;
    }
    if (body['stream'] === true) {
      const { record, output } = chatBody(body);
      const payload = JSON.stringify(output);
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const chunks: string[] = [];
      for (let index = 0; index < payload.length; index += 32) {
        chunks.push(payload.slice(index, index + 32));
      }
      for (const chunk of chunks) {
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: chunk } }],
          })}\n\n`,
        );
        await sleep(1);
      }
      if (truncateStream) {
        response.end();
        return;
      }
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: record.usage?.promptTokens ?? 40,
            completion_tokens: record.usage?.completionTokens ?? 12,
            cost: 0.000002,
          },
        })}\n\n`,
      );
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }
    json(response, 200, chatResponse(body, requestId));
  }

  async function handleEmbeddings(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readBody(request);
    const queued = embeddingErrorQueue.shift();
    if (queued !== undefined || embeddingError !== null) {
      json(response, queued ?? embeddingError ?? 500, {
        error: { message: 'controlled embedding failure' },
      });
      return;
    }
    const model = typeof body['model'] === 'string' ? body['model'] : 'fake-embed-model';
    const input = body['input'];
    const texts = (Array.isArray(input) ? input : [input]).map((value) =>
      typeof value === 'string' ? value : JSON.stringify(value ?? ''),
    );
    const clientDimensions =
      typeof body['dimensions'] === 'number' ? body['dimensions'] : 1536;
    embeddingRequests.push({
      id: embeddingRequests.length + 1,
      model,
      dimensions: clientDimensions,
      texts: texts.map((text) => text.slice(0, 1000)),
      at: new Date().toISOString(),
    });
    json(response, 200, {
      id: `fake-embedding-${embeddingRequests.length}`,
      data: texts.map((text, index) => ({
        index,
        embedding: fakeEmbedding(text, clientDimensions),
      })),
      usage: {
        prompt_tokens: texts.reduce((total, text) => total + Buffer.byteLength(text, 'utf8'), 0),
        cost: 0.000001 * texts.length,
      },
    });
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    requests.push({
      method: request.method ?? 'GET',
      path: request.url ?? '',
      at: new Date().toISOString(),
    });
    const pathName = (request.url ?? '').split('?')[0] ?? '';
    if (request.method === 'POST' && pathName.endsWith('/chat/completions')) {
      void handleChat(request, response).catch(() => {
        if (!response.headersSent) {
          json(response, 500, { error: { message: 'fake chat handler failed' } });
        } else {
          response.end();
        }
      });
      return;
    }
    if (request.method === 'POST' && pathName.endsWith('/embeddings')) {
      void handleEmbeddings(request, response).catch(() => {
        if (!response.headersSent) {
          json(response, 500, { error: { message: 'fake embedding handler failed' } });
        } else {
          response.end();
        }
      });
      return;
    }
    if (failureStatus !== null) {
      json(response, failureStatus, { error: { message: 'metadata fake failure' } });
      return;
    }
    const match = /\/models\/(.+)\/endpoints$/.exec(request.url ?? '');
    if (request.method !== 'GET' || match === null) {
      json(response, 404, { error: { message: 'not found' } });
      return;
    }
    const model = decodeURIComponent(match[1] ?? '');
    const status = modelStatuses.get(model);
    if (status !== undefined) {
      json(response, status, { error: { message: `metadata unavailable for ${model}` } });
      return;
    }
    const entry = models[model];
    if (!entry) {
      json(response, 404, { error: { message: `unknown model ${model}` } });
      return;
    }
    json(response, 200, {
      data: {
        id: model,
        endpoints: entry.endpoints.map((endpoint) => ({
          name: `${endpoint.providerName}-${model}`,
          provider_name: endpoint.providerName,
          context_length: endpoint.contextLength,
          pricing: {
            prompt: usdPerToken(endpoint.promptUsdPerMillion),
            completion: usdPerToken(endpoint.completionUsdPerMillion),
            ...(endpoint.imageUsdPerImage === undefined
              ? {}
              : { image: endpoint.imageUsdPerImage }),
          },
          supported_parameters: [...endpoint.supportedParameters],
          architecture: {
            input_modalities: [...endpoint.inputModalities],
            ...(endpoint.outputModalities === undefined
              ? {}
              : { output_modalities: [...endpoint.outputModalities] }),
          },
        })),
      },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/v1`,
    requests,
    chatRequests,
    embeddingRequests,
    setFailure(status) {
      failureStatus = status;
    },
    setChatError(status) {
      chatError = status;
    },
    queueChatError(status) {
      chatErrorQueue.push(status);
    },
    setEmbeddingError(status) {
      embeddingError = status;
    },
    queueEmbeddingError(status) {
      embeddingErrorQueue.push(status);
    },
    setChatDelay(delayMs) {
      chatDelay = delayMs;
    },
    setMalformedChat(malformed) {
      malformedChat = malformed;
    },
    setTruncateStream(truncate) {
      truncateStream = truncate;
    },
    setReportedIdentity(identity) {
      reportedIdentity = identity;
    },
    setChatOutput(schema, output) {
      chatOutputs.set(schema, output);
    },
    armToolCall(call) {
      armedToolCall = call;
    },
    setModelStatus(model, status) {
      if (status === null) {
        modelStatuses.delete(model);
      } else {
        modelStatuses.set(model, status);
      }
    },
    setModel(model, value) {
      models[model] = value;
    },
    reset() {
      failureStatus = null;
      chatError = null;
      embeddingError = null;
      chatDelay = null;
      malformedChat = false;
      truncateStream = false;
      reportedIdentity = { provider: 'Azure', model: null };
      armedToolCall = null;
      chatErrorQueue.length = 0;
      embeddingErrorQueue.length = 0;
      chatOutputs.clear();
      modelStatuses.clear();
      requests.length = 0;
      chatRequests.length = 0;
      embeddingRequests.length = 0;
      for (const key of Object.keys(models)) {
        delete models[key];
      }
      Object.assign(
        models,
        JSON.parse(JSON.stringify(initialModels)) as Record<string, MetadataFakeModel>,
      );
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
