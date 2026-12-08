import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DocumentCropProvider } from '@nexus/application/documents/crops';
import type { BlobStore } from '@nexus/application/documents/blob-store';
import { DOCUMENT_PARSER_VERSION } from '@nexus/contracts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function fakeBlobs(bytes: Buffer): BlobStore {
  return {
    openRead: async () =>
      Readable.from([bytes]) as unknown as Awaited<ReturnType<BlobStore['openRead']>>,
  } as unknown as BlobStore;
}

function source(mediaType: 'image/png' | 'image/jpeg', sizeBytes: number) {
  return {
    async loadVisionSource() {
      return { storageKey: '11111111-1111-4111-8111-111111111111', mediaType, sizeBytes };
    },
  };
}

describe('F85 bounded document crops', () => {
  it('returns the actual bounded PNG bytes for one selected page', async () => {
    const provider = new DocumentCropProvider(source('image/png', PNG_1X1.length), fakeBlobs(PNG_1X1));
    const crops = await provider.cropsFor({
      sandboxId: '00000000-0000-4000-8000-000000000001',
      documentVersionId: '11111111-1111-4111-8111-111111111111',
      pageNumbers: [1],
      maxCrops: 3,
      maxPixels: 4_000_000,
    });
    expect(crops).toHaveLength(1);
    expect(crops[0]?.base64).toBe(PNG_1X1.toString('base64'));
    expect(crops[0]?.width).toBe(1);
    expect(crops[0]?.height).toBe(1);
  });

  it('rasterizes JPEG sources through the isolated extractor port', async () => {
    const provider = new DocumentCropProvider(
      source('image/jpeg', 100),
      fakeBlobs(Buffer.from('jpeg-bytes')),
      {
        async rasterize(input) {
          return {
            jobToken: input.jobToken,
            parserVersion: DOCUMENT_PARSER_VERSION,
            pages: [
              {
                page: 1,
                mediaType: 'image/png',
                contentBase64: PNG_1X1.toString('base64'),
                width: 1,
                height: 1,
              },
            ],
          };
        },
      },
    );
    const crops = await provider.cropsFor({
      sandboxId: '00000000-0000-4000-8000-000000000001',
      documentVersionId: '11111111-1111-4111-8111-111111111111',
      pageNumbers: [1],
      maxCrops: 3,
      maxPixels: 4_000_000,
    });
    expect(crops[0]?.base64).toBe(PNG_1X1.toString('base64'));
    expect(crops[0]?.mediaType).toBe('image/png');
  });

  it('refuses non-PNG sources, multiple pages and oversized pixel bounds', async () => {
    const jpeg = new DocumentCropProvider(source('image/jpeg', 100), fakeBlobs(PNG_1X1));
    await expect(
      jpeg.cropsFor({
        sandboxId: '00000000-0000-4000-8000-000000000001',
        documentVersionId: '11111111-1111-4111-8111-111111111111',
        pageNumbers: [1],
        maxCrops: 3,
        maxPixels: 4_000_000,
      }),
    ).rejects.toThrow(/rasterizer|PNG/);

    const provider = new DocumentCropProvider(source('image/png', PNG_1X1.length), fakeBlobs(PNG_1X1));
    await expect(
      provider.cropsFor({
        sandboxId: '00000000-0000-4000-8000-000000000001',
        documentVersionId: '11111111-1111-4111-8111-111111111111',
        pageNumbers: [1, 2],
        maxCrops: 3,
        maxPixels: 4_000_000,
      }),
    ).rejects.toThrow(/PNG|page crop/);

    await expect(
      provider.cropsFor({
        sandboxId: '00000000-0000-4000-8000-000000000001',
        documentVersionId: '11111111-1111-4111-8111-111111111111',
        pageNumbers: [1],
        maxCrops: 3,
        maxPixels: 0,
      }),
    ).rejects.toThrow(/pixel/);
  });
});
