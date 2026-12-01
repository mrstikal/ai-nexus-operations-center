import { Module } from '@nestjs/common';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { DemoCatalog } from '@nexus/application/demo/catalog';
import { DemoLauncher } from '@nexus/application/demo/launcher';
import { DemoResetService } from '@nexus/application/demo/reset';
import { blobAdmissionBytesFromEnv } from '@nexus/application/documents/admission';
import { FileBlobStore } from '@nexus/application/documents/blob-store';
import { DocumentIntakeService } from '@nexus/application/documents/upload';
import { IngressService } from '@nexus/application/ingress/service';
import { KnowledgeIngestService } from '@nexus/application/knowledge/ingest';
import { KnowledgePublishService } from '@nexus/application/knowledge/publish';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createDemoStore } from '@nexus/db/repositories/demo';
import { createSandboxResetStore } from '@nexus/db/repositories/sandbox-reset';
import { createDocumentStore } from '@nexus/db/repositories/documents';
import { createIngressStore } from '@nexus/db/repositories/ingress';
import { createKnowledgeStore } from '@nexus/db/repositories/knowledge';
import { randomUUID } from 'node:crypto';
import { AuthModule } from '../auth/module.js';
import { knowledgeRoot } from '../knowledge/module.js';
import { DemoController, type DemoServiceBundle } from './controller.js';
import { DemoResetController } from './reset-controller.js';
import { NEXUS_DEMO, NEXUS_DEMO_RESET } from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [DemoController, DemoResetController],
  providers: [
    {
      provide: NEXUS_DEMO,
      useFactory: async (): Promise<DemoServiceBundle | null> => {
        try {
          const catalog = await DemoCatalog.load();
          const pool = createNexusPool('api');
          const db = createNexusDb(pool);
          const blobs = FileBlobStore.fromEnv();
          const store = createDemoStore(db);
          const documents = new DocumentIntakeService(
            createDocumentStore(db),
            blobs,
            { blobAdmissionBytes: blobAdmissionBytesFromEnv() },
          );
          const ingress = new IngressService(createIngressStore(db));
          const knowledgeStore = createKnowledgeStore(db);
          const policySource = createFilePolicySource({ cache: false });
          const root = knowledgeRoot();
          const ingest = new KnowledgeIngestService(
            knowledgeStore,
            policySource,
            root === undefined ? {} : { root },
          );
          const ensureReplayPolicy = async (): Promise<void> => {
            const sandboxId = await knowledgeStore.getActiveSandbox();
            if (!sandboxId) {
              throw new Error('No active sandbox is available for the replay policy');
            }
            const published = await pool.query(
              `SELECT 1 FROM nexus.knowledge_documents d
               JOIN nexus.knowledge_versions v
                 ON v.sandbox_id = d.sandbox_id AND v.document_id = d.id
               WHERE d.sandbox_id = $1 AND d.policy_id = 'northstar' AND v.state = 'published'
               LIMIT 1`,
              [sandboxId],
            );
            if (published.rowCount && published.rowCount > 0) {
              return;
            }
            const ingested = await ingest.ingest({
              sandboxId,
              kind: 'policy',
              policyId: 'northstar',
              sourcePath: 'fixtures/knowledge/northstar-v1.md',
              effectiveFrom: null,
              actorId: 'demo-launcher',
              requestId: randomUUID(),
              correlationId: randomUUID(),
            });
            await new KnowledgePublishService(knowledgeStore, policySource).publish({
              sandboxId,
              documentId: ingested.document.id,
              actorId: 'demo-launcher',
              requestId: randomUUID(),
              correlationId: randomUUID(),
            });
          };
          return {
            catalog,
            store,
            launcher: new DemoLauncher({ catalog, store, documents, ingress, blobs }),
            ensureReplayPolicy,
          };
        } catch {
          return null;
        }
      },
    },
    {
      provide: NEXUS_DEMO_RESET,
      useFactory: (): DemoResetService | null => {
        try {
          const db = createNexusDb(createNexusPool('api'));
          return new DemoResetService(createSandboxResetStore(db));
        } catch {
          return null;
        }
      },
    },
  ],
})
export class DemoModule {}
