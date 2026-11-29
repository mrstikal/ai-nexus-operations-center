import {
  DOCUMENT_PARSER_VERSION,
  type DocumentExtractionResult,
  type DocumentMediaType,
  type ExtractionReasonCode,
} from '@nexus/contracts';
import { extractDigitalPdf } from './digital-pdf.js';
import { extractEmail } from './email.js';
import { extractText } from './text.js';
import {
  OCR_REVIEW_MEAN_CONFIDENCE,
  effectiveOcrBudget,
} from './limits.js';
import { normalizeImage } from './normalize.js';
import {
  OcrFailureError,
  OcrTimeoutError,
  OcrUnavailableError,
  ocrEngineFromEnv,
  type OcrEngine,
} from './ocr.js';
import { buildPage, ExtractorRejection } from './validate.js';

export interface ExtractionInput {
  readonly jobToken: string;
  readonly mediaType: DocumentMediaType;
  readonly bytes: Buffer;
  readonly requestTimeoutMs: number;
  readonly ocr?: OcrEngine | null;
}

function hasContent(value: string): boolean {
  return /\S/u.test(value);
}

function reviewResult(
  input: ExtractionInput,
  reasonCode: ExtractionReasonCode,
): DocumentExtractionResult {
  return {
    jobToken: input.jobToken,
    parserVersion: DOCUMENT_PARSER_VERSION,
    format: formatFor(input.mediaType),
    status: 'needs_review',
    reasonCode,
    pageCount: 1,
    pages: [buildPage(1, '')],
    attachments: [],
  };
}

export function ocrRequiredResult(
  jobToken: string,
  format: DocumentExtractionResult['format'],
): DocumentExtractionResult {
  return {
    jobToken,
    parserVersion: DOCUMENT_PARSER_VERSION,
    format,
    status: 'needs_review',
    reasonCode: 'OCR_REQUIRED',
    pageCount: 1,
    pages: [{ page: 1, text: '', charCount: 0 }],
    attachments: [],
  };
}

export function formatFor(
  mediaType: DocumentMediaType,
): DocumentExtractionResult['format'] {
  if (mediaType === 'application/pdf') {
    return 'digital_pdf';
  }
  if (mediaType === 'message/rfc822') {
    return 'email';
  }
  return mediaType === 'text/plain' ? 'text' : 'image';
}

async function extractImage(
  input: ExtractionInput,
  ocr: OcrEngine | null,
): Promise<DocumentExtractionResult> {
  const deadline = Date.now() + effectiveOcrBudget(input.requestTimeoutMs);
  const normalized = await normalizeImage(input.bytes);
  if (!ocr) {
    return reviewResult(input, 'OCR_REQUIRED');
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return reviewResult(input, 'OCR_TIMEOUT');
  }
  try {
    const result = await ocr.recognize({
      png: normalized.png,
      timeoutMs: remaining,
    });
    const reasonCode: ExtractionReasonCode | null = !hasContent(result.text)
      ? 'NO_TEXT'
      : result.meanConfidence < OCR_REVIEW_MEAN_CONFIDENCE
        ? 'LOW_OCR_CONFIDENCE'
        : null;
    return {
      jobToken: input.jobToken,
      parserVersion: DOCUMENT_PARSER_VERSION,
      format: 'image',
      status: reasonCode === null ? 'ready' : 'needs_review',
      reasonCode,
      pageCount: 1,
      pages: [buildPage(1, result.text, result.words)],
      attachments: [],
    };
  } catch (error) {
    if (error instanceof ExtractorRejection) {
      throw error;
    }
    return reviewResult(
      input,
      error instanceof OcrTimeoutError
        ? 'OCR_TIMEOUT'
        : error instanceof OcrUnavailableError
          ? 'OCR_REQUIRED'
          : error instanceof OcrFailureError
            ? 'OCR_FAILED'
            : 'OCR_FAILED',
    );
  }
}

export async function dispatch(
  input: ExtractionInput,
): Promise<DocumentExtractionResult> {
  const ocr = input.ocr === undefined ? ocrEngineFromEnv() : input.ocr;
  switch (input.mediaType) {
    case 'application/pdf':
      return extractDigitalPdf({
        bytes: input.bytes,
        jobToken: input.jobToken,
        requestTimeoutMs: input.requestTimeoutMs,
        ocr,
      });
    case 'message/rfc822':
      return extractEmail(input);
    case 'text/plain':
      return extractText(input);
    case 'image/png':
    case 'image/jpeg':
      return extractImage(input, ocr);
    default:
      throw new Error('Unsupported document media type');
  }
}
