import { GatewayProviderError } from '../gateway.js';

export interface OpenRouterEmbeddingsOptions {
  readonly baseUrl?: string;
  readonly apiKey: string;
  readonly timeoutMs?: number;
  readonly providerConstraint: string;
  readonly model: string;
  readonly dimensions: number;
  readonly maxPromptPriceUsdPerMillion: string;
  readonly fetchImpl?: typeof fetch;
}

export interface OpenRouterEmbeddingResult {
  readonly vectors: readonly (readonly number[])[];
  readonly inputTokens: number;
  readonly actualCostMicrousd: string | null;
}

const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
const MAX_TEXTS = 64;
const MAX_TEXT_CHARS = 20_000;
const MAX_TOTAL_CHARS = 100_000;

function usdToMicrousd(value: number | string): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      return null;
    }
    return BigInt(Math.round(value * 1_000_000)).toString();
  }
  const [whole, fraction = ''] = value.split('.');
  if (!whole || !/^\d+$/.test(whole) || !/^\d{0,12}$/.test(fraction)) {
    return null;
  }
  return (
    BigInt(whole) * 1_000_000n +
    BigInt(fraction.padEnd(6, '0').slice(0, 6))
  ).toString();
}

function errorForStatus(status: number): GatewayProviderError {
  if (status === 401 || status === 403) {
    return new GatewayProviderError('UNAUTHORIZED', 'Provider rejected the API key', false);
  }
  if (status === 429) {
    return new GatewayProviderError('RATE_LIMIT', 'Provider rate limit reached', true);
  }
  if (status === 404) {
    return new GatewayProviderError('UNAVAILABLE', 'Embedding route is unavailable', true);
  }
  if (status >= 500) {
    return new GatewayProviderError('UNAVAILABLE', 'Provider is unavailable', true);
  }
  return new GatewayProviderError('UNAVAILABLE', 'Provider rejected the embedding request', false);
}

/**
 * Native-fetch OpenRouter embeddings adapter. It uses the same explicit
 * provider/privacy/price routing as the chat adapter, validates the fixed
 * dimension locally and never falls back to a different model or dimension.
 */
export class OpenRouterEmbeddingsClient {
  readonly #options: OpenRouterEmbeddingsOptions;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;

  constructor(options: OpenRouterEmbeddingsOptions) {
    if (!Number.isInteger(options.dimensions) || options.dimensions < 1) {
      throw new Error('Embedding dimensions must be a positive integer');
    }
    this.#options = options;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async embed(input: {
    readonly texts: readonly string[];
    readonly signal?: AbortSignal | undefined;
  }): Promise<OpenRouterEmbeddingResult> {
    if (input.texts.length === 0 || input.texts.length > MAX_TEXTS) {
      throw new GatewayProviderError(
        'SCHEMA_INVALID',
        `Embedding request must contain 1-${MAX_TEXTS} texts`,
        false,
      );
    }
    let total = 0;
    for (const text of input.texts) {
      const length = [...text].length;
      if (length === 0 || length > MAX_TEXT_CHARS) {
        throw new GatewayProviderError(
          'SCHEMA_INVALID',
          'An embedding text is empty or exceeds the length bound',
          false,
        );
      }
      total += length;
    }
    if (total > MAX_TOTAL_CHARS) {
      throw new GatewayProviderError(
        'SCHEMA_INVALID',
        'The embedding batch exceeds the total length bound',
        false,
      );
    }
    const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? 60_000);
    const signal = input.signal
      ? AbortSignal.any([input.signal, timeout])
      : timeout;
    const response = await this.#fetch(`${this.#baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.#options.apiKey}`,
        'x-title': 'NEXUS local operations workbench',
      },
      body: JSON.stringify({
        model: this.#options.model,
        input: input.texts,
        encoding_format: 'float',
        dimensions: this.#options.dimensions,
        provider: {
          only: [this.#options.providerConstraint],
          allow_fallbacks: false,
          require_parameters: true,
          data_collection: 'deny',
          zdr: true,
          max_price: {
            prompt: Number(this.#options.maxPromptPriceUsdPerMillion),
            completion: 0,
          },
        },
      }),
      signal,
    }).catch((error: unknown) => {
      if (input.signal?.aborted === true) {
        throw new GatewayProviderError('CANCELLED', 'Embedding invocation was cancelled', false);
      }
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        throw new GatewayProviderError('TIMEOUT', 'Embedding request timed out', true);
      }
      throw new GatewayProviderError('UNAVAILABLE', 'Embedding transport failed', true);
    });
    if (!response.ok) {
      throw errorForStatus(response.status);
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new GatewayProviderError('UNAVAILABLE', 'Provider returned malformed JSON', false);
    }
    if (parsed['error']) {
      throw new GatewayProviderError('UNAVAILABLE', 'Provider returned an embedding error', false);
    }
    const data = parsed['data'];
    if (!Array.isArray(data) || data.length !== input.texts.length) {
      throw new GatewayProviderError('UNAVAILABLE', 'Provider returned the wrong number of embeddings', false);
    }
    const vectors: number[][] = [];
    for (const entry of data) {
      const embedding =
        typeof entry === 'object' && entry !== null
          ? (entry as { embedding?: unknown }).embedding
          : undefined;
      if (
        !Array.isArray(embedding) ||
        embedding.length !== this.#options.dimensions ||
        !embedding.every((value) => typeof value === 'number' && Number.isFinite(value))
      ) {
        throw new GatewayProviderError(
          'UNAVAILABLE',
          `Provider returned an embedding that is not ${this.#options.dimensions} finite dimensions`,
          false,
        );
      }
      vectors.push(embedding as number[]);
    }
    const usage =
      typeof parsed['usage'] === 'object' && parsed['usage'] !== null
        ? (parsed['usage'] as { prompt_tokens?: unknown; cost?: unknown })
        : {};
    const inputTokens =
      typeof usage.prompt_tokens === 'number' &&
      Number.isInteger(usage.prompt_tokens) &&
      usage.prompt_tokens >= 0
        ? usage.prompt_tokens
        : 0;
    const actualCostMicrousd =
      typeof usage.cost === 'number' || typeof usage.cost === 'string'
        ? usdToMicrousd(usage.cost)
        : null;
    return { vectors, inputTokens, actualCostMicrousd };
  }
}
