/**
 * Pure scenario-C return eligibility (F37). Delivered quantities and prior
 * authorizations come from locked authoritative rows; the caller never passes
 * an eligibility flag. A return authorization never changes stock or money.
 */

export const RETURN_REASON_CODES = [
  'damaged',
  'wrong_item',
  'not_needed',
  'other',
] as const;
export type ReturnReasonCode = (typeof RETURN_REASON_CODES)[number];

export const MAX_RETURN_WINDOW_DAYS = 30;

export interface ReturnEligibilityLine {
  readonly lineId: string;
  readonly productId: string;
  readonly deliveredQuantity: number;
  readonly priorAuthorizedQuantity: number;
}

export interface ReturnRequestLine {
  readonly lineId: string;
  readonly quantity: number;
  readonly reason: ReturnReasonCode;
}

export type ReturnIneligibilityReason =
  | 'customer_inactive'
  | 'order_not_delivered'
  | 'missing_delivery_date'
  | 'outside_return_window'
  | 'terms_not_returnable'
  | 'unknown_line'
  | 'duplicate_line'
  | 'quantity_exceeded';

export interface ReturnEligibilityFailure {
  readonly reason: ReturnIneligibilityReason;
  readonly lineId: string | null;
  readonly availableQuantity: number | null;
}

export interface ReturnEligibilityInput {
  /** Sandbox business effective date, ISO-8601 UTC. */
  readonly businessEffectiveAt: string;
  readonly deliveredAt: string | null;
  readonly orderStatus: string;
  readonly customerStatus: string;
  readonly returnWindowDays: number;
  readonly lines: readonly ReturnEligibilityLine[];
  readonly requested: readonly ReturnRequestLine[];
}

export type ReturnEligibilityResult =
  | {
      readonly eligible: true;
      readonly lines: readonly {
        readonly lineId: string;
        readonly productId: string;
        readonly quantity: number;
        readonly reason: ReturnReasonCode;
      }[];
    }
  | { readonly eligible: false; readonly failure: ReturnEligibilityFailure };

