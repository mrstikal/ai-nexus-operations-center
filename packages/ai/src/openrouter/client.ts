import { z } from 'zod';
import { findAiOutputRegistration } from '@nexus/contracts/ai-outputs';
import { JsonValueSchema } from '@nexus/contracts';
import type { GatewayRequest, GatewayToolCall } from '@nexus/contracts';
import type { ResolvedRoute } from '../router.js';
import {
  GatewayProviderError,
  type GatewayProvider,
  type GatewayProviderResponse,
} from '../gateway.js';
import { parseProviderUsage } from './usage.js';
import { resolveOpenRouterBaseUrl } from './base-url.js';
import {
  parseOpenRouterStream,
  type OpenRouterStreamEvent,
} from './stream.js';

export interface OpenRouterImage {
  readonly mediaType: string;
  readonly base64: string;
}

export interface OpenRouterClientOptions {
  readonly baseUrl?: string;
  readonly apiKey: string;
  readonly timeoutMs?: number;
  readonly providerConstraint: string;
  readonly maxPromptPriceUsdPerMillion: string;
  readonly maxCompletionPriceUsdPerMillion: string;
  readonly toolSchemas?: Readonly<Record<string, unknown>>;
  readonly resolveImage?: (
    documentVersionId: string,
    page: number,
  ) => Promise<OpenRouterImage | null>;
  readonly fetchImpl?: typeof fetch;
}

interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content:
    | string
    | ReadonlyArray<
        | { readonly type: 'text'; readonly text: string }
        | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }
      >;
  readonly tool_call_id?: string;
  readonly tool_calls?: ReadonlyArray<{
    readonly id: string;
    readonly type: 'function';
    readonly function: { readonly name: string; readonly arguments: string };
  }>;
}

