import {
  DOCUMENT_PARSER_VERSION,
  MAX_EXTRACTED_PAGES,
  type DocumentExtractionResult,
  type ExtractedPage,
  type ExtractionReasonCode,
} from '@nexus/contracts';
import { OCR_REVIEW_MEAN_CONFIDENCE, effectiveOcrBudget } from './limits.js';
import {
  OcrFailureError,
  OcrTimeoutError,
  OcrUnavailableError,
  type OcrEngine,
} from './ocr.js';
import { hasPdfEncryptionMarker, rasterizePdfPages } from './rasterize.js';
import {
  ExtractorRejection,
  buildPage,
  isLowDensityPage,
  validatePages,
} from './validate.js';

const MAX_PAGE_PIXELS = 40_000_000;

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

function hasContent(value: string): boolean {
  return /\S/u.test(value);
}

export async function extractDigitalPdf(input: {
  readonly bytes: Buffer;
  readonly jobToken: string;
  readonly requestTimeoutMs: number;
  readonly ocr: OcrEngine | null;
}): Promise<DocumentExtractionResult> {
  // The budget covers PDF text extraction, rasterization and OCR, not only the
  // OCR calls, so the whole extraction phase stays below the request timeout.
  const deadline = Date.now() + effectiveOcrBudget(input.requestTimeoutMs);
  if (hasPdfEncryptionMarker(input.bytes)) {
    throw new ExtractorRejection('ENCRYPTED', 'Encrypted PDFs are rejected');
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
    const pages: ExtractedPage[] = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      if (
        !Number.isFinite(viewport.width) ||
        !Number.isFinite(viewport.height) ||
        viewport.width <= 0 ||
        viewport.height <= 0 ||
        viewport.width * viewport.height > MAX_PAGE_PIXELS
      ) {
        throw new ExtractorRejection(
          'PIXEL_LIMIT',
          `Page ${pageNumber} exceeds the pixel limit`,
        );
      }
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if ('str' in item && typeof item.str === 'string') {
          text += item.str;
          if ('hasEOL' in item && item.hasEOL === true) {
            text += '\n';
          }
        }
      }
      page.cleanup();
      pages.push(buildPage(pageNumber, text));
    }
    const ordered = [...validatePages(pages, document.numPages)];
    const lowDensity = ordered.filter(isLowDensityPage);
    if (lowDensity.length === 0) {
      return {
        jobToken: input.jobToken,
        parserVersion: DOCUMENT_PARSER_VERSION,
        format: 'digital_pdf',
        status: 'ready',
        reasonCode: null,
        pageCount: ordered.length,
        pages: ordered,
        attachments: [],
      };
    }
    if (!input.ocr) {
      return {
        jobToken: input.jobToken,
        parserVersion: DOCUMENT_PARSER_VERSION,
        format: 'digital_pdf',
        status: 'needs_review',
        reasonCode: 'OCR_REQUIRED',
        pageCount: ordered.length,
        pages: ordered,
        attachments: [],
      };
    }

    const byPage = new Map<number, ExtractedPage>();
    for (const page of ordered) {
      byPage.set(page.page, page);
    }
    let ocrFailure: ExtractionReasonCode | null = null;
    let lowConfidence = false;
    let emptyPage = false;
    for await (const raster of rasterizePdfPages({
      bytes: input.bytes,
      pageNumbers: lowDensity.map((page) => page.page),
    })) {
      const source = byPage.get(raster.page);
      if (!source) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        ocrFailure = 'OCR_TIMEOUT';
        break;
      }
      try {
        const ocr = await input.ocr.recognize({
          png: raster.png,
          timeoutMs: remaining,
        });
        if (!hasContent(ocr.text)) {
          emptyPage = true;
        } else if (ocr.meanConfidence < OCR_REVIEW_MEAN_CONFIDENCE) {
          lowConfidence = true;
        }
        byPage.set(raster.page, buildPage(raster.page, ocr.text, ocr.words));
      } catch (error) {
        if (error instanceof ExtractorRejection) {
          throw error;
        }
        ocrFailure =
          error instanceof OcrTimeoutError
            ? 'OCR_TIMEOUT'
            : error instanceof OcrUnavailableError
              ? 'OCR_REQUIRED'
              : error instanceof OcrFailureError
                ? 'OCR_FAILED'
                : 'OCR_FAILED';
        break;
      }
    }
    const finalPages = ordered.map(
      (page) => byPage.get(page.page) ?? page,
    );
    const reasonCode: ExtractionReasonCode | null =
      ocrFailure ?? (emptyPage ? 'NO_TEXT' : lowConfidence ? 'LOW_OCR_CONFIDENCE' : null);
    return {
      jobToken: input.jobToken,
      parserVersion: DOCUMENT_PARSER_VERSION,
      format: 'digital_pdf',
      status: reasonCode === null ? 'ready' : 'needs_review',
      reasonCode,
      pageCount: finalPages.length,
      pages: finalPages,
      attachments: [],
    };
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
    throw new ExtractorRejection('MALFORMED', 'PDF extraction failed safely');
  } finally {
    if (task) {
      await task.destroy().catch(() => undefined);
    }
  }
}
