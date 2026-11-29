import { z } from 'zod';
import type { ModelUsage } from '@nexus/contracts';

const UsageSchema = z
  .object({
    prompt_tokens: z.number().int().nonnegative().max(100_000_000).optional(),
    completion_tokens: z.number().int().nonnegative().max(100_000_000).optional(),
    total_tokens: z.number().int().nonnegative().max(100_000_000).optional(),
    cost: z.union([z.number().nonnegative(), z.string().regex(/^\d+(?:\.\d+)?$/)]).optional(),
  })
  .passthrough();

export interface ParsedProviderUsage {
  readonly usage: ModelUsage | null;
  readonly actualCostMicrousd: string | null;
}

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
  const padded = fraction.padEnd(6, '0').slice(0, 6);
  const micro = BigInt(whole) * 1_000_000n + BigInt(padded.padStart(6, '0'));
  return micro.toString();
}

/**
 * OpenRouter returns `usage.cost` as the router-charged USD amount. Missing
 * usage or cost must stay null so the gateway retains the reservation as
 * uncertain instead of fabricating a zero or estimated charge.
 */
export function parseProviderUsage(raw: unknown): ParsedProviderUsage {
  const parsed = UsageSchema.safeParse(raw);
  if (!parsed.success) {
    return { usage: null, actualCostMicrousd: null };
  }
  const value = parsed.data;
  const usage =
    value.prompt_tokens !== undefined && value.completion_tokens !== undefined
      ? {
          inputTokens: value.prompt_tokens,
          outputTokens: value.completion_tokens,
        }
      : null;
  const actualCostMicrousd =
    value.cost === undefined ? null : usdToMicrousd(value.cost);
  return { usage, actualCostMicrousd };
}
