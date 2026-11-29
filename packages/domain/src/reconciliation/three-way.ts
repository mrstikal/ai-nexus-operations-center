import {
  NET_TOLERANCE_MINOR,
  RECONCILIATION_RULE_VERSION,
  ReconciliationResultSchema,
  ReconciliationSnapshotSchema,
  type ReconciliationDiscrepancy,
  type ReconciliationLineResult,
  type ReconciliationResult,
  type ReconciliationSnapshot,
  type ReconciliationTotals,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '../canonical-json.js';
import { findDuplicateInvoices } from './duplicates.js';
import { normalizeInvoiceNumber } from './normalize.js';
import {
  evaluatePriceTolerance,
  halfUpTax,
  taxWithinTolerance,
} from './tolerances.js';

function parseMoney(value: string | null): bigint | null {
  return value === null ? null : BigInt(value);
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort();
}

function discrepancy(input: {
  readonly ruleId: ReconciliationDiscrepancy['ruleId'];
  readonly sourceFields: readonly string[];
  readonly expected: unknown;
  readonly observed: unknown;
  readonly difference: unknown;
  readonly requiredResolution: ReconciliationDiscrepancy['requiredResolution'];
  readonly message: string;
}): ReconciliationDiscrepancy {
  return {
    ruleId: input.ruleId,
    severity: 'blocking',
    sourceFields: [...new Set(input.sourceFields)].slice(0, 20),
    expected: input.expected as ReconciliationDiscrepancy['expected'],
    observed: input.observed as ReconciliationDiscrepancy['observed'],
    difference: input.difference as ReconciliationDiscrepancy['difference'],
    requiredResolution: input.requiredResolution,
    message: input.message,
  };
}

function lineResult(
  input: Omit<ReconciliationLineResult, 'ruleIds'> & {
    readonly ruleIds: readonly ReconciliationLineResult['ruleIds'][number][];
  },
): ReconciliationLineResult {
  return { ...input, ruleIds: sortedUnique(input.ruleIds).slice(0, 10) };
}

/**
 * Compare an extracted invoice against the authoritative purchase order and
 * receipt facts. All comparisons are exact integers; a missing value is never
 * treated as zero and a tolerated rounding still yields a reconciled outcome
 * only when every conjunctive threshold passes.
 */
export function reconcileInvoice(input: ReconciliationSnapshot): ReconciliationResult {
  const snapshot = ReconciliationSnapshotSchema.parse(input);
  const invoice = snapshot.invoice;
  const purchaseOrder = snapshot.purchaseOrder;
  const missingFields = new Set<string>();
  const discrepancies: ReconciliationDiscrepancy[] = [];
  const normalizedNumber = normalizeInvoiceNumber(invoice.invoiceNumber);
  let observedComplete = true;

  if (invoice.invoiceNumber === null || normalizedNumber === null) {
    missingFields.add('invoice.invoiceNumber');
  }
  if (invoice.supplierId === null) {
    missingFields.add('invoice.supplierId');
  }
  if (invoice.currency === null) {
    missingFields.add('invoice.currency');
  }
  if (invoice.purchaseOrderId === null && invoice.purchaseOrderReference === null) {
    missingFields.add('invoice.purchaseOrder');
  }
  for (const field of ['netMinor', 'taxMinor', 'grossMinor'] as const) {
    if (invoice[field] === null) {
      missingFields.add(`invoice.${field}`);
    }
  }

  const duplicates = findDuplicateInvoices({
    supplierId: invoice.supplierId,
    invoiceNumber: normalizedNumber,
    currency: invoice.currency,
    documentContentSha256: invoice.documentContentSha256,
    existingInvoices: snapshot.existingInvoices,
  });
  if (duplicates.identityInvoiceIds.length > 0) {
    discrepancies.push(
      discrepancy({
        ruleId: 'B-IDENT-001',
        sourceFields: [
          'invoice.supplierId',
          'invoice.invoiceNumber',
          'invoice.currency',
        ],
        expected: 'no other non-void invoice with this identity',
        observed: duplicates.identityInvoiceIds,
        difference: duplicates.identityInvoiceIds.length,
        requiredResolution: 'resolve_duplicate',
        message:
          'Supplier, normalized invoice number and currency already identify a non-void invoice',
      }),
    );
  }
  if (duplicates.documentInvoiceIds.length > 0) {
    discrepancies.push(
      discrepancy({
        ruleId: 'B-IDENT-002',
        sourceFields: ['invoice.documentContentSha256'],
        expected: 'no other invoice with identical document bytes',
        observed: duplicates.documentInvoiceIds,
        difference: duplicates.documentInvoiceIds.length,
        requiredResolution: 'resolve_duplicate',
        message: 'Identical invoice document bytes are already registered',
      }),
    );
  }

  if (invoice.currency !== null && invoice.currency.toUpperCase() !== 'EUR') {
    discrepancies.push(
      discrepancy({
        ruleId: 'B-CURR-001',
        sourceFields: ['invoice.currency'],
        expected: 'EUR',
        observed: invoice.currency,
        difference: 'currency mismatch',
        requiredResolution: 'correct_invoice',
        message: 'Invoice currency must be EUR',
      }),
    );
  }

  if (purchaseOrder === null) {
    if (
      invoice.purchaseOrderId !== null ||
      invoice.purchaseOrderReference !== null
    ) {
      discrepancies.push(
        discrepancy({
          ruleId: 'B-PO-001',
          sourceFields: [
            'invoice.purchaseOrderId',
            'invoice.purchaseOrderReference',
          ],
          expected: 'an authoritative purchase order',
          observed: null,
          difference: 'purchase order missing',
          requiredResolution: 'hold',
          message: 'The invoice purchase order is not available',
        }),
      );
    }
  } else {
    if (
      invoice.purchaseOrderId !== null &&
      invoice.purchaseOrderId !== purchaseOrder.id
    ) {
      discrepancies.push(
        discrepancy({
          ruleId: 'B-PO-001',
          sourceFields: ['invoice.purchaseOrderId'],
          expected: purchaseOrder.id,
          observed: invoice.purchaseOrderId,
          difference: 'purchase order identity mismatch',
          requiredResolution: 'hold',
          message: 'The invoice names a different purchase order',
        }),
      );
    }
    if (
      invoice.purchaseOrderReference !== null &&
      invoice.purchaseOrderReference.trim() !== purchaseOrder.reference
    ) {
      discrepancies.push(
        discrepancy({
          ruleId: 'B-PO-001',
          sourceFields: ['invoice.purchaseOrderReference'],
          expected: purchaseOrder.reference,
          observed: invoice.purchaseOrderReference,
          difference: 'purchase order reference mismatch',
          requiredResolution: 'hold',
          message: 'The invoice purchase order reference does not match',
        }),
      );
    }
    if (
      invoice.supplierId !== null &&
      invoice.supplierId !== purchaseOrder.supplierId
    ) {
      discrepancies.push(
        discrepancy({
          ruleId: 'B-SUP-001',
          sourceFields: ['invoice.supplierId', 'purchaseOrder.supplierId'],
          expected: purchaseOrder.supplierId,
          observed: invoice.supplierId,
          difference: 'supplier mismatch',
          requiredResolution: 'hold',
          message: 'The invoice supplier does not own the purchase order',
        }),
      );
    }
  }

  const priorByProduct = new Map<string, bigint>();
  for (const prior of snapshot.priorInvoicedQuantities) {
    priorByProduct.set(
      prior.productId,
      (priorByProduct.get(prior.productId) ?? 0n) + BigInt(prior.quantity),
    );
  }

  const lines: ReconciliationLineResult[] = [];
  let expectedNetTotal = 0n;
  let expectedTaxTotal = 0n;
  let observedNetTotal = 0n;
  let observedTaxTotal = 0n;
  let observedGrossTotal = 0n;
  let allComparable = invoice.currency === 'EUR';

  for (const line of [...invoice.lines].sort(
    (left, right) => left.lineNumber - right.lineNumber,
  )) {
    const source = `invoice.lines[${line.lineNumber}]`;
    const missing: string[] = [];
    for (const field of [
      'quantity',
      'unitPriceMinor',
      'netMinor',
      'taxRateBp',
      'taxMinor',
      'grossMinor',
    ] as const) {
      if (line[field] === null) {
        missing.push(`${source}.${field}`);
      }
    }
    if (line.productId === null && line.sku === null) {
      missing.push(`${source}.product`);
    }
    if (missing.length > 0) {
      for (const field of missing) {
        missingFields.add(field);
      }
      allComparable = false;
      observedComplete = false;
      lines.push(
        lineResult({
          lineNumber: line.lineNumber,
          productId: line.productId,
          sku: line.sku,
          poLineId: null,
          status: 'missing',
          ruleIds: ['B-DATA-001'],
          orderedQuantity: null,
          receivedQuantity: null,
          priorInvoicedQuantity: null,
          candidateQuantity: line.quantity,
          totalInvoicedQuantity: null,
          expectedUnitPriceMinor: null,
          observedUnitPriceMinor: line.unitPriceMinor,
          unitPriceDifferenceMinor: null,
          expectedNetMinor: null,
          observedNetMinor: line.netMinor,
          netDifferenceMinor: null,
          expectedTaxMinor: null,
          observedTaxMinor: line.taxMinor,
          taxDifferenceMinor: null,
        }),
      );
      continue;
    }

    const quantity = BigInt(line.quantity as number);
    const unitPrice = BigInt(line.unitPriceMinor as string);
    const net = BigInt(line.netMinor as string);
    const tax = BigInt(line.taxMinor as string);
    const gross = BigInt(line.grossMinor as string);
    const taxRateBp = line.taxRateBp as number;
    const ruleIds: ReconciliationLineResult['ruleIds'][number][] = [];
    observedNetTotal += net;
    observedTaxTotal += tax;
    observedGrossTotal += gross;

    const matches =
      purchaseOrder === null
        ? []
        : line.productId !== null
          ? purchaseOrder.lines.filter(
              (candidate) => candidate.productId === line.productId,
            )
          : purchaseOrder.lines.filter((candidate) => candidate.sku === line.sku);

    if (purchaseOrder === null) {
      allComparable = false;
      lines.push(
        lineResult({
          lineNumber: line.lineNumber,
          productId: line.productId,
          sku: line.sku,
          poLineId: null,
          status: 'missing',
          ruleIds: ['B-PO-001'],
          orderedQuantity: null,
          receivedQuantity: null,
          priorInvoicedQuantity: null,
          candidateQuantity: line.quantity,
          totalInvoicedQuantity: null,
          expectedUnitPriceMinor: null,
          observedUnitPriceMinor: line.unitPriceMinor,
          unitPriceDifferenceMinor: null,
          expectedNetMinor: null,
          observedNetMinor: line.netMinor,
          netDifferenceMinor: null,
          expectedTaxMinor: null,
          observedTaxMinor: line.taxMinor,
          taxDifferenceMinor: null,
        }),
      );
      continue;
    }

    if (matches.length !== 1) {
      allComparable = false;
      const ruleId = 'B-PO-002' as const;
      discrepancies.push(
        discrepancy({
          ruleId,
          sourceFields: [
            line.productId !== null
              ? `${source}.productId`
              : `${source}.sku`,
          ],
          expected: 'exactly one exact purchase-order line',
          observed: matches.map((match) => match.lineId),
          difference: matches.length,
          requiredResolution: 'hold',
          message:
            matches.length === 0
              ? 'The invoice line product is not on the purchase order'
              : 'The invoice line product matches more than one purchase-order line',
        }),
      );
      lines.push(
        lineResult({
          lineNumber: line.lineNumber,
          productId: line.productId,
          sku: line.sku,
          poLineId: null,
          status: 'mismatch',
          ruleIds: [ruleId],
          orderedQuantity: null,
          receivedQuantity: null,
          priorInvoicedQuantity: null,
          candidateQuantity: line.quantity,
          totalInvoicedQuantity: null,
          expectedUnitPriceMinor: null,
          observedUnitPriceMinor: line.unitPriceMinor,
          unitPriceDifferenceMinor: null,
          expectedNetMinor: null,
          observedNetMinor: line.netMinor,
          netDifferenceMinor: null,
          expectedTaxMinor: null,
          observedTaxMinor: line.taxMinor,
          taxDifferenceMinor: null,
        }),
      );
      continue;
    }

    const poLine = matches[0]!;
    const expectedUnitPrice = BigInt(poLine.unitPriceMinor);
    const expectedNet = quantity * expectedUnitPrice;
    const expectedTax = halfUpTax(net, taxRateBp);
    const arithmeticNet = quantity * unitPrice;
    if (net !== arithmeticNet || gross !== net + tax) {
      ruleIds.push('B-ARITH-001');
      discrepancies.push(
        discrepancy({
          ruleId: 'B-ARITH-001',
          sourceFields: [
            `${source}.quantity`,
            `${source}.unitPriceMinor`,
            `${source}.netMinor`,
            `${source}.taxMinor`,
            `${source}.grossMinor`,
          ],
          expected: {
            netMinor: arithmeticNet.toString(),
            grossMinor: (net + tax).toString(),
          },
          observed: {
            netMinor: net.toString(),
            grossMinor: gross.toString(),
          },
          difference: (net - arithmeticNet).toString(),
          requiredResolution: 'correct_invoice',
          message:
            'Invoice line net does not equal quantity times price or gross does not equal net plus tax',
        }),
      );
    }

    const tolerance = evaluatePriceTolerance({
      observedUnitPriceMinor: unitPrice,
      expectedUnitPriceMinor: expectedUnitPrice,
      observedNetMinor: net,
      expectedNetMinor: expectedNet,
    });
    if (!tolerance.unitPriceWithinTolerance) {
      ruleIds.push('B-PRICE-001');
      discrepancies.push(
        discrepancy({
          ruleId: 'B-PRICE-001',
          sourceFields: [`${source}.unitPriceMinor`],
          expected: expectedUnitPrice.toString(),
          observed: unitPrice.toString(),
          difference: tolerance.unitPriceDifferenceMinor.toString(),
          requiredResolution: 'hold',
          message: 'Invoice unit price differs from the purchase-order price by more than one cent',
        }),
      );
    }
    if (!taxWithinTolerance(tax, expectedTax)) {
      ruleIds.push('B-TAX-001');
      discrepancies.push(
        discrepancy({
          ruleId: 'B-TAX-001',
          sourceFields: [`${source}.taxMinor`, `${source}.taxRateBp`],
          expected: expectedTax.toString(),
          observed: tax.toString(),
          difference: (tax - expectedTax).toString(),
          requiredResolution: 'hold',
          message: 'Invoice line tax differs from the half-up tax by more than one cent',
        }),
      );
    }

    const matchedProductId = poLine.productId;
    const priorInvoicedQuantity = priorByProduct.get(matchedProductId) ?? 0n;
    const totalInvoicedQuantity = priorInvoicedQuantity + quantity;
    if (totalInvoicedQuantity > BigInt(poLine.orderedQuantity)) {
      ruleIds.push('B-QTY-001');
      discrepancies.push(
        discrepancy({
          ruleId: 'B-QTY-001',
          sourceFields: [
            `${source}.quantity`,
            'purchaseOrder.lines[].orderedQuantity',
          ],
          expected: poLine.orderedQuantity,
          observed: Number(totalInvoicedQuantity),
          difference: Number(
            totalInvoicedQuantity - BigInt(poLine.orderedQuantity),
          ),
          requiredResolution: 'hold',
          message: 'Cumulative invoiced quantity exceeds the ordered quantity',
        }),
      );
    }
    if (totalInvoicedQuantity > BigInt(poLine.receivedQuantity)) {
      ruleIds.push('B-QTY-002');
      discrepancies.push(
        discrepancy({
          ruleId: 'B-QTY-002',
          sourceFields: [
            `${source}.quantity`,
            'purchaseOrder.lines[].receivedQuantity',
          ],
          expected: poLine.receivedQuantity,
          observed: Number(totalInvoicedQuantity),
          difference: Number(
            totalInvoicedQuantity - BigInt(poLine.receivedQuantity),
          ),
          requiredResolution: 'register_receipt',
          message: 'Cumulative invoiced quantity exceeds the received quantity',
        }),
      );
    }

    expectedNetTotal += expectedNet;
    expectedTaxTotal += expectedTax;

    const status: ReconciliationLineResult['status'] =
      ruleIds.length > 0
        ? 'mismatch'
        : tolerance.unitPriceDifferenceMinor !== 0n ||
            tax !== expectedTax
          ? 'tolerated'
          : 'ok';
    lines.push(
      lineResult({
        lineNumber: line.lineNumber,
        productId: matchedProductId,
        sku: poLine.sku,
        poLineId: poLine.lineId,
        status,
        ruleIds,
        orderedQuantity: poLine.orderedQuantity,
        receivedQuantity: poLine.receivedQuantity,
        priorInvoicedQuantity: Number(priorInvoicedQuantity),
        candidateQuantity: line.quantity,
        totalInvoicedQuantity: Number(totalInvoicedQuantity),
        expectedUnitPriceMinor: expectedUnitPrice.toString(),
        observedUnitPriceMinor: unitPrice.toString(),
        unitPriceDifferenceMinor: tolerance.unitPriceDifferenceMinor.toString(),
        expectedNetMinor: expectedNet.toString(),
        observedNetMinor: net.toString(),
        netDifferenceMinor: tolerance.netDifferenceMinor.toString(),
        expectedTaxMinor: expectedTax.toString(),
        observedTaxMinor: tax.toString(),
        taxDifferenceMinor: (tax - expectedTax).toString(),
      }),
    );
  }

  const headerNet = parseMoney(invoice.netMinor);
  const headerTax = parseMoney(invoice.taxMinor);
  const headerGross = parseMoney(invoice.grossMinor);
  if (
    observedComplete &&
    headerNet !== null &&
    headerTax !== null &&
    headerGross !== null
  ) {
    if (
      headerNet !== observedNetTotal ||
      headerTax !== observedTaxTotal ||
      headerGross !== observedGrossTotal
    ) {
      discrepancies.push(
        discrepancy({
          ruleId: 'B-ARITH-002',
          sourceFields: [
            'invoice.netMinor',
            'invoice.taxMinor',
            'invoice.grossMinor',
          ],
          expected: {
            netMinor: observedNetTotal.toString(),
            taxMinor: observedTaxTotal.toString(),
            grossMinor: observedGrossTotal.toString(),
          },
          observed: {
            netMinor: headerNet.toString(),
            taxMinor: headerTax.toString(),
            grossMinor: headerGross.toString(),
          },
          difference: (headerNet - observedNetTotal).toString(),
          requiredResolution: 'correct_invoice',
          message: 'Invoice header totals do not equal the exact line totals',
        }),
      );
    }
  }

  const expectedGrossTotal = expectedNetTotal + expectedTaxTotal;
  let totals: ReconciliationTotals;
  if (allComparable && headerNet !== null && headerTax !== null && headerGross !== null) {
    const netDifference = headerNet - expectedNetTotal;
    if (abs(netDifference) > NET_TOLERANCE_MINOR) {
      discrepancies.push(
        discrepancy({
          ruleId: 'B-NET-001',
          sourceFields: [
            'invoice.netMinor',
            'purchaseOrder.lines[].unitPriceMinor',
          ],
          expected: expectedNetTotal.toString(),
          observed: headerNet.toString(),
          difference: netDifference.toString(),
          requiredResolution: 'hold',
          message: 'Absolute invoice net difference exceeds EUR 1.00',
        }),
      );
    }
    totals = {
      expectedNetMinor: expectedNetTotal.toString(),
      observedNetMinor: headerNet.toString(),
      netDifferenceMinor: netDifference.toString(),
      expectedTaxMinor: expectedTaxTotal.toString(),
      observedTaxMinor: headerTax.toString(),
      taxDifferenceMinor: (headerTax - expectedTaxTotal).toString(),
      expectedGrossMinor: expectedGrossTotal.toString(),
      observedGrossMinor: headerGross.toString(),
      grossDifferenceMinor: (headerGross - expectedGrossTotal).toString(),
    };
  } else {
    totals = {
      expectedNetMinor: null,
      observedNetMinor: invoice.netMinor,
      netDifferenceMinor: null,
      expectedTaxMinor: null,
      observedTaxMinor: invoice.taxMinor,
      taxDifferenceMinor: null,
      expectedGrossMinor: null,
      observedGrossMinor: invoice.grossMinor,
      grossDifferenceMinor: null,
    };
  }

  if (missingFields.size > 0) {
    discrepancies.push(
      discrepancy({
        ruleId: 'B-DATA-001',
        sourceFields: [...missingFields].sort(),
        expected: 'complete invoice identity, money and line fields',
        observed: [...missingFields].sort(),
        difference: missingFields.size,
        requiredResolution: 'provide_missing_data',
        message: 'Required invoice data is missing; missing values are not treated as zero',
      }),
    );
  }

  const sortedDiscrepancies = discrepancies.sort((left, right) => {
    const ruleOrder = left.ruleId.localeCompare(right.ruleId);
    if (ruleOrder !== 0) {
      return ruleOrder;
    }
    return left.sourceFields
      .join(',')
      .localeCompare(right.sourceFields.join(','));
  });
  const report = {
    ruleVersion: RECONCILIATION_RULE_VERSION,
    invoiceNumber: {
      original: normalizedNumber?.original ?? null,
      normalized: normalizedNumber?.normalized ?? null,
      identityKey: normalizedNumber?.identityKey ?? null,
    },
    supplierId: invoice.supplierId,
    purchaseOrderId: purchaseOrder?.id ?? null,
    purchaseOrderVersion: purchaseOrder?.version ?? null,
    currency: invoice.currency,
    outcome:
      sortedDiscrepancies.length > 0
        ? ('hold' as const)
        : ('reconciled' as const),
    priorInvoicedTotalMinor: snapshot.priorInvoicedTotalMinor,
    totals,
    lines,
    discrepancies: sortedDiscrepancies,
    duplicateIdentityInvoiceIds: [...duplicates.identityInvoiceIds],
    duplicateDocumentInvoiceIds: [...duplicates.documentInvoiceIds],
    missingFields: [...missingFields].sort(),
  };
  return ReconciliationResultSchema.parse({
    ruleVersion: RECONCILIATION_RULE_VERSION,
    inputHash: canonicalJsonSha256(snapshot),
    reportHash: canonicalJsonSha256(report),
    report,
  });
}
