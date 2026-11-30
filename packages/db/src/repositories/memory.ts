import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  MemoryEntrySchema,
  MemoryFeedbackResponseSchema,
  type CaseStatus,
  type EntityRef,
  type Evidence,
  type MemoryApplicability,
  type MemoryEntry,
  type MemoryFeedbackResponse,
  type MemoryOutcome,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type { AuditDetails } from '@nexus/observability/redaction';
import type {
  MemoryCandidateStore,
  MemoryCandidateStoreInput,
  MemoryCaseSnapshot,
  MemoryWriteContext,
} from '@nexus/application/memory/types';
import type { MemoryReviewStore } from '@nexus/application/memory/review';
import type { MemoryLifecycleStore } from '@nexus/application/memory/lifecycle';
import type { MemoryRetrievalStore } from '@nexus/application/memory/retrieve';
import type {
  HistoricalCaseImportStore,
  HistoricalCaseRecord,
} from '@nexus/application/memory/historical';
import type { NexusDb } from '../connection.js';
import { appendAuditInTransaction } from './audit.js';
import { listEvidenceRows } from './evidence.js';
import type { DbTransaction } from './types.js';

interface MemoryEntryRow {
  readonly id: string;
  readonly sandbox_id: string;
  readonly case_id: string;
  readonly state: string;
  readonly effective_state: string;
  readonly current_revision_id: string | null;
  readonly review_due_at: Date | string | null;
  readonly approved_at: Date | string | null;
  readonly approved_by_id: string | null;
  readonly requested_by_id: string | null;
  readonly revoked_at: Date | string | null;
  readonly revoked_reason: string | null;
  readonly version: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface MemoryRevisionRow {
  readonly id: string;
  readonly sandbox_id: string;
  readonly entry_id: string;
  readonly revision_number: number;
  readonly summary: string;
  readonly applicability: MemoryApplicability;
  readonly outcome: string;
  readonly source_case_version: number;
  readonly source_hash: string;
  readonly authored_by_kind: string;
  readonly authored_by_id: string;
  readonly created_at: Date | string;
}

interface CaseRow {
  readonly id: string;
  readonly sandbox_id: string;
  readonly title: string;
  readonly summary: string | null;
  readonly status: string;
  readonly version: number;
  readonly terminal_reason: string | null;
  readonly updated_at: Date | string;
}

interface LinkRow {
  readonly system: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly entity_version: number;
}

interface FeedbackRow {
  readonly id: string;
  readonly entry_id: string;
  readonly revision_id: string;
  readonly actor_id: string;
  readonly rating: string;
  readonly comment: string | null;
  readonly created_at: Date | string;
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function actorRecord(write: MemoryWriteContext) {
  return {
    kind: write.actor.kind,
    id: write.actor.id.slice(0, 128),
    roles: [...write.actor.roles],
  };
}

async function loadRevision(
  tx: DbTransaction | NexusDb,
  sandboxId: string,
  revisionId: string,
): Promise<MemoryRevisionRow | null> {
  const rows = asRows<MemoryRevisionRow>(
    await tx.execute(sql`
      SELECT id, sandbox_id, entry_id, revision_number, summary, applicability,
             outcome, source_case_version, source_hash, authored_by_kind,
             authored_by_id, created_at
      FROM nexus.memory_revisions
      WHERE sandbox_id = ${sandboxId} AND id = ${revisionId}
      LIMIT 1
    `),
  );
  return rows[0] ?? null;
}

async function loadEvidenceIds(
  tx: DbTransaction | NexusDb,
  sandboxId: string,
  revisionId: string,
): Promise<string[]> {
  const rows = asRows<{ evidence_id: string }>(
    await tx.execute(sql`
      SELECT evidence_id
      FROM nexus.memory_evidence
      WHERE sandbox_id = ${sandboxId}
        AND revision_id = ${revisionId}
        AND relation = 'case_evidence'
      ORDER BY evidence_id ASC
    `),
  );
  return rows.map((row) => row.evidence_id);
}

async function mapEntry(
  tx: DbTransaction | NexusDb,
  row: MemoryEntryRow,
): Promise<MemoryEntry | null> {
  const revision =
    row.current_revision_id === null
      ? null
      : await loadRevision(tx, row.sandbox_id, row.current_revision_id);
  if (revision === null) {
    return null;
  }
  const evidenceIds = await loadEvidenceIds(
    tx,
    row.sandbox_id,
    revision.id,
  );
  return MemoryEntrySchema.parse({
    id: row.id,
    sandboxId: row.sandbox_id,
    caseId: row.case_id,
    state: row.effective_state,
    version: row.version,
    currentRevision: {
      id: revision.id,
      revisionNumber: revision.revision_number,
      summary: revision.summary,
      applicability: revision.applicability,
      outcome: revision.outcome,
      sourceCaseVersion: revision.source_case_version,
      sourceHash: revision.source_hash,
      authoredByKind: revision.authored_by_kind,
      authoredById: revision.authored_by_id,
      createdAt: iso(revision.created_at),
    },
    provenance: {
      caseId: row.case_id,
      caseVersion: revision.source_case_version,
      evidenceIds,
    },
    reviewDueAt: isoOrNull(row.review_due_at),
    approvedAt: isoOrNull(row.approved_at),
    approvedById: row.approved_by_id,
    requestedById: row.requested_by_id,
    revokedAt: isoOrNull(row.revoked_at),
    revokedReason: row.revoked_reason,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
}

async function loadEntryInTransaction(
  tx: DbTransaction | NexusDb,
  sandboxId: string,
  entryId: string,
  forUpdate = false,
): Promise<MemoryEntryRow | null> {
  const rows = asRows<MemoryEntryRow>(
    await tx.execute(sql`
      SELECT id, sandbox_id, case_id, state,
             CASE
               WHEN state = 'approved' AND review_due_at <= clock_timestamp()
                 THEN 'expired'
               ELSE state
             END AS effective_state,
             current_revision_id, review_due_at, approved_at, approved_by_id,
             requested_by_id, revoked_at, revoked_reason, version, created_at,
             updated_at
      FROM nexus.memory_entries
      WHERE sandbox_id = ${sandboxId} AND id = ${entryId}
      ${forUpdate ? sql`FOR UPDATE` : sql``}
    `),
  );
  return rows[0] ?? null;
}

async function entryAfterWrite(
  tx: DbTransaction,
  sandboxId: string,
  entryId: string,
): Promise<MemoryEntry> {
  const row = await loadEntryInTransaction(tx, sandboxId, entryId);
  const entry = row === null ? null : await mapEntry(tx, row);
  if (entry === null) {
    throw new Error('Memory entry write returned no readable row');
  }
  return entry;
}

async function bumpRetrievalGeneration(
  tx: DbTransaction,
  sandboxId: string,
): Promise<number> {
  const rows = asRows<{ generation: number }>(
    await tx.execute(sql`
      INSERT INTO nexus.knowledge_retrieval_state (sandbox_id, generation, updated_at)
      VALUES (${sandboxId}, 1, clock_timestamp())
      ON CONFLICT (sandbox_id) DO UPDATE
        SET generation = nexus.knowledge_retrieval_state.generation + 1,
            updated_at = clock_timestamp()
      RETURNING generation
    `),
  );
  const generation = rows[0]?.generation;
  if (typeof generation !== 'number' || generation < 1) {
    throw new Error('Knowledge retrieval generation allocation failed');
  }
  return generation;
}

async function insertKnowledgeChangedEvent(
  tx: DbTransaction,
  input: {
    readonly sandboxId: string;
    readonly documentId: string;
    readonly documentVersionId: string;
    readonly versionNo: number;
    readonly publicationState: 'published' | 'withdrawn';
    readonly retrievalGeneration: number;
    readonly correlationId: string;
  },
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO nexus.event_outbox (
      id, sandbox_id, event_type, schema_version, producer, occurred_at,
      correlation_id, causation_id, aggregate_type, aggregate_id,
      aggregate_version, payload, status, attempt_count, next_attempt_at,
      last_error, version, created_at, updated_at
    ) VALUES (
      ${randomUUID()}, ${input.sandboxId}, 'nexus.knowledge.changed.v1', 1,
      'api', clock_timestamp(), ${input.correlationId.slice(0, 128)}, NULL,
      'knowledge', ${input.documentId}, ${input.versionNo},
      ${JSON.stringify({
        documentId: input.documentId,
        documentVersionId: input.documentVersionId,
        publicationState: input.publicationState,
        retrievalGeneration: input.retrievalGeneration,
      })}::jsonb,
      'pending', 0, clock_timestamp(), NULL, 0,
      clock_timestamp(), clock_timestamp()
    )
  `);
}

async function withdrawMemoryProjection(
  tx: DbTransaction,
  input: {
    readonly sandboxId: string;
    readonly entryId: string;
    readonly correlationId: string;
  },
): Promise<void> {
  const rows = asRows<{
    id: string;
    version_no: number;
  }>(
    await tx.execute(sql`
      UPDATE nexus.knowledge_versions
      SET state = 'withdrawn',
          withdrawn_at = clock_timestamp(),
          effective_until = LEAST(
            COALESCE(effective_until, clock_timestamp()),
            clock_timestamp()
          ),
          updated_at = clock_timestamp()
      WHERE sandbox_id = ${input.sandboxId}
        AND document_id = ${input.entryId}
        AND source_kind = 'memory_revision'
        AND state = 'published'
      RETURNING id, version_no
    `),
  );
  if (rows.length === 0) {
    return;
  }
  const generation = await bumpRetrievalGeneration(tx, input.sandboxId);
  for (const row of rows) {
    await insertKnowledgeChangedEvent(tx, {
      sandboxId: input.sandboxId,
      documentId: input.entryId,
      documentVersionId: row.id,
      versionNo: row.version_no,
      publicationState: 'withdrawn',
      retrievalGeneration: generation,
      correlationId: input.correlationId,
    });
  }
}

async function publishMemoryProjection(
  tx: DbTransaction,
  input: {
    readonly sandboxId: string;
    readonly entryId: string;
    readonly revisionId: string;
    readonly revisionNumber: number;
    readonly summary: string;
    readonly applicability: MemoryApplicability;
    readonly outcome: MemoryOutcome;
    readonly caseId: string;
    readonly caseVersion: number;
    readonly evidenceIds: readonly string[];
    readonly approvedAt: string;
    readonly reviewDueAt: string;
    readonly chunks: readonly {
      readonly index: number;
      readonly headingPath: readonly string[];
      readonly text: string;
      readonly charCount: number;
      readonly tokenCount: number;
      readonly contentSha256: string;
      readonly locator: {
        readonly sourcePath: string;
        readonly headingPath: readonly string[];
        readonly startOffset: number;
        readonly endOffset: number;
      };
    }[];
    readonly correlationId: string;
  },
): Promise<void> {
  const sourcePath = `memory/${input.entryId}`;
  await tx.execute(sql`
    INSERT INTO nexus.knowledge_documents (
      id, sandbox_id, kind, policy_id, source_path, created_at
    ) VALUES (
      ${input.entryId}, ${input.sandboxId}, 'memory', NULL, ${sourcePath},
      clock_timestamp()
    )
    ON CONFLICT (sandbox_id, id) DO NOTHING
  `);
  const documentRows = asRows<{ id: string }>(
    await tx.execute(sql`
      SELECT id
      FROM nexus.knowledge_documents
      WHERE sandbox_id = ${input.sandboxId} AND id = ${input.entryId}
      FOR UPDATE
    `),
  );
  if (!documentRows[0]) {
    throw new Error('Memory knowledge document is unavailable');
  }
  await tx.execute(sql`
    UPDATE nexus.knowledge_versions
    SET state = 'superseded',
        effective_until = LEAST(
          COALESCE(effective_until, clock_timestamp()),
          clock_timestamp()
        ),
        updated_at = clock_timestamp()
    WHERE sandbox_id = ${input.sandboxId}
      AND document_id = ${input.entryId}
      AND state = 'published'
  `);
  const versionRows = asRows<{ next_version: number }>(
    await tx.execute(sql`
      SELECT COALESCE(MAX(version_no), 0) + 1 AS next_version
      FROM nexus.knowledge_versions
      WHERE sandbox_id = ${input.sandboxId}
        AND document_id = ${input.entryId}
    `),
  );
  const versionNo = Number(versionRows[0]?.next_version ?? 1);
  const versionId = randomUUID();
  const contentSha256 = sha256(input.summary);
  await tx.execute(sql`
    INSERT INTO nexus.knowledge_versions (
      id, sandbox_id, document_id, version_no, state, content_sha256,
      policy_bundle_version, policy_content_hash, effective_from,
      effective_until, published_at, withdrawn_at, source_path, char_count,
      chunk_count, created_at, updated_at, source_kind, memory_revision_id
    ) VALUES (
      ${versionId}, ${input.sandboxId}, ${input.entryId}, ${versionNo},
      'published', ${contentSha256}, NULL, NULL, clock_timestamp(),
      NULL, clock_timestamp(), NULL, ${sourcePath},
      ${[...input.summary].length}, ${input.chunks.length},
      clock_timestamp(), clock_timestamp(), 'memory_revision',
      ${input.revisionId}
    )
  `);
  for (const chunk of input.chunks) {
    const evidenceId = randomUUID();
    await tx.execute(sql`
      INSERT INTO nexus.evidence (
        id, sandbox_id, case_id, kind, source_status, source_system,
        source_type, source_id, source_version, source_sandbox_id,
        content_hash, locator, captured_facts, missing_reason, captured_at
      ) VALUES (
        ${evidenceId}, ${input.sandboxId}, NULL, 'historical_memory',
        'available', 'nexus', 'memory_revision', ${input.revisionId},
        ${input.revisionNumber}, ${input.sandboxId}, ${chunk.contentSha256},
        ${JSON.stringify({
          documentVersionId: versionId,
          page: null,
          startOffset: chunk.locator.startOffset,
          endOffset: chunk.locator.endOffset,
        })}::jsonb,
        ${JSON.stringify({
          text: chunk.text,
          headingPath: chunk.headingPath,
          entryId: input.entryId,
          revisionId: input.revisionId,
          caseId: input.caseId,
          caseVersion: input.caseVersion,
          applicability: input.applicability,
          outcome: input.outcome,
          evidenceIds: input.evidenceIds,
          approvedAt: input.approvedAt,
          reviewDueAt: input.reviewDueAt,
          authority: 'historical_experience',
          sourcePath,
        })}::jsonb,
        NULL, clock_timestamp()
      )
    `);
    await tx.execute(sql`
      INSERT INTO nexus.knowledge_chunks (
        id, sandbox_id, document_version_id, chunk_index, heading_path,
        text, char_count, token_count, locator, content_sha256, evidence_id,
        created_at
      ) VALUES (
        ${randomUUID()}, ${input.sandboxId}, ${versionId}, ${chunk.index},
        ${JSON.stringify(chunk.headingPath)}::jsonb, ${chunk.text},
        ${chunk.charCount}, ${chunk.tokenCount},
        ${JSON.stringify(chunk.locator)}::jsonb, ${chunk.contentSha256},
        ${evidenceId}, clock_timestamp()
      )
    `);
    await tx.execute(sql`
      INSERT INTO nexus.memory_evidence (
        id, sandbox_id, entry_id, revision_id, evidence_id, relation,
        created_at
      ) VALUES (
        ${randomUUID()}, ${input.sandboxId}, ${input.entryId},
        ${input.revisionId}, ${evidenceId}, 'projection', clock_timestamp()
      )
      ON CONFLICT (sandbox_id, revision_id, evidence_id) DO NOTHING
    `);
  }
  const generation = await bumpRetrievalGeneration(tx, input.sandboxId);
  await insertKnowledgeChangedEvent(tx, {
    sandboxId: input.sandboxId,
    documentId: input.entryId,
    documentVersionId: versionId,
    versionNo,
    publicationState: 'published',
    retrievalGeneration: generation,
    correlationId: input.correlationId,
  });
}

async function auditMemory(
  tx: DbTransaction,
  input: {
    readonly write: MemoryWriteContext;
    readonly sandboxId: string;
    readonly entryId: string;
    readonly caseId: string;
    readonly action: string;
    readonly targetVersion: number;
    readonly beforeHash: string | null;
    readonly afterHash: string | null;
    readonly details: AuditDetails;
  },
): Promise<void> {
  await appendAuditInTransaction(tx, {
    sandboxId: input.sandboxId,
    requestId: input.write.requestId,
    correlationId: input.write.correlationId,
    actor: actorRecord(input.write),
    runId: null,
    action: input.action,
    targetType: 'memory_entry',
    targetId: input.entryId,
    targetVersion: String(input.targetVersion),
    beforeHash: input.beforeHash,
    afterHash: input.afterHash,
    outcome: 'succeeded',
    details: input.details,
  });
}

export interface MemoryStoreBundle
  extends MemoryCandidateStore,
    MemoryReviewStore,
    MemoryLifecycleStore,
    MemoryRetrievalStore,
    HistoricalCaseImportStore {}

export function createMemoryStore(db: NexusDb): MemoryStoreBundle {
  return {
    async getActiveSandbox(): Promise<string | null> {
      const rows = asRows<{ sandbox_id: string }>(
        await db.execute(sql`
          SELECT sandbox_id FROM nexus.active_sandbox LIMIT 1
        `),
      );
      return rows[0]?.sandbox_id ?? null;
    },

    async getCase(
      sandboxId: string,
      caseId: string,
    ): Promise<MemoryCaseSnapshot | null> {
      const rows = asRows<CaseRow>(
        await db.execute(sql`
          SELECT id, sandbox_id, title, summary, status, version,
                 terminal_reason, updated_at
          FROM nexus.cases
          WHERE sandbox_id = ${sandboxId} AND id = ${caseId}
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      return {
        id: row.id,
        sandboxId: row.sandbox_id,
        status: row.status as CaseStatus,
        version: row.version,
        title: row.title,
        summary: row.summary,
        terminalReason: row.terminal_reason,
        updatedAt: iso(row.updated_at),
      };
    },

    async listCaseEvidence(
      sandboxId: string,
      caseId: string,
      limit: number,
    ): Promise<Evidence[]> {
      return listEvidenceRows(db, sandboxId, caseId, limit);
    },

    async caseExists(sandboxId: string, caseId: string): Promise<boolean> {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          SELECT id FROM nexus.cases
          WHERE sandbox_id = ${sandboxId} AND id = ${caseId}
          LIMIT 1
        `),
      );
      return rows[0] !== undefined;
    },

    async listCaseEntityRefs(
      sandboxId: string,
      caseId: string,
    ): Promise<EntityRef[]> {
      const rows = asRows<LinkRow>(
        await db.execute(sql`
          SELECT system, entity_type, entity_id, entity_version
          FROM nexus.case_entity_links
          WHERE sandbox_id = ${sandboxId} AND case_id = ${caseId}
          ORDER BY entity_type ASC, entity_id ASC, entity_version ASC
          LIMIT 50
        `),
      );
      return rows.map((row) => ({
        system: row.system as 'nexus' | 'enterprise',
        type: row.entity_type,
        id: row.entity_id,
        version: row.entity_version,
      }));
    },

    async findEntryByCase(
      sandboxId: string,
      caseId: string,
    ): Promise<MemoryEntry | null> {
      const rows = asRows<MemoryEntryRow>(
        await db.execute(sql`
          SELECT id, sandbox_id, case_id, state,
                 CASE
                   WHEN state = 'approved' AND review_due_at <= clock_timestamp()
                     THEN 'expired'
                   ELSE state
                 END AS effective_state,
                 current_revision_id, review_due_at, approved_at, approved_by_id,
                 requested_by_id, revoked_at, revoked_reason, version, created_at,
                 updated_at
          FROM nexus.memory_entries
          WHERE sandbox_id = ${sandboxId} AND case_id = ${caseId}
          LIMIT 1
        `),
      );
      const row = rows[0];
      return row ? await mapEntry(db, row) : null;
    },

    async findEntryByIdempotencyKey(
      sandboxId: string,
      idempotencyKey: string,
    ): Promise<MemoryEntry | null> {
      const rows = asRows<MemoryEntryRow>(
        await db.execute(sql`
          SELECT id, sandbox_id, case_id, state,
                 CASE
                   WHEN state = 'approved' AND review_due_at <= clock_timestamp()
                     THEN 'expired'
                   ELSE state
                 END AS effective_state,
                 current_revision_id, review_due_at, approved_at, approved_by_id,
                 requested_by_id, revoked_at, revoked_reason, version, created_at,
                 updated_at
          FROM nexus.memory_entries
          WHERE sandbox_id = ${sandboxId}
            AND idempotency_key = ${idempotencyKey}
          LIMIT 1
        `),
      );
      const row = rows[0];
      return row ? await mapEntry(db, row) : null;
    },

    async loadEntry(
      sandboxId: string,
      entryId: string,
    ): Promise<MemoryEntry | null> {
      const row = await loadEntryInTransaction(db, sandboxId, entryId);
      return row ? await mapEntry(db, row) : null;
    },

    async listCaseEntries(
      sandboxId: string,
      caseId: string,
    ): Promise<MemoryEntry[]> {
      const rows = asRows<MemoryEntryRow>(
        await db.execute(sql`
          SELECT id, sandbox_id, case_id, state,
                 CASE
                   WHEN state = 'approved' AND review_due_at <= clock_timestamp()
                     THEN 'expired'
                   ELSE state
                 END AS effective_state,
                 current_revision_id, review_due_at, approved_at, approved_by_id,
                 requested_by_id, revoked_at, revoked_reason, version, created_at,
                 updated_at
          FROM nexus.memory_entries
          WHERE sandbox_id = ${sandboxId} AND case_id = ${caseId}
          ORDER BY created_at ASC, id ASC
        `),
      );
      const entries: MemoryEntry[] = [];
      for (const row of rows) {
        const entry = await mapEntry(db, row);
        if (entry !== null) {
          entries.push(entry);
        }
      }
      return entries;
    },

    async insertCandidate(
      input: MemoryCandidateStoreInput,
    ): Promise<{ entry: MemoryEntry; created: boolean }> {
      return db.transaction(async (tx) => {
        const insertedRows = asRows<{ id: string }>(
          await tx.execute(sql`
            INSERT INTO nexus.memory_entries (
              id, sandbox_id, case_id, state, current_revision_id,
              review_due_at, approved_at, approved_by_id, requested_by_id,
              revoked_at, revoked_reason, version, idempotency_key,
              created_at, updated_at
            ) VALUES (
              ${input.entryId}, ${input.sandboxId}, ${input.caseId},
              'candidate', NULL, NULL, NULL, NULL,
              ${input.actor.id.slice(0, 128)}, NULL, NULL, 1,
              ${input.idempotencyKey}, clock_timestamp(), clock_timestamp()
            )
            ON CONFLICT (sandbox_id, case_id) DO NOTHING
            RETURNING id
          `),
        );
        const created = insertedRows[0] !== undefined;
        if (!created) {
          const existingRows = asRows<MemoryEntryRow>(
            await tx.execute(sql`
              SELECT id, sandbox_id, case_id, state,
                     CASE
                       WHEN state = 'approved' AND review_due_at <= clock_timestamp()
                         THEN 'expired'
                       ELSE state
                     END AS effective_state,
                     current_revision_id, review_due_at, approved_at,
                     approved_by_id, requested_by_id, revoked_at,
                     revoked_reason, version, created_at, updated_at
              FROM nexus.memory_entries
              WHERE sandbox_id = ${input.sandboxId}
                AND case_id = ${input.caseId}
              LIMIT 1
            `),
          );
          const existingRow = existingRows[0];
          const existing =
            existingRow === undefined
              ? null
              : await mapEntry(tx, existingRow);
          if (existing === null) {
            throw new Error('Conflicting memory candidate is unreadable');
          }
          return { entry: existing, created: false };
        }
        await tx.execute(sql`
          INSERT INTO nexus.memory_revisions (
            id, sandbox_id, entry_id, revision_number, summary, applicability,
            outcome, source_case_version, source_hash, authored_by_kind,
            authored_by_id, created_at
          ) VALUES (
            ${input.revisionId}, ${input.sandboxId}, ${input.entryId}, 1,
            ${input.summary}, ${JSON.stringify(input.applicability)}::jsonb,
            ${input.outcome}, ${input.sourceCaseVersion}, ${input.sourceHash},
            'system', 'memory-candidate', clock_timestamp()
          )
        `);
        for (const evidenceId of input.evidenceIds) {
          await tx.execute(sql`
            INSERT INTO nexus.memory_evidence (
              id, sandbox_id, entry_id, revision_id, evidence_id, relation,
              created_at
            ) VALUES (
              ${randomUUID()}, ${input.sandboxId}, ${input.entryId},
              ${input.revisionId}, ${evidenceId}, 'case_evidence',
              clock_timestamp()
            )
            ON CONFLICT (sandbox_id, revision_id, evidence_id) DO NOTHING
          `);
        }
        await tx.execute(sql`
          UPDATE nexus.memory_entries
          SET current_revision_id = ${input.revisionId},
              version = 2,
              updated_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId} AND id = ${input.entryId}
        `);
        await auditMemory(tx, {
          write: input,
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          caseId: input.caseId,
          action: 'memory.candidate_created',
          targetVersion: 2,
          beforeHash: null,
          afterHash: input.sourceHash,
          details: {
            status: 'candidate',
            evidenceId: input.evidenceIds[0] ?? null,
            action: 'memory.candidate_created',
            outcome: 'succeeded',
          },
        });
        return {
          entry: await entryAfterWrite(tx, input.sandboxId, input.entryId),
          created: true,
        };
      });
    },

    async reviseEntry(input): Promise<
      | { ok: true; entry: MemoryEntry }
      | { ok: false; conflict: 'STALE_VERSION' | 'NOT_REVIEWABLE' | 'NO_REVISION' }
    > {
      return db.transaction(async (tx) => {
        const row = await loadEntryInTransaction(
          tx,
          input.sandboxId,
          input.entryId,
          true,
        );
        if (!row || row.version !== input.expectedVersion) {
          return { ok: false as const, conflict: 'STALE_VERSION' as const };
        }
        if (row.state === 'revoked') {
          return { ok: false as const, conflict: 'NOT_REVIEWABLE' as const };
        }
        if (row.current_revision_id === null) {
          return { ok: false as const, conflict: 'NO_REVISION' as const };
        }
        const previous = await loadRevision(
          tx,
          input.sandboxId,
          row.current_revision_id,
        );
        if (previous === null) {
          return { ok: false as const, conflict: 'NO_REVISION' as const };
        }
        await tx.execute(sql`
          INSERT INTO nexus.memory_revisions (
            id, sandbox_id, entry_id, revision_number, summary, applicability,
            outcome, source_case_version, source_hash, authored_by_kind,
            authored_by_id, created_at
          ) VALUES (
            ${input.revisionId}, ${input.sandboxId}, ${input.entryId},
            ${input.revisionNumber}, ${input.summary},
            ${JSON.stringify(input.applicability)}::jsonb, ${input.outcome},
            ${input.sourceCaseVersion}, ${input.sourceHash}, 'human',
            ${input.actor.id.slice(0, 128)}, clock_timestamp()
          )
        `);
        await tx.execute(sql`
          INSERT INTO nexus.memory_evidence (
            id, sandbox_id, entry_id, revision_id, evidence_id, relation,
            created_at
          )
          SELECT gen_random_uuid(), sandbox_id, entry_id, ${input.revisionId},
                 evidence_id, 'case_evidence', clock_timestamp()
          FROM nexus.memory_evidence
          WHERE sandbox_id = ${input.sandboxId}
            AND revision_id = ${row.current_revision_id}
            AND relation = 'case_evidence'
        `);
        await tx.execute(sql`
          UPDATE nexus.memory_entries
          SET state = 'candidate',
              current_revision_id = ${input.revisionId},
              review_due_at = NULL,
              approved_at = NULL,
              approved_by_id = NULL,
              revoked_at = NULL,
              revoked_reason = NULL,
              version = version + 1,
              updated_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId} AND id = ${input.entryId}
        `);
        await withdrawMemoryProjection(tx, {
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          correlationId: input.correlationId,
        });
        await auditMemory(tx, {
          write: {
            actor: input.actor,
            requestId: input.requestId,
            correlationId: input.correlationId,
          },
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          caseId: row.case_id,
          action: 'memory.revised',
          targetVersion: input.expectedVersion + 1,
          beforeHash: previous.source_hash,
          afterHash: input.sourceHash,
          details: {
            status: 'candidate',
            reasonCode: 'revised',
            action: 'memory.revised',
            outcome: 'succeeded',
          },
        });
        return {
          ok: true as const,
          entry: await entryAfterWrite(tx, input.sandboxId, input.entryId),
        };
      });
    },

    async approveEntry(input): Promise<
      | { ok: true; entry: MemoryEntry }
      | { ok: false; conflict: 'STALE_VERSION' | 'NOT_REVIEWABLE' | 'NO_REVISION' }
    > {
      return db.transaction(async (tx) => {
        const row = await loadEntryInTransaction(
          tx,
          input.sandboxId,
          input.entryId,
          true,
        );
        if (!row || row.version !== input.expectedVersion) {
          return { ok: false as const, conflict: 'STALE_VERSION' as const };
        }
        if (row.state !== 'candidate' || row.current_revision_id === null) {
          return { ok: false as const, conflict: 'NOT_REVIEWABLE' as const };
        }
        const revision = await loadRevision(
          tx,
          input.sandboxId,
          row.current_revision_id,
        );
        if (revision === null) {
          return { ok: false as const, conflict: 'NO_REVISION' as const };
        }
        const evidenceIds = await loadEvidenceIds(
          tx,
          input.sandboxId,
          revision.id,
        );
        if (evidenceIds.length === 0) {
          return { ok: false as const, conflict: 'NOT_REVIEWABLE' as const };
        }
        await tx.execute(sql`
          UPDATE nexus.memory_entries
          SET state = 'approved',
              review_due_at = ${new Date(input.reviewDueAt)},
              approved_at = clock_timestamp(),
              approved_by_id = ${input.approvedById.slice(0, 128)},
              version = version + 1,
              updated_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId} AND id = ${input.entryId}
        `);
        await publishMemoryProjection(tx, {
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          revisionId: revision.id,
          revisionNumber: revision.revision_number,
          summary: revision.summary,
          applicability: revision.applicability,
          outcome: revision.outcome as MemoryOutcome,
          caseId: row.case_id,
          caseVersion: revision.source_case_version,
          evidenceIds,
          approvedAt: iso(new Date()),
          reviewDueAt: input.reviewDueAt,
          chunks: input.chunks,
          correlationId: input.correlationId,
        });
        await auditMemory(tx, {
          write: {
            actor: input.actor,
            requestId: input.requestId,
            correlationId: input.correlationId,
          },
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          caseId: row.case_id,
          action: 'memory.approved',
          targetVersion: input.expectedVersion + 1,
          beforeHash: revision.source_hash,
          afterHash: revision.source_hash,
          details: {
            status: 'approved',
            action: 'memory.approved',
            outcome: 'succeeded',
          },
        });
        return {
          ok: true as const,
          entry: await entryAfterWrite(tx, input.sandboxId, input.entryId),
        };
      });
    },

    async revokeEntry(input): Promise<
      | { ok: true; entry: MemoryEntry }
      | { ok: false; conflict: 'STALE_VERSION' | 'NOT_REVIEWABLE' }
    > {
      return db.transaction(async (tx) => {
        const row = await loadEntryInTransaction(
          tx,
          input.sandboxId,
          input.entryId,
          true,
        );
        if (!row || row.version !== input.expectedVersion) {
          return { ok: false as const, conflict: 'STALE_VERSION' as const };
        }
        if (row.state !== 'approved') {
          return { ok: false as const, conflict: 'NOT_REVIEWABLE' as const };
        }
        const revision =
          row.current_revision_id === null
            ? null
            : await loadRevision(tx, input.sandboxId, row.current_revision_id);
        await tx.execute(sql`
          UPDATE nexus.memory_entries
          SET state = 'revoked',
              revoked_at = clock_timestamp(),
              revoked_reason = ${input.reason.slice(0, 500)},
              version = version + 1,
              updated_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId} AND id = ${input.entryId}
        `);
        await withdrawMemoryProjection(tx, {
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          correlationId: input.correlationId,
        });
        await auditMemory(tx, {
          write: {
            actor: input.actor,
            requestId: input.requestId,
            correlationId: input.correlationId,
          },
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          caseId: row.case_id,
          action: 'memory.revoked',
          targetVersion: input.expectedVersion + 1,
          beforeHash: revision?.source_hash ?? null,
          afterHash: null,
          details: {
            status: 'revoked',
            reasonCode: 'revoked_by_reviewer',
            action: 'memory.revoked',
            outcome: 'succeeded',
          },
        });
        return {
          ok: true as const,
          entry: await entryAfterWrite(tx, input.sandboxId, input.entryId),
        };
      });
    },

    async reopenEntry(input): Promise<
      | { ok: true; entry: MemoryEntry }
      | { ok: false; conflict: 'STALE_VERSION' | 'NOT_REVIEWABLE' }
    > {
      return db.transaction(async (tx) => {
        const row = await loadEntryInTransaction(
          tx,
          input.sandboxId,
          input.entryId,
          true,
        );
        if (!row || row.version !== input.expectedVersion) {
          return { ok: false as const, conflict: 'STALE_VERSION' as const };
        }
        if (row.state !== 'approved') {
          return { ok: false as const, conflict: 'NOT_REVIEWABLE' as const };
        }
        const revision =
          row.current_revision_id === null
            ? null
            : await loadRevision(tx, input.sandboxId, row.current_revision_id);
        await tx.execute(sql`
          UPDATE nexus.memory_entries
          SET state = 'candidate',
              review_due_at = NULL,
              approved_at = NULL,
              approved_by_id = NULL,
              revoked_at = NULL,
              revoked_reason = NULL,
              version = version + 1,
              updated_at = clock_timestamp()
          WHERE sandbox_id = ${input.sandboxId} AND id = ${input.entryId}
        `);
        await withdrawMemoryProjection(tx, {
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          correlationId: input.correlationId,
        });
        await auditMemory(tx, {
          write: {
            actor: input.actor,
            requestId: input.requestId,
            correlationId: input.correlationId,
          },
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          caseId: row.case_id,
          action: 'memory.reopened',
          targetVersion: input.expectedVersion + 1,
          beforeHash: revision?.source_hash ?? null,
          afterHash: null,
          details: {
            status: 'candidate',
            reason: input.reason.slice(0, 100),
            action: 'memory.reopened',
            outcome: 'succeeded',
          },
        });
        return {
          ok: true as const,
          entry: await entryAfterWrite(tx, input.sandboxId, input.entryId),
        };
      });
    },

    async addFeedback(input): Promise<MemoryFeedbackResponse> {
      return db.transaction(async (tx) => {
        const row = await loadEntryInTransaction(
          tx,
          input.sandboxId,
          input.entryId,
        );
        if (!row) {
          throw new Error('Memory entry disappeared before feedback');
        }
        const feedbackId = randomUUID();
        const rows = asRows<FeedbackRow>(
          await tx.execute(sql`
            INSERT INTO nexus.memory_feedback (
              id, sandbox_id, entry_id, revision_id, actor_id, rating,
              comment, created_at
            ) VALUES (
              ${feedbackId}, ${input.sandboxId}, ${input.entryId},
              ${input.revisionId}, ${input.actorId.slice(0, 128)},
              ${input.rating}, ${input.comment},
              clock_timestamp()
            )
            ON CONFLICT (sandbox_id, revision_id, actor_id) DO UPDATE
              SET rating = EXCLUDED.rating,
                  comment = EXCLUDED.comment
            RETURNING id, entry_id, revision_id, actor_id, rating, comment,
                      created_at
          `),
        );
        const feedback = rows[0];
        if (!feedback) {
          throw new Error('Memory feedback write returned no row');
        }
        await auditMemory(tx, {
          write: {
            actor: input.actor,
            requestId: input.requestId,
            correlationId: input.correlationId,
          },
          sandboxId: input.sandboxId,
          entryId: input.entryId,
          caseId: row.case_id,
          action: 'memory.feedback_recorded',
          targetVersion: row.version,
          beforeHash: null,
          afterHash: null,
          details: {
            sourceKind: 'historical_memory',
            action: 'memory.feedback_recorded',
            outcome: 'succeeded',
          },
        });
        return MemoryFeedbackResponseSchema.parse({
          id: feedback.id,
          entryId: feedback.entry_id,
          revisionId: feedback.revision_id,
          rating: feedback.rating,
          createdAt: iso(feedback.created_at),
        });
      });
    },

    async listFeedback(sandboxId, entryId) {
      const rows = asRows<FeedbackRow>(
        await db.execute(sql`
          SELECT id, entry_id, revision_id, actor_id, rating, comment,
                 created_at
          FROM nexus.memory_feedback
          WHERE sandbox_id = ${sandboxId} AND entry_id = ${entryId}
          ORDER BY created_at DESC, id DESC
          LIMIT 50
        `),
      );
      return rows.map((row) => ({
        id: row.id,
        entryId: row.entry_id,
        revisionId: row.revision_id,
        actorId: row.actor_id,
        rating: row.rating as 'helpful' | 'not_helpful',
        comment: row.comment,
        createdAt: iso(row.created_at),
      }));
    },

    async searchApproved(input) {
      const rows = asRows<{
        entry_id: string;
        revision_id: string;
        summary: string;
        applicability: MemoryApplicability;
        outcome: string;
        approved_at: Date | string;
        review_due_at: Date | string;
        case_id: string;
        source_case_version: number;
        evidence_ids: string[];
      }>(
        await db.execute(sql`
          SELECT
            me.id AS entry_id,
            mr.id AS revision_id,
            mr.summary,
            mr.applicability,
            mr.outcome,
            me.approved_at,
            me.review_due_at,
            me.case_id,
            mr.source_case_version,
            ARRAY(
              SELECT mev.evidence_id
              FROM nexus.memory_evidence mev
              WHERE mev.sandbox_id = me.sandbox_id
                AND mev.revision_id = mr.id
                AND mev.relation = 'case_evidence'
              ORDER BY mev.evidence_id ASC
            ) AS evidence_ids,
            ts_rank_cd(
              to_tsvector('english', mr.summary),
              q.query
            )::float8 AS score
          FROM nexus.memory_entries me
          JOIN nexus.memory_revisions mr
            ON mr.sandbox_id = me.sandbox_id
           AND mr.id = me.current_revision_id
          CROSS JOIN LATERAL (
            SELECT websearch_to_tsquery('english', ${input.query}) AS query
          ) q
          WHERE me.sandbox_id = ${input.sandboxId}
            AND me.state = 'approved'
            AND me.review_due_at > clock_timestamp()
            AND me.approved_at IS NOT NULL
            AND to_tsvector('english', mr.summary) @@ q.query
          ORDER BY score DESC, mr.id ASC
          LIMIT ${input.limit}
        `),
      );
      return rows.map((row) => ({
        entryId: row.entry_id,
        revisionId: row.revision_id,
        summary: row.summary,
        applicability: row.applicability,
        outcome: row.outcome as 'resolved' | 'escalated' | 'cancelled',
        approvedAt: iso(row.approved_at),
        reviewDueAt: iso(row.review_due_at),
        sourceCaseId: row.case_id,
        sourceCaseVersion: row.source_case_version,
        evidenceIds: row.evidence_ids ?? [],
      }));
    },

    async importHistoricalCases(
      cases: readonly HistoricalCaseRecord[],
    ): Promise<{ inserted: number; existing: number }> {
      return db.transaction(async (tx) => {
        const sandboxRows = asRows<{ sandbox_id: string }>(
          await tx.execute(sql`
            SELECT sandbox_id FROM nexus.active_sandbox LIMIT 1
          `),
        );
        const sandboxId = sandboxRows[0]?.sandbox_id;
        if (!sandboxId) {
          throw new Error('No active sandbox exists for historical import');
        }
        let inserted = 0;
        let existing = 0;
        for (const item of cases) {
          const caseRows = asRows<{ id: string }>(
            await tx.execute(sql`
              INSERT INTO nexus.cases (
                id, sandbox_id, title, summary, status, version,
                terminal_reason, origin, created_at, updated_at
              ) VALUES (
                ${item.caseId}, ${sandboxId}, ${item.title}, ${item.summary},
                ${item.outcome}, 1, ${item.terminalReason}, 'historical_import',
                ${new Date(item.closedAt)}, ${new Date(item.closedAt)}
              )
              ON CONFLICT (id) DO NOTHING
              RETURNING id
            `),
          );
          if (!caseRows[0]) {
            existing += 1;
            continue;
          }
          inserted += 1;
          for (const ref of item.entityRefs) {
            await tx.execute(sql`
              INSERT INTO nexus.case_entity_links (
                id, sandbox_id, case_id, system, entity_type, entity_id,
                entity_version, created_at
              ) VALUES (
                ${randomUUID()}, ${sandboxId}, ${item.caseId}, ${ref.system},
                ${ref.type}, ${ref.id}, ${ref.version},
                ${new Date(item.closedAt)}
              )
              ON CONFLICT (
                sandbox_id, case_id, system, entity_type, entity_id,
                entity_version
              ) DO NOTHING
            `);
          }
          for (const snapshot of item.sourceSnapshots) {
            await tx.execute(sql`
              INSERT INTO nexus.evidence (
                id, sandbox_id, case_id, kind, source_status, source_system,
                source_type, source_id, source_version, source_sandbox_id,
                content_hash, locator, captured_facts, missing_reason,
                captured_at
              ) VALUES (
                ${randomUUID()}, ${sandboxId}, ${item.caseId},
                'enterprise_snapshot', 'available', 'enterprise',
                ${snapshot.sourceType}, ${snapshot.sourceId},
                ${snapshot.sourceVersion}, ${sandboxId},
                ${canonicalJsonSha256(snapshot.capturedFacts)}, NULL,
                ${JSON.stringify(snapshot.capturedFacts)}::jsonb, NULL,
                ${new Date(item.closedAt)}
              )
            `);
          }
        }
        return { inserted, existing };
      });
    },
  };
}
