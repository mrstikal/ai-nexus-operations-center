import type { ReconciliationExistingInvoice } from '@nexus/contracts';
import {
  invoiceIdentityKey,
  type NormalizedInvoiceNumber,
} from './normalize.js';

export interface DuplicateCheckInput {
  readonly supplierId: string | null;
  readonly invoiceNumber: NormalizedInvoiceNumber | null;
  readonly currency: string | null;
  readonly documentContentSha256: string | null;
  readonly existingInvoices: readonly ReconciliationExistingInvoice[];
}

export interface DuplicateMatches {
  readonly identityInvoiceIds: readonly string[];
  readonly documentInvoiceIds: readonly string[];
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/**
 * Exact duplicate detection. Identity uses supplier + normalized number +
 * currency; identical document bytes are a duplicate regardless of the typed
 * number. No fuzzy, name or price-based matching is allowed.
 */
export function findDuplicateInvoices(input: DuplicateCheckInput): DuplicateMatches {
  const identityKey = input.invoiceNumber?.identityKey ?? null;
  const currency = input.currency?.toUpperCase() ?? null;
  const identityInvoiceIds: string[] = [];
  const documentInvoiceIds: string[] = [];
  for (const existing of input.existingInvoices) {
    if (
      identityKey !== null &&
      input.supplierId !== null &&
      currency !== null &&
      existing.supplierId === input.supplierId &&
      existing.currency.toUpperCase() === currency &&
      invoiceIdentityKey(existing.normalizedNumber) === identityKey
    ) {
      identityInvoiceIds.push(existing.id);
    }
    if (
      input.documentContentSha256 !== null &&
      existing.contentSha256 !== null &&
      existing.contentSha256 === input.documentContentSha256
    ) {
      documentInvoiceIds.push(existing.id);
    }
  }
  return {
    identityInvoiceIds: sortedUnique(identityInvoiceIds),
    documentInvoiceIds: sortedUnique(documentInvoiceIds),
  };
}
