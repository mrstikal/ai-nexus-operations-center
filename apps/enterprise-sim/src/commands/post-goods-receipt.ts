import { randomUUID } from 'node:crypto';
import {
  normalizeDocumentNumber,
  type EnterpriseCommandEntityChange,
  type PostGoodsReceiptPayload,
} from '@nexus/contracts';
import { ProblemException } from '../auth.js';
import type {
  CommandContext,
  CommandEffect,
  CommandOutboxEvent,
} from './transaction.js';

const deliveryReferencePattern = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$/;

interface PurchaseOrderRow {
  id: string;
  reference: string;
  supplier_id: string;
  status: string;
  version: number;
}

interface PurchaseOrderLineRow {
  id: string;
  line_number: number;
  product_id: string;
  ordered_quantity: number;
  received_quantity: number;
  version: number;
}

interface DeliveryRow {
  id: string;
  status: string;
  purchase_order_id: string;
  supplier_id: string;
  version: number;
}

interface DeliveryLineRow {
  id: string;
  product_id: string;
  quantity: number;
}

interface InventoryRow {
  id: string;
  product_id: string;
  on_hand_quantity: number;
  version: number;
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

function aggregateByProduct(
  entries: readonly { readonly productId: string; readonly quantity: number }[],
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    totals.set(entry.productId, (totals.get(entry.productId) ?? 0) + entry.quantity);
  }
  return totals;
}

/**
 * Post a finance-approved delivery note exactly once. The command creates or
 * promotes the delivery identity, adds the received quantity to the purchase
 * order lines and on-hand inventory, and records the receipt/outbox rows in the
 * same transaction. It never marks an invoice or moves money (F32/F33).
 */
