import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { loadFeatures, RuntimeCapabilitiesService } from '@nexus/application/admin/runtime-capabilities';
import { blobAdmissionBytesFromEnv } from '@nexus/application/documents/admission';
import { FileBlobStore } from '@nexus/application/documents/blob-store';
import { DocumentCropProvider } from '@nexus/application/documents/crops';
import { HttpDocumentExtractor } from '@nexus/application/documents/extractor-client';
import { DocumentProcessingService } from '@nexus/application/documents/processing';
import { StructuredExtractionRunner } from '@nexus/application/documents/structured-extraction';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadReplayManifest } from '@nexus/ai/replay';
import { loadGatewayLimits } from '@nexus/ai/router';
import { DOCUMENT_PARSER_VERSION } from '@nexus/contracts';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createDocumentExtractionStore } from '@nexus/db/repositories/document-extraction';
import { createDocumentProcessingStore } from '@nexus/db/repositories/document-processing';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { createRuntimeCapabilitiesStore } from '@nexus/db/repositories/model-config-validations';
import { createStructuredExtractionStore } from '@nexus/db/repositories/structured-extraction-jobs';
import path from 'node:path';
import { PinnedWorkerGateway } from './model-runtime.js';

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

@Injectable()
export class DocumentRuntime implements OnModuleInit, OnModuleDestroy {
  #pool: ReturnType<typeof createNexusPool> | null = null;
  #service: DocumentProcessingService | null = null;
  #timer: NodeJS.Timeout | null = null;
  #active: Promise<void> | null = null;

  onModuleInit(): void {
    const extractorUrl = process.env['NEXUS_EXTRACTOR_URL'];
    if (typeof extractorUrl !== 'string' || extractorUrl.trim() === '') {
      return;
    }
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch {
      return;
    }
    const timeoutMs = positiveInteger(
      process.env['NEXUS_EXTRACTOR_TIMEOUT_MS'],
      120_000,
    );
    const extractor = new HttpDocumentExtractor(extractorUrl, timeoutMs);
    const service = new DocumentProcessingService(
      createDocumentProcessingStore(createNexusDb(pool), {
        blobAdmissionBytes: blobAdmissionBytesFromEnv(),
      }),
      FileBlobStore.fromEnv(),
      extractor,
      {
        ownerId: `document-worker-${process.pid}`,
        leaseMs: timeoutMs + 30_000,
        heartbeatMs: 10_000,
        retryDelayMs: 2_000,
        parserVersion: DOCUMENT_PARSER_VERSION,
      },
    );
    this.#pool = pool;
    this.#service = service;
    this.#timer = setInterval(() => {
      void this.tick();
    }, 500);
    this.#timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#active?.catch(() => undefined);
    this.#active = null;
    await this.#pool?.end();
    this.#pool = null;
    this.#service = null;
  }

  private async tick(): Promise<void> {
    if (this.#active || !this.#service) {
      return;
    }
    this.#active = this.#service
      .processNext()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.#active = null;
      });
    await this.#active;
  }
}

@Injectable()
export class StructuredExtractionRuntime implements OnModuleInit, OnModuleDestroy {
  #pool: ReturnType<typeof createNexusPool> | null = null;
  #runner: StructuredExtractionRunner | null = null;
  #timer: NodeJS.Timeout | null = null;
  #active: Promise<void> | null = null;

  onModuleInit(): void {
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch {
      return;
    }
    try {
      const db = createNexusDb(pool);
      const store = createStructuredExtractionStore(db);
      const capabilities = new RuntimeCapabilitiesService(
        createRuntimeCapabilitiesStore(db),
        loadFeatures(path.resolve('config/features.json')),
        { adapterInstalled: true },
      );
      const extractionStore = createDocumentExtractionStore(db);
      const extractorUrl = process.env['NEXUS_EXTRACTOR_URL'];
      const extractor =
        typeof extractorUrl === 'string' && extractorUrl.trim() !== ''
          ? new HttpDocumentExtractor(
              extractorUrl,
              positiveInteger(
                process.env['NEXUS_EXTRACTOR_TIMEOUT_MS'],
                120_000,
              ),
            )
          : null;
      const gateway = new PinnedWorkerGateway(db, {
        limits: loadGatewayLimits(path.resolve('config/limits.json')),
        ledger: createModelCallLedger(db),
        replay: loadReplayManifest(path.resolve('fixtures/replay/v1/manifest.json')).adapter,
        caps: new RunModelCaps({
          // One document job legitimately makes classification, extraction,
          // repair and bounded vision calls against the same owner account.
          maxPhysicalAttempts: 6,
          maxToolRounds: 2,
          maxToolCalls: 12,
        }),
        fallbackConfigPath: path.resolve('config/models.default.json'),
        pricingPath: path.resolve('config/pricing.snapshot.json'),
      });
      this.#runner = new StructuredExtractionRunner({
        store,
        extractionStore,
        gateway,
        crops: new DocumentCropProvider(
          store,
          FileBlobStore.fromEnv(),
          extractor,
        ),
        visionReadiness: async () => {
          const snapshot = await capabilities.get();
          const readiness = snapshot.operations.find(
            (operation) => operation.operation === 'vision',
          );
          if (!readiness) {
            return { ready: false, reason: 'No vision readiness was reported.' };
          }
          return readiness.blockers.length === 0
            ? { ready: true, reason: null }
            : {
                ready: false,
                reason: readiness.blockers
                  .map((blocker) => `${blocker.code}: ${blocker.message}`)
                  .join('; ')
                  .slice(0, 1000),
              };
        },
        ownerId: `structured-extraction-worker-${process.pid}`,
        leaseMs: 120_000,
        heartbeatMs: 15_000,
      });
      this.#pool = pool;
      this.#timer = setInterval(() => {
        void this.tick();
      }, 500);
      this.#timer.unref();
    } catch {
      void pool.end().catch(() => undefined);
      this.#runner = null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#active?.catch(() => undefined);
    this.#active = null;
    await this.#pool?.end();
    this.#pool = null;
    this.#runner = null;
  }

  private async tick(): Promise<void> {
    if (this.#active || !this.#runner) {
      return;
    }
    this.#active = this.#runner
      .processNext()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.#active = null;
      });
    await this.#active;
  }
}

@Module({
  providers: [DocumentRuntime, StructuredExtractionRuntime],
})
export class DocumentModule {}
