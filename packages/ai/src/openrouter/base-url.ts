export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/**
 * A deployment may define OPENROUTER_BASE_URL as an empty string (for example
 * the packaged Compose worker mapping). An empty or whitespace value means
 * "not configured", never a relative URL: live chat and embedding requests
 * must keep the public default endpoint in that case.
 */
export function resolveOpenRouterBaseUrl(configured?: string | null): string {
  const trimmed = configured?.trim();
  return (trimmed === undefined || trimmed === ''
    ? DEFAULT_OPENROUTER_BASE_URL
    : trimmed
  ).replace(/\/+$/, '');
}
