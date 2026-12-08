import {
  MAX_VISION_CROP_BASE64_CHARS,
  type DocumentMediaType,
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
    const [page, ...rest] = input.pageNumbers;
    if (
      source === null ||
      page === undefined ||
      rest.length > 0 ||
      input.maxCrops < 1 ||
      source.mediaType !== 'image/png' ||
      source.sizeBytes > MAX_CROP_BYTES
    ) {
      throw new Error('No bounded PNG page crop is available');
    }
    const stream = await this.blobs.openRead(source.storageKey);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_CROP_BYTES) {
        throw new Error('The page crop exceeds the vision byte bound');
      }
      chunks.push(buffer);
    }
    const bytes = Buffer.concat(chunks);
    const dimensions = pngDimensions(bytes);
    if (dimensions === null) {
      throw new Error('The page crop is not a readable PNG');
    }
    if (dimensions.width * dimensions.height > input.maxPixels) {
      throw new Error('The page crop exceeds the vision pixel bound');
    }
    return [
      {
        page,
        mediaType: 'image/png',
        base64: bytes.toString('base64'),
        width: dimensions.width,
        height: dimensions.height,
      },
    ];
  }
}
