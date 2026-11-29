import { Controller, Get, Header, Inject, Query, Req, UseGuards } from '@nestjs/common';
import {
  CustomerContextResponseSchema,
  CustomerOrderSummarySchema,
  CustomerOrderSchema,
  CustomerDeliveryAddressSchema,
  CustomerReturnAuthorizationSchema,
  CustomerReplacementShipmentSchema,
  CustomerTermsSchema,
  CustomerIdentitySchema,
  GetCustomerContextArgsSchema,
  UuidSchema,
  type CustomerCommunication,
  type CustomerContextResponse,
  type CustomerDeliveryAddress,
  type CustomerOrder,
  type CustomerOrderSummary,
  type CustomerOrderLine,
  type CustomerReturnAuthorization,
  type CustomerReplacementShipment,
  type CustomerTerms,
  type CustomerIdentity,
  type EnterpriseProductSummary,
} from '@nexus/contracts';
import type { Pool } from 'pg';
import type { z } from 'zod';
import {
  ENTERPRISE_DB_POOL,
  EnterpriseReadGuard,
  ProblemException,
  type EnterpriseReadContext,
  type EnterpriseRequest,
} from './auth.js';

const CUSTOMER_COLUMNS = `id, reference, name, status, version, created_at, updated_at`;
const ORDER_COLUMNS = `id, reference, customer_id, status, currency, ordered_at,
  promised_delivery_at, shipped_at, delivered_at, contractual_penalty_daily_minor,
  contractual_penalty_cap_minor, version, created_at, updated_at`;
const ORDER_LINE_COLUMNS = `l.id, l.line_number, l.quantity, l.unit_price_minor,
  l.currency, l.version,
  pr.id AS product_id, pr.sku, pr.name AS product_name, pr.category,
  pr.status AS product_status, pr.version AS product_version,
  pr.created_at AS product_created_at, pr.updated_at AS product_updated_at`;

interface CustomerRow {
  id: string;
  reference: string;
  name: string;
  status: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface TermsRow {
  id: string;
  customer_id: string;
  return_window_days: number;
  replacement_window_days: number;
  address_change_before_dispatch: boolean;
  payment_terms: string;
  currency: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface OrderRow {
  id: string;
  reference: string;
  customer_id: string;
  status: string;
  currency: string;
  ordered_at: Date;
  promised_delivery_at: Date;
  shipped_at: Date | null;
  delivered_at: Date | null;
  contractual_penalty_daily_minor: string | null;
  contractual_penalty_cap_minor: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface OrderLineRow {
  id: string;
  line_number: number;
  quantity: number;
  unit_price_minor: string;
  currency: string;
  version: number;
  product_id: string;
  sku: string;
  product_name: string;
  category: string;
  product_status: string;
  product_version: number;
  product_created_at: Date;
  product_updated_at: Date;
}

interface CommunicationRow {
  id: string;
  customer_id: string;
  sales_order_id: string | null;
  direction: string;
  channel: string;
  subject: string;
  body: string;
  occurred_at: Date;
  origin: string;
  seed_tag: string | null;
  version: number;
}

interface ReturnAuthorizationRow {
  id: string;
  sales_order_id: string;
  delivery_id: string;
  status: string;
  version: number;
  created_at: Date;
}

interface ReturnAuthorizationLineRow {
  return_authorization_id: string;
  sales_order_line_id: string;
  quantity: number;
  reason: string;
  version: number;
  product_id: string;
  sku: string;
  product_name: string;
  category: string;
  product_status: string;
  product_version: number;
  product_created_at: Date;
  product_updated_at: Date;
}

interface ReplacementShipmentRow {
  id: string;
  sales_order_id: string;
  delivery_id: string;
  verified_address_ref: string;
  status: string;
  version: number;
  created_at: Date;
}

interface ReplacementLineRow {
  replacement_shipment_id: string;
  sales_order_line_id: string;
  quantity: number;
  version: number;
  product_id: string;
  sku: string;
  product_name: string;
  category: string;
  product_status: string;
  product_version: number;
  product_created_at: Date;
  product_updated_at: Date;
}

interface DeliveryAddressRow {
  id: string;
  sales_order_id: string;
  line1: string;
  line2: string | null;
  city: string;
  postal_code: string;
  country_code: string;
  version: number;
  created_at: Date;
}

function requestContext(request: EnterpriseRequest): EnterpriseReadContext {
  if (!request.enterpriseContext) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Sandbox context is unavailable');
  }
  return request.enterpriseContext;
}

function invalid(message: string, path: (string | number)[] = []): ProblemException {
  return new ProblemException('VALIDATION_FAILED', message, [
    { path, message, code: 'invalid_request' },
  ]);
}

function asText(value: unknown, message = 'Customer read data is invalid'): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', message);
  }
  return value;
}

