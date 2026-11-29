// Generates the checked-in F33 scenario-B reconciliation fixtures. Expected
// reports are produced by the same pure reconcileInvoice implementation that
// the tests and the runtime tool use, so a rule change cannot silently keep an
// old expected report.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileInvoice } from '@nexus/domain/reconciliation/three-way';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const outputDir = path.join(root, 'fixtures/scenarios');

const SUPPLIER = '10000000-0000-4000-8000-000000000001';
const PRODUCT = '20000000-0000-4000-8000-000000000001';
const PO = '50000000-0000-4000-8000-000000000001';
const PO_LINE = '51000000-0000-4000-8000-000000000001';
const DUPLICATE_INVOICE = '62000000-0000-4000-8000-000000000099';

function snapshot(overrides = {}) {
  return {
    invoice: {
      supplierId: SUPPLIER,
      supplierReference: 'SUP-BALTIC',
      invoiceNumber: 'INV-2026-5001',
      currency: 'EUR',
      purchaseOrderId: PO,
      purchaseOrderReference: 'PO-2026-1001',
      invoiceDate: '2026-11-02T09:00:00.000Z',
      documentContentSha256: null,
      netMinor: '75000',
      taxMinor: '15000',
      grossMinor: '90000',
      lines: [
        {
          lineNumber: 1,
          productId: PRODUCT,
          sku: 'MON-27',
          quantity: 30,
          unitPriceMinor: '2500',
          netMinor: '75000',
          taxRateBp: 2000,
          taxMinor: '15000',
          grossMinor: '90000',
        },
      ],
      ...(overrides.invoice ?? {}),
    },
    purchaseOrder:
      overrides.purchaseOrder === null
        ? null
        : {
            id: PO,
            reference: 'PO-2026-1001',
            version: 5,
            supplierId: SUPPLIER,
            status: 'received',
            lines: [
              {
                lineId: PO_LINE,
                lineNumber: 1,
                productId: PRODUCT,
                sku: 'MON-27',
                orderedQuantity: 100,
                receivedQuantity: 100,
                unitPriceMinor: '2500',
                currency: 'EUR',
              },
            ],
            ...(overrides.purchaseOrder ?? {}),
          },
    existingInvoices: overrides.existingInvoices ?? [],
    priorInvoicedQuantities: overrides.priorInvoicedQuantities ?? [
      { productId: PRODUCT, quantity: 20 },
    ],
    priorInvoicedTotalMinor: overrides.priorInvoicedTotalMinor ?? '50000',
  };
}

function line(overrides = {}) {
  return {
    lineNumber: 1,
    productId: PRODUCT,
    sku: 'MON-27',
    quantity: 30,
    unitPriceMinor: '2500',
    netMinor: '75000',
    taxRateBp: 2000,
    taxMinor: '15000',
    grossMinor: '90000',
    ...overrides,
  };
}

