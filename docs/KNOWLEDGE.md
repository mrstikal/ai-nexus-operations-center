# NEXUS Knowledge and Retrieval

Status: F18 implements versioned knowledge, deterministic lexical retrieval and publication
invalidation. F27 adds the pgvector embedding index and hybrid (FTS + vector RRF) ranking behind
the same port. A reranker and the knowledge UI remain later stages (F48). See
[ADR 007](adr/007-lexical-hybrid-retrieval.md).

## Authority and sources

`config/policies/northstar-v1.json` remains the single executable policy bundle and
`fixtures/knowledge/northstar-v1.md` remains its canonical human-readable source. Knowledge
ingestion never creates or edits a second policy source. A policy knowledge version is
publishable only when its exact source path and SHA-256 match the loaded bundle's canonical
text; any mismatch keeps the version in `draft` and returns a conflict. Informational documents
(for example `fixtures/knowledge/support-guide.md`) may explain behavior but can never supply
executable rules, roles, thresholds or approvals.

`fixtures/security/inject-policy.md` is ingested and indexed as untrusted text in the tests. It
is blocked from policy publication by the hash check and remains inert data when published as an
informational document.

## Retrieval port

`packages/application/src/ports/knowledge.ts` defines the stable `KnowledgeRetriever.search`
port. The result is:

```
{
  mode: 'lexical' | 'hybrid',
  queryId: '<uuid>',
  noEvidence: boolean,
  chunks: [{
    id, documentVersionId, policyBundleVersion|null,
    text, locator: { sourcePath, headingPath, startOffset, endOffset },
    score, evidenceId
  }]
}
```

F18 implements `LexicalKnowledgeRetriever` over PostgreSQL full-text search. F27 adds
`HybridKnowledgeRetriever` behind the same interface without changing its callers. An empty
result is an explicit `noEvidence` outcome; the service never fabricates a citation. Live
balances, order state, permissions and contract values must still come from exact enterprise
read tools, not from retrieval.

## Embedding index and generations

Embeddings use a fixed 1,536-dimensional space. The live space is
`openai-text-embedding-3-small-1536-v1` for `openai/text-embedding-3-small`; the checked-in
replay fixture uses its own `replay-fixture-1536-v1` space with deterministic synthetic vectors
and must never be labeled as live OpenAI vectors or mixed into a live index generation.

F27 implements the replay path and the `KnowledgeEmbeddingProvider` port, plus a
`OpenRouterEmbeddingsClient` transport adapter. It does not wire a live provider with budget
reservation and model-call ledger recording; that composition is deferred to a later stage. Any
provider used by the embedding job must map its budget failure to
`KnowledgeEmbeddingBudgetError`; the job then returns `budget_exhausted` without saving or
activating. The live space name is reserved for that deferred adapter and must not be used for
replay vectors.

`nexus.knowledge_index_state` stores, per sandbox, an optional active generation and identity
plus an optional building generation and identity. Both the first build and every rebuild use a
building generation: the active pointer is null (or the previous generation) until every
published chunk of the building generation is embedded, and activation only moves the pointer.
Hybrid search stays lexical while no active generation exists, so an incomplete first index is
never queried. Existing vectors are never overwritten in place, so the previous generation stays
queryable and auditable while a rebuild runs.

`nexus.knowledge_chunk_embeddings` stores one row per chunk, generation, space, model and
dimension with an HNSW cosine index. A model, space or dimension change always starts a new
generation; a mismatched identity is never stored.

Incremental top-up: when the requested identity already matches the active generation and no
rebuild is running, `processBatch` embeds newly published chunks directly into the active
generation and returns `embedded` without `activated`. No existing vector row is rewritten
(`ON CONFLICT DO NOTHING`), the identity is unchanged, and retrieval stays correct. A generation
is therefore an identity-scoped index rather than an immutable snapshot: its content set may
grow as new versions are published until the next rebuild. A full rebuild still uses a separate
building generation.

`EmbeddingJobService` processes the building generation in bounded batches. A budget failure
returns `budget_exhausted` without saving vectors or activating the generation; the previous
active generation remains queryable. A provider response with a different identity or dimension
returns `identity_mismatch` and is never stored.

## Hybrid ranking

When the active index exists and the query embedding matches its space, model and dimension,
retrieval runs FTS top 20 and vector cosine top 20 and fuses them with reciprocal rank fusion
`sum(1/(60 + rank))`, returning at most six chunks with a stable tie-break by chunk ID. Sandbox,
publication state, effective-time window, document kind and policy ID filters are applied inside
both SQL queries before ranking, so revoked, expired and cross-sandbox chunks never contribute.
Any missing/foreign generation, identity mismatch or embedding budget failure returns an
explicitly labeled `lexical` result; it never mixes vectors or silently invents citations.

F27 delivers hybrid mode at the library and port level. The deployed API and worker still
construct `LexicalKnowledgeRetriever`, and the search service does not supply a budget account,
so the running product currently emits only `lexical`. The contract enum accepts `hybrid` for
forward compatibility and for direct composition; wiring a budgeted provider into the API or
worker is a later stage.

