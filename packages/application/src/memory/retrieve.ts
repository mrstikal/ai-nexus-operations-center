import { randomUUID } from 'node:crypto';
import {
  MemorySearchRequestSchema,
  MemorySearchResponseSchema,
  MemoryEntrySchema,
  type MemoryEntry,
  type MemorySearchResponse,
} from '@nexus/contracts';
import {
  MemoryNotFoundError,
  MemoryValidationError,
} from './errors.js';

export const MEMORY_SEARCH_DEFAULT_LIMIT = 5;

export interface MemoryRetrievalStore {
  getActiveSandbox(): Promise<string | null>;
  caseExists(sandboxId: string, caseId: string): Promise<boolean>;
  loadEntry(sandboxId: string, entryId: string): Promise<MemoryEntry | null>;
  listCaseEntries(sandboxId: string, caseId: string): Promise<MemoryEntry[]>;
  searchApproved(input: {
    readonly sandboxId: string;
    readonly query: string;
    readonly limit: number;
  }): Promise<
    ReadonlyArray<{
      readonly entryId: string;
      readonly revisionId: string;
      readonly summary: string;
      readonly applicability: {
        readonly productIds: readonly string[];
        readonly supplierIds: readonly string[];
      };
      readonly outcome: 'resolved' | 'escalated' | 'cancelled';
      readonly approvedAt: string;
      readonly reviewDueAt: string;
      readonly sourceCaseId: string;
      readonly sourceCaseVersion: number;
      readonly evidenceIds: readonly string[];
    }>
  >;
}

export class MemoryRetrievalService {
  constructor(private readonly store: MemoryRetrievalStore) {}

  async getEntry(entryId: string): Promise<MemoryEntry> {
    const sandboxId = await this.requireSandbox();
    const entry = await this.store.loadEntry(sandboxId, entryId);
    if (entry === null) {
      throw new MemoryNotFoundError();
    }
    return MemoryEntrySchema.parse(entry);
  }

  async listCaseEntries(caseId: string): Promise<MemoryEntry[]> {
    const sandboxId = await this.requireSandbox();
    if (!(await this.store.caseExists(sandboxId, caseId))) {
      throw new MemoryNotFoundError('Case was not found');
    }
    return this.store.listCaseEntries(sandboxId, caseId);
  }

  async search(body: unknown): Promise<MemorySearchResponse> {
    const parsed = MemorySearchRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new MemoryValidationError(
        'The memory search request does not match its contract',
      );
    }
    const query = parsed.data.query.trim();
    if (query.length === 0) {
      throw new MemoryValidationError('Memory search query must not be empty');
    }
    const sandboxId = await this.requireSandbox();
    const rows = await this.store.searchApproved({
      sandboxId,
      query,
      limit: parsed.data.limit ?? MEMORY_SEARCH_DEFAULT_LIMIT,
    });
    return MemorySearchResponseSchema.parse({
      queryId: randomUUID(),
      noEvidence: rows.length === 0,
      items: rows.map((row) => ({
        entryId: row.entryId,
        revisionId: row.revisionId,
        summary: row.summary,
        applicability: row.applicability,
        outcome: row.outcome,
        approvedAt: row.approvedAt,
        reviewDueAt: row.reviewDueAt,
        sourceCaseId: row.sourceCaseId,
        sourceCaseVersion: row.sourceCaseVersion,
        evidenceIds: [...row.evidenceIds],
        authority: 'historical_experience',
      })),
    });
  }

  private async requireSandbox(): Promise<string> {
    const sandboxId = await this.store.getActiveSandbox();
    if (sandboxId === null) {
      throw new MemoryNotFoundError('No active sandbox exists');
    }
    return sandboxId;
  }
}
