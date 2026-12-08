# NEXUS Knowledge and Retrieval

Status: F18 implements versioned knowledge, deterministic lexical retrieval and publication
invalidation. F27 adds the pgvector embedding index and hybrid (FTS + vector RRF) ranking behind
the same port. F48 adds the admin knowledge center and scoped search UI; the server routes and
publication services are the F18/F27 implementations, not browser logic. A reranker remains a
deferred option. See [ADR 007](adr/007-lexical-hybrid-retrieval.md).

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

The worker composes `LedgeredKnowledgeEmbedder`, which reserves each live embedding request
against the indexing budget account owned by the admitted batch or query job through the shared
model-call ledger and settles the provider-reported or estimated cost. `KnowledgeIndexingRuntime`
processes only durable `nexus.knowledge_index_batches` created from an explicit indexing admission;
publication, activation and feature-flag changes never create a batch and never spend inference
money. The embedder, index space and price are resolved from the batch's stored execution pin
(model, revision/hash, maximum, actor and expiry), so a configuration activated after worker
startup works without a restart and an older pin can never silently switch to the current revision.
Replay batches and replay queries use the deterministic `ReplayKnowledgeEmbedder` in the separate
replay space and make zero provider requests. The shipped `config/features.json` enables
`liveEmbeddings`; that flag only removes a readiness blocker from the indexing/hybrid-query
operation entries. The explicit admission and its bounded batch/query job remain the only spending
boundary. A full rebuild (`rebuild: true`) forces a fresh building generation even when the pinned
identity already matches the active one, while a top-up targets the active generation and embeds
only chunks that have no vector yet. A rebuild always covers every published source; a partial
`documentIds` selection is rejected for it.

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

The worker scenario runtime constructs `HybridKnowledgeRetriever` with a query embedder resolved
per call from the owning workflow run's persisted execution pin, so a run stays on its admitted
mode/model despite a later activation. Each scenario query consumes that run's budget account and
cannot bypass the admitted cap. The API constructs the same hybrid port but does not hold the
provider key or an inference client; its ordinary `/knowledge/search` therefore stays on the
explicitly labeled lexical fallback and never embeds. A paid hybrid query from the knowledge UI
is queued as a durable `nexus.knowledge_query_jobs` row created from an explicit indexing
admission; `KnowledgeQueryRuntime` resolves the embedder from that job's pin, spends from the
job's own bounded indexing account and stores the exact result with its real mode, citations and
any lexical fallback reason. The search mode is always the mode actually returned by the
retriever, never a label derived from the existence of an index alone.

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

## Knowledge center UI (F48)

`/knowledge` is a cursor-paginated catalog for viewers and the admin registration surface. The
registration form accepts only the reviewed `fixtures/knowledge/*.md` (or the untrusted
`fixtures/security/inject-policy.md` test fixture) paths offered by the page; the browser cannot
upload arbitrary bytes, and the server re-validates the registered-path pattern. Ingestion parses
deterministic heading chunks and creates an immutable draft version. The detail page
`/knowledge/:id` resolves the exact document through `GET /api/v1/knowledge/:documentId`, which
returns the document, the latest 200 versions and explicit `currentPublishedVersion` /
`currentDraftVersion` fields; the control selection therefore always matches the server's highest
published/draft version even when the bounded history window excludes it. The page shows the latest
version, state, effective window, published/withdrawn timestamps, content SHA-256, parsed
char/chunk counts, the policy-bundle binding and the version history. It then offers:

- **Publish** for an admin when a draft exists. A policy draft is accepted only when its source path,
  SHA-256, bundle revision and bundle content hash match the loaded canonical bundle. A mismatch is
  shown as a conflict and the version stays draft; the page never edits policy files.
- **Revoke** for an admin whenever any version is currently published, even if a newer draft sits
  above it. The server revokes the highest published version with a required reason; the pending
  draft is not published by that action. Historical versions stay auditable but are excluded from new
  retrieval results.
