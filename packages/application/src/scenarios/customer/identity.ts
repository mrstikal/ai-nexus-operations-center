import type {
  CustomerClaim,
  CustomerContextResponse,
  CustomerIdentityMatch,
} from '@nexus/contracts';

export interface ResolvedCustomerIdentity {
  readonly match: CustomerIdentityMatch;
  readonly customerId: string | null;
  readonly salesOrderId: string | null;
  readonly candidateOrderIds: readonly string[];
  readonly missingFields: readonly string[];
  readonly reason: string | null;
}

/**
 * Exact identity/order resolution from the authoritative customer context.
 * Name similarity is never used; a missing order reference with several
 * candidate orders is an explicit ambiguity requiring clarification.
 */
export function resolveCustomerIdentity(
  claim: CustomerClaim,
  context: CustomerContextResponse,
): ResolvedCustomerIdentity {
  if (claim.customerReference === undefined) {
    return {
      match: 'unknown',
      customerId: null,
      salesOrderId: null,
      candidateOrderIds: [],
      missingFields: ['customerReference'],
      reason: 'customer_reference_required',
    };
  }
  if (context.customer.reference !== claim.customerReference) {
    return {
      match: 'unknown',
      customerId: null,
      salesOrderId: null,
      candidateOrderIds: [],
      missingFields: [],
      reason: 'customer_not_found',
    };
  }
  if (claim.orderReference !== undefined) {
    if (
      context.salesOrder !== null &&
      context.salesOrder.reference === claim.orderReference &&
      context.orderMatch === 'exact'
    ) {
      return {
        match: 'exact',
        customerId: context.customer.id,
        salesOrderId: context.salesOrder.id,
        candidateOrderIds: [],
        missingFields: [],
        reason: null,
      };
    }
    return {
      match: 'ambiguous',
      customerId: context.customer.id,
      salesOrderId: null,
      candidateOrderIds: context.candidateOrders.map((order) => order.id),
      missingFields: [],
      reason: 'order_reference_mismatch',
    };
  }
  if (context.orderMatch === 'exact' && context.salesOrder !== null) {
    return {
      match: 'exact',
      customerId: context.customer.id,
      salesOrderId: context.salesOrder.id,
      candidateOrderIds: [],
      missingFields: [],
      reason: null,
    };
  }
  if (context.orderMatch === 'ambiguous') {
    return {
      match: 'exact',
      customerId: context.customer.id,
      salesOrderId: null,
      candidateOrderIds: context.candidateOrders.map((order) => order.id),
      missingFields: ['orderReference'],
      reason: 'multiple_orders_require_exact_reference',
    };
  }
  return {
    match: 'exact',
    customerId: context.customer.id,
    salesOrderId: null,
    candidateOrderIds: [],
    missingFields: ['orderReference'],
    reason: 'customer_has_no_order',
  };
}
