import {
  computeCustomerImpacts,
  type CustomerImpactDetails,
} from './impact.js';

export interface CustomerResolutionInput {
  readonly intent: string;
  readonly orderStatus: string;
  readonly customerStatus: string;
  readonly deliveredAt: string | null;
  readonly shippedAt: string | null;
  readonly promisedDeliveryAt: string;
  readonly businessEffectiveAt: string;
  readonly returnWindowDays: number;
  readonly replacementWindowDays: number;
  readonly addressChangeAllowedBeforeDispatch: boolean;
  readonly hasActiveReservation: boolean;
  readonly hasDeliveryAddress: boolean;
  readonly requestedQuantity: number | null;
  readonly availableQuantity: number;
  readonly confirmedDamagedQuantity: number;
  readonly priorReplacementQuantity: number;
  readonly availableStock: number | null;
  readonly hasAddress: boolean;
  readonly hasBillingReport: boolean;
  readonly billingDiscrepancyMinor: string | null;
  readonly dailyPenaltyMinor: string | null;
  readonly penaltyCapMinor: string | null;
}

export interface CustomerResolution {
  readonly kind:
    | 'status_response'
    | 'return_authorization'
    | 'replacement_shipment'
    | 'credit_note_draft'
    | 'address_change'
    | 'escalation';
  readonly eligible: boolean;
  readonly reason: string | null;
  readonly allowedActionKind: string | null;
  readonly quantity: number | null;
  readonly amountMinor: string | null;
  readonly detail: string;
}

export interface CustomerResolutionPlan {
  readonly options: readonly CustomerResolution[];
  readonly status: 'ready' | 'needs_input' | 'escalate' | 'dependency_required';
  readonly missingFields: readonly string[];
  readonly dependency: { readonly caseType: 'A' | 'B'; readonly reason: string } | null;
  readonly reason: string | null;
}

function option(
  kind: CustomerResolution['kind'],
  eligible: boolean,
  detail: string,
  values: Partial<CustomerResolution> = {},
): CustomerResolution {
  return {
    kind,
    eligible,
    reason: values.reason ?? null,
    allowedActionKind: values.allowedActionKind ?? null,
    quantity: values.quantity ?? null,
    amountMinor: values.amountMinor ?? null,
    detail,
  };
}

/**
 * Compose the already implemented return/replacement/address predicates into
 * scenario-C resolution options. No fuzzy identity, model opinion or invented
 * financial value enters this function.
 */
