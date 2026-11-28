import { Module } from '@nestjs/common';
import { DemoCatalog } from '@nexus/application/demo/catalog';
import { DemoLauncher } from '@nexus/application/demo/launcher';
import { blobAdmissionBytesFromEnv } from '@nexus/application/documents/admission';
import { FileBlobStore } from '@nexus/application/documents/blob-store';
import { DocumentIntakeService } from '@nexus/application/documents/upload';
import { IngressService } from '@nexus/application/ingress/service';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createDemoStore } from '@nexus/db/repositories/demo';
import { createDocumentStore } from '@nexus/db/repositories/documents';
import { createIngressStore } from '@nexus/db/repositories/ingress';
import { AuthModule } from '../auth/module.js';
import { DemoController, type DemoServiceBundle } from './controller.js';
import { NEXUS_DEMO } from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [DemoController],
  providers: [
    {
      provide: NEXUS_DEMO,
      useFactory: async (): Promise<DemoServiceBundle | null> => {
        try {
          const catalog = await DemoCatalog.load();
          const db = createNexusDb(createNexusPool('api'));
          const blobs = FileBlobStore.fromEnv();
          const store = createDemoStore(db);
          const documents = new DocumentIntakeService(
            createDocumentStore(db),
            blobs,
            { blobAdmissionBytes: blobAdmissionBytesFromEnv() },
          );
          const ingress = new IngressService(createIngressStore(db));
          return {
            catalog,
            store,
            launcher: new DemoLauncher({ catalog, store, documents, ingress, blobs }),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class DemoModule {}
