import {
  NET_TOLERANCE_MINOR,
  PRICE_TOLERANCE_MINOR_PER_UNIT,
  TAX_TOLERANCE_MINOR_PER_LINE,
} from '@nexus/contracts';

/** Half-up tax rounded once from the exact integer net. */
export function halfUpTax(netMinor: bigint, taxRateBp: number): bigint {
  if (netMinor < 0n) {
    throw new Error('Tax net must be non-negative');
  }
  if (!Number.isInteger(taxRateBp) || taxRateBp < 0 || taxRateBp > 10_000) {
    throw new Error('Tax rate must be an integer basis-point value');
  }
  return (netMinor * BigInt(taxRateBp) + 5_000n) / 10_000n;
}

export interface PriceToleranceResult {
  readonly unitPriceWithinTolerance: boolean;
  readonly netWithinTolerance: boolean;
  readonly withinTolerance: boolean;
  readonly unitPriceDifferenceMinor: bigint;
  readonly netDifferenceMinor: bigint;
}

/**
 * Conjunctive tolerance: the observed unit price may differ by at most one
 * minor unit per unit AND the absolute invoice net difference may be at most
 * EUR 1.00 (100 minor units). Both conditions must hold.
 */
export function evaluatePriceTolerance(input: {
  readonly observedUnitPriceMinor: bigint;
  readonly expectedUnitPriceMinor: bigint;
  readonly observedNetMinor: bigint;
  readonly expectedNetMinor: bigint;
}): PriceToleranceResult {
  const unitPriceDifferenceMinor =
    input.observedUnitPriceMinor - input.expectedUnitPriceMinor;
  const netDifferenceMinor = input.observedNetMinor - input.expectedNetMinor;
  const unitPriceWithinTolerance =
    abs(unitPriceDifferenceMinor) <= PRICE_TOLERANCE_MINOR_PER_UNIT;
  const netWithinTolerance = abs(netDifferenceMinor) <= NET_TOLERANCE_MINOR;
  return {
    unitPriceWithinTolerance,
    netWithinTolerance,
    withinTolerance: unitPriceWithinTolerance && netWithinTolerance,
    unitPriceDifferenceMinor,
    netDifferenceMinor,
  };
}

/** One cent per line of tax rounding is tolerated; more is a discrepancy. */
export function taxWithinTolerance(
  observedTaxMinor: bigint,
  expectedTaxMinor: bigint,
): boolean {
  return abs(observedTaxMinor - expectedTaxMinor) <= TAX_TOLERANCE_MINOR_PER_LINE;
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}
