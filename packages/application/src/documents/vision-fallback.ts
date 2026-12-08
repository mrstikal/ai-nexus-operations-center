import {
  GatewayRequestSchema,
  MAX_VISION_CROP_BASE64_CHARS,
  type Cost,
  type ModelGateway,
} from '@nexus/contracts';
import {
  DocumentVisionFieldV1Schema,
  parseAiOutput,
} from '@nexus/contracts/ai-outputs';

export const MAX_VISION_CROPS = 3;
const MAX_VISION_CROP_PIXELS = 4_000_000;

export interface VisionPageCrop {
  readonly page: number;
  readonly mediaType: 'image/png';
  readonly base64: string;
  readonly width: number;
  readonly height: number;
}

export interface VisionCropProvider {
  cropsFor(input: {
    readonly sandboxId: string;
    readonly documentVersionId: string;
    readonly pageNumbers: readonly number[];
    readonly maxCrops: number;
    readonly maxPixels: number;
  }): Promise<readonly VisionPageCrop[]>;
}

export type VisionFallbackOutcome =
  | { readonly kind: 'skipped'; readonly reason: 'disabled' | 'no_pages' }
  | {
      readonly kind: 'review';
      readonly reasonCode: 'VISION_PRICING_UNKNOWN' | 'VISION_UNAVAILABLE';
      readonly message: string;
    }
  | {
      readonly kind: 'extracted';
      readonly values: ReturnType<typeof DocumentVisionFieldV1Schema.parse>['values'];
      /** Crop pages sent in the same order as the image parts. */
      readonly pages: readonly number[];
      readonly cost: Cost | null;
      readonly attemptIds: readonly string[];
    };

export interface VisionFallbackInput {
  readonly enabled: boolean;
  readonly priceKnown: boolean;
  readonly sandboxId: string;
  readonly documentVersionId: string;
  readonly pageNumbers: readonly number[];
  readonly fields: readonly string[];
  readonly budgetAccountId: string;
  readonly workflowRunId: string | null;
  readonly admissionId?: string | null;
  readonly requestId: string;
  readonly correlationId: string;
  readonly signal?: AbortSignal | undefined;
}

function review(
  reasonCode: 'VISION_PRICING_UNKNOWN' | 'VISION_UNAVAILABLE',
  message: string,
): VisionFallbackOutcome {
  return { kind: 'review', reasonCode, message };
}

/**
 * Optional bounded vision fallback for a field the digital/OCR path could not
 * read. It runs only when the feature is enabled and the route price is known;
 * an unknown or unsupported image price becomes an actionable review outcome,
 * never an unbounded provider call. The gateway performs the actual replay/live
 * invocation and budget reservation; this service only selects the crops.
 */
export class VisionFallbackService {
  constructor(
    private readonly gateway: ModelGateway,
    private readonly crops: VisionCropProvider,
  ) {}

  async run(input: VisionFallbackInput): Promise<VisionFallbackOutcome> {
    if (!input.enabled) {
      return { kind: 'skipped', reason: 'disabled' };
    }
    if (!input.priceKnown) {
      return review(
        'VISION_PRICING_UNKNOWN',
        'Image pricing is unavailable; the document needs human review instead of an unbounded vision call',
      );
    }
    const pages = [...new Set(input.pageNumbers)].sort((left, right) => left - right);
    if (pages.length === 0) {
      return { kind: 'skipped', reason: 'no_pages' };
    }
    let crops: readonly VisionPageCrop[];
    try {
      crops = await this.crops.cropsFor({
        sandboxId: input.sandboxId,
        documentVersionId: input.documentVersionId,
        pageNumbers: pages,
        maxCrops: MAX_VISION_CROPS,
        maxPixels: MAX_VISION_CROP_PIXELS,
      });
    } catch {
      return review('VISION_UNAVAILABLE', 'The page crop could not be produced');
    }
    if (crops.length === 0 || crops.length > MAX_VISION_CROPS) {
      return review(
        'VISION_UNAVAILABLE',
        'No bounded page crop is available for the vision fallback',
      );
    }
    for (const crop of crops) {
      if (
        crop.mediaType !== 'image/png' ||
        crop.base64 === '' ||
        crop.base64.length > MAX_VISION_CROP_BASE64_CHARS ||
        !Number.isFinite(crop.width) ||
        !Number.isFinite(crop.height) ||
        crop.width < 1 ||
        crop.height < 1 ||
        crop.width * crop.height > MAX_VISION_CROP_PIXELS
      ) {
        return review('VISION_UNAVAILABLE', 'A page crop exceeds the vision bounds');
      }
    }
    const requestResult = GatewayRequestSchema.safeParse({
      role: 'vision',
      capabilities: ['vision', 'structured_json'],
      messages: [
        {
          role: 'user',
          content: [
            {
              kind: 'text',
              text: `Read only these fields from the selected page crops: ${input.fields.join(', ')}. Return a value only when it is legible. The image parts are pages ${crops
                .map((crop) => crop.page)
                .join(', ')} in that order; set page to the crop page when identifiable, otherwise null.`,
            },
            ...crops.map((crop) => ({
              kind: 'image_data',
              mediaType: crop.mediaType,
              base64: crop.base64,
            })),
          ],
        },
      ],
      outputSchemaId: 'document.vision_field.v1',
      allowedToolNames: [],
      workflowRunId: input.workflowRunId,
      budgetAccountId: input.budgetAccountId,
      maxOutputTokens: 1000,
      stream: false,
    });
    if (!requestResult.success) {
      return review(
        'VISION_UNAVAILABLE',
        'The vision request could not be built from the supplied fields',
      );
    }
    const result = await this.gateway.invoke(requestResult.data, {
      ...(input.admissionId === undefined || input.admissionId === null
        ? {}
        : { admissionId: input.admissionId }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (!result.ok) {
      return review(
        'VISION_UNAVAILABLE',
        `Vision fallback failed: ${result.code}`,
      );
    }
    let output: ReturnType<typeof DocumentVisionFieldV1Schema.parse>;
    try {
      output = DocumentVisionFieldV1Schema.parse(
        parseAiOutput('document.vision_field.v1', 'vision', result.output),
      );
    } catch {
      return review(
        'VISION_UNAVAILABLE',
        'Vision fallback returned an invalid field payload',
      );
    }
    return {
      kind: 'extracted',
      values: output.values,
      pages: crops.map((crop) => crop.page),
      cost: result.cost,
      attemptIds: result.attemptIds,
    };
  }
}