function asInteger(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Customer read data is invalid');
  }
  return parsed;
}

function asMoney(value: unknown): string {
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,11}|1000000000000)$/.test(value)) {
    return value;
  }
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000_000
  ) {
    return String(value);
  }
  throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Customer read data is invalid');
}

function asIso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Customer read data is invalid');
  }
  return date.toISOString();
}

function asNullableIso(value: unknown): string | null {
  return value === null || value === undefined ? null : asIso(value);
}

function checked<T>(schema: z.ZodType<T>, value: T): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Customer read response failed schema validation',
    );
  }
  return parsed.data;
}

async function queryRows<T>(pool: Pool, text: string, values: unknown[]): Promise<T[]> {
  try {
    const result = await pool.query(text, values);
    return result.rows as T[];
  } catch {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Customer read storage is unavailable',
    );
  }
}

function mapProduct(row: {
  product_id: string;
  sku: string;
  product_name: string;
  category: string;
  product_status: string;
  product_version: number;
  product_created_at: Date;
  product_updated_at: Date;
}): EnterpriseProductSummary {
  return {
    id: asText(row.product_id),
    sku: asText(row.sku),
    name: asText(row.product_name),
    category: asText(row.category),
    status: asText(row.product_status) as EnterpriseProductSummary['status'],
    version: asInteger(row.product_version),
    createdAt: asIso(row.product_created_at),
    updatedAt: asIso(row.product_updated_at),
  };
}

function mapCustomer(row: CustomerRow): CustomerIdentity {
  return checked(CustomerIdentitySchema, {
    id: asText(row.id),
    reference: asText(row.reference),
    name: asText(row.name),
    status: asText(row.status) as CustomerIdentity['status'],
    version: asInteger(row.version),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  });
}

function mapTerms(row: TermsRow): CustomerTerms {
  return checked(CustomerTermsSchema, {
    id: asText(row.id),
    customerId: asText(row.customer_id),
    returnWindowDays: asInteger(row.return_window_days),
    replacementWindowDays: asInteger(row.replacement_window_days),
    addressChangeAllowedBeforeDispatch: row.address_change_before_dispatch,
    paymentTerms: asText(row.payment_terms),
    currency: 'EUR' as const,
    version: asInteger(row.version),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  });
}

function mapOrderSummary(row: OrderRow): CustomerOrderSummary {
  return checked(CustomerOrderSummarySchema, {
    id: asText(row.id),
    reference: asText(row.reference),
    status: asText(row.status) as CustomerOrderSummary['status'],
    currency: 'EUR' as const,
    orderedAt: asIso(row.ordered_at),
    promisedDeliveryAt: asIso(row.promised_delivery_at),
    shippedAt: asNullableIso(row.shipped_at),
    deliveredAt: asNullableIso(row.delivered_at),
    contractualPenaltyDailyMinor:
      row.contractual_penalty_daily_minor === null
        ? null
        : asMoney(row.contractual_penalty_daily_minor),
    contractualPenaltyCapMinor:
      row.contractual_penalty_cap_minor === null
        ? null
        : asMoney(row.contractual_penalty_cap_minor),
    version: asInteger(row.version),
  });
}

function mapOrderLines(rows: readonly OrderLineRow[]): CustomerOrderLine[] {
  return rows.map((row) => ({
    lineId: asText(row.id),
    lineNumber: asInteger(row.line_number),
    product: mapProduct(row),
    quantity: asInteger(row.quantity),
    unitPriceMinor: asMoney(row.unit_price_minor),
    currency: 'EUR' as const,
    version: asInteger(row.version),
  }));
}

function encodeCursor(row: CommunicationRow): string {
  return Buffer.from(`${asIso(row.occurred_at)}|${row.id}`, 'utf8').toString('base64url');
}

function decodeCursor(raw: string): { occurredAt: string; id: string } {
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const separator = decoded.indexOf('|');
  if (separator <= 0 || separator !== decoded.lastIndexOf('|')) {
    throw invalid('communicationCursor is not a valid history cursor', [
      'communicationCursor',
    ]);
  }
  const occurredAt = decoded.slice(0, separator);
  const id = decoded.slice(separator + 1);
  if (Number.isNaN(Date.parse(occurredAt)) || !UuidSchema.safeParse(id).success) {
    throw invalid('communicationCursor is not a valid history cursor', [
      'communicationCursor',
    ]);
  }
  return { occurredAt, id };
}