export async function executePostGoodsReceipt(
  context: CommandContext,
  payload: PostGoodsReceiptPayload,
): Promise<CommandEffect> {
  if (!deliveryReferencePattern.test(payload.deliveryReference)) {
    throw invalid('deliveryReference is not a bounded delivery identity');
  }
  let normalizedReference: string;
  try {
    normalizedReference = normalizeDocumentNumber(payload.deliveryReference);
  } catch {
    throw invalid('deliveryReference cannot be normalized');
  }

  const requested = new Map<string, number>();
  for (const line of payload.lines) {
    const lineId = line.lineId.toLowerCase();
    if (requested.has(lineId)) {
      throw invalid('Receipt lines must not repeat a purchase-order line');
    }
    requested.set(lineId, line.quantity);
  }

  const purchaseOrderId = payload.purchaseOrderId.toLowerCase();
  const purchaseOrderBase = context.baseExpectedVersions.find(
    (candidate) =>
      candidate.type === 'purchase_order' &&
      candidate.id.toLowerCase() === purchaseOrderId,
  );
  if (!purchaseOrderBase) {
    throw stale('A base expected version for the purchase order is required');
  }

  const purchaseOrderResult = await context.client.query<PurchaseOrderRow>(
    `SELECT id, reference, supplier_id, status, version
     FROM enterprise.purchase_orders
     WHERE sandbox_id = $1 AND id = $2
     FOR UPDATE`,
    [context.sandboxId, purchaseOrderId],
  );
  const purchaseOrder = purchaseOrderResult.rows[0];
  if (!purchaseOrder) {
    throw new ProblemException('NOT_FOUND', 'Purchase order was not found');
  }
  if (purchaseOrder.status === 'cancelled') {
    throw conflict('Purchase order is cancelled');
  }
  if (
    purchaseOrder.version !== purchaseOrderBase.version ||
    (purchaseOrderBase.reference !== null &&
      purchaseOrderBase.reference !== purchaseOrder.reference)
  ) {
    throw stale('Purchase order has changed since the approved receipt');
  }

  const lineResult = await context.client.query<PurchaseOrderLineRow>(
    `SELECT id, line_number, product_id, ordered_quantity, received_quantity, version
     FROM enterprise.purchase_order_lines
     WHERE sandbox_id = $1 AND purchase_order_id = $2
     ORDER BY line_number
     FOR UPDATE`,
    [context.sandboxId, payload.purchaseOrderId],
  );
  const linesById = new Map(lineResult.rows.map((row) => [row.id, row]));
  const receiptLines: Array<{
    readonly line: PurchaseOrderLineRow;
    readonly quantity: number;
  }> = [];
  for (const requestedLine of payload.lines) {
    const line = linesById.get(requestedLine.lineId.toLowerCase());
    if (!line) {
      throw conflict('A receipt line does not belong to the purchase order');
    }
    const unreceived = line.ordered_quantity - line.received_quantity;
    if (requestedLine.quantity > unreceived) {
      throw conflict(
        'Receipt quantity exceeds the unreceived purchase-order quantity',
      );
    }
    receiptLines.push({ line, quantity: requestedLine.quantity });
  }
  receiptLines.sort(
    (left, right) => left.line.line_number - right.line.line_number,
  );

  const expectedByProduct = aggregateByProduct(
    receiptLines.map((entry) => ({
      productId: entry.line.product_id,
      quantity: entry.quantity,
    })),
  );

  const deliveryResult = await context.client.query<DeliveryRow>(
    `SELECT id, status, purchase_order_id, supplier_id, version
     FROM enterprise.deliveries
     WHERE sandbox_id = $1 AND supplier_id = $2 AND normalized_reference = $3
     FOR UPDATE`,
    [context.sandboxId, purchaseOrder.supplier_id, normalizedReference],
  );
  const existingDelivery = deliveryResult.rows[0];
  let deliveryId: string;
  let deliveryVersion: number;
  const entityChanges: EnterpriseCommandEntityChange[] = [];

  if (existingDelivery) {
    if (existingDelivery.purchase_order_id !== purchaseOrder.id) {
      throw conflict(
        'The delivery identity is bound to a different purchase order',
      );
    }
    if (existingDelivery.status === 'registered') {
      throw conflict('The delivery has already been registered');
    }
    if (existingDelivery.status === 'void') {
      throw conflict('The delivery identity is void');
    }
    const stagedLineResult = await context.client.query<DeliveryLineRow>(
      `SELECT id, product_id, quantity
       FROM enterprise.delivery_lines
       WHERE sandbox_id = $1 AND delivery_id = $2
       ORDER BY line_number`,
      [context.sandboxId, existingDelivery.id],
    );
    const stagedByProduct = aggregateByProduct(
      stagedLineResult.rows.map((row) => ({
        productId: row.product_id,
        quantity: row.quantity,
      })),
    );
    const products = new Set([
      ...stagedByProduct.keys(),
      ...expectedByProduct.keys(),
    ]);
    for (const productId of products) {
      if (stagedByProduct.get(productId) !== expectedByProduct.get(productId)) {
        throw conflict(
          'The staged delivery note does not match the approved receipt quantities',
        );
      }
    }
    const updated = await context.client.query<{ version: number }>(
      `UPDATE enterprise.deliveries
       SET status = 'registered', version = version + 1, updated_at = clock_timestamp()
       WHERE sandbox_id = $1 AND id = $2 AND version = $3
       RETURNING version`,
      [context.sandboxId, existingDelivery.id, existingDelivery.version],
    );
    const afterVersion = updated.rows[0]?.version;
    if (afterVersion === undefined) {
      throw stale('Delivery changed during the command');
    }
    deliveryId = existingDelivery.id;
    deliveryVersion = afterVersion;
    entityChanges.push({
      entityType: 'delivery',
      id: deliveryId,
      beforeVersion: existingDelivery.version,
      afterVersion,
    });
  } else {
    deliveryId = randomUUID();
    deliveryVersion = 1;
    await context.client.query(
      `INSERT INTO enterprise.deliveries
         (id, sandbox_id, reference, normalized_reference, supplier_id,
          purchase_order_id, status, delivery_date, document_key_sha256, version,
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'registered', $7, NULL, 1,
               clock_timestamp(), clock_timestamp())`,
      [
        deliveryId,
        context.sandboxId,
        payload.deliveryReference,
        normalizedReference,
        purchaseOrder.supplier_id,
        purchaseOrder.id,
        context.businessEffectiveAt,
      ],
    );
    entityChanges.push({
      entityType: 'delivery',
      id: deliveryId,
      beforeVersion: null,
      afterVersion: 1,
    });
    for (const { line, quantity } of receiptLines) {
      const deliveryLineId = randomUUID();
      await context.client.query(
        `INSERT INTO enterprise.delivery_lines
           (id, sandbox_id, delivery_id, line_number, product_id, quantity,
            version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 1, clock_timestamp(), clock_timestamp())`,
        [
          deliveryLineId,
          context.sandboxId,
          deliveryId,
          line.line_number,
          line.product_id,
          quantity,
        ],
      );
      entityChanges.push({
        entityType: 'delivery_line',
        id: deliveryLineId,
        beforeVersion: null,
        afterVersion: 1,
      });
    }
  }

  const outboxEvents: CommandOutboxEvent[] = [];
  const receivedByLine = new Map<string, number>();
  for (const { line, quantity } of receiptLines) {
    const updated = await context.client.query<{ version: number }>(
      `UPDATE enterprise.purchase_order_lines
       SET received_quantity = received_quantity + $4,
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE sandbox_id = $1 AND id = $2 AND version = $3
       RETURNING version`,
      [context.sandboxId, line.id, line.version, quantity],
    );
    const afterVersion = updated.rows[0]?.version;
    if (afterVersion === undefined) {
      throw stale('Purchase-order line changed during the command');
    }
    receivedByLine.set(line.id, line.received_quantity + quantity);
    entityChanges.push({
      entityType: 'purchase_order_line',
      id: line.id,
      beforeVersion: line.version,
      afterVersion,
    });
  }

  const inventoryProductIds = [...expectedByProduct.keys()].sort();
  for (const productId of inventoryProductIds) {
    const quantity = expectedByProduct.get(productId) ?? 0;
    const inventoryResult = await context.client.query<InventoryRow>(
      `SELECT id, product_id, on_hand_quantity, version
       FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2
       FOR UPDATE`,
      [context.sandboxId, productId],
    );
    const inventory = inventoryResult.rows[0];
    if (!inventory) {
      throw new ProblemException('NOT_FOUND', 'Inventory was not found for a product');
    }
    if (inventory.on_hand_quantity + quantity > 1_000_000) {
      throw conflict('Receipt would exceed the on-hand inventory bound');
    }
    const updated = await context.client.query<{ version: number }>(
      `UPDATE enterprise.inventory
       SET on_hand_quantity = on_hand_quantity + $3,
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE sandbox_id = $1 AND product_id = $2 AND version = $4
       RETURNING version`,
      [context.sandboxId, productId, quantity, inventory.version],
    );
    const afterVersion = updated.rows[0]?.version;
    if (afterVersion === undefined) {
      throw stale('Inventory changed during the command');
    }
    entityChanges.push({
      entityType: 'inventory',
      id: productId,
      beforeVersion: inventory.version,
      afterVersion,
    });
    outboxEvents.push({
      eventType: 'enterprise.inventory.changed.v1',
      aggregateType: 'inventory',
      aggregateId: productId,
      aggregateVersion: afterVersion,
      payload: {
        entityType: 'inventory',
        entityId: productId,
        version: afterVersion,
        changedFields: ['on_hand'],
        purchaseOrderId: purchaseOrder.id,
        purchaseOrderReference: purchaseOrder.reference,
        deliveryId,
        deliveryReference: payload.deliveryReference,
      },
    });
  }

  const fullyReceived = lineResult.rows.every((line) => {
    const received = receivedByLine.has(line.id)
      ? (receivedByLine.get(line.id) ?? line.received_quantity)
      : line.received_quantity;
    return received === line.ordered_quantity;
  });
  const nextStatus = fullyReceived ? 'received' : purchaseOrder.status;
  const changedFields = ['received_quantity'];
  if (nextStatus !== purchaseOrder.status) {
    changedFields.push('status');
  }
  const orderUpdate = await context.client.query<{ version: number }>(
    `UPDATE enterprise.purchase_orders
     SET status = $3, version = version + 1, updated_at = clock_timestamp()
     WHERE sandbox_id = $1 AND id = $2 AND version = $4
     RETURNING version`,
    [context.sandboxId, purchaseOrder.id, nextStatus, purchaseOrder.version],
  );
  const orderAfterVersion = orderUpdate.rows[0]?.version;
  if (orderAfterVersion === undefined) {
    throw stale('Purchase order changed during the command');
  }
  entityChanges.push({
    entityType: 'purchase_order',
    id: purchaseOrder.id,
    beforeVersion: purchaseOrder.version,
    afterVersion: orderAfterVersion,
  });
  outboxEvents.push({
    eventType: 'enterprise.order.changed.v1',
    aggregateType: 'purchase_order',
    aggregateId: purchaseOrder.id,
    aggregateVersion: orderAfterVersion,
    payload: {
      entityType: 'purchase_order',
      entityId: purchaseOrder.id,
      version: orderAfterVersion,
      changedFields,
      deliveryId,
      deliveryReference: payload.deliveryReference,
      status: nextStatus,
    },
  });

  return {
    resultEntityType: 'delivery',
    resultEntityId: deliveryId,
    resultEntityVersion: deliveryVersion,
    entityChanges,
    outboxEvents,
  };
}
