import type {
  CustomerClaim,
  CustomerContextResponse,
  CustomerDependency,
  CustomerInvestigation,
  CustomerResolutionOption,
} from '@nexus/contracts';
import type { EnterpriseReadPort } from '../../ports/enterprise.js';
import { resolveCustomerIdentity } from './identity.js';
import {
  buildCustomerResolution,
  customerImpactDetails,
  type CustomerResolutionInput,
} from '@nexus/domain/customer/resolution-options';

export interface CustomerBillingEvidence {
  readonly reportId: string;
  readonly reportHash: string;
  readonly invoiceId: string;
  readonly invoiceVersion: number;
  readonly amountMinor: string;
}

export interface CustomerLinkedEvidencePort {
  findBillingEvidence(input: {
    readonly sandboxId: string;
    readonly customerId: string;
    readonly salesOrderId: string;
  }): Promise<CustomerBillingEvidence | null>;
}

export interface CustomerInvestigationDependencies {
  readonly enterprise: Pick<EnterpriseReadPort, 'getCustomerContext' | 'getInventory'>;
  readonly linkedEvidence: CustomerLinkedEvidencePort;
}

export interface CustomerInvestigationOptions {
  readonly sandboxId: string;
  readonly correlationId: string;
  readonly timeoutMs?: number;
}

function emptyInvestigation(
  claim: CustomerClaim,
  values: Partial<CustomerInvestigation>,
): CustomerInvestigation {
  return {
    requestId: claim.requestId,
    intent: claim.intent,
    status: 'needs_input',
    identityMatch: 'unknown',
    customerId: null,
    salesOrderId: null,
    candidateCustomerIds: [],
    candidateOrderIds: [],
    resolutions: [],
    impacts: {
      lateCalendarDays: 0,
      delayPenaltyMinor: null,
      returnQuantity: null,
      replacementQuantity: null,
      availableStock: null,
      billingDiscrepancyMinor: null,
      deliveryAddressConfirmed: false,
    },
    missingFields: [],
    dependency: null,
    linkedEvidenceIds: [],
    contextCapturedAt: null,
    reason: null,
    ...values,
  };
}

function proposedDependency(
  claim: CustomerClaim,
  context: CustomerContextResponse,
  planDependency: { readonly caseType: 'A' | 'B'; readonly reason: string },
): CustomerDependency {
  const order = context.salesOrder;
  return {
    caseType: planDependency.caseType,
    reason: planDependency.reason,
    proposedIntake: {
      title:
        planDependency.caseType === 'A'
          ? `Supply check for ${context.customer.reference}${order === null ? '' : ` ${order.reference}`}`
          : `Billing evidence for ${context.customer.reference}${order === null ? '' : ` ${order.reference}`}`,
      summary: `Customer request ${claim.requestId} requires ${planDependency.reason} on exact order ${order?.reference ?? 'unknown'}; ${claim.message.slice(0, 500)}`,
      scenario: planDependency.caseType === 'A' ? 'supply' : 'reconciliation',
    },
  };
}

/**
 * Deterministic scenario-C investigation. It resolves identity only from exact
 * references/context, reads authoritative order/terms/delivery/stock facts and
 * composes the existing eligibility predicates. No model or free-form value
 * establishes identity, eligibility or a financial amount.
 */
