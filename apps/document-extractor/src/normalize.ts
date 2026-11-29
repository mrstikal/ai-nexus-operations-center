import sharp from 'sharp';
import type { Metadata } from 'sharp';
import { MAX_PAGE_PIXELS } from './limits.js';
import { ExtractorRejection } from './validate.js';

export interface NormalizedImage {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
}

function orientedDimensions(metadata: Metadata): { width: number; height: number } {
  const orientation = metadata.orientation ?? 1;
  const swap = orientation >= 5 && orientation <= 8;
  return swap
    ? { width: metadata.height, height: metadata.width }
    : { width: metadata.width, height: metadata.height };
}

/**
 * Decode an uploaded image once with a hard input-pixel limit, apply the EXIF
 * orientation, convert to grayscale PNG and enforce the decoded pixel cap. The
 * OCR engine receives only this normalized buffer, never the client bytes.
 */
export async function normalizeImage(bytes: Buffer): Promise<NormalizedImage> {
  let metadata: Metadata;
  try {
    metadata = await sharp(bytes, {
      limitInputPixels: MAX_PAGE_PIXELS,
      sequentialRead: true,
    }).metadata();
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    if (message.includes('pixel limit') || message.includes('too large')) {
      throw new ExtractorRejection(
        'PIXEL_LIMIT',
        'Image exceeds the decoded pixel limit',
      );
    }
    throw new ExtractorRejection('MALFORMED', 'Image could not be decoded');
  }
  const dimensions = orientedDimensions(metadata);
  if (
    !Number.isFinite(dimensions.width) ||
    !Number.isFinite(dimensions.height) ||
    dimensions.width < 1 ||
    dimensions.height < 1
  ) {
    throw new ExtractorRejection('MALFORMED', 'Image dimensions are unavailable');
  }
  if (dimensions.width * dimensions.height > MAX_PAGE_PIXELS) {
    throw new ExtractorRejection(
      'PIXEL_LIMIT',
      'Image exceeds the decoded pixel limit',
    );
  }
  try {
    const { data, info } = await sharp(bytes, {
      limitInputPixels: MAX_PAGE_PIXELS,
      sequentialRead: true,
    })
      .rotate()
      .grayscale()
      .png({ compressionLevel: 6 })
      .toBuffer({ resolveWithObject: true });
    if (info.width * info.height > MAX_PAGE_PIXELS) {
      throw new ExtractorRejection(
        'PIXEL_LIMIT',
        'Normalized image exceeds the decoded pixel limit',
      );
    }
    return { png: data, width: info.width, height: info.height };
  } catch (error) {
    if (error instanceof ExtractorRejection) {
      throw error;
    }
    throw new ExtractorRejection('MALFORMED', 'Image could not be normalized');
  }
}
