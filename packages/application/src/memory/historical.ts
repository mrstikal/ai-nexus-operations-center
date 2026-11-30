import { z } from 'zod';
import {
  EntityRefSchema,
  IsoUtcTimestampSchema,
  JsonValueSchema,
  MemoryOutcomeSchema,
  UuidSchema,
  plainTextSchema,
} from '@nexus/contracts';
import { MemoryValidationError } from './errors.js';

export const HISTORICAL_CASE_SOURCE_KIND = 'legacy_import_v1';

const HistoricalSourceSnapshotSchema = z
  .object({
    sourceType: z.string().min(1).max(64).regex(/^[a-z][a-z0-9_]*$/),
    sourceId: UuidSchema,
    sourceVersion: z.number().int().nonnegative().max(2_147_483_647),
    capturedFacts: JsonValueSchema,
  })
  .strict();

const HistoricalCaseSchema = z
  .object({
    id: UuidSchema,
    title: plainTextSchema(200),
    summary: plainTextSchema(2000),
    outcome: MemoryOutcomeSchema,
    terminalReason: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-z][a-z0-9_]*$/),
    closedAt: IsoUtcTimestampSchema,
    entityRefs: z.array(EntityRefSchema).max(20),
    sourceSnapshots: z.array(HistoricalSourceSnapshotSchema).min(1).max(10),
  })
  .strict();
export type HistoricalCaseInput = z.infer<typeof HistoricalCaseSchema>;

export const HistoricalCasesFileSchema = z
  .object({
    version: z.literal(1),
    cases: z.array(HistoricalCaseSchema).min(1).max(50),
  })
  .strict();
export type HistoricalCasesFile = z.infer<typeof HistoricalCasesFileSchema>;

export interface HistoricalCaseRecord {
  readonly caseId: string;
  readonly title: string;
  readonly summary: string;
  readonly outcome: 'resolved' | 'escalated' | 'cancelled';
  readonly terminalReason: string;
  readonly closedAt: string;
  readonly entityRefs: HistoricalCaseInput['entityRefs'];
  readonly sourceSnapshots: HistoricalCaseInput['sourceSnapshots'];
}

/**
 * Validate the checked-in explicitly synthetic legacy case fixture. It must
 * never claim a Nexus workflow, approval, model call or receipt: only closed
 * cases and ordinary source snapshots are accepted.
 */
export function parseHistoricalCases(raw: unknown): HistoricalCaseRecord[] {
  const parsed = HistoricalCasesFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new MemoryValidationError(
      'The historical case fixture does not match its contract',
    );
  }
  const ids = new Set<string>();
  for (const item of parsed.data.cases) {
    if (ids.has(item.id)) {
      throw new MemoryValidationError(
        `The historical case fixture repeats case ${item.id}`,
      );
    }
    ids.add(item.id);
    for (const ref of item.entityRefs) {
      if (ref.system !== 'enterprise') {
        throw new MemoryValidationError(
          'Historical cases may only reference enterprise source records',
        );
      }
    }
  }
  return parsed.data.cases.map((item) => ({
    caseId: item.id,
    title: item.title,
    summary: item.summary,
    outcome: item.outcome,
    terminalReason: item.terminalReason,
    closedAt: item.closedAt,
    entityRefs: item.entityRefs,
    sourceSnapshots: item.sourceSnapshots,
  }));
}

export interface HistoricalCaseImportStore {
  importHistoricalCases(
    cases: readonly HistoricalCaseRecord[],
  ): Promise<{ readonly inserted: number; readonly existing: number }>;
}

export class HistoricalCaseImportService {
  constructor(private readonly store: HistoricalCaseImportStore) {}

  async import(raw: unknown): Promise<{
    readonly inserted: number;
    readonly existing: number;
  }> {
    return this.store.importHistoricalCases(parseHistoricalCases(raw));
  }
}
