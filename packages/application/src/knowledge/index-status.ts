import {
  KnowledgeIndexStatusSchema,
  type KnowledgeIndexGeneration,
  type KnowledgeIndexStatus,
  type KnowledgeSearchMode,
} from '@nexus/contracts';
import { KnowledgeNotFoundError } from './errors.js';

export interface KnowledgeIndexSnapshot {
  readonly retrievalGeneration: number | null;
  readonly active: KnowledgeIndexGeneration | null;
  readonly building: KnowledgeIndexGeneration | null;
}

export interface KnowledgeIndexStatusStore {
  getActiveSandbox(): Promise<string | null>;
  loadIndexSnapshot(sandboxId: string): Promise<KnowledgeIndexSnapshot>;
}

/**
 * Read-only index/rebuild status. It reports the committed retrieval
 * generation, the active and building embedding generations with their
 * identity and embedded/published chunk counts, and the composed search mode.
 * It never starts, retries or activates a generation.
 */
export class KnowledgeIndexStatusService {
  constructor(
    private readonly store: KnowledgeIndexStatusStore,
    private readonly searchMode: KnowledgeSearchMode,
  ) {}

  async get(): Promise<KnowledgeIndexStatus> {
    const sandboxId = await this.store.getActiveSandbox();
    if (sandboxId === null) {
      throw new KnowledgeNotFoundError('No active sandbox exists');
    }
    const snapshot = await this.store.loadIndexSnapshot(sandboxId);
    return KnowledgeIndexStatusSchema.parse({
      searchMode: this.searchMode,
      lexicalFallback: this.searchMode === 'lexical',
      retrievalGeneration: snapshot.retrievalGeneration,
      active: snapshot.active,
      building: snapshot.building,
    });
  }
}
