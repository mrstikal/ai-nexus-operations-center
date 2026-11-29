-- F27 embedding index: a generation- and space-scoped vector table plus the
-- per-sandbox active/building index identity. Vectors are never overwritten in
-- place; a rebuild writes a new generation and the active pointer switches only
-- after the generation is complete.

ALTER TABLE nexus.knowledge_chunks
  ADD CONSTRAINT knowledge_chunks_sandbox_id_id_key UNIQUE (sandbox_id, id);

CREATE TABLE nexus.knowledge_index_state (
  sandbox_id uuid PRIMARY KEY REFERENCES nexus.sandboxes (id),
  active_generation integer,
  active_space text,
  active_model text,
  active_dimensions integer,
  building_generation integer,
  building_space text,
  building_model text,
  building_dimensions integer,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT knowledge_index_state_active_identity_check CHECK (
    (
      active_generation IS NULL
      AND active_space IS NULL
      AND active_model IS NULL
      AND active_dimensions IS NULL
    )
    OR (
      active_generation BETWEEN 1 AND 2147483647
      AND length(active_space) BETWEEN 1 AND 100
      AND length(active_model) BETWEEN 1 AND 200
      AND active_dimensions = 1536
    )
  ),
  CONSTRAINT knowledge_index_state_building_identity_check CHECK (
    (
      building_generation IS NULL
      AND building_space IS NULL
      AND building_model IS NULL
      AND building_dimensions IS NULL
    )
    OR (
      building_generation BETWEEN 1 AND 2147483647
      AND length(building_space) BETWEEN 1 AND 100
      AND length(building_model) BETWEEN 1 AND 200
      AND building_dimensions = 1536
    )
  ),
  CONSTRAINT knowledge_index_state_building_order_check CHECK (
    building_generation IS NULL
    OR active_generation IS NULL
    OR building_generation > active_generation
  ),
  CONSTRAINT knowledge_index_state_present_check CHECK (
    active_generation IS NOT NULL OR building_generation IS NOT NULL
  )
);

CREATE TABLE nexus.knowledge_chunk_embeddings (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL,
  chunk_id uuid NOT NULL,
  index_generation integer NOT NULL,
  space text NOT NULL,
  model text NOT NULL,
  dimensions integer NOT NULL,
  embedding vector(1536) NOT NULL,
  content_sha256 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT knowledge_chunk_embeddings_generation_check CHECK (
    index_generation BETWEEN 1 AND 2147483647
  ),
  CONSTRAINT knowledge_chunk_embeddings_identity_check CHECK (
    length(space) BETWEEN 1 AND 100
    AND length(model) BETWEEN 1 AND 200
    AND dimensions = 1536
  ),
  CONSTRAINT knowledge_chunk_embeddings_hash_check CHECK (
    content_sha256 ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT knowledge_chunk_embeddings_chunk_key UNIQUE (
    sandbox_id, chunk_id, index_generation
  ),
  CONSTRAINT knowledge_chunk_embeddings_chunk_fk FOREIGN KEY (sandbox_id, chunk_id)
    REFERENCES nexus.knowledge_chunks (sandbox_id, id)
);

CREATE INDEX knowledge_chunk_embeddings_hnsw_idx
  ON nexus.knowledge_chunk_embeddings USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX knowledge_chunk_embeddings_lookup_idx
  ON nexus.knowledge_chunk_embeddings (
    sandbox_id, index_generation, space, model, dimensions
  );

REVOKE ALL ON
  nexus.knowledge_index_state,
  nexus.knowledge_chunk_embeddings
FROM PUBLIC;

-- The API serves hybrid search; the worker builds embeddings and the index
-- generation. Neither role can overwrite an existing generation's vector rows.
GRANT SELECT ON nexus.knowledge_chunk_embeddings TO nexus_api;
GRANT SELECT, INSERT ON nexus.knowledge_chunk_embeddings TO nexus_worker;
GRANT SELECT ON nexus.knowledge_index_state TO nexus_api;
GRANT SELECT, INSERT, UPDATE ON nexus.knowledge_index_state TO nexus_worker;
