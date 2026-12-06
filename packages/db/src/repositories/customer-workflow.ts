import { sql } from 'drizzle-orm';
import {
  CustomerClaimSchema,
  type CustomerClaim,
} from '@nexus/contracts';
import type { CustomerWorkflowStore } from '@nexus/application/scenarios/customer/steps';
import type { CustomerBillingEvidence } from '@nexus/application/scenarios/customer/investigation';
import type { NexusDb } from '../connection.js';
import { createSupplyWorkflowStore } from './supply-workflow.js';

interface Row {
  [key: string]: unknown;
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function claimFromFields(
  fields: Record<string, unknown>,
  caseId: string,
): CustomerClaim | null {
  const text = (key: string): string | undefined => {
    const value = fields[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  };
  const intent = text('intent');
  const message = text('message');
  if (intent === undefined || message === undefined) {
    return null;
  }
  const quantityRaw = text('requested_quantity');
  const quantity =
    quantityRaw === undefined ? undefined : Number.parseInt(quantityRaw, 10);
  const line1 = text('address_line1');
  const city = text('address_city');
  const postalCode = text('address_postal_code');
  const countryCode = text('address_country_code');
  const address =
    line1 === undefined ||
    city === undefined ||
    postalCode === undefined ||
    countryCode === undefined
      ? undefined
      : {
          line1,
          line2: text('address_line2') ?? null,
          city,
          postalCode,
          countryCode,
        };
  const candidate = {
    requestId: text('request_id') ?? text('request_reference') ?? caseId,
    intent,
    message,
    ...(text('customer_reference') === undefined
      ? {}
      : { customerReference: text('customer_reference') }),
    ...(text('order_reference') === undefined
      ? {}
      : { orderReference: text('order_reference') }),
    ...(quantity === undefined || Number.isNaN(quantity)
      ? {}
      : { requestedQuantity: quantity }),
    ...(address === undefined ? {} : { address }),
  };
  const parsed = CustomerClaimSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function timestamp(value: unknown): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Scenario-C persistence. The claim is operator-authored intake data stored as
 * evidence (either an explicit `customer_claim` artifact or the shared human
 * input fields); the workflow never invents it. Billing evidence must be a
 * current, non-superseded reconciliation report on a same-sandbox case linked
 * to the exact sales order, never merely another order of the same customer.
 */
export function createCustomerWorkflowStore(
  db: NexusDb,
): CustomerWorkflowStore {
  const base = createSupplyWorkflowStore(db);
  return {
    ...base,
    async loadClaim(sandboxId: string, caseId: string): Promise<CustomerClaim | null> {
      const artifactRows = asRows<Row>(
        await db.execute(sql`
          SELECT captured_facts, captured_at FROM nexus.evidence
          WHERE sandbox_id = ${sandboxId}
            AND case_id = ${caseId}
            AND captured_facts->>'artifact' = 'customer_claim'
          ORDER BY captured_at DESC, id DESC
          LIMIT 1
        `),
      );
      const artifactFacts = record(artifactRows[0]?.['captured_facts']);
      const artifactClaim = artifactFacts?.['claim'];
      const artifactAt = timestamp(artifactRows[0]?.['captured_at']);
      const inputRows = asRows<Row>(
        await db.execute(sql`
          SELECT captured_facts, captured_at FROM nexus.evidence
          WHERE sandbox_id = ${sandboxId}
            AND case_id = ${caseId}
            AND kind = 'human_input'
            AND captured_facts ? 'fields'
          ORDER BY captured_at DESC, id DESC
          LIMIT 1
        `),
      );
      const inputFacts = record(inputRows[0]?.['captured_facts']);
      const fields = record(inputFacts?.['fields']);
      const inputClaim =
        fields === null ? null : claimFromFields(fields, caseId);
      const inputAt = timestamp(inputRows[0]?.['captured_at']);
      // The most recent operator-authored intake wins. This prevents an older
      // explicit claim artifact from shadowing a later clarification supplied
      // through the shared human-input fields.
      if (inputClaim !== null && inputAt >= artifactAt) {
        return inputClaim;
      }
      if (artifactClaim !== undefined) {
        const parsed = CustomerClaimSchema.safeParse(artifactClaim);
        if (parsed.success) {
          return parsed.data;
        }
      }
      return inputClaim;
    },

    async findBillingEvidence(input: {
      readonly sandboxId: string;
      readonly customerId: string;
      readonly salesOrderId: string;
    }): Promise<CustomerBillingEvidence | null> {
      const rows = asRows<Row>(
        await db.execute(sql`
          SELECT e.id, e.captured_facts
          FROM nexus.evidence e
          JOIN nexus.case_entity_links l
            ON l.sandbox_id = e.sandbox_id AND l.case_id = e.case_id
          WHERE e.sandbox_id = ${input.sandboxId}
            AND e.kind = 'reconciliation_report'
            AND e.source_status = 'available'
            AND e.superseded_at IS NULL
            AND l.system = 'enterprise'
            AND l.entity_type = 'sales_order'
            AND l.entity_id = ${input.salesOrderId}
            AND e.captured_facts->>'invoiceId' IS NOT NULL
            AND e.captured_facts->>'reportHash' IS NOT NULL
          ORDER BY e.captured_at DESC, e.id DESC
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (row === undefined) {
        return null;
      }
      const facts = record(row['captured_facts']);
      const report = record(facts?.['report']);
      const totals = record(report?.['totals']);
      const difference = totals?.['netDifferenceMinor'];
      const invoiceId = facts?.['invoiceId'];
      const invoiceVersion = facts?.['invoiceVersion'];
      const reportHash = facts?.['reportHash'];
      if (
        typeof difference !== 'string' ||
        difference.startsWith('-') ||
        difference === '0' ||
        typeof invoiceId !== 'string' ||
        typeof invoiceVersion !== 'number' ||
        typeof reportHash !== 'string' ||
        typeof row['id'] !== 'string'
      ) {
        return null;
      }
      return {
        reportId: row['id'],
        reportHash,
        invoiceId,
        invoiceVersion,
        amountMinor: difference,
      };
    },
  };
}
