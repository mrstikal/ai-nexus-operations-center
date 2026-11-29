import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExtractedWord } from '@nexus/contracts';
import {
  DEFAULT_OCR_TIMEOUT_MS,
  MAX_OCR_OUTPUT_BYTES,
  MAX_OCR_TIMEOUT_MS,
  positiveIntFromEnv,
} from './limits.js';
import { normalizeText } from './validate.js';

export interface OcrPage {
  readonly text: string;
  readonly words: readonly ExtractedWord[];
  readonly meanConfidence: number;
}

export interface OcrEngine {
  recognize(input: {
    readonly png: Buffer;
    readonly timeoutMs?: number;
  }): Promise<OcrPage>;
}

export class OcrFailureError extends Error {
  constructor(message = 'OCR failed safely') {
    super(message);
    this.name = 'OcrFailureError';
  }
}

export class OcrUnavailableError extends Error {
  constructor(message = 'The OCR engine is not installed') {
    super(message);
    this.name = 'OcrUnavailableError';
  }
}

export class OcrTimeoutError extends Error {
  constructor(message = 'OCR timed out') {
    super(message);
    this.name = 'OcrTimeoutError';
  }
}

export interface TesseractCliOptions {
  readonly bin: string;
  readonly tessdataDir: string | null;
  readonly libraryPath: string | null;
  readonly lang: string;
  readonly timeoutMs: number;
}

interface TsvColumns {
  readonly level: number;
  readonly block: number;
  readonly paragraph: number;
  readonly line: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly confidence: number;
  readonly text: number;
}

function columnIndex(header: readonly string[], name: string): number {
  return header.indexOf(name);
}

function columnsOf(header: readonly string[]): TsvColumns | null {
  const columns: TsvColumns = {
    level: columnIndex(header, 'level'),
    block: columnIndex(header, 'block_num'),
    paragraph: columnIndex(header, 'par_num'),
    line: columnIndex(header, 'line_num'),
    left: columnIndex(header, 'left'),
    top: columnIndex(header, 'top'),
    width: columnIndex(header, 'width'),
    height: columnIndex(header, 'height'),
    confidence: columnIndex(header, 'conf'),
    text: columnIndex(header, 'text'),
  };
  return Object.values(columns).some((index) => index < 0) ? null : columns;
}

function finiteNumber(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parse Tesseract TSV word rows into page text with exact code-point offsets
 * and the engine-reported word boxes. Only level-5 word rows with a non-empty
 * text and a positive box are accepted; nothing is invented.
 */
export function parseTesseractTsv(tsv: string): OcrPage {
  const lines = tsv.split(/\r?\n/);
  const header = (lines[0] ?? '').split('\t');
  const columns = columnsOf(header);
  if (!columns) {
    throw new OcrFailureError('OCR output has no TSV header');
  }
  let text = '';
  let length = 0;
  let previousLineKey: string | null = null;
  let confidenceSum = 0;
  const words: ExtractedWord[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line === '') {
      continue;
    }
    const cells = line.split('\t');
    if (cells[columns.level] !== '5') {
      continue;
    }
    const word = normalizeText((cells[columns.text] ?? '').trim()).trim();
    if (word === '') {
      continue;
    }
    const confidence = finiteNumber(cells[columns.confidence]);
    const left = finiteNumber(cells[columns.left]);
    const top = finiteNumber(cells[columns.top]);
    const width = finiteNumber(cells[columns.width]);
    const height = finiteNumber(cells[columns.height]);
    if (
      confidence === null ||
      confidence < 0 ||
      left === null ||
      top === null ||
      width === null ||
      height === null ||
      left < 0 ||
      top < 0 ||
      width <= 0 ||
      height <= 0
    ) {
      continue;
    }
    const lineKey = `${cells[columns.block] ?? ''}:${cells[columns.paragraph] ?? ''}:${cells[columns.line] ?? ''}`;
    if (text !== '') {
      const separator = previousLineKey === lineKey ? ' ' : '\n';
      text += separator;
      length += separator.length;
    }
    const start = length;
    text += word;
    length += Array.from(word).length;
    words.push({
      text: word,
      start,
      end: length,
      confidence: Math.min(100, Math.max(0, confidence)),
      bbox: { x: left, y: top, width, height },
    });
    confidenceSum += confidence;
    previousLineKey = lineKey;
  }
  return {
    text,
    words,
    meanConfidence: words.length === 0 ? 0 : confidenceSum / words.length,
  };
}

function runTesseract(
  options: TesseractCliOptions,
  inputPath: string,
  workingDirectory: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [inputPath, 'stdout', '-l', options.lang, '--psm', '6'];
    if (options.tessdataDir) {
      args.push('--tessdata-dir', options.tessdataDir);
    }
    args.push('tsv');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: workingDirectory,
      LC_ALL: 'C',
    };
    if (options.tessdataDir) {
      env['TESSDATA_PREFIX'] = options.tessdataDir;
    }
    if (options.libraryPath) {
      env['LD_LIBRARY_PATH'] = options.libraryPath;
    }
    const child = spawn(options.bin, args, {
      cwd: workingDirectory,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let timedOut = false;
    let settled = false;
    const finish = (error: Error | null, value: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OCR_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        finish(new OcrFailureError('OCR output exceeded the bounded size'), '');
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      finish(
        error.code === 'ENOENT'
          ? new OcrUnavailableError()
          : new OcrFailureError('OCR process could not start'),
        '',
      );
    });
    child.once('close', (code, signal) => {
      if (timedOut) {
        finish(new OcrTimeoutError(), '');
        return;
      }
      if (code !== 0 || signal !== null) {
        finish(
          new OcrFailureError(
            `OCR process failed${stderr === '' ? '' : `: ${stderr.slice(0, 300)}`}`,
          ),
          '',
        );
        return;
      }
      finish(null, stdout);
    });
  });
}

export class TesseractCliEngine implements OcrEngine {
  constructor(private readonly options: TesseractCliOptions) {}

  async recognize(input: {
    readonly png: Buffer;
    readonly timeoutMs?: number;
  }): Promise<OcrPage> {
    const directory = await mkdtemp(path.join(tmpdir(), 'nexus-ocr-'));
    const inputPath = path.join(directory, 'page.png');
    try {
      await writeFile(inputPath, input.png);
      const timeoutMs = Math.min(
        this.options.timeoutMs,
        input.timeoutMs ?? this.options.timeoutMs,
      );
      const tsv = await runTesseract(
        this.options,
        inputPath,
        directory,
        timeoutMs,
      );
      return parseTesseractTsv(tsv);
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export function ocrEngineFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): TesseractCliEngine {
  const bin = env['NEXUS_TESSERACT_BIN'];
  const tessdataDir = env['NEXUS_TESSDATA_DIR'];
  const libraryPath = env['NEXUS_TESSERACT_LIB_DIR'];
  return new TesseractCliEngine({
    bin: bin === undefined || bin.trim() === '' ? 'tesseract' : bin,
    tessdataDir:
      tessdataDir === undefined || tessdataDir.trim() === '' ? null : tessdataDir,
    libraryPath:
      libraryPath === undefined || libraryPath.trim() === ''
        ? null
        : libraryPath,
    lang: env['NEXUS_OCR_LANG'] ?? 'eng',
    timeoutMs: positiveIntFromEnv(
      env['NEXUS_OCR_TIMEOUT_MS'],
      DEFAULT_OCR_TIMEOUT_MS,
      MAX_OCR_TIMEOUT_MS,
    ),
  });
}
