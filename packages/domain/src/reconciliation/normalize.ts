/**
 * Invoice-number normalization for scenario B. The human-readable normalized
 * form trims, applies Unicode NFKC and case-folds while preserving punctuation;
 * the identity key additionally removes non-alphanumerics because that is the
 * duplicate key stored by the enterprise simulator.
 */
export interface NormalizedInvoiceNumber {
  readonly original: string;
  readonly normalized: string;
  readonly identityKey: string;
}

const MAX_NORMALIZED_LENGTH = 100;
const MAX_IDENTITY_LENGTH = 64;

export function normalizeInvoiceNumber(
  raw: string | null | undefined,
): NormalizedInvoiceNumber | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const original = raw.trim();
  if (original.length === 0) {
    return null;
  }
  const normalized = original.normalize('NFKC').toUpperCase();
  const identityKey = normalized.replace(/[^A-Z0-9]/g, '');
  if (
    normalized.length > MAX_NORMALIZED_LENGTH ||
    identityKey.length === 0 ||
    identityKey.length > MAX_IDENTITY_LENGTH
  ) {
    return null;
  }
  return { original, normalized, identityKey };
}

export function invoiceIdentityKey(value: string): string {
  return value.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
