import {
  DOCUMENT_PARSER_VERSION,
  MAX_RASTER_PAGES,
  type DocumentMediaType,
  type DocumentRasterizeResult,
} from '@nexus/contracts';
import { normalizeImage } from './normalize.js';
import { rasterizePdfPages } from './rasterize.js';
import { ExtractorRejection } from './validate.js';

/**
 * Bounded page rasterization for the isolated vision crop path. PDF pages use
 * the same pinned pdfjs/canvas pipeline as OCR; JPEG/PNG inputs are normalized
 * through the same EXIF/pixel-bounded sharp path. The extractor returns only
 * PNG crops and never returns page text.
 */
export async function rasterizeDocument(input: {
  readonly jobToken: string;
  readonly mediaType: DocumentMediaType;
  readonly bytes: Buffer;
  readonly pages: readonly number[];
}): Promise<DocumentRasterizeResult> {
  const requested = [...new Set(input.pages)].sort((left, right) => left - right);
  if (requested.length < 1 || requested.length > MAX_RASTER_PAGES) {
    throw new ExtractorRejection(
      'PAGE_LIMIT',
      `Select between 1 and ${MAX_RASTER_PAGES} pages`,
    );
  }
  if (requested.some((page) => !Number.isInteger(page) || page < 1)) {
    throw new ExtractorRejection('MALFORMED', 'Page numbers must be positive integers');
  }
  const pages: Array<{
    page: number;
    mediaType: 'image/png';
    contentBase64: string;
    width: number;
    height: number;
  }> = [];
  if (input.mediaType === 'application/pdf') {
    for await (const page of rasterizePdfPages({
      bytes: input.bytes,
      pageNumbers: requested,
    })) {
      pages.push({
        page: page.page,
        mediaType: 'image/png',
        contentBase64: page.png.toString('base64'),
        width: page.width,
        height: page.height,
      });
    }
  } else if (input.mediaType === 'image/png' || input.mediaType === 'image/jpeg') {
    if (requested.some((page) => page !== 1)) {
      throw new ExtractorRejection('PAGE_LIMIT', 'A single image has only page 1');
    }
    const normalized = await normalizeImage(input.bytes);
    pages.push({
      page: 1,
      mediaType: 'image/png',
      contentBase64: normalized.png.toString('base64'),
      width: normalized.width,
      height: normalized.height,
    });
  } else {
    throw new ExtractorRejection(
      'MALFORMED',
      'Only PDF, PNG and JPEG inputs can be rasterized',
    );
  }
  if (pages.length !== requested.length) {
    throw new ExtractorRejection(
      'PAGE_LIMIT',
      'The requested pages could not all be rasterized',
    );
  }
  return {
    jobToken: input.jobToken,
    parserVersion: DOCUMENT_PARSER_VERSION,
    pages,
  };
}
