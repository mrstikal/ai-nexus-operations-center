/**
 * The packaged worker receives OPENROUTER_BASE_URL as an always-defined
 * Compose mapping, empty by default. An empty or whitespace value must be
 * treated as unset so the OpenRouter clients keep their public default URL.
 */
export function openRouterBaseUrlOption(
  env: NodeJS.ProcessEnv = process.env,
): { baseUrl?: string } {
  const value = env['OPENROUTER_BASE_URL']?.trim();
  return value === undefined || value === '' ? {} : { baseUrl: value };
}
