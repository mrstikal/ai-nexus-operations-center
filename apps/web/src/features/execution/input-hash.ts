/**
 * Shared UI helpers for the F84 execution controls. Kept in a plain module so
 * unit tests and the client component derive the same input identity.
 */
export async function executionInputHash(
  parts: readonly string[],
): Promise<string> {
  const data = new TextEncoder().encode(
    JSON.stringify({ kind: 'nexus.ui.execution.input.v1', parts }),
  );
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export function formatMicrousd(value: string): string {
  return `${value} µUSD`;
}
