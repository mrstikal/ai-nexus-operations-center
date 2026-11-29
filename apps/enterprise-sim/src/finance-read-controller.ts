import { Controller, Get, Header, Inject, Query, Req, UseGuards } from '@nestjs/common';
import {
  EnterpriseInvoiceContextResponseSchema as InvoiceContextResponseSchema,
  EnterpriseInvoiceSchema as InvoiceSchema,
  type EnterpriseInvoiceSummarySchema as InvoiceSummarySchema,
  GetInvoiceContextArgsSchema,
  normalizeInvoiceNumber,
  type EnterpriseProductSummarySchema as ProductSummarySchema,
  type EnterpriseSupplierSummarySchema as SupplierSummarySchema,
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

interface SupplierRow {
  id: string;
  reference: string;
  name: string;
  status: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface InvoiceRow {
  id: string;
  reference: string;
  normalized_number: string;
  status: string;
  supplier_id: string;
  invoice_date: Date;
  currency: string;
  net_minor: string;
  tax_minor: string;
  gross_minor: string;
  purchase_order_id: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface InvoiceLineRow {
  id: string;
  line_number: number;
  quantity: number;
  unit_price_minor: string;
  net_minor: string;
  tax_rate_bp: number;
  tax_minor: string;
  gross_minor: string;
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

interface DocumentKeyRow {
  invoice_id: string;
  document_key: string;
  content_sha256: string;
}

interface PurchaseOrderRow {
  id: string;
  reference: string;
  status: string;
  version: number;
  expected_at: Date;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  supplier_status: string;
  supplier_version: number;
  supplier_created_at: Date;
  supplier_updated_at: Date;
}

interface ContextLineRow {
  id: string;
  line_number: number;
  ordered_quantity: number;
  received_quantity: number;
  unit_price_minor: string;
  confirmed_arrival_at: Date;
  version: number;
  product_id: string;
  sku: string;
  product_name: string;
  category: string;
  product_status: string;
  product_version: number;
  product_created_at: Date;
  product_updated_at: Date;
  prior_invoiced_quantity: string;
  candidate_invoiced_quantity: string;
}

interface DeliveryRow {
  id: string;
  reference: string;
  status: string;
  delivery_date: Date;
  document_key_sha256: string | null;
  purchase_order_id: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface DeliveryLineRow {
  id: string;
  delivery_id: string;
  line_number: number;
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

interface TotalRow {
  total: string | null;
}

interface ProductFields {
  id: string;
  sku: string;
  name: string;
  category: string;
  status: string;
  version: number;
  created_at: Date;
  updated_at: Date;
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

function validationProblem(error: z.ZodError): ProblemException {
  return new ProblemException(
    'VALIDATION_FAILED',
    'Invalid request',
    error.issues.map((issue) => ({
      path: issue.path.map((part) => (typeof part === 'symbol' ? String(part) : part)),
      message: issue.message,
      code: issue.code,
    })),
  );
}

function asText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Finance read data is invalid');
  }
  return value;
}

function asInteger(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Finance read data is invalid');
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
  throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Finance read data is invalid');
}

function asComputedMoney(value: unknown): string {
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,14}|999000000000000)$/.test(value)) {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Finance read data is invalid');
}

function asIso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'Finance read data is invalid');
  }
  return date.toISOString();
}

function checked<T>(schema: z.ZodType<T>, value: T): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'Finance read response failed schema validation',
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
      'Finance read storage is unavailable',
    );
  }
}