function mapCommunication(row: CommunicationRow): CustomerCommunication {
  return {
    id: asText(row.id),
    customerId: asText(row.customer_id),
    salesOrderId: row.sales_order_id,
    direction: row.direction as CustomerCommunication['direction'],
    channel: row.channel as CustomerCommunication['channel'],
    subject: asText(row.subject),
    body: asText(row.body),
    occurredAt: asIso(row.occurred_at),
    origin: row.origin as CustomerCommunication['origin'],
    seedTag: row.seed_tag,
    version: asInteger(row.version),
  };
}

@Controller('v1')
@UseGuards(EnterpriseReadGuard)
export class CustomerReadController {
  constructor(@Inject(ENTERPRISE_DB_POOL) private readonly pool: Pool) {}

  @Get('customer-context')
  @Header('Cache-Control', 'no-store')
  async customerContext(
    @Query('customerId') customerIdRaw: string | undefined,
    @Query('customerReference') customerReferenceRaw: string | undefined,
    @Query('salesOrderId') salesOrderIdRaw: string | undefined,
    @Query('salesOrderReference') salesOrderReferenceRaw: string | undefined,
    @Query('customerVersion') customerVersionRaw: string | undefined,
    @Query('salesOrderVersion') salesOrderVersionRaw: string | undefined,
    @Query('communicationCursor') cursorRaw: string | undefined,
    @Query('communicationLimit') limitRaw: string | undefined,
    @Req() request: EnterpriseRequest,
  ): Promise<CustomerContextResponse> {
    const context = requestContext(request);
    const parsedArgs = GetCustomerContextArgsSchema.safeParse({
      ...(customerIdRaw === undefined ? {} : { customerId: customerIdRaw }),
      ...(customerReferenceRaw === undefined
        ? {}
        : { customerReference: customerReferenceRaw }),
      ...(salesOrderIdRaw === undefined ? {} : { salesOrderId: salesOrderIdRaw }),
      ...(salesOrderReferenceRaw === undefined
        ? {}
        : { salesOrderReference: salesOrderReferenceRaw }),
      ...(customerVersionRaw === undefined
        ? {}
        : { customerVersion: Number(customerVersionRaw) }),
      ...(salesOrderVersionRaw === undefined
        ? {}
        : { salesOrderVersion: Number(salesOrderVersionRaw) }),
      ...(cursorRaw === undefined ? {} : { communicationCursor: cursorRaw }),
      ...(limitRaw === undefined ? {} : { communicationLimit: Number(limitRaw) }),
    });
    if (!parsedArgs.success) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        'Invalid customer context request',
        parsedArgs.error.issues.map((issue) => ({
          path: issue.path.map((part) =>
            typeof part === 'symbol' ? String(part) : part,
          ),
          message: issue.message,
          code: issue.code,
        })),
      );
    }
    const args = parsedArgs.data;
    if (
      customerVersionRaw !== undefined &&
      (!Number.isSafeInteger(Number(customerVersionRaw)) || Number(customerVersionRaw) < 0)
    ) {
      throw invalid('customerVersion must be a non-negative integer');
    }
    if (
      salesOrderVersionRaw !== undefined &&
      (!Number.isSafeInteger(Number(salesOrderVersionRaw)) ||
        Number(salesOrderVersionRaw) < 0)
    ) {
      throw invalid('salesOrderVersion must be a non-negative integer');
    }
    if (
      limitRaw !== undefined &&
      (!Number.isSafeInteger(Number(limitRaw)) || Number(limitRaw) < 1)
    ) {
      throw invalid('communicationLimit must be a positive integer');
    }

    const customerById =
      args.customerId === undefined
        ? null
        : (
            await queryRows<CustomerRow>(
              this.pool,
              `SELECT ${CUSTOMER_COLUMNS}
               FROM enterprise.customers WHERE sandbox_id = $1 AND id = $2`,
              [context.sandboxId, args.customerId],
            )
          )[0] ?? null;
    const customerByReference =
      args.customerReference === undefined
        ? null
        : (
            await queryRows<CustomerRow>(
              this.pool,
              `SELECT ${CUSTOMER_COLUMNS}
               FROM enterprise.customers WHERE sandbox_id = $1 AND reference = $2`,
              [context.sandboxId, args.customerReference],
            )
          )[0] ?? null;
    if (customerById !== null && customerByReference !== null && customerById.id !== customerByReference.id) {
      throw new ProblemException(
        'CONFLICT',
        'Customer identifiers resolve to different customers',
      );
    }
    const customer = customerById ?? customerByReference;
    if (customer === null) {
      throw new ProblemException('NOT_FOUND', 'Customer was not found');
    }
    if (args.customerVersion !== undefined && args.customerVersion !== customer.version) {
      throw new ProblemException(
        'STALE_STATE',
        'Customer version does not match the current record',
      );
    }

    const termsRow = (
      await queryRows<TermsRow>(
        this.pool,
        `SELECT id, customer_id, return_window_days, replacement_window_days,
                address_change_before_dispatch, payment_terms, currency, version,
                created_at, updated_at
         FROM enterprise.customer_terms
         WHERE sandbox_id = $1 AND customer_id = $2`,
        [context.sandboxId, customer.id],
      )
    )[0];
    if (!termsRow) {
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        'Customer terms are missing from the read model',
      );
    }

    const orderById =
      args.salesOrderId === undefined
        ? null
        : (
            await queryRows<OrderRow>(
              this.pool,
              `SELECT ${ORDER_COLUMNS}
               FROM enterprise.sales_orders WHERE sandbox_id = $1 AND id = $2`,
              [context.sandboxId, args.salesOrderId],
            )
          )[0] ?? null;
    const orderByReference =
      args.salesOrderReference === undefined
        ? null
        : (
            await queryRows<OrderRow>(
              this.pool,
              `SELECT ${ORDER_COLUMNS}
               FROM enterprise.sales_orders WHERE sandbox_id = $1 AND reference = $2`,
              [context.sandboxId, args.salesOrderReference],
            )
          )[0] ?? null;
    if (orderById !== null && orderByReference !== null && orderById.id !== orderByReference.id) {
      throw new ProblemException(
        'CONFLICT',
        'Sales order identifiers resolve to different orders',
      );
    }
    let salesOrderRow: OrderRow | null = orderById ?? orderByReference;
    if (
      salesOrderRow === null &&
      (args.salesOrderId !== undefined || args.salesOrderReference !== undefined)
    ) {
      throw new ProblemException('NOT_FOUND', 'Sales order was not found');
    }
    if (salesOrderRow !== null) {
      if (salesOrderRow.customer_id !== customer.id) {
        throw new ProblemException(
          'CONFLICT',
          'Sales order does not belong to the requested customer',
        );
      }
      if (
        args.salesOrderVersion !== undefined &&
        args.salesOrderVersion !== salesOrderRow.version
      ) {
        throw new ProblemException(
          'STALE_STATE',
          'Sales order version does not match the current record',
        );
      }
    }

    const orderRows = await queryRows<OrderRow>(
      this.pool,
      `SELECT ${ORDER_COLUMNS}
       FROM enterprise.sales_orders
       WHERE sandbox_id = $1 AND customer_id = $2
       ORDER BY ordered_at DESC, id DESC
       LIMIT 21`,
      [context.sandboxId, customer.id],
    );
    const candidateRows = orderRows.slice(0, 20);
    let orderMatch: CustomerContextResponse['orderMatch'];
    if (salesOrderRow !== null) {
      orderMatch = 'exact';
    } else if (candidateRows.length === 1) {
      salesOrderRow = candidateRows[0] ?? null;
      orderMatch = salesOrderRow === null ? 'none' : 'exact';
    } else if (candidateRows.length === 0) {
      orderMatch = 'none';
    } else {
      orderMatch = 'ambiguous';
    }

    let orderLines: OrderLineRow[] = [];
    if (salesOrderRow !== null) {
      orderLines = await queryRows<OrderLineRow>(
        this.pool,
        `SELECT ${ORDER_LINE_COLUMNS}
         FROM enterprise.sales_order_lines l
         JOIN enterprise.products pr
           ON pr.sandbox_id = l.sandbox_id AND pr.id = l.product_id
         WHERE l.sandbox_id = $1 AND l.sales_order_id = $2
         ORDER BY l.line_number`,
        [context.sandboxId, salesOrderRow.id],
      );
    }
    const salesOrder: CustomerOrder | null =
      salesOrderRow === null
        ? null
        : checked(CustomerOrderSchema, {
            ...mapOrderSummary(salesOrderRow),
            lines: mapOrderLines(orderLines),
          });

    const addressRows =
      salesOrderRow === null
        ? []
        : await queryRows<DeliveryAddressRow>(
            this.pool,
            `SELECT id, sales_order_id, line1, line2, city, postal_code, country_code,
                    version, created_at
             FROM enterprise.sales_order_delivery_addresses
             WHERE sandbox_id = $1 AND sales_order_id = $2`,
            [context.sandboxId, salesOrderRow.id],
          );
    const addressRow = addressRows[0];
    const deliveryAddress: CustomerDeliveryAddress | null =
      addressRow === undefined
        ? null
        : checked(CustomerDeliveryAddressSchema, {
            id: asText(addressRow.id),
            salesOrderId: asText(addressRow.sales_order_id),
            line1: asText(addressRow.line1),
            line2: addressRow.line2,
            city: asText(addressRow.city),
            postalCode: asText(addressRow.postal_code),
            countryCode: asText(addressRow.country_code),
            version: asInteger(addressRow.version),
            createdAt: asIso(addressRow.created_at),
          });

    const limit = args.communicationLimit ?? 20;
    const cursor =
      args.communicationCursor === undefined
        ? null
        : decodeCursor(args.communicationCursor);
    const seedCursorFilter =
      'AND ($3::timestamptz IS NULL OR (occurred_at, id) < ($3::timestamptz, $4::uuid))';
    const runtimeCursorFilter =
      'AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))';
    const communicationRows = await queryRows<CommunicationRow>(
      this.pool,
      `SELECT * FROM (
         SELECT id, customer_id, sales_order_id, direction, channel, subject, body,
                occurred_at, record_origin AS origin, seed_tag, version
         FROM enterprise.customer_communications
         WHERE sandbox_id = $1 AND customer_id = $2 ${seedCursorFilter}
         UNION ALL
         SELECT id, recipient_customer_id AS customer_id, NULL::uuid AS sales_order_id,
                'outbound' AS direction, 'email' AS channel, subject,
                rendered_text AS body, created_at AS occurred_at,
                'runtime' AS origin, NULL::text AS seed_tag, version
         FROM enterprise.communications
         WHERE sandbox_id = $1 AND recipient_customer_id = $2 ${runtimeCursorFilter}
       ) AS history
       ORDER BY occurred_at DESC, id DESC
       LIMIT $5`,
      [
        context.sandboxId,
        customer.id,
        cursor?.occurredAt ?? null,
        cursor?.id ?? null,
        limit + 1,
      ],
    );
    const communications = communicationRows.slice(0, limit).map(mapCommunication);
    const nextCursor =
      communicationRows.length > limit
        ? encodeCursor(communicationRows[limit - 1] as CommunicationRow)
        : null;

    const countRows = await queryRows<{ count: string }>(
      this.pool,
      `SELECT (
         (SELECT count(*) FROM enterprise.customer_communications
          WHERE sandbox_id = $1 AND customer_id = $2)
         + (SELECT count(*) FROM enterprise.communications
            WHERE sandbox_id = $1 AND recipient_customer_id = $2)
       ) AS count`,
      [context.sandboxId, customer.id],
    );

    const returnRows = await queryRows<ReturnAuthorizationRow>(
      this.pool,
      `SELECT id, sales_order_id, delivery_id, status, version, created_at
       FROM enterprise.return_authorizations
       WHERE sandbox_id = $1 AND customer_id = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 21`,
      [context.sandboxId, customer.id],
    );
    const visibleReturns = returnRows.slice(0, 20);
    const returnLines =
      visibleReturns.length === 0
        ? []
        : await queryRows<ReturnAuthorizationLineRow>(
            this.pool,
            `SELECT rl.return_authorization_id, rl.sales_order_line_id, rl.quantity,
                    rl.reason, rl.version,
                    pr.id AS product_id, pr.sku, pr.name AS product_name, pr.category,
                    pr.status AS product_status, pr.version AS product_version,
                    pr.created_at AS product_created_at, pr.updated_at AS product_updated_at
             FROM enterprise.return_authorization_lines rl
             JOIN enterprise.products pr
               ON pr.sandbox_id = rl.sandbox_id AND pr.id = rl.product_id
             WHERE rl.sandbox_id = $1 AND rl.return_authorization_id = ANY($2::uuid[])
             ORDER BY rl.return_authorization_id, rl.sales_order_line_id`,
            [context.sandboxId, visibleReturns.map((row) => row.id)],
          );
    const linesByReturn = new Map<string, ReturnAuthorizationLineRow[]>();
    for (const line of returnLines) {
      const group = linesByReturn.get(line.return_authorization_id) ?? [];
      group.push(line);
      linesByReturn.set(line.return_authorization_id, group);
    }
    const returnAuthorizations: CustomerReturnAuthorization[] = visibleReturns.map(
      (row) =>
        checked(CustomerReturnAuthorizationSchema, {
          id: asText(row.id),
          salesOrderId: asText(row.sales_order_id),
          deliveryId: asText(row.delivery_id),
          status: asText(row.status) as 'authorized',
          version: asInteger(row.version),
          createdAt: asIso(row.created_at),
          lines: (linesByReturn.get(row.id) ?? []).map((line) => ({
            salesOrderLineId: asText(line.sales_order_line_id),
            product: mapProduct(line),
            quantity: asInteger(line.quantity),
            reason: line.reason as CustomerReturnAuthorization['lines'][number]['reason'],
            version: asInteger(line.version),
          })),
        }),
    );

    const replacementRows = await queryRows<ReplacementShipmentRow>(
      this.pool,
      `SELECT id, sales_order_id, delivery_id, verified_address_ref, status, version,
              created_at
       FROM enterprise.replacement_shipments
       WHERE sandbox_id = $1 AND customer_id = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 21`,
      [context.sandboxId, customer.id],
    );
    const visibleReplacements = replacementRows.slice(0, 20);
    const replacementLines =
      visibleReplacements.length === 0
        ? []
        : await queryRows<ReplacementLineRow>(
            this.pool,
            `SELECT rl.replacement_shipment_id, rl.sales_order_line_id, rl.quantity,
                    rl.version,
                    pr.id AS product_id, pr.sku, pr.name AS product_name, pr.category,
                    pr.status AS product_status, pr.version AS product_version,
                    pr.created_at AS product_created_at, pr.updated_at AS product_updated_at
             FROM enterprise.replacement_shipment_lines rl
             JOIN enterprise.products pr
               ON pr.sandbox_id = rl.sandbox_id AND pr.id = rl.product_id
             WHERE rl.sandbox_id = $1 AND rl.replacement_shipment_id = ANY($2::uuid[])
             ORDER BY rl.replacement_shipment_id, rl.sales_order_line_id`,
            [context.sandboxId, visibleReplacements.map((row) => row.id)],
          );
    const linesByReplacement = new Map<string, ReplacementLineRow[]>();
    for (const line of replacementLines) {
      const group = linesByReplacement.get(line.replacement_shipment_id) ?? [];
      group.push(line);
      linesByReplacement.set(line.replacement_shipment_id, group);
    }
    const replacementShipments: CustomerReplacementShipment[] =
      visibleReplacements.map((row) =>
        checked(CustomerReplacementShipmentSchema, {
          id: asText(row.id),
          salesOrderId: asText(row.sales_order_id),
          deliveryId: asText(row.delivery_id),
          verifiedAddressRef: asText(row.verified_address_ref),
          status: asText(row.status) as 'allocated',
          version: asInteger(row.version),
          createdAt: asIso(row.created_at),
          lines: (linesByReplacement.get(row.id) ?? []).map((line) => ({
            salesOrderLineId: asText(line.sales_order_line_id),
            product: mapProduct(line),
            quantity: asInteger(line.quantity),
            version: asInteger(line.version),
          })),
        }),
      );

    return checked(CustomerContextResponseSchema, {
      sandboxId: context.sandboxId,
      businessEffectiveAt: context.businessEffectiveAt.toISOString(),
      customer: mapCustomer(customer),
      terms: mapTerms(termsRow),
      orderMatch,
      salesOrder,
      delivery:
        salesOrderRow === null
          ? null
          : {
              salesOrderId: salesOrderRow.id,
              status: salesOrderRow.status as CustomerOrderSummary['status'],
              shippedAt: asNullableIso(salesOrderRow.shipped_at),
              deliveredAt: asNullableIso(salesOrderRow.delivered_at),
              lines: mapOrderLines(orderLines),
            },
      deliveryAddress,
      candidateOrders: candidateRows.map(mapOrderSummary),
      candidateOrdersTruncated: orderRows.length > 20,
      communications,
      communicationNextCursor: nextCursor,
      priorCommunicationCount: Number(countRows[0]?.count ?? '0'),
      returnAuthorizations,
      returnAuthorizationsTruncated: returnRows.length > 20,
      replacementShipments,
      replacementShipmentsTruncated: replacementRows.length > 20,
    });
  }
}
