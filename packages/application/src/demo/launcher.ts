import {
  DemoLaunchResponseSchema,
  MAX_DOCUMENT_BYTES,
  UuidSchema,
  type Actor,
  type CaseIntakeResponse,
  type DemoLaunchResponse,
  type DemoLaunchStatus,
  type DocumentUploadResponse,
  type SandboxSummary,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type { DocumentUploadInput } from '../documents/upload.js';
import type { BlobStore } from '../documents/blob-store.js';
import {
  SandboxInactiveError,
  SandboxUnavailableError,
} from '../cases/context.js';
import {
  DemoFixtureInvalidError,
  type DemoCatalog,
  type DemoScenarioDefinition,
} from './catalog.js';

export interface DemoLaunchLookup {
  readonly sandboxId: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
}

export interface StoredDemoLaunch {
  readonly launchId: string;
  readonly scenarioId: string;
  readonly requestHash: string;
  readonly response: DemoLaunchResponse;
}

export interface DemoStore {
  resolveActiveSandbox(): Promise<
    SandboxSummary | { readonly status: 'sandbox_inactive' | 'sandbox_unavailable' }
  >;
  findLaunchByKey(input: DemoLaunchLookup): Promise<StoredDemoLaunch | null>;
  claimFixtures(input: {
    readonly sandboxId: string;
    readonly launchId: string;
    readonly fixtureKeys: readonly string[];
  }): Promise<boolean>;
  releaseFixtures(input: {
    readonly sandboxId: string;
    readonly launchId: string;
  }): Promise<void>;
  saveLaunch(input: {
    readonly launchId: string;
    readonly sandboxId: string;
    readonly scenarioId: string;
    readonly actorId: string;
    readonly idempotencyKey: string;
    readonly requestHash: string;
    readonly caseId: string;
    readonly documentId: string;
    readonly eventId: string;
    readonly response: DemoLaunchResponse;
  }): Promise<void>;
  latestLaunches(
    sandboxId: string,
    scenarioIds: readonly string[],
  ): Promise<Map<string, DemoLaunchStatus>>;
}

export class DemoLaunchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoLaunchValidationError';
  }
}

export class DemoLaunchIdempotencyMismatchError extends Error {
  constructor(message = 'The launch key was reused with a different scenario') {
    super(message);
    this.name = 'DemoLaunchIdempotencyMismatchError';
  }
}

export class DemoLaunchConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoLaunchConflictError';
  }
}

export class DemoLaunchUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoLaunchUnavailableError';
  }
}

export interface DemoDocumentIntakePort {
  upload(input: DocumentUploadInput): Promise<DocumentUploadResponse>;
}

export interface DemoIngressPort {
  intake(input: {
    readonly body: unknown;
    readonly idempotencyKey: string | undefined;
    readonly actor: Actor;
    readonly requestId: string;
    readonly correlationId: string;
    readonly admissionInputParts?: readonly string[] | undefined;
  }): Promise<CaseIntakeResponse>;
}

export interface DemoLauncherDependencies {
  readonly catalog: DemoCatalog;
  readonly store: DemoStore;
  readonly documents: DemoDocumentIntakePort;
  readonly ingress: DemoIngressPort;
  readonly blobs: BlobStore;
}