function mapSupplier(row: SupplierRow): z.infer<typeof SupplierSummarySchema> {
  return {
    id: asText(row.id),
    reference: asText(row.reference),
    name: asText(row.name),
    status: asText(row.status) as z.infer<typeof SupplierSummarySchema>['status'],
    version: asInteger(row.version),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapProduct(row: ProductFields) {
  return {
    id: asText(row.id),
    sku: asText(row.sku),
    name: asText(row.name),
    category: asText(row.category),
    status: asText(row.status) as z.infer<typeof ProductSummarySchema>['status'],
    version: asInteger(row.version),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function nestedProduct(row: {
  product_id: string;
  sku: string;
  product_name: string;
  category: string;
  product_status: string;
  product_version: number;
  product_created_at: Date;
  product_updated_at: Date;
}): ProductFields {
  return {
    id: row.product_id,
    sku: row.sku,
    name: row.product_name,
    category: row.category,
    status: row.product_status,
    version: row.product_version,
    created_at: row.product_created_at,
    updated_at: row.product_updated_at,
  };
}

function invoiceSummary(row: InvoiceRow): z.infer<typeof InvoiceSummarySchema> {
  return {
    id: asText(row.id),
    reference: asText(row.reference),
    normalizedNumber: asText(row.normalized_number),
    status: asText(row.status) as z.infer<typeof InvoiceSummarySchema>['status'],
    invoiceDate: asIso(row.invoice_date),
    currency: 'EUR' as const,
    netMinor: asMoney(row.net_minor),
    taxMinor: asMoney(row.tax_minor),
    grossMinor: asMoney(row.gross_minor),
    purchaseOrderId: row.purchase_order_id,
    version: asInteger(row.version),
  };
}

const INVOICE_COLUMNS = `id, reference, normalized_number, status, supplier_id, invoice_date, currency,
  net_minor, tax_minor, gross_minor, purchase_order_id, version, created_at, updated_at`;

@Controller('v1')
@UseGuards(EnterpriseReadGuard)
export class FinanceReadController {
  constructor(@Inject(ENTERPRISE_DB_POOL) private readonly pool: Pool) {}

  @Get('invoice-context')
  @Header('Cache-Control', 'no-store')
  async invoiceContext(
    @Query('supplierId') supplierIdRaw: string | undefined,
    @Query('invoiceNumber') invoiceNumberRaw: string | undefined,
    @Query('purchaseOrderId') purchaseOrderIdRaw: string | undefined,
    @Query('invoiceId') invoiceIdRaw: string | undefined,
    @Query('documentContentSha256') documentHashRaw: string | undefined,
    @Req() request: EnterpriseRequest,
  ): Promise<z.infer<typeof InvoiceContextResponseSchema>> {
    const context = requestContext(request);
    if (supplierIdRaw === undefined) {
      throw invalid('Query parameter supplierId is required', ['supplierId']);
    }
    if (invoiceNumberRaw === undefined) {
      throw invalid('Query parameter invoiceNumber is required', ['invoiceNumber']);
    }
    const parsedArgs = GetInvoiceContextArgsSchema.safeParse({
      supplierId: supplierIdRaw,
      invoiceNumber: invoiceNumberRaw,
      ...(purchaseOrderIdRaw === undefined ? {} : { purchaseOrderId: purchaseOrderIdRaw }),
      ...(invoiceIdRaw === undefined ? {} : { invoiceId: invoiceIdRaw }),
      ...(documentHashRaw === undefined ? {} : { documentContentSha256: documentHashRaw }),
    });
    if (!parsedArgs.success) {
      throw validationProblem(parsedArgs.error);
    }
    const args = parsedArgs.data;
    const supplierId = args.supplierId;
    let normalized: string;
    try {
      normalized = normalizeInvoiceNumber(args.invoiceNumber);
    } catch {
      throw invalid('Query parameter invoiceNumber cannot be normalized', ['invoiceNumber']);
    }

    const supplierRows = await queryRows<SupplierRow>(
      this.pool,
      `SELECT id, reference, name, status, version, created_at, updated_at
       FROM enterprise.suppliers
       WHERE sandbox_id = $1 AND id = $2`,
      [context.sandboxId, supplierId],
    );
    const supplier = supplierRows[0];
    if (!supplier) {
      throw new ProblemException('NOT_FOUND', 'Supplier was not found');
    }

    let candidate: InvoiceRow | null;
    if (args.invoiceId !== undefined) {
      const rows = await queryRows<InvoiceRow>(
        this.pool,
        `SELECT ${INVOICE_COLUMNS}
         FROM enterprise.invoices
         WHERE sandbox_id = $1 AND id = $2`,
        [context.sandboxId, args.invoiceId],
      );
      const row = rows[0];
      if (!row) {
        throw new ProblemException('NOT_FOUND', 'Invoice was not found');
      }
      if (row.supplier_id !== supplierId) {
        throw new ProblemException(
          'CONFLICT',
          'Invoice does not belong to the requested supplier',
        );
      }
      if (row.normalized_number !== normalized) {
        throw new ProblemException(
          'CONFLICT',
          'Invoice does not match the requested normalized number',
        );
      }
      candidate = row;
    } else {
      const rows = await queryRows<InvoiceRow>(
        this.pool,
        `SELECT ${INVOICE_COLUMNS}
         FROM enterprise.invoices
         WHERE sandbox_id = $1 AND supplier_id = $2
           AND normalized_number = $3 AND currency = 'EUR'`,
        [context.sandboxId, supplierId, normalized],
      );
      candidate = rows[0] ?? null;
    }

    const identityRows = await queryRows<InvoiceRow>(
      this.pool,
      `SELECT ${INVOICE_COLUMNS}
       FROM enterprise.invoices
       WHERE sandbox_id = $1 AND supplier_id = $2
         AND normalized_number = $3 AND currency = 'EUR'
         AND status <> 'void'
         AND ($4::uuid IS NULL OR id <> $4::uuid)
       ORDER BY invoice_date, id
       LIMIT 11`,
      [context.sandboxId, supplierId, normalized, candidate?.id ?? null],
    );

    let contentHashRows: InvoiceRow[] = [];
    if (args.documentContentSha256 !== undefined) {
      contentHashRows = await queryRows<InvoiceRow>(
        this.pool,
        `SELECT i.id, i.reference, i.normalized_number, i.status, i.invoice_date,
                i.currency, i.net_minor, i.tax_minor, i.gross_minor,
                i.purchase_order_id, i.version, i.created_at, i.updated_at
         FROM enterprise.invoices i
         JOIN enterprise.invoice_document_keys k
           ON k.sandbox_id = i.sandbox_id AND k.invoice_id = i.id
         WHERE i.sandbox_id = $1 AND i.supplier_id = $2
           AND k.content_sha256 = $3
           AND i.status <> 'void'
           AND ($4::uuid IS NULL OR i.id <> $4::uuid)
         ORDER BY i.invoice_date, i.id
         LIMIT 11`,
        [context.sandboxId, supplierId, args.documentContentSha256, candidate?.id ?? null],
      );
    }

    let candidateLines: InvoiceLineRow[] = [];
    if (candidate !== null) {
      candidateLines = await queryRows<InvoiceLineRow>(
        this.pool,
        `SELECT l.id, l.line_number, l.quantity, l.unit_price_minor, l.net_minor,
                l.tax_rate_bp, l.tax_minor, l.gross_minor, l.version,
                pr.id AS product_id, pr.sku, pr.name AS product_name, pr.category,
                pr.status AS product_status, pr.version AS product_version,
                pr.created_at AS product_created_at, pr.updated_at AS product_updated_at
         FROM enterprise.invoice_lines l
         JOIN enterprise.products pr
           ON pr.sandbox_id = l.sandbox_id AND pr.id = l.product_id
         WHERE l.sandbox_id = $1 AND l.invoice_id = $2
         ORDER BY l.line_number`,
        [context.sandboxId, candidate.id],
      );
    }

    let documentKeys: { documentKey: string; contentSha256: string }[] = [];
    if (candidate !== null) {
      const keyRows = await queryRows<DocumentKeyRow>(
        this.pool,
        `SELECT invoice_id, document_key, content_sha256
         FROM enterprise.invoice_document_keys
         WHERE sandbox_id = $1 AND invoice_id = $2
         ORDER BY document_key
         LIMIT 10`,
        [context.sandboxId, candidate.id],
      );
      documentKeys = keyRows.map((row) => ({
        documentKey: row.document_key,
        contentSha256: row.content_sha256,
      }));
    }

    const purchaseOrderId = args.purchaseOrderId ?? candidate?.purchase_order_id ?? null;
    let purchaseOrder: z.infer<typeof InvoiceContextResponseSchema>['purchaseOrder'] = null;
    let priorInvoicedTotalMinor = '0';
    let deliveryRows: DeliveryRow[] = [];
    let deliveryLines: DeliveryLineRow[] = [];

    if (purchaseOrderId !== null) {
      const orderRows = await queryRows<PurchaseOrderRow>(
        this.pool,
        `SELECT po.id, po.reference, po.status, po.version, po.expected_at,
                s.id AS supplier_id, s.reference AS supplier_code, s.name AS supplier_name,
                s.status AS supplier_status, s.version AS supplier_version,
                s.created_at AS supplier_created_at, s.updated_at AS supplier_updated_at
         FROM enterprise.purchase_orders po
         JOIN enterprise.suppliers s
           ON s.sandbox_id = po.sandbox_id AND s.id = po.supplier_id
         WHERE po.sandbox_id = $1 AND po.id = $2`,
        [context.sandboxId, purchaseOrderId],
      );
      const order = orderRows[0];
      if (!order) {
        throw new ProblemException('NOT_FOUND', 'Purchase order was not found');
      }
      if (order.supplier_id !== supplierId) {
        throw new ProblemException(
          'CONFLICT',
          'Purchase order does not belong to the requested supplier',
        );
      }
      const orderLineRows = await queryRows<ContextLineRow>(
        this.pool,
        `SELECT l.id, l.line_number, l.ordered_quantity, l.received_quantity,
                l.unit_price_minor, l.confirmed_arrival_at, l.version,
                pr.id AS product_id, pr.sku, pr.name AS product_name, pr.category,
                pr.status AS product_status, pr.version AS product_version,
                pr.created_at AS product_created_at, pr.updated_at AS product_updated_at,
                COALESCE(prior.prior_quantity, 0)::bigint AS prior_invoiced_quantity,
                COALESCE(cand.candidate_quantity, 0)::bigint AS candidate_invoiced_quantity
         FROM enterprise.purchase_order_lines l
         JOIN enterprise.products pr
           ON pr.sandbox_id = l.sandbox_id AND pr.id = l.product_id
         LEFT JOIN (
           SELECT il.product_id, sum(il.quantity) AS prior_quantity
           FROM enterprise.invoice_lines il
           JOIN enterprise.invoices i
             ON i.sandbox_id = il.sandbox_id AND i.id = il.invoice_id
           WHERE i.sandbox_id = $1 AND i.purchase_order_id = $2
             AND i.status <> 'void'
             AND ($3::uuid IS NULL OR i.id <> $3::uuid)
           GROUP BY il.product_id
         ) prior ON prior.product_id = l.product_id
         LEFT JOIN (
           SELECT il.product_id, sum(il.quantity) AS candidate_quantity
           FROM enterprise.invoice_lines il
           WHERE il.sandbox_id = $1 AND il.invoice_id = $3::uuid
           GROUP BY il.product_id
         ) cand ON cand.product_id = l.product_id
         WHERE l.sandbox_id = $1 AND l.purchase_order_id = $2
         ORDER BY l.line_number`,
        [context.sandboxId, purchaseOrderId, candidate?.id ?? null],
      );
      purchaseOrder = {
        id: asText(order.id),
        reference: asText(order.reference),
        status: asText(order.status) as NonNullable<
          z.infer<typeof InvoiceContextResponseSchema>['purchaseOrder']
        >['status'],
        version: asInteger(order.version),
        expectedAt: asIso(order.expected_at),
        supplier: mapSupplier({
          id: order.supplier_id,
          reference: order.supplier_code,
          name: order.supplier_name,
          status: order.supplier_status,
          version: order.supplier_version,
          created_at: order.supplier_created_at,
          updated_at: order.supplier_updated_at,
        }),
        lines: orderLineRows.map((row) => {
          const prior = asInteger(row.prior_invoiced_quantity);
          const candidateQuantity = asInteger(row.candidate_invoiced_quantity);
          return {
            lineId: asText(row.id),
            lineNumber: asInteger(row.line_number),
            product: mapProduct(nestedProduct(row)),
            orderedQuantity: asInteger(row.ordered_quantity),
            receivedQuantity: asInteger(row.received_quantity),
            unreceivedQuantity:
              asInteger(row.ordered_quantity) - asInteger(row.received_quantity),
            unitPriceMinor: asMoney(row.unit_price_minor),
            currency: 'EUR' as const,
            confirmedArrivalAt: asIso(row.confirmed_arrival_at),
            version: asInteger(row.version),
            priorInvoicedQuantity: prior,
            candidateInvoicedQuantity: candidateQuantity,
            totalInvoicedQuantity: prior + candidateQuantity,
          };
        }),
      };

      const totals = await queryRows<TotalRow>(
        this.pool,
        `SELECT COALESCE(sum(net_minor), 0)::bigint AS total
         FROM enterprise.invoices
         WHERE sandbox_id = $1 AND purchase_order_id = $2
           AND status <> 'void'
           AND ($3::uuid IS NULL OR id <> $3::uuid)`,
        [context.sandboxId, purchaseOrderId, candidate?.id ?? null],
      );
      priorInvoicedTotalMinor = asComputedMoney(totals[0]?.total ?? '0');

      deliveryRows = await queryRows<DeliveryRow>(
        this.pool,
        `SELECT id, reference, status, delivery_date, document_key_sha256,
                purchase_order_id, version, created_at, updated_at
         FROM enterprise.deliveries
         WHERE sandbox_id = $1 AND purchase_order_id = $2 AND status <> 'void'
         ORDER BY delivery_date, id
         LIMIT 101`,
        [context.sandboxId, purchaseOrderId],
      );
      const visibleDeliveryIds = deliveryRows.slice(0, 100).map((row) => row.id);
      if (visibleDeliveryIds.length > 0) {
        deliveryLines = await queryRows<DeliveryLineRow>(
          this.pool,
          `SELECT l.id, l.delivery_id, l.line_number, l.quantity, l.version,
                  pr.id AS product_id, pr.sku, pr.name AS product_name, pr.category,
                  pr.status AS product_status, pr.version AS product_version,
                  pr.created_at AS product_created_at, pr.updated_at AS product_updated_at
           FROM enterprise.delivery_lines l
           JOIN enterprise.products pr
             ON pr.sandbox_id = l.sandbox_id AND pr.id = l.product_id
           WHERE l.sandbox_id = $1 AND l.delivery_id = ANY($2::uuid[])
           ORDER BY l.delivery_id, l.line_number`,
          [context.sandboxId, visibleDeliveryIds],
        );
      }
    }

    const linesByDelivery = new Map<string, DeliveryLineRow[]>();
    for (const line of deliveryLines) {
      const group = linesByDelivery.get(line.delivery_id) ?? [];
      group.push(line);
      linesByDelivery.set(line.delivery_id, group);
    }

    const deliveries = deliveryRows.slice(0, 100).map((row) => ({
      id: asText(row.id),
      reference: asText(row.reference),
      status: asText(row.status) as 'staged' | 'registered' | 'void',
      deliveryDate: asIso(row.delivery_date),
      documentKeySha256: row.document_key_sha256,
      purchaseOrderId: asText(row.purchase_order_id),
      version: asInteger(row.version),
      lines: (linesByDelivery.get(row.id) ?? []).map((line) => ({
        id: asText(line.id),
        lineNumber: asInteger(line.line_number),
        product: mapProduct(nestedProduct(line)),
        quantity: asInteger(line.quantity),
        version: asInteger(line.version),
      })),
      createdAt: asIso(row.created_at),
      updatedAt: asIso(row.updated_at),
    }));

    const invoice: z.infer<typeof InvoiceSchema> | null =
      candidate === null
        ? null
        : checked(InvoiceSchema, {
            ...invoiceSummary(candidate),
            createdAt: asIso(candidate.created_at),
            updatedAt: asIso(candidate.updated_at),
            documentKeys,
            lines: candidateLines.map((row) => ({
              id: asText(row.id),
              lineNumber: asInteger(row.line_number),
              product: mapProduct(nestedProduct(row)),
              quantity: asInteger(row.quantity),
              unitPriceMinor: asMoney(row.unit_price_minor),
              netMinor: asMoney(row.net_minor),
              taxRateBp: asInteger(row.tax_rate_bp),
              taxMinor: asMoney(row.tax_minor),
              grossMinor: asMoney(row.gross_minor),
              currency: 'EUR' as const,
              version: asInteger(row.version),
            })),
          });

    return checked(InvoiceContextResponseSchema, {
      sandboxId: context.sandboxId,
      businessEffectiveAt: context.businessEffectiveAt.toISOString(),
      supplier: mapSupplier(supplier),
      invoice,
      identityMatches: identityRows.slice(0, 10).map(invoiceSummary),
      identityMatchesTruncated: identityRows.length > 10,
      contentHashMatches: contentHashRows.slice(0, 10).map(invoiceSummary),
      contentHashMatchesTruncated: contentHashRows.length > 10,
      purchaseOrder,
      deliveries,
      deliveriesTruncated: deliveryRows.length > 100,
      priorInvoicedTotalMinor,
    });
  }
}