export function buildCustomerResolution(input: CustomerResolutionInput): CustomerResolutionPlan {
  switch (input.intent) {
    case 'delivery_status':
    case 'late_delivery': {
      return {
        options: [
          option(
            'status_response',
            true,
            `Order ${input.orderStatus}; promised ${input.promisedDeliveryAt}; shipped ${input.shippedAt ?? 'not yet'}.`,
          ),
        ],
        status: 'ready',
        missingFields: [],
        dependency: null,
        reason: null,
      };
    }
    case 'return': {
      if (input.customerStatus !== 'active') {
        return escalate('Customer is not active');
      }
      if (input.orderStatus !== 'delivered' || input.deliveredAt === null) {
        return escalate('Order is not delivered');
      }
      const requested = Math.min(
        input.requestedQuantity ?? Math.max(1, input.availableQuantity),
        Math.max(0, input.availableQuantity),
      );
      if (requested <= 0) {
        return escalate('No delivered quantity remains for a return');
      }
      return {
        options: [
          option('return_authorization', true, 'Eligible delivered quantity remains.', {
            allowedActionKind: 'enterprise.create_return_authorization',
            quantity: requested,
          }),
        ],
        status: 'ready',
        missingFields: [],
        dependency: null,
        reason: null,
      };
    }
    case 'damaged_item': {
      if (input.customerStatus !== 'active') {
        return escalate('Customer is not active');
      }
      if (input.orderStatus !== 'delivered' || input.deliveredAt === null) {
        return escalate('Order is not delivered');
      }
      const eligibleDamage = Math.min(
        input.confirmedDamagedQuantity,
        input.availableQuantity,
      );
      const remaining = eligibleDamage - input.priorReplacementQuantity;
      if (remaining <= 0) {
        return escalate('No confirmed damaged quantity remains');
      }
      const requested = Math.min(input.requestedQuantity ?? remaining, remaining);
      if (input.availableStock !== null && requested > input.availableStock) {
        return {
          options: [
            option('escalation', false, 'Replacement stock is insufficient.', {
              reason: 'insufficient_stock',
            }),
          ],
          status: 'escalate',
          missingFields: [],
          dependency: { caseType: 'A', reason: 'insufficient_stock' },
          reason: 'insufficient_stock',
        };
      }
      return {
        options: [
          option('replacement_shipment', true, 'Confirmed damaged quantity is replaceable.', {
            allowedActionKind: 'enterprise.create_replacement_shipment',
            quantity: requested,
          }),
        ],
        status: 'ready',
        missingFields: [],
        dependency: null,
        reason: null,
      };
    }
    case 'billing_discrepancy': {
      if (!input.hasBillingReport || input.billingDiscrepancyMinor === null) {
        return {
          options: [option('escalation', false, 'Linked B report evidence is missing.', {
            reason: 'billing_evidence_required',
          })],
          status: 'dependency_required',
          missingFields: [],
          dependency: { caseType: 'B', reason: 'billing_evidence_required' },
          reason: 'billing_evidence_required',
        };
      }
      return {
        options: [
          option('credit_note_draft', true, 'Verified B discrepancy is supported.', {
            allowedActionKind: 'enterprise.create_credit_note_draft',
            amountMinor: input.billingDiscrepancyMinor,
          }),
        ],
        status: 'ready',
        missingFields: [],
        dependency: null,
        reason: null,
      };
    }
    case 'address_change': {
      if (!input.addressChangeAllowedBeforeDispatch) {
        return escalate('Customer terms do not allow a pre-dispatch address change');
      }
      if (input.hasActiveReservation) {
        return escalate('Order is already allocated');
      }
      if (input.orderStatus !== 'confirmed' || input.shippedAt !== null) {
        return escalate('Only a confirmed, unshipped order can change address');
      }
      if (input.hasDeliveryAddress) {
        return escalate('A delivery address is already recorded');
      }
      if (!input.hasAddress) {
        return {
          options: [
            option('address_change', false, 'A complete structured address is required.', {
              reason: 'address_required',
            }),
          ],
          status: 'needs_input',
          missingFields: ['address'],
          dependency: null,
          reason: 'address_required',
        };
      }
      return {
        options: [
          option('address_change', true, 'The order can receive one pre-dispatch address.', {
            allowedActionKind: 'enterprise.change_delivery_address',
          }),
        ],
        status: 'ready',
        missingFields: [],
        dependency: null,
        reason: null,
      };
    }
    default:
      return escalate('Unsupported customer request');
  }
}

function escalate(reason: string): CustomerResolutionPlan {
  return {
    options: [option('escalation', false, reason, { reason })],
    status: 'escalate',
    missingFields: [],
    dependency: null,
    reason,
  };
}

export function customerImpactDetails(
  input: CustomerResolutionInput,
  plan: CustomerResolutionPlan,
): CustomerImpactDetails {
  const returnOption = plan.options.find(
    (candidate) => candidate.kind === 'return_authorization',
  );
  const replacementOption = plan.options.find(
    (candidate) => candidate.kind === 'replacement_shipment',
  );
  return computeCustomerImpacts({
    businessEffectiveAt: input.businessEffectiveAt,
    promisedDeliveryAt: input.promisedDeliveryAt,
    dailyPenaltyMinor: input.dailyPenaltyMinor,
    penaltyCapMinor: input.penaltyCapMinor,
    availableStock: input.availableStock,
    billingDiscrepancyMinor: input.billingDiscrepancyMinor,
    hasDeliveryAddress: input.hasDeliveryAddress,
    returnQuantity: returnOption?.quantity ?? null,
    replacementQuantity: replacementOption?.quantity ?? null,
  });
}
