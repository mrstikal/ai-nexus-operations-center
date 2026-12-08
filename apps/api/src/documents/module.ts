import { Module } from '@nestjs/common';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createDocumentStore } from '@nexus/db/repositories/documents';
import { createDocumentExtractionStore } from '@nexus/db/repositories/document-extraction';
import { createStructuredExtractionStore } from '@nexus/db/repositories/structured-extraction-jobs';
import { DocumentCorrectionService } from '@nexus/application/documents/correct';
import { StructuredExtractionCommandService } from '@nexus/application/documents/structured-extraction';
import { AuthModule } from '../auth/module.js';
import {
  DocumentsController,
  createDocumentIntakeService,
} from './controller.js';
import { DocumentCorrectionsController } from './corrections-controller.js';
import { StructuredExtractionController } from './structured-extraction-controller.js';
import {
  NEXUS_DOCUMENT_CORRECTIONS,
  NEXUS_DOCUMENTS,
  NEXUS_STRUCTURED_EXTRACTION,
} from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [
    DocumentsController,
    DocumentCorrectionsController,
    StructuredExtractionController,
  ],
  providers: [
    {
      provide: NEXUS_DOCUMENTS,
      useFactory: () => {
        try {
          return createDocumentIntakeService(
            createDocumentStore(createNexusDb(createNexusPool())),
          );
        } catch {
          return null;
        }
      },
    },
    {
      provide: NEXUS_DOCUMENT_CORRECTIONS,
      useFactory: () => {
        try {
          const db = createNexusDb(createNexusPool());
          return new DocumentCorrectionService(
            createDocumentExtractionStore(db),
          );
        } catch {
          return null;
        }
      },
    },
    {
      provide: NEXUS_STRUCTURED_EXTRACTION,
      useFactory: () => {
        try {
          const db = createNexusDb(createNexusPool());
          return new StructuredExtractionCommandService(
            createStructuredExtractionStore(db),
          );
        } catch {
          return null;
        }
      },
    },
  ],
})
export class DocumentsModule {}
