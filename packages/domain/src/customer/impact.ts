export interface CustomerImpactDetails {
  readonly lateCalendarDays: number;
  readonly delayPenaltyMinor: string | null;
  readonly returnQuantity: number | null;
  readonly replacementQuantity: number | null;
  readonly availableStock: number | null;
  readonly billingDiscrepancyMinor: string | null;
  readonly deliveryAddressConfirmed: boolean;
}

export function lateCalendarDays(promisedIso: string, nowIso: string): number {
  const promised = Date.parse(promisedIso);
  const now = Date.parse(nowIso);
  if (!Number.isFinite(promised) || !Number.isFinite(now) || now <= promised) {
    return 0;
  }
  return Math.floor((now - promised) / 86_400_000);
}

export function delayPenaltyMinor(
  lateDays: number,
  dailyMinor: string | null,
  capMinor: string | null,
): string | null {
  if (lateDays <= 0 || dailyMinor === null || capMinor === null) {
    return null;
  }
  try {
    const total = BigInt(lateDays) * BigInt(dailyMinor);
    const cap = BigInt(capMinor);
    return (total < cap ? total : cap).toString();
  } catch {
    return null;
  }
}

export interface CustomerImpactInput {
  readonly businessEffectiveAt: string;
  readonly promisedDeliveryAt: string;
  readonly dailyPenaltyMinor: string | null;
  readonly penaltyCapMinor: string | null;
  readonly availableStock: number | null;
  readonly billingDiscrepancyMinor: string | null;
  readonly hasDeliveryAddress: boolean;
  readonly returnQuantity: number | null;
  readonly replacementQuantity: number | null;
}

export function computeCustomerImpacts(input: CustomerImpactInput): CustomerImpactDetails {
  const lateDays = lateCalendarDays(input.promisedDeliveryAt, input.businessEffectiveAt);
  return {
    lateCalendarDays: lateDays,
    delayPenaltyMinor: delayPenaltyMinor(
      lateDays,
      input.dailyPenaltyMinor,
      input.penaltyCapMinor,
    ),
    returnQuantity: input.returnQuantity,
    replacementQuantity: input.replacementQuantity,
    availableStock: input.availableStock,
    billingDiscrepancyMinor: input.billingDiscrepancyMinor,
    deliveryAddressConfirmed: input.hasDeliveryAddress,
  };
}