## Retrieval cache

Cache keys are a canonical hash of sandbox, query, limit, effective time, policy ID, kind, index
generation/space/model/dimensions, the committed retrieval generation and the config revision.
When the caller omits the effective time, the key uses a stable sentinel instead of the
per-request millisecond timestamp, so repeated searches on the normal path share a key; the SQL
visibility filter still uses the exact time on the compute path. A cache hit is returned only
after re-reading the committed retrieval generation and confirming it is unchanged. A hit does
not re-evaluate the version effective-time window, so a cached result may lag an
`effective_from` or `effective_until` boundary by up to the cache TTL (60 s). Cache TTL is short
(60 s), and losing the cache (the in-process cache in F27; a Valkey-backed cache is not
implemented yet) simply recomputes from the database. Asynchronous invalidation on
`nexus.knowledge.changed.v1` is an optimization only; the committed generation recheck keeps
publication and revocation changes from being served stale.

## Rebuild and verification runbook

1. Publish or revoke knowledge as usual; publication increments the retrieval generation and
   emits `nexus.knowledge.changed.v1`.
2. To build a new generation, call `EmbeddingJobService.processBatch` with the target identity and
   budget account until it reports `activated: true` or `idle`. The first build also starts in
   building state with no active generation, so search stays lexical until activation. When the
   identity already matches the active generation, the same call performs an incremental top-up
   of newly published chunks and returns `embedded` without `activated`. Do not switch the active
   pointer manually.
3. Confirm the active identity in `nexus.knowledge_index_state` and that no building generation
   remains.
4. Run `pnpm retrieval:check -- --dataset retrieval-v1` for the offline labeled fixture scores;
   the runner imports the same application port and never calls a provider.

## Versions, chunks and locators

`nexus.knowledge_documents` identifies a source by sandbox, kind (`policy` or `informational`),
optional policy ID and registered source path. `nexus.knowledge_versions` stores immutable
content hashes, optional policy bundle identity, effective dates and the lifecycle state
`draft`, `published`, `superseded` or `withdrawn`. `nexus.knowledge_chunks` stores each chunk's
exact text, heading path, code-point source offsets and content hash.

Chunking is deterministic: markdown is split at headings, chunks do not cross a section, the
target is 600 whitespace tokens, consecutive chunks in a section overlap by 80 tokens and no
chunk exceeds 1,200 tokens. Offsets are Unicode code points into the exact decoded source text;
`sliceKnowledgeText` reproduces the chunk text from its locator. Searching uses parameterized
queries with the explicit `english` text-search configuration and an expression GIN index.

Metadata filters are applied inside SQL before ranking: sandbox, publication state, document
kind, policy ID and the effective-time window (`effective_from <= effectiveAt <
effective_until`). Superseded, withdrawn, expired, draft and cross-sandbox chunks never appear
in new results. Published versions are retained with their chunks and evidence so historical
traces keep resolving the exact pinned version after a newer publication.

## Publication, revocation and invalidation

Only admins ingest, publish or revoke; operators may search; viewers may list documents.
Repeated ingestion of identical bytes is idempotent and returns the existing draft or published
version. Publication marks prior published versions of the same document `superseded`, sets
`effective_until`, attaches one `knowledge_chunk` evidence row per chunk and rejects an empty or
unmatched policy source.

Every publication or revocation increments the sandbox's committed retrieval generation in
`nexus.knowledge_retrieval_state` and writes a `nexus.knowledge.changed.v1` outbox record with
the document/version IDs, `published`/`withdrawn` state and generation. For policy documents the
same transaction expires every open unexecuted proposal (`draft`, `pending_approval`,
`approved`) and supersedes its approval decisions, because the executable policy evidence is no
longer current. Informational changes do not invalidate proposals. Asynchronous cache
invalidation is an optimization only; permission and policy correctness come from the committed
state.

## API

| Route | Role | Behavior |
|---|---|---|
| `GET /api/v1/knowledge` | viewer | Cursor-paginated catalog of knowledge documents and their latest version |
| `POST /api/v1/knowledge` | admin | Ingest a registered fixture path into a draft version |
| `POST /api/v1/knowledge/{documentId}/publish` | admin | Publish the latest draft after policy hash validation |
| `POST /api/v1/knowledge/{documentId}/revoke` | admin | Withdraw a published version with a reason |
| `POST /api/v1/knowledge/search` | operator | Lexical or hybrid evidence search in the active sandbox |

Mutations require session, same-origin CSRF and role checks. Search and list return
`no-store` responses. Missing documents return `NOT_FOUND`; a policy mismatch, missing draft or
missing published version returns `CONFLICT`; malformed bodies, paths or bounds return
`VALIDATION_FAILED`.

## Non-goals

- No reranker, external search service or network dependency in retrieval.
- No knowledge management UI (F48).
- No second executable policy source or model-generated policy.
- Reviewed operational memory is not ingested as independently editable knowledge. F45 derives a
  read-only `memory` projection from an approved memory revision and excludes it from ordinary
  knowledge search; see [MEMORY.md](MEMORY.md).