export async function investigateCustomerClaim(
  claim: CustomerClaim,
  options: CustomerInvestigationOptions,
  dependencies: CustomerInvestigationDependencies,
): Promise<CustomerInvestigation> {
  if (claim.customerReference === undefined) {
    return emptyInvestigation(claim, {
      missingFields: ['customerReference'],
      reason: 'customer_reference_required',
    });
  }
  let context: CustomerContextResponse;
  try {
    context = await dependencies.enterprise.getCustomerContext(
      {
        customerReference: claim.customerReference,
        ...(claim.orderReference === undefined
          ? {}
          : { salesOrderReference: claim.orderReference }),
      },
      {
        sandboxId: options.sandboxId,
        correlationId: options.correlationId,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
    );
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '';
    return emptyInvestigation(claim, {
      identityMatch: code === 'CONFLICT' ? 'ambiguous' : 'unknown',
      missingFields: claim.orderReference === undefined ? [] : ['orderReference'],
      reason:
        code === 'NOT_FOUND'
          ? 'customer_not_found'
          : code === 'CONFLICT'
            ? 'identity_conflict'
            : 'customer_context_unavailable',
    });
  }

  const identity = resolveCustomerIdentity(claim, context);
  if (identity.match !== 'exact' || identity.salesOrderId === null) {
    return emptyInvestigation(claim, {
      identityMatch: identity.match,
      customerId: identity.customerId,
      salesOrderId: identity.salesOrderId,
      candidateOrderIds: [...identity.candidateOrderIds],
      missingFields: [...identity.missingFields],
      contextCapturedAt: context.businessEffectiveAt,
      reason: identity.reason,
    });
  }

  const order = context.salesOrder;
  if (order === null) {
    return emptyInvestigation(claim, {
      identityMatch: identity.match,
      customerId: identity.customerId,
      contextCapturedAt: context.businessEffectiveAt,
      missingFields: ['orderReference'],
      reason: 'order_not_found',
    });
  }

  let priorReturnQuantity = 0;
  let confirmedDamagedQuantity = 0;
  const returnedByLine = new Map<string, number>();
  const damagedByLine = new Map<string, number>();
  for (const authorization of context.returnAuthorizations) {
    for (const line of authorization.lines) {
      priorReturnQuantity += line.quantity;
      returnedByLine.set(
        line.salesOrderLineId,
        (returnedByLine.get(line.salesOrderLineId) ?? 0) + line.quantity,
      );
      if (line.reason === 'damaged') {
        confirmedDamagedQuantity += line.quantity;
        damagedByLine.set(
          line.salesOrderLineId,
          (damagedByLine.get(line.salesOrderLineId) ?? 0) + line.quantity,
        );
      }
    }
  }
  let priorReplacementQuantity = 0;
  const replacedByLine = new Map<string, number>();
  for (const shipment of context.replacementShipments) {
    for (const line of shipment.lines) {
      priorReplacementQuantity += line.quantity;
      replacedByLine.set(
        line.salesOrderLineId,
        (replacedByLine.get(line.salesOrderLineId) ?? 0) + line.quantity,
      );
    }
  }
  const deliveredQuantity = order.lines.reduce((total, line) => total + line.quantity, 0);
  const availableQuantity = Math.max(0, deliveredQuantity - priorReturnQuantity);

  let availableStock: number | null;
  try {
    const inventory = await dependencies.enterprise.getInventory(
      { productIds: [...new Set(order.lines.map((line) => line.product.id))].slice(0, 20) },
      {
        sandboxId: options.sandboxId,
        correlationId: options.correlationId,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
    );
    const available = order.lines.map((line) => {
      const item = inventory.items.find(
        (candidate) => candidate.product.id === line.product.id,
      );
      return item?.availableForAllocation ?? null;
    });
    availableStock = available.some((value) => value === null)
      ? null
      : Math.min(...(available as number[]));
  } catch {
    availableStock = null;
  }

  const billing =
    claim.intent === 'billing_discrepancy'
      ? await dependencies.linkedEvidence.findBillingEvidence({
          sandboxId: options.sandboxId,
          customerId: context.customer.id,
          salesOrderId: order.id,
        })
      : null;

  const hasActiveReservation = order.status === 'allocated';
  const facts: CustomerResolutionInput = {
    intent: claim.intent,
    orderStatus: order.status,
    customerStatus: context.customer.status,
    deliveredAt: order.deliveredAt,
    shippedAt: order.shippedAt,
    promisedDeliveryAt: order.promisedDeliveryAt,
    businessEffectiveAt: context.businessEffectiveAt,
    returnWindowDays: context.terms.returnWindowDays,
    replacementWindowDays: context.terms.replacementWindowDays,
    addressChangeAllowedBeforeDispatch:
      context.terms.addressChangeAllowedBeforeDispatch,
    hasActiveReservation,
    hasDeliveryAddress: context.deliveryAddress !== null,
    requestedQuantity: claim.requestedQuantity ?? null,
    availableQuantity,
    confirmedDamagedQuantity,
    priorReplacementQuantity,
    availableStock,
    hasAddress: claim.address !== undefined,
    hasBillingReport: billing !== null,
    billingDiscrepancyMinor: billing?.amountMinor ?? null,
    dailyPenaltyMinor: order.contractualPenaltyDailyMinor,
    penaltyCapMinor: order.contractualPenaltyCapMinor,
    lines: order.lines.map((line) => ({
      lineId: line.lineId,
      deliveredQuantity: line.quantity,
      priorReturnedQuantity: returnedByLine.get(line.lineId) ?? 0,
      confirmedDamagedQuantity: damagedByLine.get(line.lineId) ?? 0,
      priorReplacementQuantity: replacedByLine.get(line.lineId) ?? 0,
    })),
  };
  const plan = buildCustomerResolution(facts);
  const impacts = customerImpactDetails(facts, plan);
  const resolutions: CustomerResolutionOption[] = plan.options.map((resolution) => ({
    kind: resolution.kind,
    eligible: resolution.eligible,
    reason: resolution.reason,
    allowedActionKind:
      resolution.allowedActionKind === null
        ? null
        : (resolution.allowedActionKind as CustomerResolutionOption['allowedActionKind']),
    quantity: resolution.quantity,
    amountMinor: resolution.amountMinor,
    detail: resolution.detail,
  }));
  const dependency =
    plan.dependency === null
      ? null
      : proposedDependency(claim, context, plan.dependency);
  return {
    requestId: claim.requestId,
    intent: claim.intent,
    status: plan.status,
    identityMatch: 'exact',
    customerId: context.customer.id,
    salesOrderId: order.id,
    candidateCustomerIds: [],
    candidateOrderIds: [],
    resolutions,
    impacts,
    missingFields: [...plan.missingFields],
    dependency,
    linkedEvidenceIds: billing === null ? [] : [billing.reportId],
    contextCapturedAt: context.businessEffectiveAt,
    reason: plan.reason,
  };
}
