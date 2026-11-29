import { randomUUID } from 'node:crypto';
import type { CreateReplacementShipmentPayload } from '@nexus/contracts';
import { ProblemException } from '../auth.js';
import type {
  CommandContext,
  CommandEffect,
  CommandOutboxEvent,
} from './transaction.js';

const MAX_REPLACEMENT_WINDOW_DAYS = 30;

interface SalesOrderRow {
  id: string;
  reference: string;
  customer_id: string;
  status: string;
  delivered_at: Date | null;
  version: number;
}

interface CustomerRow {
  status: string;
  version: number;
}

interface TermsRow {
  replacement_window_days: number;
}

interface OrderLineRow {
  id: string;
  product_id: string;
  quantity: number;
}

interface QuantityRow {
  line_id: string;
  quantity: string;
}

interface InventoryRow {
  product_id: string;
  on_hand_quantity: number;
  version: number;
}

interface ReservationTotalRow {
  product_id: string;
  quantity: string;
}

interface ReplacementEligibilityLine {
  lineId: string;
  productId: string;
  deliveredQuantity: number;
  confirmedDamagedQuantity: number;
  priorReplacementQuantity: number;
}

interface ReplacementDecision {
  eligible: boolean;
  reason: string | null;
  lineId: string | null;
  availableQuantity: number | null;
  accepted: Array<{ lineId: string; productId: string; quantity: number }>;
}

function utcCalendarDay(iso: string): number | null {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? Math.floor(parsed / 86_400_000) : null;
}

/**
 * Independent simulator-side replacement eligibility. The enterprise boundary
 * forbids importing @nexus/domain; the application predicate mirrors these
 * rules. The application plan can only name order/delivery/lines/address.
 */
function evaluateReplacement(input: {
  businessEffectiveAt: string;
  deliveredAt: string | null;
  orderStatus: string;
  customerStatus: string;
  replacementWindowDays: number;
  lines: readonly ReplacementEligibilityLine[];
  requested: readonly { lineId: string; quantity: number }[];
}): ReplacementDecision {
  const fail = (
    reason: string,
    lineId: string | null = null,
    available: number | null = null,
  ): ReplacementDecision => ({
    eligible: false,
    reason,
    lineId,
    availableQuantity: available,
    accepted: [],
  });
  if (input.customerStatus !== 'active') {
    return fail('customer_inactive');
  }
  if (input.orderStatus !== 'delivered') {
    return fail('order_not_delivered');
  }
  if (input.deliveredAt === null) {
    return fail('missing_delivery_date');
  }
  if (input.replacementWindowDays <= 0) {
    return fail('terms_not_replaceable');
  }
  const deliveredDay = utcCalendarDay(input.deliveredAt);
  const effectiveDay = utcCalendarDay(input.businessEffectiveAt);
  if (deliveredDay === null || effectiveDay === null) {
    return fail('outside_replacement_window');
  }
  const ageDays = effectiveDay - deliveredDay;
  const windowDays = Math.min(
    MAX_REPLACEMENT_WINDOW_DAYS,
    input.replacementWindowDays,
  );
  if (ageDays < 0 || ageDays > windowDays) {
    return fail('outside_replacement_window');
  }

  const lines = new Map(input.lines.map((line) => [line.lineId, line]));
  const seen = new Set<string>();
  const accepted: ReplacementDecision['accepted'] = [];
  for (const request of input.requested) {
    const line = lines.get(request.lineId);
    if (!line) {
      return fail('unknown_line', request.lineId);
    }
    if (seen.has(request.lineId)) {
      return fail('duplicate_line', request.lineId);
    }
    seen.add(request.lineId);
    const available =
      Math.min(line.deliveredQuantity, line.confirmedDamagedQuantity) -
      line.priorReplacementQuantity;
    if (available <= 0) {
      return fail('damage_not_confirmed', request.lineId, 0);
    }
    if (request.quantity > available) {
      return fail('quantity_exceeded', request.lineId, available);
    }
    accepted.push({
      lineId: line.lineId,
      productId: line.productId,
      quantity: request.quantity,
    });
  }
  return {
    eligible: true,
    reason: null,
    lineId: null,
    availableQuantity: null,
    accepted,
  };
}

function conflict(message: string): ProblemException {
  return new ProblemException('CONFLICT', message);
}

function invalid(message: string): ProblemException {
  return new ProblemException('VALIDATION_FAILED', message);
}

/**
 * Persist one ops-approved damaged-item replacement. The replacement is created
 * in `allocated` state with active inventory reservations; it is never marked
 * delivered, never changes money or on-hand quantity, and cannot reserve more
 * than the confirmed damaged quantity or available stock.
 */
