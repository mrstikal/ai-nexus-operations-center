# ADR 007: Lexical-first retrieval behind a stable port

Status: accepted (F18); hybrid extension implemented by F27.

## Context

The supply workflow needs real, citable policy evidence before the first end-to-end scenario.
Embeddings, a vector index and reciprocal rank fusion are specified for F27, but the workflow
and verification layers must not depend on a ranking implementation that does not exist yet. A
later embedding model change must not rewrite callers or invalidate stored policy evidence.

## Decision

1. Define a stable `KnowledgeRetriever.search` port in the application layer. Callers receive a
   mode, query ID, at most six chunks with exact source locators and evidence IDs, and an
   explicit no-evidence outcome.
2. Implement F18 with deterministic PostgreSQL full-text search using the explicit `english`
   configuration, metadata filters applied in SQL before ranking and a stable tie-break by chunk
   ID. There is no network or paid dependency.
3. Store immutable versions and chunks with code-point locators and attach one evidence row per
   published chunk. Publication and revocation bump a committed retrieval generation and emit
   `nexus.knowledge.changed.v1`; policy changes expire unexecuted proposals in the same
   transaction.
4. Keep embeddings, vector columns/indexes and reciprocal rank fusion out of F18. F27 adds them
   as a second implementation behind the same port, with an atomically switched generation when
   the embedding model or dimension changes.

## F27 implementation

F27 implements the hybrid extension without changing the port or its callers:

1. A fixed 1,536-dimensional vector space. F27 implements the replay space
   `replay-fixture-1536-v1` with deterministic synthetic vectors; it is never labeled as live
   OpenAI output and never mixed into a live generation. The reserved live space
   `openai-text-embedding-3-small-1536-v1` and its `openai/text-embedding-3-small` model have a
   transport adapter (`OpenRouterEmbeddingsClient`) but no provider composition with budget
   reservation and model-call ledger recording. That live wiring is deferred to a later stage;
   ADR text and the knowledge guide must not claim it is active. Any embedding provider must map
   its budget failure to `KnowledgeEmbeddingBudgetError`, which the job turns into an uncharged
   `budget_exhausted` outcome.
2. Per-sandbox `knowledge_index_state` tracks an optional active generation and identity plus an
   optional building generation and identity. The first build and every rebuild use a building
   generation; the active pointer is null (first build) or the previous generation (rebuild) until
   every published chunk of the building generation is embedded. Activation only moves the
   pointer, so active vectors are never overwritten in place and an incomplete first index is
   never queried (hybrid search stays lexical while no active generation exists). When the
   requested identity already matches the active generation and no rebuild is running,
   `processBatch` performs an incremental top-up: newly published chunks are embedded directly
   into the active generation, existing vector rows are left untouched (`ON CONFLICT DO NOTHING`)
   and the result is `embedded` without `activated`. A generation is therefore an
   identity-scoped index whose content set may grow as versions are published, not an immutable
   snapshot; a full rebuild still uses a separate building generation.
3. Hybrid retrieval fuses FTS top 20 and pgvector cosine top 20 with RRF `sum(1/(60 + rank))`,
   returns at most six chunks and breaks ties by chunk ID. Metadata filters run inside SQL before
   ranking. The vector query enables pgvector iterative scan (`hnsw.iterative_scan`) so a
   selective sandbox/generation filter cannot silently under-fill the candidate list.
4. A cache key covers sandbox, permission-relevant filters, query, source/bundle filters, index
   and config identity and the committed retrieval generation, and every hit rechecks that
   generation. A defaulted effective time is keyed by a stable sentinel, not the per-request
   millisecond timestamp, so the normal path can hit; the SQL filter still uses the exact time.
   A hit does not re-evaluate the effective-time window, so a cached result may lag an effective
   boundary by up to the 60-second cache TTL. Losing the cache recomputes from the database;
   asynchronous invalidation is only an optimization.
5. A missing identity, foreign generation, budget exhaustion or embedding failure returns an
   explicitly labeled lexical result.
6. F27 delivers hybrid mode at the library and port level. The deployed API and worker still
   construct `LexicalKnowledgeRetriever` and the search service supplies no budget account, so
   the running product emits only `lexical`; the contract enum accepts `hybrid` for forward
   compatibility and direct composition. Wiring a budgeted provider into the API or worker is a
   later stage and is recorded here rather than implied.

## Alternatives considered

- **Embeddings and hybrid search now:** rejected for F18 because it would make the first
  vertical depend on an unbuilt indexing pipeline and an external model, while adding no new
  citation guarantee. F27 owns it.
- **External search service:** rejected; it adds infrastructure and a network dependency without
  solving authorization, version pinning or deterministic tests.
- **Serving policy text from the config bundle directly:** rejected; the workflow needs locatable
  chunk evidence and a publication lifecycle, not just a file read.

## Consequences

- Retrieval quality is lexical until F27; the F27 port can serve hybrid when composed with a
  budgeted embedder and a matching active generation, while the deployed API and worker remain
  lexical until that composition is wired.
- Metadata filtering, version pinning, no-evidence behavior and invalidation semantics are fixed
  before hybrid ranking arrives.
- F27 keeps the port, excludes superseded/withdrawn/expired versions and preserves the generation
  switch; changing embedding dimensions requires a new generation rather than mixing vectors.
- Asynchronous cache invalidation may use the event and generation, but correctness must always
  recheck committed visibility.
- The checked-in replay fixture proves wiring, ranking stability and metrics plumbing, not live
  embedding quality: its synthetic vectors are not comparable to real `text-embedding-3-small`
  vectors, so replay scores must not be reported as production retrieval quality. Live quality
  requires a separate labeled evaluation with real vectors (later evaluation stages).
