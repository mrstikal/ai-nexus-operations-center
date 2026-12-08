import { randomUUID } from 'node:crypto';
import {
  MAX_DOCUMENT_BYTES,
  MAX_VISION_CROP_BASE64_CHARS,
  type DocumentMediaType,
  type DocumentRasterizeResult,
} from '@nexus/contracts';
import type { BlobStore } from './blob-store.js';
import type { VisionCropProvider, VisionPageCrop } from './vision-fallback.js';

export interface VisionSourceRecord {
  readonly storageKey: string;
  readonly mediaType: DocumentMediaType;
  readonly sizeBytes: number;
}

export interface DocumentVisionSourceStore {
  loadVisionSource(
    sandboxId: string,
    documentVersionId: string,
  ): Promise<VisionSourceRecord | null>;
}

export interface DocumentPageRasterizer {
  rasterize(input: {
    readonly jobToken: string;
    readonly mediaType: DocumentMediaType;
    readonly bytes: Buffer;
    readonly pages: readonly number[];
  }): Promise<DocumentRasterizeResult>;
}

const MAX_CROP_BYTES = Math.floor((MAX_VISION_CROP_BASE64_CHARS * 3) / 4);

function pngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (
    bytes.length < 24 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    return null;
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Concrete bounded crop access for standalone vision. Only a PNG source image
 * can be sent as a page crop today; PDF page rasterization would require a
 * stored extractor crop and is reported as unavailable instead of guessing.
 * The parser still has no database, model key or general network access.
 */
export class DocumentCropProvider implements VisionCropProvider {
  constructor(
    private readonly store: DocumentVisionSourceStore,
    private readonly blobs: BlobStore,
    private readonly rasterizer: DocumentPageRasterizer | null = null,
  ) {}

  async cropsFor(input: {
    readonly sandboxId: string;
    readonly documentVersionId: string;
    readonly pageNumbers: readonly number[];
    readonly maxCrops: number;
    readonly maxPixels: number;
  }): Promise<readonly VisionPageCrop[]> {
    const source = await this.store.loadVisionSource(
      input.sandboxId,
      input.documentVersionId,
    );
    return this.cropsForSource(source, input);
  }

  private async cropsForSource(
    source: VisionSourceRecord | null,
    input: {
      readonly pageNumbers: readonly number[];
      readonly maxCrops: number;
      readonly maxPixels: number;
    },
  ): Promise<readonly VisionPageCrop[]> {
    if (source === null || input.maxCrops < 1 || input.pageNumbers.length < 1) {
      throw new Error('No bounded page crop is available');
    }
    const pages = [...new Set(input.pageNumbers)]
      .sort((left, right) => left - right)
      .slice(0, input.maxCrops);
    if (source.mediaType === 'image/png' && source.sizeBytes <= MAX_CROP_BYTES) {
      if (pages.length !== 1 || pages[0] !== 1) {
        throw new Error('A single PNG page crop can only select page 1');
      }
      const bytes = await this.#readBytes(source.storageKey, MAX_CROP_BYTES);
      const dimensions = pngDimensions(bytes);
      if (dimensions === null) {
        throw new Error('The page crop is not a readable PNG');
      }
      if (dimensions.width * dimensions.height > input.maxPixels) {
        throw new Error('The page crop exceeds the vision pixel bound');
      }
      return [
        {
          page: pages[0]!,
          mediaType: 'image/png',
          base64: bytes.toString('base64'),
          width: dimensions.width,
          height: dimensions.height,
        },
      ];
    }
    if (this.rasterizer === null) {
      throw new Error('No bounded page rasterizer is available');
    }
    if (source.sizeBytes > MAX_DOCUMENT_BYTES) {
      throw new Error('The source document exceeds the rasterization byte bound');
    }
    const bytes = await this.#readBytes(source.storageKey, MAX_DOCUMENT_BYTES);
    const result = await this.rasterizer.rasterize({
      jobToken: randomUUID(),
      mediaType: source.mediaType,
      bytes,
      pages,
    });
    return result.pages.map((page) => {
      const base64 = page.contentBase64;
      if (
        page.mediaType !== 'image/png' ||
        base64 === '' ||
        base64.length > MAX_VISION_CROP_BASE64_CHARS ||
        page.width * page.height > input.maxPixels
      ) {
        throw new Error('The rasterized page crop exceeds the vision bounds');
      }
      return {
        page: page.page,
        mediaType: 'image/png' as const,
        base64,
        width: page.width,
        height: page.height,
      };
    });
  }

  async #readBytes(storageKey: string, limit: number): Promise<Buffer> {
    const stream = await this.blobs.openRead(storageKey);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limit) {
        throw new Error('The page crop exceeds the vision byte bound');
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks);
  }
}
