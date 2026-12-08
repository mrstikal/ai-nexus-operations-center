# Operational Memory

Operational memory is application data. It is not this repository's `agent-memory/`:
`agent-memory/` is the maintainer-facing knowledge map described in [AGENTS.md](../AGENTS.md),
while operational memory stores reviewed summaries of closed NEXUS cases for operators and the
assistant. The application never reads or writes `agent-memory/`, and maintaining `agent-memory/`
never changes operational memory.

## Lifecycle

1. **Candidate.** An operator requests a candidate for a closed case (resolved, escalated or
   cancelled). The backend deterministically restates persisted case facts and links every used
   `evidence` row; it performs no model call. A candidate is never retrieved as experience.
2. **Review and edit.** A human edits the summary and applicability. Each edit creates an immutable
   `memory_revisions` row; an edited entry returns to `candidate` state.
3. **Approve.** A distinct operator or admin approves the current revision. Approval records the
   approver, time, provenance and a 180-day hard review limit. The last human editor cannot approve
   the same revision.
4. **Retrieve.** Only approved, non-expired entries in the current sandbox are retrievable. Results
   carry `authority: historical_experience`, the source case/version, evidence IDs and review date.
5. **Revoke, reopen or expire.** Revocation and reopening withdraw the derived projection and keep
   revision history. A passed review date makes the entry ineligible through the retrieval SQL even
   before any asynchronous cleanup runs.

## Authority and projection

Canonical text lives only in `memory_revisions`. The entry in `knowledge_documents` /
`knowledge_versions` / `knowledge_chunks` is a read-only derived projection with
`source_kind = 'memory_revision'` and a source-revision foreign key. It exists for the knowledge
center to display and link back to the memory review; the knowledge publish/revoke API rejects that
kind, and the knowledge UI must not edit it. Approval and revocation bump the committed retrieval
generation, invalidating the hybrid retrieval cache. Knowledge SQL additionally rechecks the current
approved revision and review date, so a delayed projection withdrawal cannot expose revoked text.
Ordinary knowledge search excludes memory projections; only an explicitly scoped `kind: memory`
query or the labelled memory retrieval surface can return them.

Memory is explanation and prior experience only. It never supplies current stock, price,
permission, identity or policy. Current policies, exact enterprise reads and deterministic
calculations always win a conflict. Feedback is bounded operational data and never updates policy,
prompts, model routing or configuration. Candidate construction stays deterministic; an assistant
or other AI consumer that retrieves memory uses its own admitted operation for inference. Memory
cannot grant live consent, select a model, raise a budget or authorize a business write.

## HTTP surface

| Method and path | Role | Behavior |
|---|---|---|
| `GET /api/v1/cases/:caseId/memory` | viewer | Bounded memory entries for one case |
| `POST /api/v1/cases/:caseId/memory-candidate` | operator, admin | Build or return the deterministic candidate; UUID `Idempotency-Key` required |
| `PATCH /api/v1/memory/:entryId` | operator, admin | Edit summary/applicability; `If-Match` entry version; returns to candidate |
| `POST /api/v1/memory/:entryId/approve` | operator, admin, distinct from editor | Approve with a review interval of at most 180 days |
| `POST /api/v1/memory/:entryId/revoke` | operator, admin | Withdraw the projection and revoke the entry |
| `POST /api/v1/memory/:entryId/reopen` | operator, admin | Return an approved entry to candidate review |
| `POST /api/v1/memory/:entryId/feedback` | operator, admin | Bounded helpful/not-helpful feedback |
| `POST /api/v1/memory/search` | operator, admin | Bounded approved-memory FTS retrieval |

## Imported historical cases

`fixtures/company/historical-cases.json` contains twelve explicitly synthetic closed legacy cases.
They reference coherent enterprise source records and carry ordinary evidence snapshots; they never
fabricate a NEXUS workflow run, approval decision, model call, action receipt or execution. The seed
is idempotent and is run by `pnpm demo:init`; it is not an automatic learning loop.

## Storage and retention

The module is defined by migration `0021_memory.sql`: `memory_entries`, `memory_revisions`,
`memory_evidence`, `memory_feedback` and the knowledge projection columns. Reviewed memory is kept
for at least 180 days as configured by its review date; later retention work must not delete
approval, audit, receipt or spend history. See [DATA_MODEL.md](DATA_MODEL.md), [KNOWLEDGE.md](KNOWLEDGE.md)
and [SECURITY.md](SECURITY.md).
