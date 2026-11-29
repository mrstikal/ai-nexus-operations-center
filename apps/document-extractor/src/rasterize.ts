import { createCanvas } from '@napi-rs/canvas';
import { MAX_EXTRACTED_PAGES } from '@nexus/contracts';
import { MAX_PAGE_PIXELS, pixelBoundedScale } from './limits.js';
import { ExtractorRejection } from './validate.js';

export interface RasterPage {
  readonly page: number;
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
}

function isPasswordError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'PasswordException'
  );
}

function isMalformedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return (
    name === 'InvalidPDFException' ||
    name === 'MissingPDFException' ||
    name === 'UnexpectedResponseException' ||
    name === 'FormatError'
  );
}

export function hasPdfEncryptionMarker(bytes: Buffer): boolean {
  const trailer = bytes
    .subarray(Math.max(0, bytes.length - 8192))
    .toString('latin1');
  return /\/Encrypt\s+\d+\s+\d+\s+R/.test(trailer);
}

/**
 * Render selected PDF pages with the same pinned pdfjs-dist build used for text
 * extraction and @napi-rs/canvas. The page is scaled to the 300-DPI OCR target
 * and reduced to stay within the 40-megapixel cap; the decoded page is never
 * larger than that cap.
 */
export async function* rasterizePdfPages(input: {
  readonly bytes: Buffer;
  readonly pageNumbers: readonly number[];
}): AsyncGenerator<RasterPage> {
  if (hasPdfEncryptionMarker(input.bytes)) {
    throw new ExtractorRejection('ENCRYPTED', 'Encrypted PDFs are rejected');
  }
  const requested = [...new Set(input.pageNumbers)].sort((left, right) => left - right);
  if (requested.length === 0) {
    return;
  }
  if (requested.length > MAX_EXTRACTED_PAGES) {
    throw new ExtractorRejection(
      'PAGE_LIMIT',
      `Cannot rasterize ${requested.length} pages; the limit is ${MAX_EXTRACTED_PAGES}`,
    );
  }
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let task: ReturnType<typeof pdfjs.getDocument> | null = null;
  try {
    task = pdfjs.getDocument({
      data: new Uint8Array(input.bytes),
      useSystemFonts: false,
      disableFontFace: true,
      useWorkerFetch: false,
      stopAtErrors: false,
      maxImageSize: MAX_PAGE_PIXELS,
      verbosity: 0,
    });
    const document = await task.promise;
    if (document.numPages > MAX_EXTRACTED_PAGES) {
      throw new ExtractorRejection(
        'PAGE_LIMIT',
        `Document has ${document.numPages} pages; the limit is ${MAX_EXTRACTED_PAGES}`,
      );
    }
    for (const pageNumber of requested) {
      if (pageNumber < 1 || pageNumber > document.numPages) {
        throw new ExtractorRejection(
          'MALFORMED',
          `Requested page ${pageNumber} does not exist`,
        );
      }
      const page = await document.getPage(pageNumber);
      const baseViewport = page.getViewport({ scale: 1 });
      let scale = pixelBoundedScale(baseViewport.width, baseViewport.height);
      let viewport = page.getViewport({ scale });
      let width = Math.ceil(viewport.width);
      let height = Math.ceil(viewport.height);
      for (
        let attempt = 0;
        attempt < 8 && width * height > MAX_PAGE_PIXELS;
        attempt += 1
      ) {
        scale *= Math.sqrt(MAX_PAGE_PIXELS / (width * height)) * 0.999;
        viewport = page.getViewport({ scale });
        width = Math.ceil(viewport.width);
        height = Math.ceil(viewport.height);
      }
      if (width * height > MAX_PAGE_PIXELS) {
        throw new ExtractorRejection(
          'PIXEL_LIMIT',
          `Page ${pageNumber} exceeds the pixel limit`,
        );
      }
      const canvas = createCanvas(width, height);
      const context = canvas.getContext('2d');
      await (
        page.render as unknown as (params: {
          canvasContext: unknown;
          viewport: unknown;
          canvas: unknown;
        }) => { promise: Promise<void> }
      )({ canvasContext: context, viewport, canvas }).promise;
      page.cleanup();
      yield {
        page: pageNumber,
        png: canvas.toBuffer('image/png'),
        width,
        height,
      };
    }
  } catch (error) {
    if (error instanceof ExtractorRejection) {
      throw error;
    }
    if (isPasswordError(error)) {
      throw new ExtractorRejection('ENCRYPTED', 'Encrypted PDFs are rejected');
    }
    if (isMalformedError(error)) {
      throw new ExtractorRejection('MALFORMED', 'PDF could not be parsed');
    }
    throw new ExtractorRejection(
      'MALFORMED',
      `PDF rasterization failed safely${
        error instanceof Error ? `: ${error.message.slice(0, 200)}` : ''
      }`,
    );
  } finally {
    if (task) {
      await task.destroy().catch(() => undefined);
    }
  }
}
