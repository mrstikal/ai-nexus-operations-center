/**
 * Bounded OCR and rasterization limits. The extractor image is the only place
 * these run; a document can never raise them at runtime.
 */
export const OCR_TARGET_DPI = 300;
export const MAX_PAGE_PIXELS = 40_000_000;
export const DEFAULT_OCR_TIMEOUT_MS = 60_000;
export const MAX_OCR_TIMEOUT_MS = 100_000;
export const DEFAULT_OCR_TOTAL_BUDGET_MS = 90_000;
export const MAX_OCR_TOTAL_BUDGET_MS = 100_000;
export const OCR_REQUEST_SAFETY_MARGIN_MS = 20_000;
export const OCR_REVIEW_MEAN_CONFIDENCE = 85;
export const MAX_OCR_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_VISION_CROPS = 3;
export const MAX_VISION_CROP_PIXELS = 4_000_000;

/**
 * Scale a PDF page (points) to the 300-DPI OCR target, reducing it so the
 * decoded page stays within the 40-megapixel cap.
 */
export function pixelBoundedScale(
  widthPoints: number,
  heightPoints: number,
  dpi: number = OCR_TARGET_DPI,
): number {
  if (
    !Number.isFinite(widthPoints) ||
    !Number.isFinite(heightPoints) ||
    widthPoints <= 0 ||
    heightPoints <= 0 ||
    !Number.isFinite(dpi) ||
    dpi <= 0
  ) {
    throw new RangeError('Page dimensions and DPI must be positive finite numbers');
  }
  const base = dpi / 72;
  const pixels = widthPoints * base * heightPoints * base;
  if (pixels <= MAX_PAGE_PIXELS) {
    return base;
  }
  // Stay slightly below the cap so the caller's Math.ceil of both rounded
  // dimensions still fits within MAX_PAGE_PIXELS.
  return base * Math.sqrt(MAX_PAGE_PIXELS / pixels) * 0.999;
}

export function positiveIntFromEnv(
  value: string | undefined,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.min(parsed, maximum);
}

/**
 * Cumulative OCR budget for one extraction. It stays below the whole-request
 * timeout so a multi-page scan returns an actionable `OCR_TIMEOUT` review state
 * instead of being killed as a generic extractor outage.
 */
export function ocrTotalBudgetFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return positiveIntFromEnv(
    env['NEXUS_OCR_TOTAL_BUDGET_MS'],
    DEFAULT_OCR_TOTAL_BUDGET_MS,
    MAX_OCR_TOTAL_BUDGET_MS,
  );
}

/**
 * The effective OCR budget is also bounded by the configured extractor request
 * timeout, so a lower `NEXUS_EXTRACTOR_TIMEOUT_MS` cannot make the OCR call
 * consume the whole request window and end as a generic 504.
 */
export function effectiveOcrBudget(
  requestTimeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const configured = ocrTotalBudgetFromEnv(env);
  const fromRequest = Math.max(
    1,
    requestTimeoutMs - OCR_REQUEST_SAFETY_MARGIN_MS,
  );
  return Math.min(configured, fromRequest);
}
