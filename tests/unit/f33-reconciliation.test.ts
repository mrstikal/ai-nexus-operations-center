import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ReconciliationResultSchema,
  ReconciliationSnapshotSchema,
  type ReconciliationSnapshot,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { findDuplicateInvoices } from '@nexus/domain/reconciliation/duplicates';
import {
  invoiceIdentityKey,
  normalizeInvoiceNumber,
} from '@nexus/domain/reconciliation/normalize';
import {
  evaluatePriceTolerance,
  halfUpTax,
  taxWithinTolerance,
} from '@nexus/domain/reconciliation/tolerances';
import { reconcileInvoice } from '@nexus/domain/reconciliation/three-way';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const fixtureDirectory = path.join(root, 'fixtures/scenarios');

interface Fixture {
  readonly version: number;
  readonly snapshot: ReconciliationSnapshot;
  readonly expected: ReturnType<typeof reconcileInvoice>;
}

function loadFixtures(): Array<[string, Fixture]> {
  return readdirSync(fixtureDirectory)
    .filter((name) => name.startsWith('b-') && name.endsWith('.json'))
    .sort()
    .map((name) => [
      name,
      JSON.parse(readFileSync(path.join(fixtureDirectory, name), 'utf8')) as Fixture,
    ]);
}

const fixtures = loadFixtures();

