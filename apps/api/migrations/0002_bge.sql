-- Keep legacy embeddings and chunk IDs intact during local reindexing.
ALTER TABLE chunks
  ADD COLUMN bge_embedding vector(384),
  ALTER COLUMN embedding DROP NOT NULL,
  ADD CONSTRAINT chunks_have_vector CHECK (embedding IS NOT NULL OR bge_embedding IS NOT NULL);