- **Scoped search** for operators: published chunks from the active sandbox with headings, exact
  source/offset locators, score and evidence ID. Draft, superseded, withdrawn, expired and
  cross-sandbox chunks are excluded by the server, never by hiding results in the browser.

`GET /api/v1/knowledge/index-status` exposes the real active/building embedding generations, their
identity, embedded/published chunk counts, the committed retrieval generation and the composed search
mode. The UI labels that status (`lexical`/`hybrid`) and the F27 fallback boundary: hybrid requires an
active matching generation; an incomplete, mismatched or failed building generation is reported as
not activated and search continues on the active/lexical index rather than mixing spaces. F86 adds
explicit indexing/rebuild control: an admin previews the pinned embedding identity, sources and
maximum, grants consent and queues a bounded `nexus.knowledge_index_batches` batch; the page polls
its real state and never starts, retries or activates embeddings by itself. A separate admitted
hybrid-query panel queues `nexus.knowledge_query_jobs`; the free lexical search above it never
spends. Publication/revocation results also show the committed retrieval generation.
A memory-kind document is a read-only F45 projection: the UI hides publish/revoke, states the
authority boundary and links to the source case's Memory review (`/cases`). Ordinary search excludes
memory unless the caller explicitly requests `kind: memory` (the F45 memory-search surface remains
authoritative for historical experience).

The API process may start from `apps/api`; knowledge source reads therefore resolve the repository
root by looking for `fixtures/knowledge` in the current directory or up to three ancestors.
`NEXUS_KNOWLEDGE_ROOT` can pin the root explicitly in a non-standard deployment.

## Rebuild and verification runbook

1. Publish or revoke knowledge as usual; publication increments the retrieval generation and
   emits `nexus.knowledge.changed.v1`. Neither creates an embedding batch or spends money.
2. From `/knowledge`, an admin selects Replay or Live in the indexing panel, lowers the maximum if
   desired and grants live consent. The server validates the indexing admission and queues a
   durable `nexus.knowledge_index_batches` row with the pinned identity; the worker drives the
   building generation in bounded batches and activates it only when every published chunk of the
   generation is embedded. The first build also starts in building state with no active generation,
   so search stays lexical until activation. When the identity already matches the active generation,
   the worker performs an incremental top-up of newly published chunks and finishes without
   activating. Do not switch the active pointer manually.
3. Confirm the active identity in `nexus.knowledge_index_state` and that no building generation
   remains. The indexing panel reports the batch state, progress, identity and any typed failure;
   a budget failure leaves the previous active generation queryable.
4. To run a paid hybrid query, use the admitted hybrid-query panel (Replay or Live with a lowered
   maximum and live consent); the worker embeds the query under the job's pinned model and account,
   and returns either a hybrid result or a lexical fallback with the real reason. Ordinary lexical
   search never embeds.
5. Run `pnpm retrieval:check -- --dataset retrieval-v1` for the offline labeled fixture scores;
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
| `GET /api/v1/knowledge/{documentId}` | viewer | One document and its immutable version history (latest 200) |
| `GET /api/v1/knowledge/index-status` | viewer | Retrieval generation, active/building embedding generations, embedded counts and composed search mode |
| `GET /api/v1/knowledge/index-batches/latest` | viewer | Latest admitted indexing/rebuild batch with pinned identity, maximum, progress and state |
| `POST /api/v1/knowledge/index-batches` | admin | Queue an explicit admitted indexing/rebuild batch (no provider I/O) |
| `POST /api/v1/knowledge/query-jobs` | operator | Queue an admitted worker-backed hybrid query embedding |
| `GET /api/v1/knowledge/query-jobs/{jobId}` | operator | Read that job's state and honest retrieval result/fallback reason |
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
- No arbitrary knowledge upload, policy editor, script or model-generated policy; the UI registers
  only reviewed fixture paths and the server publishes only the hash-matching canonical policy.
- No second executable policy source. Reviewed operational memory is not ingested as independently
  editable knowledge. F45 derives a read-only `memory` projection from an approved memory revision
  and excludes it from ordinary knowledge search; see [MEMORY.md](MEMORY.md).