describe('F33 deterministic three-way reconciliation', () => {
  it('matches every checked-in B fixture report exactly', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(16);
    for (const [name, fixture] of fixtures) {
      const snapshot = ReconciliationSnapshotSchema.parse(fixture.snapshot);
      const result = reconcileInvoice(snapshot);
      expect(ReconciliationResultSchema.parse(result), name).toEqual(
        fixture.expected,
      );
      expect(result.inputHash).toBe(canonicalJsonSha256(snapshot));
      expect(result.reportHash).toBe(canonicalJsonSha256(result.report));
    }
  });

  it('keeps exact and tolerated invoices reconciled, and every mismatch on hold', () => {
    const outcomes = Object.fromEntries(
      fixtures.map(([name, fixture]) => [
        name,
        fixture.expected.report.outcome,
      ]),
    );
    expect(outcomes['b-exact.json']).toBe('reconciled');
    expect(outcomes['b-cumulative-partial.json']).toBe('reconciled');
    expect(outcomes['b-tolerance-boundary.json']).toBe('reconciled');
    for (const name of [
      'b-price-mismatch.json',
      'b-tax-mismatch.json',
      'b-arithmetic-mismatch.json',
      'b-net-tolerance-exceeded.json',
      'b-over-invoiced.json',
      'b-missing-receipt.json',
      'b-missing-field.json',
      'b-duplicate-identity.json',
      'b-duplicate-document.json',
      'b-wrong-currency.json',
      'b-ambiguous-line.json',
      'b-missing-purchase-order.json',
      'b-missing-po-line.json',
    ]) {
      expect(outcomes[name], name).toBe('hold');
    }
  });

  it('tolerates exactly one cent per unit and EUR 1.00 net, and nothing more', () => {
    const boundary = evaluatePriceTolerance({
      observedUnitPriceMinor: 2501n,
      expectedUnitPriceMinor: 2500n,
      observedNetMinor: 250100n,
      expectedNetMinor: 250000n,
    });
    expect(boundary.withinTolerance).toBe(true);
    expect(boundary.netDifferenceMinor).toBe(100n);

    const oneCentTooMany = evaluatePriceTolerance({
      observedUnitPriceMinor: 2501n,
      expectedUnitPriceMinor: 2500n,
      observedNetMinor: 250101n,
      expectedNetMinor: 250000n,
    });
    expect(oneCentTooMany.netWithinTolerance).toBe(false);
    expect(oneCentTooMany.withinTolerance).toBe(false);

    const twoCentsPerUnit = evaluatePriceTolerance({
      observedUnitPriceMinor: 2502n,
      expectedUnitPriceMinor: 2500n,
      observedNetMinor: 250200n,
      expectedNetMinor: 250000n,
    });
    expect(twoCentsPerUnit.unitPriceWithinTolerance).toBe(false);
    expect(twoCentsPerUnit.withinTolerance).toBe(false);
  });

  it('rounds tax half-up once and tolerates one cent per line', () => {
    expect(halfUpTax(1n, 5000)).toBe(1n);
    expect(halfUpTax(1n, 4999)).toBe(0n);
    expect(halfUpTax(75000n, 2000)).toBe(15000n);
    expect(taxWithinTolerance(15001n, 15000n)).toBe(true);
    expect(taxWithinTolerance(15002n, 15000n)).toBe(false);
  });

  it('normalizes the number with trim, NFKC and case-folding while preserving punctuation', () => {
    const normalized = normalizeInvoiceNumber('  inv-２０２６/5001  ');
    expect(normalized?.original).toBe('inv-２０２６/5001');
    expect(normalized?.normalized).toBe('INV-2026/5001');
    expect(normalized?.identityKey).toBe('INV20265001');
    expect(invoiceIdentityKey('Inv 2026/5001')).toBe('INV20265001');
    expect(normalizeInvoiceNumber('   ')).toBeNull();
    expect(normalizeInvoiceNumber(null)).toBeNull();
  });

  it('finds duplicate identity and document matches exactly, without fuzzy matching', () => {
    const matches = findDuplicateInvoices({
      supplierId: 'supplier-a',
      invoiceNumber: normalizeInvoiceNumber('inv-2026/5001'),
      currency: 'eur',
      documentContentSha256: 'a'.repeat(64),
      existingInvoices: [
        {
          id: 'invoice-1',
          supplierId: 'supplier-a',
          normalizedNumber: 'INV20265001',
          currency: 'EUR',
          contentSha256: null,
        },
        {
          id: 'invoice-2',
          supplierId: 'supplier-b',
          normalizedNumber: 'INV20265001',
          currency: 'EUR',
          contentSha256: 'a'.repeat(64),
        },
        {
          id: 'invoice-3',
          supplierId: 'supplier-a',
          normalizedNumber: 'INV20265002',
          currency: 'EUR',
          contentSha256: null,
        },
      ],
    });
    expect(matches.identityInvoiceIds).toEqual(['invoice-1']);
    expect(matches.documentInvoiceIds).toEqual(['invoice-2']);
  });

  it('does not treat a missing number as zero or a clean match', () => {
    const snapshot = fixtures.find(
      ([name]) => name === 'b-missing-field.json',
    )?.[1].snapshot;
    expect(snapshot).toBeDefined();
    const result = reconcileInvoice(snapshot as ReconciliationSnapshot);
    expect(result.report.outcome).toBe('hold');
    expect(result.report.missingFields).toContain(
      'invoice.lines[1].quantity',
    );
    expect(
      result.report.discrepancies.some(
        (entry) => entry.ruleId === 'B-DATA-001',
      ),
    ).toBe(true);
    expect(result.report.lines[0]?.candidateQuantity).toBeNull();
    expect(result.report.lines[0]?.expectedNetMinor).toBeNull();
  });

  it('produces deterministic hashes and sorted discrepancy/source order', () => {
    const fixture = fixtures.find(([name]) => name === 'b-over-invoiced.json')?.[1];
    expect(fixture).toBeDefined();
    const first = reconcileInvoice(fixture!.snapshot);
    const second = reconcileInvoice(fixture!.snapshot);
    expect(first).toEqual(second);
    const ruleIds = first.report.discrepancies.map((entry) => entry.ruleId);
    expect([...ruleIds]).toEqual([...ruleIds].sort());
    expect([...first.report.duplicateIdentityInvoiceIds]).toEqual(
      [...first.report.duplicateIdentityInvoiceIds].sort(),
    );
  });
});
