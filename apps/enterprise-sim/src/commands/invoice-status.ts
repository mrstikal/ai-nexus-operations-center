import type {
  HoldInvoicePayload,
  MarkInvoiceReconciledPayload,
} from '@nexus/contracts';
import { ProblemException } from '../auth.js';
import type {
  CommandContext,
  CommandEffect,
  CommandOutboxEvent,
} from './transaction.js';

type InvoiceStatusPayload =
  | MarkInvoiceReconciledPayload
  | HoldInvoicePayload;

interface InvoiceRow {
  id: string;
  reference: string;
  supplier_id: string;
  purchase_order_id: string | null;
  status: string;
  currency: string;
  net_minor: string;
  tax_minor: string;
  gross_minor: string;
  version: number;
}

interface InvoiceLineTotalsRow {
  line_count: string;
  net_minor: string;
  tax_minor: string;
  gross_minor: string;
}

interface SupplierRow {
  status: string;
  version: number;
}

interface PurchaseOrderRow {
  supplier_id: string;
  status: string;
}

interface CountRow {
  count: string;
}

interface InvoiceLineRow {
  product_id: string;
  quantity: number;
  unit_price_minor: string;
  net_minor: string;
  tax_rate_bp: number;
  tax_minor: string;
  gross_minor: string;
}

interface PurchaseOrderLineRow {
  product_id: string;
  ordered_quantity: number;
  received_quantity: number;
  unit_price_minor: string;
}

interface PriorQuantityRow {
  product_id: string;
  quantity: string;
}

function conflict(message: string): ProblemException {
  return new ProblemException('CONFLICT', message);
}

function stale(message: string): ProblemException {
  return new ProblemException('STALE_STATE', message);
}

function invalid(message: string): ProblemException {
  return new ProblemException('VALIDATION_FAILED', message);
}

function sameMoney(left: string, right: string): boolean {
  try {
    return BigInt(left) === BigInt(right);
  } catch {
    return false;
  }
}

function boundedReportLineCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 999) {
    throw invalid('report.lineCount is not a bounded invoice line count');
  }
  return value;
}

