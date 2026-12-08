import { z } from 'zod';
import type { ModelCapability, ModelRole } from '@nexus/contracts';
import type { GatewayLimits } from '../budgets.js';
import type { PricingSnapshot } from './pricing.js';
import { resolveOpenRouterBaseUrl } from './base-url.js';

const EndpointSchema = z
  .object({
    name: z.string().min(1).max(200),
    provider_name: z.string().min(1).max(100),
    context_length: z.number().int().positive().max(2_000_000),
    pricing: z
      .object({
        prompt: z.string().min(1).max(40),
        completion: z.string().min(1).max(40),
      })
      .passthrough(),
    supported_parameters: z.array(z.string().min(1).max(100)).max(200),
    architecture: z
      .object({
        input_modalities: z.array(z.string().min(1).max(50)).max(20).optional(),
        output_modalities: z.array(z.string().min(1).max(50)).max(20).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const CatalogSchema = z
  .object({
    data: z
      .object({
        id: z.string().min(1).max(200),
        endpoints: z.array(EndpointSchema).min(1).max(100),
      })
      .passthrough(),
  })
  .passthrough();

export type OpenRouterEndpoint = z.infer<typeof EndpointSchema>;
export type OpenRouterEndpointCatalog = z.infer<typeof CatalogSchema>['data'];

export class EndpointValidationError extends Error {
  constructor(
    readonly code:
      | 'ENDPOINT_MISSING'
      | 'PROVIDER_MISMATCH'
      | 'CAPABILITY_MISSING'
      | 'CONTEXT_TOO_SMALL'
      | 'PRICE_MISSING'
      | 'PRICE_TOO_HIGH',
    message: string,
  ) {
    super(message);
    this.name = 'EndpointValidationError';
  }
}

export function parseEndpointCatalog(raw: unknown): OpenRouterEndpointCatalog {
  const parsed = CatalogSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EndpointValidationError(
      'ENDPOINT_MISSING',
      `Invalid endpoint catalog: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data.data;
}

export function selectEndpoint(
  catalog: OpenRouterEndpointCatalog,
  providerConstraint: string,
): OpenRouterEndpoint {
  const wanted = providerConstraint.trim().toLowerCase();
  const endpoint = catalog.endpoints.find(
    (entry) => entry.provider_name.trim().toLowerCase() === wanted,
  );
  if (!endpoint) {
    throw new EndpointValidationError(
      'PROVIDER_MISMATCH',
      `Model ${catalog.id} has no ${providerConstraint} endpoint`,
    );
  }
  return endpoint;
}

function endpointPricePerMillion(value: string): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed * 1_000_000;
}

export interface EndpointCapabilityReport {
  readonly model: string;
  readonly provider: string;
  readonly contextTokens: number;
  readonly capabilities: readonly ModelCapability[];
  readonly promptPriceUsdPerMillion: string;
  readonly completionPriceUsdPerMillion: string;
}

export function assertEndpointSupports(input: {
  readonly role: ModelRole;
  readonly model: string;
  readonly endpoint: OpenRouterEndpoint;
  readonly capabilities: readonly ModelCapability[];
  readonly limits: GatewayLimits;
  readonly snapshot: PricingSnapshot;
}): EndpointCapabilityReport {
  const { endpoint, capabilities, limits, snapshot } = input;
  const supported = new Set(endpoint.supported_parameters);
  const modalities = new Set(endpoint.architecture?.input_modalities ?? []);
  const reasons: string[] = [];

  if (
    capabilities.includes('structured_json') &&
    !supported.has('response_format') &&
    !supported.has('structured_outputs')
  ) {
    reasons.push('structured_json');
  }
  if (capabilities.includes('tool') && !supported.has('tools')) {
    reasons.push('tool');
  }
  if (
    capabilities.includes('vision') &&
    !supported.has('vision') &&
    !modalities.has('image')
  ) {
    reasons.push('vision');
  }
  if (capabilities.includes('streaming') && !supported.has('stream')) {
    reasons.push('streaming');
  }
  if (reasons.length > 0) {
    throw new EndpointValidationError(
      'CAPABILITY_MISSING',
      `Endpoint ${endpoint.provider_name}/${endpoint.name} lacks ${reasons.join(', ')}`,
    );
  }
  if (input.role !== 'embed' && endpoint.context_length < limits.maxInputTokens) {
    throw new EndpointValidationError(
      'CONTEXT_TOO_SMALL',
      `Endpoint context ${endpoint.context_length} is below ${limits.maxInputTokens}`,
    );
  }
  const promptPrice = endpointPricePerMillion(endpoint.pricing.prompt);
  const completionPrice = endpointPricePerMillion(endpoint.pricing.completion);
  if (promptPrice === null || completionPrice === null) {
    throw new EndpointValidationError(
      'PRICE_MISSING',
      'Endpoint pricing is missing or invalid',
    );
  }
  const snapshotModel = snapshot.models[input.model];
  if (!snapshotModel) {
    throw new EndpointValidationError(
      'PRICE_MISSING',
      `No snapshot price is available for ${input.model}`,
    );
  }
  const maxPrompt = Number(snapshotModel.inputUsdPerMillion);
  const maxCompletion = Number(snapshotModel.outputUsdPerMillion);
  if (promptPrice > maxPrompt + 1e-9 || completionPrice > maxCompletion + 1e-9) {
    throw new EndpointValidationError(
      'PRICE_TOO_HIGH',
      `Endpoint price ${promptPrice}/${completionPrice} USD per million exceeds the snapshot`,
    );
  }
  return {
    model: endpoint.name,
    provider: endpoint.provider_name,
    contextTokens: endpoint.context_length,
    capabilities: [...capabilities],
    promptPriceUsdPerMillion: String(promptPrice),
    completionPriceUsdPerMillion: String(completionPrice),
  };
}

export interface FetchEndpointCatalogOptions {
  readonly model: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Fetch the provider endpoint catalog used by worker-side preflight. This is
 * a non-inference metadata request; it never contains a prompt or business
 * data and is not part of any replay key.
 */
export async function fetchEndpointCatalog(
  options: FetchEndpointCatalogOptions,
): Promise<OpenRouterEndpointCatalog> {
  const baseUrl = resolveOpenRouterBaseUrl(options.baseUrl);
  const modelPath = options.model
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${baseUrl}/models/${modelPath}/endpoints`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  if (!response.ok) {
    throw new EndpointValidationError(
      'ENDPOINT_MISSING',
      `Endpoint catalog request failed with status ${response.status}`,
    );
  }
  return parseEndpointCatalog(await response.json());
}
