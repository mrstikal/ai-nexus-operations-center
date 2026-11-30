import {
  KnowledgeDocumentDetailSchema,
  type KnowledgeDocumentDetail,
} from '@nexus/contracts';
import { KnowledgeNotFoundError } from './errors.js';

export interface KnowledgeDocumentDetailStore {
  getActiveSandbox(): Promise<string | null>;
  loadDocumentDetail(
    sandboxId: string,
    documentId: string,
  ): Promise<KnowledgeDocumentDetail | null>;
}

/**
 * Single-document read for the knowledge detail route. The catalog is
 * cursor-paginated and strictly newest-first; resolving a detail by walking
 * pages would eventually misreport an older document as not visible, so the
 * detail route resolves the exact document id directly.
 */
export class KnowledgeDocumentDetailService {
  constructor(private readonly store: KnowledgeDocumentDetailStore) {}

  async get(documentId: string): Promise<KnowledgeDocumentDetail> {
    const sandboxId = await this.store.getActiveSandbox();
    if (sandboxId === null) {
      throw new KnowledgeNotFoundError('No active sandbox exists');
    }
    const detail = await this.store.loadDocumentDetail(sandboxId, documentId);
    if (detail === null) {
      throw new KnowledgeNotFoundError();
    }
    return KnowledgeDocumentDetailSchema.parse(detail);
  }
}