function minor(value: string): bigint {
  return BigInt(value);
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function halfUpTax(netMinor: bigint, taxRateBp: number): bigint {
  return (netMinor * BigInt(taxRateBp) + 5_000n) / 10_000n;
}

/**
 * Independently recheck the mandatory reconciliation rules before a finance
 * disposition can mark an invoice reconciled. The report is evidence, not an
 * authority: price tolerance, net/tax tolerance, arithmetic and cumulative
 * ordered/received quantities are recomputed from the simulator's own rows.
 */
async function assertReconciledRules(
  context: CommandContext,
  invoice: InvoiceRow,
): Promise<void> {
  if (invoice.purchase_order_id === null) {
    throw conflict('A reconciled invoice requires a purchase order');
  }
  const lineResult = await context.client.query<InvoiceLineRow>(
    `SELECT product_id, quantity, unit_price_minor, net_minor, tax_rate_bp,
            tax_minor, gross_minor
     FROM enterprise.invoice_lines
     WHERE sandbox_id = $1 AND invoice_id = $2
     ORDER BY line_number`,
    [context.sandboxId, invoice.id],
  );
  if (lineResult.rows.length === 0) {
    throw conflict('A reconciled invoice requires invoice lines');
  }
  const poLineResult = await context.client.query<PurchaseOrderLineRow>(
    `SELECT product_id, ordered_quantity, received_quantity, unit_price_minor
     FROM enterprise.purchase_order_lines
     WHERE sandbox_id = $1 AND purchase_order_id = $2`,
    [context.sandboxId, invoice.purchase_order_id],
  );
  const poLinesByProduct = new Map<string, PurchaseOrderLineRow[]>();
  for (const line of poLineResult.rows) {
    const bucket = poLinesByProduct.get(line.product_id) ?? [];
    bucket.push(line);
    poLinesByProduct.set(line.product_id, bucket);
  }
  const expectedNetByProduct = new Map<string, bigint>();
  let expectedNetTotal = 0n;
  for (const line of lineResult.rows) {
    const matches = poLinesByProduct.get(line.product_id) ?? [];
    if (matches.length !== 1) {
      throw conflict(
        'An invoice line does not match exactly one purchase-order line',
      );
    }
    const poLine = matches[0]!;
    const unitPrice = minor(line.unit_price_minor);
    const expectedUnitPrice = minor(poLine.unit_price_minor);
    if (abs(unitPrice - expectedUnitPrice) > 1n) {
      throw conflict(
        'An invoice unit price differs from its purchase-order price by more than one cent',
      );
    }
    const quantity = BigInt(line.quantity);
    const net = minor(line.net_minor);
    const tax = minor(line.tax_minor);
    const gross = minor(line.gross_minor);
    const arithmeticNet = quantity * unitPrice;
    if (net !== arithmeticNet || gross !== net + tax) {
      throw conflict(
        'An invoice line is not arithmetically consistent',
      );
    }
    if (
      abs(tax - halfUpTax(net, line.tax_rate_bp)) > 1n
    ) {
      throw conflict(
        'An invoice line tax differs from the recomputed tax by more than one cent',
      );
    }
    const expectedNet = quantity * expectedUnitPrice;
    expectedNetTotal += expectedNet;
    expectedNetByProduct.set(
      line.product_id,
      (expectedNetByProduct.get(line.product_id) ?? 0n) + expectedNet,
    );
  }
  const observedNetTotal = minor(invoice.net_minor);
  if (abs(observedNetTotal - expectedNetTotal) > 100n) {
    throw conflict(
      'The invoice net total differs from the purchase-order total by more than EUR 1.00',
    );
  }

  const priorResult = await context.client.query<PriorQuantityRow>(
    `SELECT il.product_id, COALESCE(sum(il.quantity), 0)::text AS quantity
     FROM enterprise.invoice_lines AS il
     JOIN enterprise.invoices AS i
       ON i.sandbox_id = il.sandbox_id AND i.id = il.invoice_id
     WHERE i.sandbox_id = $1
       AND i.purchase_order_id = $2
       AND i.status <> 'void'
       AND i.id <> $3
     GROUP BY il.product_id`,
    [context.sandboxId, invoice.purchase_order_id, invoice.id],
  );
  const priorByProduct = new Map(
    priorResult.rows.map((row) => [row.product_id, minor(row.quantity)]),
  );
  const candidateByProduct = new Map<string, bigint>();
  for (const line of lineResult.rows) {
    candidateByProduct.set(
      line.product_id,
      (candidateByProduct.get(line.product_id) ?? 0n) +
        BigInt(line.quantity),
    );
  }
  for (const [productId, candidate] of candidateByProduct) {
    const total = (priorByProduct.get(productId) ?? 0n) + candidate;
    const poLines = poLinesByProduct.get(productId) ?? [];
    const ordered = poLines.reduce(
      (sum, line) => sum + BigInt(line.ordered_quantity),
      0n,
    );
    const received = poLines.reduce(
      (sum, line) => sum + BigInt(line.received_quantity),
      0n,
    );
    if (total > ordered) {
      throw conflict(
        'Cumulative invoiced quantity exceeds the ordered quantity',
      );
    }
    if (total > received) {
      throw conflict(
        'Cumulative invoiced quantity exceeds the received quantity',
      );
    }
  }
}

/**
 * Apply a finance-approved invoice disposition. The command independently
 * re-reads the invoice, its lines and purchase-order facts, requires the
 * bounded report snapshot to match current storage, and allows only
 * staged -> reconciled/on_hold. It never pays, deletes or re-registers an
 * invoice; the Nexus report id/hash are evidence references, not authority.
 */
export async function executeInvoiceStatus(
  context: CommandContext,
  payload: InvoiceStatusPayload,
): Promise<CommandEffect> {
  const invoiceId = payload.invoiceId.toLowerCase();
  const invoiceBase = context.baseExpectedVersions.find(
    (candidate) =>
      candidate.type === 'invoice' &&
      candidate.id.toLowerCase() === invoiceId,
  );
  if (!invoiceBase) {
    throw stale('A base expected version for the invoice is required');
  }
  boundedReportLineCount(payload.report.lineCount);

  const invoiceResult = await context.client.query<InvoiceRow>(
    `SELECT id, reference, supplier_id, purchase_order_id, status, currency,
            net_minor, tax_minor, gross_minor, version
     FROM enterprise.invoices
     WHERE sandbox_id = $1 AND id = $2
     FOR UPDATE`,
    [context.sandboxId, invoiceId],
  );
  const invoice = invoiceResult.rows[0];
  if (!invoice) {
    throw new ProblemException('NOT_FOUND', 'Invoice was not found');
  }
  if (
    invoice.version !== invoiceBase.version ||
    (invoiceBase.reference !== null && invoiceBase.reference !== invoice.reference)
  ) {
    throw stale('Invoice has changed since the approved disposition');
  }
  if (invoice.status !== 'staged') {
    throw conflict('Invoice is not staged for a new disposition');
  }
  if (invoice.currency !== 'EUR') {
    throw conflict('Invoice currency is not EUR');
  }

  const snapshot = payload.report;
  if (snapshot.supplierId.toLowerCase() !== invoice.supplier_id.toLowerCase()) {
    throw conflict('The report supplier does not match the stored invoice');
  }
  const snapshotOrderId = snapshot.purchaseOrderId?.toLowerCase() ?? null;
  const invoiceOrderId = invoice.purchase_order_id?.toLowerCase() ?? null;
  if (snapshotOrderId !== invoiceOrderId) {
    throw conflict(
      'The report purchase order does not match the stored invoice',
    );
  }
  if (snapshot.invoiceVersion !== invoice.version) {
    throw stale('The report invoice version does not match the stored invoice');
  }
  if (
    snapshot.currency !== invoice.currency ||
    !sameMoney(snapshot.netMinor, invoice.net_minor) ||
    !sameMoney(snapshot.taxMinor, invoice.tax_minor) ||
    !sameMoney(snapshot.grossMinor, invoice.gross_minor)
  ) {
    throw conflict(
      'The report invoice money or currency does not match the stored invoice',
    );
  }

  const totalsResult = await context.client.query<InvoiceLineTotalsRow>(
    `SELECT count(*)::text AS line_count,
            COALESCE(sum(net_minor), 0)::bigint::text AS net_minor,
            COALESCE(sum(tax_minor), 0)::bigint::text AS tax_minor,
            COALESCE(sum(gross_minor), 0)::bigint::text AS gross_minor
     FROM enterprise.invoice_lines
     WHERE sandbox_id = $1 AND invoice_id = $2`,
    [context.sandboxId, invoice.id],
  );
  const totals = totalsResult.rows[0];
  if (!totals) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Invoice line totals are unavailable',
    );
  }
  if (
    !sameMoney(totals.net_minor, invoice.net_minor) ||
    !sameMoney(totals.tax_minor, invoice.tax_minor) ||
    !sameMoney(totals.gross_minor, invoice.gross_minor)
  ) {
    throw conflict('Stored invoice totals do not equal their line totals');
  }
  if (BigInt(totals.line_count) !== BigInt(snapshot.lineCount)) {
    throw conflict('The report line count does not match the stored invoice');
  }

  const supplierResult = await context.client.query<SupplierRow>(
    `SELECT status, version FROM enterprise.suppliers
     WHERE sandbox_id = $1 AND id = $2`,
    [context.sandboxId, invoice.supplier_id],
  );
  const supplier = supplierResult.rows[0];
  if (!supplier) {
    throw new ProblemException('NOT_FOUND', 'Invoice supplier was not found');
  }
  if (supplier.status !== 'active') {
    throw conflict('Invoice supplier is not active');
  }

  if (invoice.purchase_order_id !== null) {
    const orderResult = await context.client.query<PurchaseOrderRow>(
      `SELECT supplier_id, status FROM enterprise.purchase_orders
       WHERE sandbox_id = $1 AND id = $2`,
      [context.sandboxId, invoice.purchase_order_id],
    );
    const order = orderResult.rows[0];
    if (!order) {
      throw new ProblemException(
        'NOT_FOUND',
        'Invoice purchase order was not found',
      );
    }
    if (order.supplier_id !== invoice.supplier_id) {
      throw conflict('Invoice purchase order belongs to another supplier');
    }
    if (order.status === 'cancelled') {
      throw conflict('Invoice purchase order is cancelled');
    }
    const outsideOrder = await context.client.query<CountRow>(
      `SELECT count(*)::text AS count
       FROM enterprise.invoice_lines il
       WHERE il.sandbox_id = $1 AND il.invoice_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM enterprise.purchase_order_lines pol
           WHERE pol.sandbox_id = il.sandbox_id
             AND pol.purchase_order_id = $3
             AND pol.product_id = il.product_id
         )`,
      [context.sandboxId, invoice.id, invoice.purchase_order_id],
    );
    if (outsideOrder.rows[0]?.count !== '0') {
      throw conflict(
        'An invoice line product is not part of its purchase order',
      );
    }
  }

  if (payload.kind === 'enterprise.mark_invoice_reconciled') {
    await assertReconciledRules(context, invoice);
  }

  const nextStatus =
    payload.kind === 'enterprise.hold_invoice' ? 'on_hold' : 'reconciled';
  const holdReason =
    payload.kind === 'enterprise.hold_invoice' ? payload.reason : null;
  const update = await context.client.query<{ version: number }>(
    `UPDATE enterprise.invoices
     SET status = $3, hold_reason = $4, version = version + 1,
         updated_at = clock_timestamp()
     WHERE sandbox_id = $1 AND id = $2 AND version = $5
     RETURNING version`,
    [context.sandboxId, invoice.id, nextStatus, holdReason, invoice.version],
  );
  const afterVersion = update.rows[0]?.version;
  if (afterVersion === undefined) {
    throw stale('Invoice changed during the command');
  }

  const changedFields =
    holdReason === null ? ['status'] : ['status', 'hold_reason'];
  const outboxEvents: CommandOutboxEvent[] = [
    {
      eventType: 'enterprise.invoice.changed.v1',
      aggregateType: 'invoice',
      aggregateId: invoice.id,
      aggregateVersion: afterVersion,
      payload: {
        entityType: 'invoice',
        entityId: invoice.id,
        version: afterVersion,
        changedFields,
        status: nextStatus,
        ...(holdReason === null ? {} : { holdReason }),
        reportId: payload.reportId,
        reportHash: payload.reportHash,
      },
    },
  ];

  return {
    resultEntityType: 'invoice',
    resultEntityId: invoice.id,
    resultEntityVersion: afterVersion,
    entityChanges: [
      {
        entityType: 'invoice',
        id: invoice.id,
        beforeVersion: invoice.version,
        afterVersion,
      },
    ],
    outboxEvents,
  };
}
