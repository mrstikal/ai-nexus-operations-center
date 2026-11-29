import { randomUUID } from 'node:crypto';
import type { CreateCreditNoteDraftPayload } from '@nexus/contracts';
import { ProblemException } from '../auth.js';
import type {
  CommandContext,
  CommandEffect,
  CommandOutboxEvent,
} from './transaction.js';

interface InvoiceRow {
  id: string;
  reference: string;
  supplier_id: string;
  purchase_order_id: string | null;
  status: string;
  net_minor: string;
  version: number;
}

interface InvoiceLineRow {
  product_id: string;
  quantity: number;
  net_minor: string;
}

interface PurchaseOrderRow {
  reference: string;
  supplier_id: string;
  status: string;
}

interface PurchaseOrderLineRow {
  product_id: string;
  unit_price_minor: string;
}

interface SupplierRow {
  status: string;
  version: number;
}

interface TotalRow {
  total: string;
}

function conflict(message: string): ProblemException {
  return new ProblemException('CONFLICT', message);
}

/**
 * Create one finance-approved credit-note draft from an invoice discrepancy.
 * The simulator independently recomputes the maximum net overbilling from its
 * invoice/purchase-order records (never trusting the report hash or a supplied
 * flag), subtracts prior drafts and stores a `draft` document only. It does not
 * issue a credit, refund, pay, change an invoice/ledger, stock or money.
 */
export async function executeCreditNoteDraft(
  context: CommandContext,
  payload: CreateCreditNoteDraftPayload,
): Promise<CommandEffect> {
  const invoiceId = payload.invoiceId.toLowerCase();
  const invoiceBase = context.baseExpectedVersions.find(
    (candidate) =>
      candidate.type === 'invoice' &&
      candidate.id.toLowerCase() === invoiceId,
  );
  if (!invoiceBase) {
    throw new ProblemException(
      'STALE_STATE',
      'A base expected version for the invoice is required',
    );
  }

  const invoiceResult = await context.client.query<InvoiceRow>(
    `SELECT id, reference, supplier_id, purchase_order_id, status, net_minor, version
     FROM enterprise.invoices
     WHERE sandbox_id = $1 AND id = $2`,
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
    throw new ProblemException(
      'STALE_STATE',
      'Invoice has changed since the approved credit draft',
    );
  }
  if (invoice.status === 'void') {
    throw conflict('A void invoice cannot receive a credit-note draft');
  }
  if (invoice.purchase_order_id === null) {
    throw conflict(
      'The invoice has no purchase order, so a discrepancy cannot be verified',
    );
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
  const supplierBase = context.baseExpectedVersions.find(
    (candidate) => candidate.type === 'supplier',
  );
  if (supplierBase) {
    if (supplierBase.id.toLowerCase() !== invoice.supplier_id.toLowerCase()) {
      throw conflict('Credit draft supplier does not match the approved supplier');
    }
    if (supplierBase.version !== supplier.version) {
      throw new ProblemException(
        'STALE_STATE',
        'Supplier has changed since the approved credit draft',
      );
    }
  }

  const orderResult = await context.client.query<PurchaseOrderRow>(
    `SELECT reference, supplier_id, status FROM enterprise.purchase_orders
     WHERE sandbox_id = $1 AND id = $2`,
    [context.sandboxId, invoice.purchase_order_id],
  );
  const order = orderResult.rows[0];
  if (!order) {
    throw new ProblemException('NOT_FOUND', 'Invoice purchase order was not found');
  }
  if (order.supplier_id !== invoice.supplier_id) {
    throw conflict('Invoice purchase order belongs to another supplier');
  }
  if (order.status === 'cancelled') {
    throw conflict('Invoice purchase order is cancelled');
  }

  const invoiceLines = await context.client.query<InvoiceLineRow>(
    `SELECT product_id, quantity, net_minor
     FROM enterprise.invoice_lines
     WHERE sandbox_id = $1 AND invoice_id = $2
     ORDER BY line_number`,
    [context.sandboxId, invoice.id],
  );
  if (invoiceLines.rows.length === 0) {
    throw conflict('The invoice has no lines to verify');
  }
  const orderLines = await context.client.query<PurchaseOrderLineRow>(
    `SELECT product_id, unit_price_minor
     FROM enterprise.purchase_order_lines
     WHERE sandbox_id = $1 AND purchase_order_id = $2`,
    [context.sandboxId, invoice.purchase_order_id],
  );
  const unitPriceByProduct = new Map(
    orderLines.rows.map((line) => [line.product_id, BigInt(line.unit_price_minor)]),
  );
  let expectedNet = 0n;
  for (const line of invoiceLines.rows) {
    const unitPrice = unitPriceByProduct.get(line.product_id);
    if (unitPrice === undefined) {
      throw conflict(
        'An invoice line product is not part of the purchase order, so the discrepancy is ambiguous',
      );
    }
    expectedNet += BigInt(line.quantity) * unitPrice;
  }
  const actualNet = BigInt(invoice.net_minor);
  const discrepancy = actualNet > expectedNet ? actualNet - expectedNet : 0n;

  const priorResult = await context.client.query<TotalRow>(
    `SELECT COALESCE(sum(amount_minor), 0)::text AS total
     FROM enterprise.credit_note_drafts
     WHERE sandbox_id = $1 AND invoice_id = $2 AND status = 'draft'`,
    [context.sandboxId, invoice.id],
  );
  const prior = BigInt(priorResult.rows[0]?.total ?? '0');
  const remaining = discrepancy > prior ? discrepancy - prior : 0n;
  let amount: bigint;
  try {
    amount = BigInt(payload.amountMinor);
  } catch {
    throw new ProblemException('VALIDATION_FAILED', 'amountMinor must be an integer');
  }
  if (amount <= 0n) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'amountMinor must be a positive integer',
    );
  }
  if (amount > remaining) {
    throw conflict(
      `Credit draft amount exceeds the remaining verified discrepancy (${remaining.toString()} minor)`,
    );
  }

  const draftId = randomUUID();
  await context.client.query(
    `INSERT INTO enterprise.credit_note_drafts
       (id, sandbox_id, invoice_id, supplier_id, purchase_order_id, status,
        amount_minor, eligible_discrepancy_minor, reason, report_id, report_hash,
        version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7, $8, $9, $10, 1,
             clock_timestamp(), clock_timestamp())`,
    [
      draftId,
      context.sandboxId,
      invoice.id,
      invoice.supplier_id,
      invoice.purchase_order_id,
      amount.toString(),
      remaining.toString(),
      payload.reason,
      payload.reportId,
      payload.reportHash,
    ],
  );

  const outboxEvents: CommandOutboxEvent[] = [
    {
      eventType: 'enterprise.invoice.changed.v1',
      aggregateType: 'credit_note_draft',
      aggregateId: draftId,
      aggregateVersion: 1,
      payload: {
        entityType: 'credit_note_draft',
        entityId: draftId,
        version: 1,
        changedFields: ['draft'],
      },
    },
  ];

  return {
    resultEntityType: 'credit_note_draft',
    resultEntityId: draftId,
    resultEntityVersion: 1,
    entityChanges: [
      {
        entityType: 'credit_note_draft',
        id: draftId,
        beforeVersion: null,
        afterVersion: 1,
      },
    ],
    outboxEvents,
  };
}
