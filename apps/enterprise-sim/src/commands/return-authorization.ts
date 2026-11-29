import { randomUUID } from 'node:crypto';
import type { CreateReturnAuthorizationPayload } from '@nexus/contracts';
import { ProblemException } from '../auth.js';
import type {
  CommandContext,
  CommandEffect,
  CommandOutboxEvent,
} from './transaction.js';

const MAX_RETURN_WINDOW_DAYS = 30;

interface ReturnEligibilityLine {
  lineId: string;
  productId: string;
  deliveredQuantity: number;
  priorAuthorizedQuantity: number;
}

interface ReturnEligibilityDecision {
  eligible: boolean;
  reason: string | null;
  lineId: string | null;
  availableQuantity: number | null;
  accepted: Array<{
    lineId: string;
    productId: string;
    quantity: number;
    reason: string;
  }>;
}

function utcCalendarDay(iso: string): number | null {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? Math.floor(parsed / 86_400_000) : null;
}

/**
 * The simulator owns an independent eligibility check by design: it must not
 * trust application code or supplied eligibility flags. The application-side
 * predicate in @nexus/domain/customer/eligibility mirrors these rules.
 */
function evaluateReturn(input: {
  businessEffectiveAt: string;
  deliveredAt: string | null;
  orderStatus: string;
  customerStatus: string;
  returnWindowDays: number;
  lines: readonly ReturnEligibilityLine[];
  requested: readonly { lineId: string; quantity: number; reason: string }[];
}): ReturnEligibilityDecision {
  const fail = (reason: string, lineId: string | null = null, available: number | null = null): ReturnEligibilityDecision => ({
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
  if (input.returnWindowDays <= 0) {
    return fail('terms_not_returnable');
  }
  const deliveredDay = utcCalendarDay(input.deliveredAt);
  const effectiveDay = utcCalendarDay(input.businessEffectiveAt);
  if (deliveredDay === null || effectiveDay === null) {
    return fail('outside_return_window');
  }
  const ageDays = effectiveDay - deliveredDay;
  const windowDays = Math.min(MAX_RETURN_WINDOW_DAYS, input.returnWindowDays);
  if (ageDays < 0 || ageDays > windowDays) {
    return fail('outside_return_window');
  }

  const lines = new Map(input.lines.map((line) => [line.lineId, line]));
  const seen = new Set<string>();
  const accepted: ReturnEligibilityDecision['accepted'] = [];
  for (const request of input.requested) {
    const line = lines.get(request.lineId);
    if (!line) {
      return fail('unknown_line', request.lineId);
    }
    if (seen.has(request.lineId)) {
      return fail('duplicate_line', request.lineId);
    }
    seen.add(request.lineId);
    const available = Math.max(
      0,
      line.deliveredQuantity - line.priorAuthorizedQuantity,
    );
    if (request.quantity > available) {
      return fail('quantity_exceeded', request.lineId, available);
    }
    accepted.push({
      lineId: line.lineId,
      productId: line.productId,
      quantity: request.quantity,
      reason: request.reason,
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
  return_window_days: number;
  version: number;
}

interface OrderLineRow {
  id: string;
  product_id: string;
  quantity: number;
  version: number;
}

interface PriorQuantityRow {
  sales_order_line_id: string;
  quantity: string;
}

function conflict(message: string): ProblemException {
  return new ProblemException('CONFLICT', message);
}

function invalid(message: string): ProblemException {
  return new ProblemException('VALIDATION_FAILED', message);
}

/**
 * Persist one ops-approved return authorization. Eligibility (delivered order,
 * customer, terms window, cumulative line quantity) is recomputed here from
 * locked authoritative rows; the application-supplied plan only names the
 * order/delivery and requested lines. No stock, money or order state changes.
 *
 * The delivery identity is the delivered sales order in the current model
 * (there is no separate customer delivery row yet), so deliveryId must equal
 * the order id.
 */
export async function executeReturnAuthorization(
  context: CommandContext,
  payload: CreateReturnAuthorizationPayload,
): Promise<CommandEffect> {
  const orderId = payload.orderId.toLowerCase();
  const deliveryId = payload.deliveryId.toLowerCase();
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
      'Sales order has changed since the approved return',
    );
  }
  if (deliveryId !== order.id) {
    throw invalid(
      'deliveryId must identify the delivered sales order in the current model',
    );
  }

  const customerResult = await context.client.query<CustomerRow>(
    `SELECT status, version FROM enterprise.customers
     WHERE sandbox_id = $1 AND id = $2`,
    [context.sandboxId, order.customer_id],
  );
  const customer = customerResult.rows[0];
  if (!customer) {
    throw new ProblemException('NOT_FOUND', 'Return customer was not found');
  }
  const customerBase = context.baseExpectedVersions.find(
    (candidate) => candidate.type === 'customer',
  );
  if (customerBase) {
    if (customerBase.id.toLowerCase() !== order.customer_id.toLowerCase()) {
      throw conflict('Return customer does not match the approved customer');
    }
    if (customerBase.version !== customer.version) {
      throw new ProblemException(
        'STALE_STATE',
        'Customer has changed since the approved return',
      );
    }
  }

  const termsResult = await context.client.query<TermsRow>(
    `SELECT return_window_days, version FROM enterprise.customer_terms
     WHERE sandbox_id = $1 AND customer_id = $2`,
    [context.sandboxId, order.customer_id],
  );
  const terms = termsResult.rows[0];
  if (!terms) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Customer terms are unavailable for return eligibility',
    );
  }

  const lineResult = await context.client.query<OrderLineRow>(
    `SELECT id, product_id, quantity, version
     FROM enterprise.sales_order_lines
     WHERE sandbox_id = $1 AND sales_order_id = $2
     ORDER BY line_number`,
    [context.sandboxId, order.id],
  );
  const orderLines = lineResult.rows;

  const priorResult = await context.client.query<PriorQuantityRow>(
    `SELECT rl.sales_order_line_id, COALESCE(sum(rl.quantity), 0)::text AS quantity
     FROM enterprise.return_authorization_lines rl
     JOIN enterprise.return_authorizations r
       ON r.sandbox_id = rl.sandbox_id AND r.id = rl.return_authorization_id
     WHERE rl.sandbox_id = $1 AND r.sales_order_id = $2
       AND r.status = 'authorized'
     GROUP BY rl.sales_order_line_id`,
    [context.sandboxId, order.id],
  );
  const priorByLine = new Map(
    priorResult.rows.map((row) => [row.sales_order_line_id, Number(row.quantity)]),
  );

  const eligibility = evaluateReturn({
    businessEffectiveAt: context.businessEffectiveAt.toISOString(),
    deliveredAt: order.delivered_at === null ? null : order.delivered_at.toISOString(),
    orderStatus: order.status,
    customerStatus: customer.status,
    returnWindowDays: terms.return_window_days,
    lines: orderLines.map((line) => ({
      lineId: line.id,
      productId: line.product_id,
      deliveredQuantity: line.quantity,
      priorAuthorizedQuantity: priorByLine.get(line.id) ?? 0,
    })),
    requested: payload.lines.map((line) => ({
      lineId: line.lineId.toLowerCase(),
      quantity: line.quantity,
      reason: line.reason,
    })),
  });

  if (!eligibility.eligible) {
    const { reason, lineId, availableQuantity } = eligibility;
    if (reason === 'unknown_line' || reason === 'duplicate_line') {
      throw invalid(`Return line ${lineId ?? ''} is not valid for this order`);
    }
    if (reason === 'quantity_exceeded') {
      throw conflict(
        `Return quantity exceeds the remaining delivered quantity${
          lineId === null ? '' : ` for line ${lineId}`
        } (available ${availableQuantity ?? 0})`,
      );
    }
    throw conflict(`Return is not eligible: ${reason}`);
  }

  const returnAuthorizationId = randomUUID();
  await context.client.query(
    `INSERT INTO enterprise.return_authorizations
       (id, sandbox_id, customer_id, sales_order_id, delivery_id, status, version,
        created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'authorized', 1, clock_timestamp(), clock_timestamp())`,
    [
      returnAuthorizationId,
      context.sandboxId,
      order.customer_id,
      order.id,
      deliveryId,
    ],
  );

  const linesByProduct = new Map(orderLines.map((line) => [line.id, line]));
  for (const line of eligibility.accepted) {
    const orderLine = linesByProduct.get(line.lineId);
    if (!orderLine) {
      throw conflict('Return line disappeared during the command');
    }
    await context.client.query(
      `INSERT INTO enterprise.return_authorization_lines
         (id, sandbox_id, return_authorization_id, sales_order_line_id, product_id,
          quantity, reason, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, clock_timestamp(), clock_timestamp())`,
      [
        randomUUID(),
        context.sandboxId,
        returnAuthorizationId,
        line.lineId,
        orderLine.product_id,
        line.quantity,
        line.reason,
      ],
    );
  }

  const outboxEvents: CommandOutboxEvent[] = [
    {
      eventType: 'enterprise.order.changed.v1',
      aggregateType: 'return_authorization',
      aggregateId: returnAuthorizationId,
      aggregateVersion: 1,
      payload: {
        entityType: 'return_authorization',
        entityId: returnAuthorizationId,
        version: 1,
        changedFields: ['authorized'],
      },
    },
  ];

  return {
    resultEntityType: 'return_authorization',
    resultEntityId: returnAuthorizationId,
    resultEntityVersion: 1,
    entityChanges: [
      {
        entityType: 'return_authorization',
        id: returnAuthorizationId,
        beforeVersion: null,
        afterVersion: 1,
      },
    ],
    outboxEvents,
  };
}
