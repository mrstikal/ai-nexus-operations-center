import { randomUUID } from 'node:crypto';
import type { ChangeDeliveryAddressPayload } from '@nexus/contracts';
import { ProblemException } from '../auth.js';
import type {
  CommandContext,
  CommandEffect,
  CommandOutboxEvent,
} from './transaction.js';

interface SalesOrderRow {
  id: string;
  reference: string;
  customer_id: string;
  status: string;
  shipped_at: Date | null;
  delivered_at: Date | null;
  version: number;
}

interface CustomerRow {
  status: string;
  version: number;
}

interface CountRow {
  count: string;
}

function conflict(message: string): ProblemException {
  return new ProblemException('CONFLICT', message);
}

function invalid(message: string): ProblemException {
  return new ProblemException('VALIDATION_FAILED', message);
}

/**
 * Apply the single pre-dispatch delivery address change. Only a confirmed,
 * unallocated, unshipped order can receive one bounded structured address; the
 * raw address is never written to the outbox or an audit detail. Price,
 * quantity, customer and payment fields are not part of this command.
 *
 * The simulator reimplements the pure application predicate because the
 * enterprise boundary forbids importing @nexus/domain.
 */
export async function executeDeliveryAddress(
  context: CommandContext,
  payload: ChangeDeliveryAddressPayload,
): Promise<CommandEffect> {
  const orderId = payload.orderId.toLowerCase();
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
    `SELECT id, reference, customer_id, status, shipped_at, delivered_at, version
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
      'Sales order has changed since the approved address change',
    );
  }
  if (order.status !== 'confirmed') {
    throw conflict('Only a confirmed order can receive a pre-dispatch address');
  }
  if (order.shipped_at !== null || order.delivered_at !== null) {
    throw conflict('A shipped or delivered order cannot receive an address change');
  }

  const reservationResult = await context.client.query<CountRow>(
    `SELECT count(*)::text AS count
     FROM enterprise.inventory_reservations
     WHERE sandbox_id = $1 AND sales_order_id = $2 AND status = 'active'`,
    [context.sandboxId, order.id],
  );
  if (reservationResult.rows[0]?.count !== '0') {
    throw conflict('An allocated order cannot receive a pre-dispatch address change');
  }

  const customerResult = await context.client.query<CustomerRow>(
    `SELECT status, version FROM enterprise.customers
     WHERE sandbox_id = $1 AND id = $2`,
    [context.sandboxId, order.customer_id],
  );
  const customer = customerResult.rows[0];
  if (!customer) {
    throw new ProblemException('NOT_FOUND', 'Order customer was not found');
  }
  if (customer.status !== 'active') {
    throw conflict('Order customer is not active');
  }
  const customerBase = context.baseExpectedVersions.find(
    (candidate) => candidate.type === 'customer',
  );
  if (customerBase) {
    if (customerBase.id.toLowerCase() !== order.customer_id.toLowerCase()) {
      throw conflict('Order customer does not match the approved customer');
    }
    if (customerBase.version !== customer.version) {
      throw new ProblemException(
        'STALE_STATE',
        'Customer has changed since the approved address change',
      );
    }
  }

  const existing = await context.client.query<CountRow>(
    `SELECT count(*)::text AS count
     FROM enterprise.sales_order_delivery_addresses
     WHERE sandbox_id = $1 AND sales_order_id = $2`,
    [context.sandboxId, order.id],
  );
  if (existing.rows[0]?.count !== '0') {
    throw conflict('A delivery address is already recorded for this order');
  }

  const address = payload.address;
  if (
    address.line1.trim().length === 0 ||
    address.line1.length > 200 ||
    (address.line2 !== null &&
      (address.line2.trim().length === 0 || address.line2.length > 200)) ||
    address.city.trim().length === 0 ||
    address.city.length > 100 ||
    address.postalCode.length < 2 ||
    address.postalCode.length > 20 ||
    !/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(address.postalCode) ||
    !/^[A-Z]{2}$/.test(address.countryCode)
  ) {
    throw invalid('The delivery address does not satisfy the bounded address contract');
  }

  const addressId = randomUUID();
  await context.client.query(
    `INSERT INTO enterprise.sales_order_delivery_addresses
       (id, sandbox_id, sales_order_id, line1, line2, city, postal_code, country_code,
        version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, clock_timestamp(), clock_timestamp())`,
    [
      addressId,
      context.sandboxId,
      order.id,
      address.line1,
      address.line2,
      address.city,
      address.postalCode,
      address.countryCode,
    ],
  );

  const outboxEvents: CommandOutboxEvent[] = [
    {
      eventType: 'enterprise.order.changed.v1',
      aggregateType: 'delivery_address',
      aggregateId: addressId,
      aggregateVersion: 1,
      payload: {
        entityType: 'delivery_address',
        entityId: addressId,
        version: 1,
        changedFields: ['address'],
      },
    },
  ];

  return {
    resultEntityType: 'delivery_address',
    resultEntityId: addressId,
    resultEntityVersion: 1,
    entityChanges: [
      {
        entityType: 'delivery_address',
        id: addressId,
        beforeVersion: null,
        afterVersion: 1,
      },
    ],
    outboxEvents,
  };
}