const fixtures = {
  'b-exact.json': snapshot(),
  'b-tolerance-boundary.json': snapshot({
    invoice: {
      netMinor: '75030',
      taxMinor: '15006',
      grossMinor: '90036',
      lines: [
        line({
          unitPriceMinor: '2501',
          netMinor: '75030',
          taxMinor: '15006',
          grossMinor: '90036',
        }),
      ],
    },
  }),
  'b-net-tolerance-exceeded.json': snapshot({
    purchaseOrder: {
      lines: [
        {
          lineId: PO_LINE,
          lineNumber: 1,
          productId: PRODUCT,
          sku: 'MON-27',
          orderedQuantity: 200,
          receivedQuantity: 200,
          unitPriceMinor: '2500',
          currency: 'EUR',
        },
      ],
    },
    invoice: {
      netMinor: '252601',
      taxMinor: '50520',
      grossMinor: '303121',
      lines: [
        line({
          quantity: 101,
          unitPriceMinor: '2501',
          netMinor: '252601',
          taxMinor: '50520',
          grossMinor: '303121',
        }),
      ],
    },
  }),
  'b-price-mismatch.json': snapshot({
    invoice: {
      netMinor: '75060',
      taxMinor: '15012',
      grossMinor: '90072',
      lines: [
        line({
          unitPriceMinor: '2502',
          netMinor: '75060',
          taxMinor: '15012',
          grossMinor: '90072',
        }),
      ],
    },
  }),
  'b-tax-mismatch.json': snapshot({
    invoice: {
      taxMinor: '15002',
      grossMinor: '90002',
      lines: [
        line({
          taxMinor: '15002',
          grossMinor: '90002',
        }),
      ],
    },
  }),
  'b-arithmetic-mismatch.json': snapshot({
    invoice: {
      netMinor: '75001',
      grossMinor: '90001',
      lines: [
        line({
          netMinor: '75001',
          grossMinor: '90001',
        }),
      ],
    },
  }),
  'b-cumulative-partial.json': snapshot({
    priorInvoicedQuantities: [{ productId: PRODUCT, quantity: 50 }],
    priorInvoicedTotalMinor: '125000',
  }),
  'b-over-invoiced.json': snapshot({
    priorInvoicedQuantities: [{ productId: PRODUCT, quantity: 80 }],
    priorInvoicedTotalMinor: '200000',
  }),
  'b-missing-receipt.json': snapshot({
    purchaseOrder: {
      lines: [
        {
          lineId: PO_LINE,
          lineNumber: 1,
          productId: PRODUCT,
          sku: 'MON-27',
          orderedQuantity: 100,
          receivedQuantity: 40,
          unitPriceMinor: '2500',
          currency: 'EUR',
        },
      ],
    },
  }),
  'b-missing-field.json': snapshot({
    invoice: {
      netMinor: null,
      taxMinor: null,
      grossMinor: null,
      lines: [
        line({
          quantity: null,
          netMinor: null,
          taxMinor: null,
          grossMinor: null,
        }),
      ],
    },
  }),
  'b-duplicate-identity.json': snapshot({
    invoice: { invoiceNumber: 'inv 2026/5001' },
    existingInvoices: [
      {
        id: DUPLICATE_INVOICE,
        supplierId: SUPPLIER,
        normalizedNumber: 'INV20265001',
        currency: 'EUR',
        contentSha256: null,
      },
    ],
  }),
  'b-duplicate-document.json': snapshot({
    invoice: { documentContentSha256: 'a'.repeat(64) },
    existingInvoices: [
      {
        id: DUPLICATE_INVOICE,
        supplierId: SUPPLIER,
        normalizedNumber: 'INV20269999',
        currency: 'EUR',
        contentSha256: 'a'.repeat(64),
      },
    ],
  }),
  'b-wrong-currency.json': snapshot({
    invoice: { currency: 'USD' },
  }),
  'b-ambiguous-line.json': snapshot({
    invoice: {
      lines: [line({ productId: null, sku: 'MON-27' })],
    },
    purchaseOrder: {
      lines: [
        {
          lineId: PO_LINE,
          lineNumber: 1,
          productId: PRODUCT,
          sku: 'MON-27',
          orderedQuantity: 100,
          receivedQuantity: 100,
          unitPriceMinor: '2500',
          currency: 'EUR',
        },
        {
          lineId: '51000000-0000-4000-8000-000000000002',
          lineNumber: 2,
          productId: '20000000-0000-4000-8000-000000000002',
          sku: 'MON-27',
          orderedQuantity: 50,
          receivedQuantity: 50,
          unitPriceMinor: '2500',
          currency: 'EUR',
        },
      ],
    },
  }),
  'b-missing-purchase-order.json': snapshot({ purchaseOrder: null }),
  'b-missing-po-line.json': snapshot({
    invoice: {
      lines: [
        line({
          productId: '20000000-0000-4000-8000-000000000099',
          sku: 'UNKNOWN-SKU',
        }),
      ],
    },
  }),
};

fs.mkdirSync(outputDir, { recursive: true });
for (const [file, input] of Object.entries(fixtures)) {
  const expected = reconcileInvoice(input);
  fs.writeFileSync(
    path.join(outputDir, file),
    `${JSON.stringify({ version: 1, snapshot: input, expected }, null, 2)}\n`,
  );
}
process.stdout.write(`Wrote ${Object.keys(fixtures).length} reconciliation fixtures.\n`);