function mapMessageContent(
  request: GatewayRequest,
  route: ResolvedRoute,
  options: OpenRouterClientOptions,
): Promise<ChatMessage[]> {
  return (async () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: route.prompt.instructions },
    ];
    if (request.evidenceScope !== undefined && request.evidenceScope.length > 0) {
      messages.push({
        role: 'system',
        content: `Allowed evidence ids; cite only these ids: ${request.evidenceScope.join(', ')}`,
      });
    }
    for (const message of request.messages) {
      const parts: Array<
        | { readonly type: 'text'; readonly text: string }
        | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }
      > = [];
      for (const content of message.content) {
        if (content.kind === 'text') {
          parts.push({ type: 'text', text: content.text });
          continue;
        }
        if (!route.capabilities.includes('vision')) {
          throw new GatewayProviderError(
            'SCHEMA_INVALID',
            'A text-only route cannot receive image content',
            false,
          );
        }
        if (content.kind === 'image_data') {
          parts.push({
            type: 'image_url',
            image_url: {
              url: `data:${content.mediaType};base64,${content.base64}`,
            },
          });
          continue;
        }
        if (!options.resolveImage) {
          throw new GatewayProviderError(
            'UNAVAILABLE',
            'Vision image resolution is not installed in this adapter',
            false,
          );
        }
        const image = await options.resolveImage(content.documentVersionId, content.page);
        if (!image) {
          throw new GatewayProviderError(
            'UNAVAILABLE',
            'The referenced document image is not available',
            false,
          );
        }
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${image.mediaType};base64,${image.base64}` },
        });
      }
      messages.push({
        role: message.role,
        content: parts.length === 1 && parts[0]?.type === 'text' ? parts[0].text : parts,
        ...(message.toolCallId === undefined
          ? {}
          : { tool_call_id: message.toolCallId }),
        ...(message.toolCalls === undefined
          ? {}
          : {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id ?? 'call_0',
                type: 'function' as const,
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.arguments),
                },
              })),
            }),
      });
    }
    return messages;
  })();
}

function outputJsonSchema(schemaId: string): unknown {
  const registration = findAiOutputRegistration(schemaId);
  if (!registration) {
    throw new GatewayProviderError(
      'SCHEMA_INVALID',
      `No output schema is registered for ${schemaId}`,
      false,
    );
  }
  try {
    return z.toJSONSchema(registration.schema);
  } catch {
    throw new GatewayProviderError(
      'SCHEMA_INVALID',
      `Output schema ${schemaId} cannot be rendered as JSON Schema`,
      false,
    );
  }
}

function requestBody(input: {
  readonly route: ResolvedRoute;
  readonly request: GatewayRequest;
  readonly messages: ChatMessage[];
  readonly options: OpenRouterClientOptions;
  readonly stream: boolean;
  readonly toolSchemas?: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.route.model,
    messages: input.messages,
    max_tokens: input.request.maxOutputTokens,
    stream: input.stream,
    provider: {
      only: [input.route.upstreamProvider ?? input.options.providerConstraint],
      allow_fallbacks: false,
      require_parameters: true,
      data_collection: 'deny',
      zdr: true,
      max_price: {
        prompt: Number(input.options.maxPromptPriceUsdPerMillion),
        completion: Number(input.options.maxCompletionPriceUsdPerMillion),
      },
    },
  };
  if (input.request.capabilities.includes('structured_json')) {
    body['response_format'] = {
      type: 'json_schema',
      json_schema: {
        name: input.request.outputSchemaId,
        strict: true,
        schema: outputJsonSchema(input.request.outputSchemaId),
      },
    };
  }
  if (input.request.allowedToolNames.length > 0) {
    const schemas = input.toolSchemas ?? input.options.toolSchemas ?? {};
    const tools = input.request.allowedToolNames.map((name) => {
      const schema = schemas[name];
      if (!schema) {
        throw new GatewayProviderError(
          'SCHEMA_INVALID',
          `No tool schema is configured for ${name}`,
          false,
        );
      }
      return {
        type: 'function',
        function: { name, parameters: schema },
      };
    });
    body['tools'] = tools;
    body['tool_choice'] = 'auto';
  }
  return body;
}

function errorForStatus(status: number, detail: string): GatewayProviderError {
  if (status === 401 || status === 403) {
    return new GatewayProviderError('UNAUTHORIZED', 'Provider rejected the API key', false);
  }
  if (status === 429) {
    return new GatewayProviderError('RATE_LIMIT', 'Provider rate limit reached', true);
  }
  if (status === 404) {
    return new GatewayProviderError('UNAVAILABLE', 'Provider route is unavailable', true);
  }
  if (status >= 500) {
    return new GatewayProviderError('UNAVAILABLE', 'Provider is unavailable', true);
  }
  const lower = detail.toLowerCase();
  if (lower.includes('context') || lower.includes('token')) {
    return new GatewayProviderError('CONTEXT_LENGTH', 'Provider rejected the context length', false);
  }
  if (lower.includes('moderation') || lower.includes('flagged')) {
    return new GatewayProviderError('MODERATION', 'Provider rejected the request by moderation', false);
  }
  if (lower.includes('privacy') || lower.includes('data policy') || lower.includes('zdr')) {
    return new GatewayProviderError('PRIVACY_POLICY', 'Provider rejected the privacy constraints', false);
  }
  return new GatewayProviderError('UNAVAILABLE', 'Provider rejected the request', false);
}

function messageText(content: unknown): string | null {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const texts = content
      .map((part) =>
        typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
      )
      .filter((text) => text !== '');
    return texts.length > 0 ? texts.join('') : null;
  }
  return null;
}

function parseOutput(content: string | null): unknown {
  if (content === null || content.trim() === '') {
    throw new GatewayProviderError(
      'SCHEMA_INVALID',
      'Provider returned no structured content',
      false,
    );
  }
  try {
    return JSON.parse(content);
  } catch {
    throw new GatewayProviderError(
      'SCHEMA_INVALID',
      'Provider content is not valid JSON',
      false,
    );
  }
}

export class OpenRouterClient implements GatewayProvider {
  readonly #options: OpenRouterClientOptions;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;

  constructor(options: OpenRouterClientOptions) {
    this.#options = options;
    this.#baseUrl = resolveOpenRouterBaseUrl(options.baseUrl);
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async invoke(input: {
    readonly route: ResolvedRoute;
    readonly request: GatewayRequest;
    readonly signal?: AbortSignal | undefined;
    readonly toolSchemas?: Readonly<Record<string, unknown>>;
  }): Promise<GatewayProviderResponse> {
    if (input.route.provider !== 'openrouter') {
      throw new GatewayProviderError(
        'UNAVAILABLE',
        'OpenRouter adapter received a non-OpenRouter route',
        false,
      );
    }
    if (input.request.stream) {
      throw new GatewayProviderError(
        'SCHEMA_INVALID',
        'Use the stream adapter for streaming requests',
        false,
      );
    }
    const messages = await mapMessageContent(input.request, input.route, this.#options);
    const body = requestBody({
      route: input.route,
      request: input.request,
      messages,
      options: this.#options,
      stream: false,
      ...(input.toolSchemas === undefined ? {} : { toolSchemas: input.toolSchemas }),
    });
    const response = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.#options.apiKey}`,
        'x-title': 'NEXUS local operations workbench',
      },
      body: JSON.stringify(body),
      signal: this.#signal(input.signal),
    }).catch((error: unknown) => {
      throw this.#transportError(error, input.signal);
    });
    const text = await response.text();
    if (!response.ok) {
      throw errorForStatus(response.status, text.slice(0, 4000));
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new GatewayProviderError('UNAVAILABLE', 'Provider returned malformed JSON', false);
    }
    if (parsed['error']) {
      const error = parsed['error'] as { message?: unknown; code?: unknown };
      throw new GatewayProviderError(
        'UNAVAILABLE',
        typeof error.message === 'string' ? error.message.slice(0, 500) : 'Provider error',
        false,
      );
    }
    const choice = Array.isArray(parsed['choices'])
      ? (parsed['choices'][0] as
          | {
              message?: {
                content?: unknown;
                tool_calls?: unknown;
              };
            }
          | undefined)
      : undefined;
    if (!choice) {
      throw new GatewayProviderError('UNAVAILABLE', 'Provider returned no choice', false);
    }
    const usage = parseProviderUsage(parsed['usage']);
    const toolCalls = choice.message?.tool_calls;
    if (Array.isArray(toolCalls) && toolCalls.length > 0) {
      const parsedCalls = toolCalls
        .map((call) => {
          if (typeof call !== 'object' || call === null) {
            return null;
          }
          const record = call as {
            id?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          };
          const name = record.function?.name;
          if (typeof name !== 'string' || name.trim() === '') {
            return null;
          }
          let args: unknown = record.function?.arguments;
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch {
              return null;
            }
          }
          const parsedArgs = JsonValueSchema.safeParse(args ?? {});
          if (!parsedArgs.success) {
            return null;
          }
          return {
            id: typeof record.id === 'string' ? record.id.slice(0, 200) : null,
            name: name.slice(0, 120),
            arguments: parsedArgs.data,
          };
        })
        .filter((value): value is GatewayToolCall => value !== null);
      if (parsedCalls.length === 0) {
        throw new GatewayProviderError(
          'SCHEMA_INVALID',
          'Provider returned malformed tool calls',
          false,
          {
            usage: usage.usage,
            actualCostMicrousd: usage.actualCostMicrousd,
            dispatched: true,
            repairEligible: true,
          },
        );
      }
      return {
        output: null,
        usage: usage.usage,
        actualCostMicrousd: usage.actualCostMicrousd,
        providerRequestId: typeof parsed['id'] === 'string' ? parsed['id'] : null,
        reportedProvider: typeof parsed['provider'] === 'string' ? parsed['provider'] : null,
        reportedModel: typeof parsed['model'] === 'string' ? parsed['model'] : null,
        toolCalls: parsedCalls,
      };
    }
    const content = messageText(choice.message?.content);
    let output: unknown;
    try {
      output = parseOutput(content);
    } catch (error) {
      if (error instanceof GatewayProviderError) {
        throw new GatewayProviderError(error.code, error.message, false, {
          usage: usage.usage,
          actualCostMicrousd: usage.actualCostMicrousd,
          dispatched: true,
          repairEligible: true,
        });
      }
      throw error;
    }
    return {
      output,
      usage: usage.usage,
      actualCostMicrousd: usage.actualCostMicrousd,
      providerRequestId: typeof parsed['id'] === 'string' ? parsed['id'] : null,
      reportedProvider: typeof parsed['provider'] === 'string' ? parsed['provider'] : null,
      reportedModel: typeof parsed['model'] === 'string' ? parsed['model'] : null,
    };
  }

  async *stream(input: {
    readonly route: ResolvedRoute;
    readonly request: GatewayRequest;
    readonly signal?: AbortSignal | undefined;
  }): AsyncGenerator<OpenRouterStreamEvent> {
    if (input.route.provider !== 'openrouter') {
      throw new GatewayProviderError(
        'UNAVAILABLE',
        'OpenRouter adapter received a non-OpenRouter route',
        false,
      );
    }
    const messages = await mapMessageContent(input.request, input.route, this.#options);
    const body = requestBody({
      route: input.route,
      request: input.request,
      messages,
      options: this.#options,
      stream: true,
    });
    const response = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.#options.apiKey}`,
        accept: 'text/event-stream',
        'x-title': 'NEXUS local operations workbench',
      },
      body: JSON.stringify(body),
      signal: this.#signal(input.signal),
    }).catch((error: unknown) => {
      throw this.#transportError(error, input.signal);
    });
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      throw errorForStatus(response.status, text.slice(0, 4000));
    }
    yield* parseOpenRouterStream(
      (async function* () {
        const reader = response.body!.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              return;
            }
            yield value;
          }
        } finally {
          reader.releaseLock();
        }
      })(),
    );
  }

  #signal(caller: AbortSignal | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? 60_000);
    return caller ? AbortSignal.any([caller, timeout]) : timeout;
  }

  #transportError(error: unknown, caller: AbortSignal | undefined): GatewayProviderError {
    if (caller?.aborted === true) {
      return new GatewayProviderError('CANCELLED', 'Model invocation was cancelled', false);
    }
    if (
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    ) {
      return new GatewayProviderError('TIMEOUT', 'Provider request timed out', true);
    }
    return new GatewayProviderError('UNAVAILABLE', 'Provider transport failed', true);
  }
}
