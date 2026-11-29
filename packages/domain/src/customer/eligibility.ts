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