function uuidFromHash(hash: string): string {
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

export class DemoLauncher {
  constructor(private readonly deps: DemoLauncherDependencies) {}

  async launch(input: {
    readonly scenarioId: string;
    readonly idempotencyKey: string;
    readonly actor: Actor;
    readonly requestId: string;
    readonly correlationId: string;
    readonly admissionId?: string | null;
  }): Promise<DemoLaunchResponse> {
    const scenario = this.deps.catalog.find(input.scenarioId);
    const key = UuidSchema.safeParse(input.idempotencyKey);
    if (!key.success) {
      throw new DemoLaunchValidationError('A UUID Idempotency-Key header is required');
    }
    const sandbox = await this.deps.store.resolveActiveSandbox();
    if (!('id' in sandbox)) {
      if (sandbox.status === 'sandbox_inactive') {
        throw new SandboxInactiveError();
      }
      throw new SandboxUnavailableError();
    }

    const requestHash = canonicalJsonSha256({
      kind: 'demo.launch.v1',
      sandboxId: sandbox.id,
      scenarioId: scenario.id,
      documentSha256: scenario.sha256,
      businessDate: this.deps.catalog.businessDate(),
      admissionId: input.admissionId ?? null,
    });
    const existing = await this.deps.store.findLaunchByKey({
      sandboxId: sandbox.id,
      actorId: input.actor.id,
      idempotencyKey: key.data,
    });
    if (existing) {
      if (existing.scenarioId !== scenario.id || existing.requestHash !== requestHash) {
        throw new DemoLaunchIdempotencyMismatchError();
      }
      return DemoLaunchResponseSchema.parse({
        ...existing.response,
        deduplicated: true,
      });
    }

    const bytes = await this.deps.catalog.readDocument(scenario);
    const launchId = uuidFromHash(
      canonicalJsonSha256({
        kind: 'demo.launch.id.v1',
        sandboxId: sandbox.id,
        actorId: input.actor.id,
        idempotencyKey: key.data,
      }),
    );
    const claimed = await this.deps.store.claimFixtures({
      sandboxId: sandbox.id,
      launchId,
      fixtureKeys: scenario.mutableFixtureKeys,
    });
    if (!claimed) {
      throw new DemoLaunchConflictError(
        'This scenario targets mutable fixture records that are already bound to another launch. A full reset arrives in F56; do not overwrite the existing run.',
      );
    }

    try {
      const uploaded = await this.uploadDocument(input, scenario, bytes);
      const intake = await this.deps.ingress.intake({
        body: {
          title: scenario.title,
          summary: scenario.description,
          source: { type: 'document', documentId: uploaded.document.documentId },
          scenario: scenario.scenario,
          ...(input.admissionId === null || input.admissionId === undefined
            ? {}
            : { admissionId: input.admissionId }),
        },
        idempotencyKey: key.data,
        actor: input.actor,
        requestId: input.requestId,
        correlationId: input.correlationId,
        ...(input.admissionId === null || input.admissionId === undefined
          ? {}
          : {
              admissionInputParts: [
                'demo-launch',
                sandbox.id,
                scenario.id,
                scenario.sha256,
                scenario.scenario,
              ],
            }),
      });
      const createdAt = new Date().toISOString();
      const response = DemoLaunchResponseSchema.parse({
        launchId,
        scenarioId: scenario.id,
        caseId: intake.case.id,
        documentId: uploaded.document.documentId,
        eventId: intake.eventId,
        caseStatus: intake.case.status,
        runId: null,
        runStatus: null,
        deduplicated: false,
        createdAt,
      });
      await this.deps.store.saveLaunch({
        launchId,
        sandboxId: sandbox.id,
        scenarioId: scenario.id,
        actorId: input.actor.id,
        idempotencyKey: key.data,
        requestHash,
        caseId: intake.case.id,
        documentId: uploaded.document.documentId,
        eventId: intake.eventId,
        response,
      });
      return response;
    } catch (error) {
      await this.deps.store
        .releaseFixtures({ sandboxId: sandbox.id, launchId })
        .catch(() => undefined);
      throw error;
    }
  }

  private async uploadDocument(
    input: {
      readonly actor: Actor;
      readonly idempotencyKey: string;
      readonly requestId: string;
      readonly correlationId: string;
    },
    scenario: DemoScenarioDefinition,
    bytes: Buffer,
  ) {
    const writer = await this.deps.blobs.createQuarantineWriter(MAX_DOCUMENT_BYTES);
    try {
      await writer.write(bytes);
      const quarantine = await writer.finish();
      const response = await this.deps.documents.upload({
        actor: input.actor,
        requestId: input.requestId,
        correlationId: input.correlationId,
        idempotencyKey: input.idempotencyKey,
        filename: scenario.documentFilename,
        declaredMediaType: scenario.mediaType,
        caseId: null,
        quarantine,
      });
      if (response.document.blobHash !== scenario.sha256) {
        throw new DemoFixtureInvalidError(
          'The stored document hash does not match the scenario manifest',
        );
      }
      return response;
    } catch (error) {
      await writer.abort().catch(() => undefined);
      throw error;
    }
  }
}
