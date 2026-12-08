-- Preserve the crop page of a source-unverified vision alternative so a human
-- reviewer can locate the guess. This is provenance, not a text source span.
ALTER TABLE nexus.document_extraction_fields
  ADD COLUMN vision_page integer,
  ADD CONSTRAINT document_extraction_fields_vision_page_check
    CHECK (vision_page IS NULL OR vision_page BETWEEN 1 AND 1000);