function parseUtcDate(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function utcCalendarDay(milliseconds: number): number {
  return Math.floor(milliseconds / 86_400_000);
}

export function calendarDaysBetween(fromIso: string, toIso: string): number | null {
  const from = parseUtcDate(fromIso);
  const to = parseUtcDate(toIso);
  if (from === null || to === null) {
    return null;
  }
  return utcCalendarDay(to) - utcCalendarDay(from);
}

function failure(
  reason: ReturnIneligibilityReason,
  lineId: string | null = null,
  availableQuantity: number | null = null,
): ReturnEligibilityResult {
  return { eligible: false, failure: { reason, lineId, availableQuantity } };
}

export function evaluateReturnEligibility(
  input: ReturnEligibilityInput,
): ReturnEligibilityResult {
  if (input.customerStatus !== 'active') {
    return failure('customer_inactive');
  }
  if (input.orderStatus !== 'delivered') {
    return failure('order_not_delivered');
  }
  if (input.deliveredAt === null) {
    return failure('missing_delivery_date');
  }
  if (input.returnWindowDays <= 0) {
    return failure('terms_not_returnable');
  }
  const ageDays = calendarDaysBetween(input.deliveredAt, input.businessEffectiveAt);
  if (ageDays === null || ageDays < 0) {
    return failure('outside_return_window');
  }
  const windowDays = Math.min(MAX_RETURN_WINDOW_DAYS, input.returnWindowDays);
  if (ageDays > windowDays) {
    return failure('outside_return_window');
  }

  const linesById = new Map(input.lines.map((line) => [line.lineId, line]));
  const requestedIds = new Set<string>();
  const accepted: Array<{
    lineId: string;
    productId: string;
    quantity: number;
    reason: ReturnReasonCode;
  }> = [];
  for (const request of input.requested) {
    const line = linesById.get(request.lineId);
    if (!line) {
      return failure('unknown_line', request.lineId);
    }
    if (requestedIds.has(request.lineId)) {
      return failure('duplicate_line', request.lineId);
    }
    requestedIds.add(request.lineId);
    const available = line.deliveredQuantity - line.priorAuthorizedQuantity;
    if (available < 0 || request.quantity > available) {
      return failure('quantity_exceeded', request.lineId, Math.max(0, available));
    }
    accepted.push({
      lineId: line.lineId,
      productId: line.productId,
      quantity: request.quantity,
      reason: request.reason,
    });
  }
  return { eligible: true, lines: accepted };
}

export const MAX_REPLACEMENT_WINDOW_DAYS = 30;

export interface ReplacementEligibilityLine {
  readonly lineId: string;
  readonly productId: string;
  readonly deliveredQuantity: number;
  /** Quantity confirmed damaged by an authorized return/damage record. */
  readonly confirmedDamagedQuantity: number;
  /** Quantity already covered by earlier replacement shipments. */
  readonly priorReplacementQuantity: number;
}

export interface ReplacementRequestLine {
  readonly lineId: string;
  readonly quantity: number;
}

export type ReplacementIneligibilityReason =
  | 'customer_inactive'
  | 'order_not_delivered'
  | 'missing_delivery_date'
  | 'outside_replacement_window'
  | 'terms_not_replaceable'
  | 'unknown_line'
  | 'duplicate_line'
  | 'damage_not_confirmed'
  | 'quantity_exceeded';

export interface ReplacementEligibilityFailure {
  readonly reason: ReplacementIneligibilityReason;
  readonly lineId: string | null;
  readonly availableQuantity: number | null;
}

export interface ReplacementEligibilityInput {
  readonly businessEffectiveAt: string;
  readonly deliveredAt: string | null;
  readonly orderStatus: string;
  readonly customerStatus: string;
  readonly replacementWindowDays: number;
  readonly lines: readonly ReplacementEligibilityLine[];
  readonly requested: readonly ReplacementRequestLine[];
}

export type ReplacementEligibilityResult =
  | {
      readonly eligible: true;
      readonly lines: readonly {
        readonly lineId: string;
        readonly productId: string;
        readonly quantity: number;
      }[];
    }
  | { readonly eligible: false; readonly failure: ReplacementEligibilityFailure };

function replacementFailure(
  reason: ReplacementIneligibilityReason,
  lineId: string | null = null,
  availableQuantity: number | null = null,
): ReplacementEligibilityResult {
  return { eligible: false, failure: { reason, lineId, availableQuantity } };
}

export function evaluateReplacementEligibility(
  input: ReplacementEligibilityInput,
): ReplacementEligibilityResult {
  if (input.customerStatus !== 'active') {
    return replacementFailure('customer_inactive');
  }
  if (input.orderStatus !== 'delivered') {
    return replacementFailure('order_not_delivered');
  }
  if (input.deliveredAt === null) {
    return replacementFailure('missing_delivery_date');
  }
  if (input.replacementWindowDays <= 0) {
    return replacementFailure('terms_not_replaceable');
  }
  const ageDays = calendarDaysBetween(input.deliveredAt, input.businessEffectiveAt);
  if (ageDays === null || ageDays < 0) {
    return replacementFailure('outside_replacement_window');
  }
  const windowDays = Math.min(MAX_REPLACEMENT_WINDOW_DAYS, input.replacementWindowDays);
  if (ageDays > windowDays) {
    return replacementFailure('outside_replacement_window');
  }

  const linesById = new Map(input.lines.map((line) => [line.lineId, line]));
  const requestedIds = new Set<string>();
  const accepted: Array<{ lineId: string; productId: string; quantity: number }> = [];
  for (const request of input.requested) {
    const line = linesById.get(request.lineId);
    if (!line) {
      return replacementFailure('unknown_line', request.lineId);
    }
    if (requestedIds.has(request.lineId)) {
      return replacementFailure('duplicate_line', request.lineId);
    }
    requestedIds.add(request.lineId);
    const available =
      Math.min(line.deliveredQuantity, line.confirmedDamagedQuantity) -
      line.priorReplacementQuantity;
    if (available <= 0) {
      return replacementFailure('damage_not_confirmed', request.lineId, 0);
    }
    if (request.quantity > available) {
      return replacementFailure('quantity_exceeded', request.lineId, available);
    }
    accepted.push({
      lineId: line.lineId,
      productId: line.productId,
      quantity: request.quantity,
    });
  }
  return { eligible: true, lines: accepted };
}

export type AddressChangeIneligibilityReason =
  | 'order_not_confirmed'
  | 'order_allocated'
  | 'order_shipped'
  | 'address_invalid';

export interface AddressChangeInput {
  readonly orderStatus: string;
  readonly hasActiveReservation: boolean;
  readonly shippedAt: string | null;
  readonly deliveredAt: string | null;
  readonly address: {
    readonly line1: string;
    readonly line2: string | null;
    readonly city: string;
    readonly postalCode: string;
    readonly countryCode: string;
  };
}

export type AddressChangeResult =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: AddressChangeIneligibilityReason };

/**
 * Pre-dispatch delivery address eligibility (F40). Only a confirmed,
 * unallocated, unshipped order may receive exactly one bounded structured
 * address; no price, quantity, customer or payment field is part of this
 * predicate.
 */
export function evaluateAddressChange(input: AddressChangeInput): AddressChangeResult {
  if (input.orderStatus !== 'confirmed') {
    return { eligible: false, reason: 'order_not_confirmed' };
  }
  if (input.hasActiveReservation) {
    return { eligible: false, reason: 'order_allocated' };
  }
  if (input.shippedAt !== null || input.deliveredAt !== null) {
    return { eligible: false, reason: 'order_shipped' };
  }
  const address = input.address;
  const postalValid = /^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(address.postalCode);
  if (
    address.line1.trim().length === 0 ||
    address.line1.length > 200 ||
    (address.line2 !== null &&
      (address.line2.trim().length === 0 || address.line2.length > 200)) ||
    address.city.trim().length === 0 ||
    address.city.length > 100 ||
    address.postalCode.length < 2 ||
    address.postalCode.length > 20 ||
    !postalValid ||
    !/^[A-Z]{2}$/.test(address.countryCode)
  ) {
    return { eligible: false, reason: 'address_invalid' };
  }
  return { eligible: true };
}
