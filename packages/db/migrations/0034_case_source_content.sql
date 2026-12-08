-- F84 non-fixture intake: record the accessible source content for text and
-- email cases. Document sources keep their content in the private document
-- blob; an identity or message id alone is not a source.
ALTER TABLE nexus.cases
  ADD COLUMN source_content text;

ALTER TABLE nexus.cases
  ADD CONSTRAINT cases_source_content_check CHECK (
    source_content IS NULL OR length(source_content) BETWEEN 1 AND 5000
  );