export async function executeReplacementShipment(
  context: CommandContext,
  payload: CreateReplacementShipmentPayload,
): Promise<CommandEffect> {
  const orderId = payload.orderId.toLowerCase();
  const deliveryId = payload.deliveryId.toLowerCase();
  const addressRef = payload.verifiedAddressRef.toLowerCase();
  const orderBase = context.baseExpectedVersions.find(
    (candidate) =>
      candidate.type === 'sales_order' &&
      candidate.id.toLowerCase() === orderId,
  );
  if (!orderBase) {
    throw new ProblemException(
      'STALE_STATE',
      'A base expected version for the sales order is required',
    );
  }

  const orderResult = await context.client.query<SalesOrderRow>(
    `SELECT id, reference, customer_id, status, delivered_at, version
     FROM enterprise.sales_orders
     WHERE sandbox_id = $1 AND id = $2`,
    [context.sandboxId, orderId],
  );
  const order = orderResult.rows[0];
  if (!order) {
    throw new ProblemException('NOT_FOUND', 'Sales order was not found');
  }
  if (
    order.version !== orderBase.version ||
    (orderBase.reference !== null && orderBase.reference !== order.reference)
  ) {
    throw new ProblemException(
      'STALE_STATE',
      'Sales order has changed since the approved replacement',
    );
  }
  if (deliveryId !== order.id) {
    throw invalid(
      'deliveryId must identify the delivered sales order in the current model',
    );
  }
  if (addressRef !== order.id) {
    throw invalid(
      'verifiedAddressRef must identify the delivered order address in the current model',
    );
  }

  const customerResult = await context.client.query<CustomerRow>(
    `SELECT status, version FROM enterprise.customers
     WHERE sandbox_id = $1 AND id = $2`,
    [context.sandboxId, order.customer_id],
  );
  const customer = customerResult.rows[0];
  if (!customer) {
    throw new ProblemException('NOT_FOUND', 'Replacement customer was not found');
  }
  const customerBase = context.baseExpectedVersions.find(
    (candidate) => candidate.type === 'customer',
  );
  if (customerBase) {
    if (customerBase.id.toLowerCase() !== order.customer_id.toLowerCase()) {
      throw conflict('Replacement customer does not match the approved customer');
    }
    if (customerBase.version !== customer.version) {
      throw new ProblemException(
        'STALE_STATE',
        'Customer has changed since the approved replacement',
      );
    }
  }

  const termsResult = await context.client.query<TermsRow>(
    `SELECT replacement_window_days FROM enterprise.customer_terms
     WHERE sandbox_id = $1 AND customer_id = $2`,
    [context.sandboxId, order.customer_id],
  );
  const terms = termsResult.rows[0];
  if (!terms) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Customer terms are unavailable for replacement eligibility',
    );
  }

  const lineResult = await context.client.query<OrderLineRow>(
    `SELECT id, product_id, quantity
     FROM enterprise.sales_order_lines
     WHERE sandbox_id = $1 AND sales_order_id = $2
     ORDER BY line_number`,
    [context.sandboxId, order.id],
  );
  const orderLines = lineResult.rows;
  const lineIds = orderLines.map((line) => line.id);

  // Confirmed damage is an authorized return line with reason 'damaged'.
  const damagedResult = await context.client.query<QuantityRow>(
    `SELECT rl.sales_order_line_id AS line_id, sum(rl.quantity)::text AS quantity
     FROM enterprise.return_authorization_lines rl
     JOIN enterprise.return_authorizations r
       ON r.sandbox_id = rl.sandbox_id AND r.id = rl.return_authorization_id
     WHERE rl.sandbox_id = $1 AND r.sales_order_id = $2
       AND rl.sales_order_line_id = ANY($3::uuid[])
       AND rl.reason = 'damaged' AND r.status = 'authorized'
     GROUP BY rl.sales_order_line_id`,
    [context.sandboxId, order.id, lineIds],
  );
  const damagedByLine = new Map(
    damagedResult.rows.map((row) => [row.line_id, Number(row.quantity)]),
  );

  const priorReplacementResult = await context.client.query<QuantityRow>(
    `SELECT rl.sales_order_line_id AS line_id, sum(rl.quantity)::text AS quantity
     FROM enterprise.replacement_shipment_lines rl
     JOIN enterprise.replacement_shipments rs
       ON rs.sandbox_id = rl.sandbox_id AND rs.id = rl.replacement_shipment_id
     WHERE rl.sandbox_id = $1 AND rs.sales_order_id = $2
       AND rs.status = 'allocated'
     GROUP BY rl.sales_order_line_id`,
    [context.sandboxId, order.id],
  );
  const priorReplacementByLine = new Map(
    priorReplacementResult.rows.map((row) => [row.line_id, Number(row.quantity)]),
  );

  const eligibility = evaluateReplacement({
    businessEffectiveAt: context.businessEffectiveAt.toISOString(),
    deliveredAt: order.delivered_at === null ? null : order.delivered_at.toISOString(),
    orderStatus: order.status,
    customerStatus: customer.status,
    replacementWindowDays: terms.replacement_window_days,
    lines: orderLines.map((line) => ({
      lineId: line.id,
      productId: line.product_id,
      deliveredQuantity: line.quantity,
      confirmedDamagedQuantity: damagedByLine.get(line.id) ?? 0,
      priorReplacementQuantity: priorReplacementByLine.get(line.id) ?? 0,
    })),
    requested: payload.lines.map((line) => ({
      lineId: line.lineId.toLowerCase(),
      quantity: line.quantity,
    })),
  });

  if (!eligibility.eligible) {
    const { reason, lineId, availableQuantity } = eligibility;
    if (reason === 'unknown_line' || reason === 'duplicate_line') {
      throw invalid(`Replacement line ${lineId ?? ''} is not valid for this order`);
    }
    if (reason === 'quantity_exceeded') {
      throw conflict(
        `Replacement quantity exceeds the remaining confirmed damage${
          lineId === null ? '' : ` for line ${lineId}`
        } (available ${availableQuantity ?? 0})`,
      );
    }
    throw conflict(`Replacement is not eligible: ${reason}`);
  }

  const requestedByProduct = new Map<string, number>();
  for (const line of eligibility.accepted) {
    requestedByProduct.set(
      line.productId,
      (requestedByProduct.get(line.productId) ?? 0) + line.quantity,
    );
  }
  const requestedProducts = [...requestedByProduct.keys()].sort();
  const inventoryResult = await context.client.query<InventoryRow>(
    `SELECT product_id, on_hand_quantity, version
     FROM enterprise.inventory
     WHERE sandbox_id = $1 AND product_id = ANY($2::uuid[])
     ORDER BY product_id
     FOR UPDATE`,
    [context.sandboxId, requestedProducts],
  );
  if (inventoryResult.rows.length !== requestedProducts.length) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Replacement inventory rows are missing',
    );
  }
  const reservationsResult = await context.client.query<ReservationTotalRow>(
    `SELECT product_id, COALESCE(sum(quantity), 0)::text AS quantity
     FROM enterprise.inventory_reservations
     WHERE sandbox_id = $1 AND product_id = ANY($2::uuid[]) AND status = 'active'
     GROUP BY product_id`,
    [context.sandboxId, requestedProducts],
  );
  const activeByProduct = new Map(
    reservationsResult.rows.map((row) => [row.product_id, Number(row.quantity)]),
  );
  for (const row of inventoryResult.rows) {
    const requested = requestedByProduct.get(row.product_id) ?? 0;
    const available = row.on_hand_quantity - (activeByProduct.get(row.product_id) ?? 0);
    if (requested > available) {
      throw conflict(
        `Replacement stock is insufficient for product ${row.product_id} (available ${Math.max(0, available)})`,
      );
    }
  }

  const replacementShipmentId = randomUUID();
  await context.client.query(
    `INSERT INTO enterprise.replacement_shipments
       (id, sandbox_id, customer_id, sales_order_id, delivery_id, verified_address_ref,
        status, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'allocated', 1, clock_timestamp(), clock_timestamp())`,
    [
      replacementShipmentId,
      context.sandboxId,
      order.customer_id,
      order.id,
      deliveryId,
      addressRef,
    ],
  );

  const linesByLineId = new Map(orderLines.map((line) => [line.id, line]));
  for (const line of eligibility.accepted) {
    const orderLine = linesByLineId.get(line.lineId);
    if (!orderLine) {
      throw conflict('Replacement line disappeared during the command');
    }
    await context.client.query(
      `INSERT INTO enterprise.replacement_shipment_lines
         (id, sandbox_id, replacement_shipment_id, sales_order_line_id, product_id,
          quantity, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, clock_timestamp(), clock_timestamp())`,
      [
        randomUUID(),
        context.sandboxId,
        replacementShipmentId,
        line.lineId,
        line.productId,
        line.quantity,
      ],
    );
    await context.client.query(
      `INSERT INTO enterprise.inventory_reservations
         (id, sandbox_id, product_id, sales_order_id, replacement_shipment_id,
          status, quantity, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, 1,
               clock_timestamp(), clock_timestamp())`,
      [
        randomUUID(),
        context.sandboxId,
        line.productId,
        order.id,
        replacementShipmentId,
        line.quantity,
      ],
    );
  }

  const outboxEvents: CommandOutboxEvent[] = [
    {
      eventType: 'enterprise.order.changed.v1',
      aggregateType: 'replacement_shipment',
      aggregateId: replacementShipmentId,
      aggregateVersion: 1,
      payload: {
        entityType: 'replacement_shipment',
        entityId: replacementShipmentId,
        version: 1,
        changedFields: ['allocated'],
      },
    },
  ];

  return {
    resultEntityType: 'replacement_shipment',
    resultEntityId: replacementShipmentId,
    resultEntityVersion: 1,
    entityChanges: [
      {
        entityType: 'replacement_shipment',
        id: replacementShipmentId,
        beforeVersion: null,
        afterVersion: 1,
      },
    ],
    outboxEvents,
  };
}
