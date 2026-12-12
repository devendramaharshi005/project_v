-- Initial schema. Applied once, in a transaction, by src/database/migrate.ts.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_normalized CHECK (email = lower(btrim(email)))
);
CREATE UNIQUE INDEX users_email_key ON users (email);

CREATE TABLE sessions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

-- Logical document. Retrieval eligibility is defined ONLY by active_version_id
-- (set atomically when the intended version finishes processing) and status.
CREATE TABLE documents (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name                text NOT NULL,
  status              text NOT NULL CHECK (status IN ('UPLOADED', 'PROCESSING', 'READY', 'FAILED', 'DELETING')),
  active_version_id   uuid,
  intended_version_id uuid,
  deleted_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT documents_ready_has_active CHECK (status <> 'READY' OR active_version_id IS NOT NULL),
  CONSTRAINT documents_deleting_has_no_active CHECK (status <> 'DELETING' OR (active_version_id IS NULL AND deleted_at IS NOT NULL))
);
CREATE INDEX documents_user_id_idx ON documents (user_id, created_at DESC);

CREATE TABLE document_versions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id    uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  version_number integer NOT NULL CHECK (version_number > 0),
  storage_key    text NOT NULL UNIQUE,
  checksum       text NOT NULL,
  mime_type      text NOT NULL,
  file_size      bigint NOT NULL CHECK (file_size > 0),
  page_count     integer,
  status         text NOT NULL CHECK (status IN ('UPLOADED', 'PROCESSING', 'READY', 'FAILED', 'SUPERSEDED')),
  error          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT document_versions_number_key UNIQUE (document_id, version_number),
  CONSTRAINT document_versions_doc_id_key UNIQUE (document_id, id)
);
CREATE INDEX document_versions_checksum_idx ON document_versions (checksum);

-- Active and intended versions must belong to the same logical document.
ALTER TABLE documents
  ADD CONSTRAINT documents_active_version_fk FOREIGN KEY (id, active_version_id)
    REFERENCES document_versions (document_id, id) ON DELETE SET NULL (active_version_id),
  ADD CONSTRAINT documents_intended_version_fk FOREIGN KEY (id, intended_version_id)
    REFERENCES document_versions (document_id, id) ON DELETE SET NULL (intended_version_id);

CREATE TABLE chunks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id    uuid NOT NULL REFERENCES document_versions (id) ON DELETE CASCADE,
  chunk_index   integer NOT NULL,
  page_start    integer NOT NULL CHECK (page_start > 0),
  page_end      integer NOT NULL CHECK (page_end >= page_start),
  content       text NOT NULL,
  token_count   integer NOT NULL,
  embedding     vector(1536) NOT NULL,
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT chunks_version_index_key UNIQUE (version_id, chunk_index)
);
CREATE INDEX chunks_search_vector_idx ON chunks USING gin (search_vector);
-- No ANN index on purpose: retrieval is an exact scan over the caller's active
-- versions (see modules/rag/retrieval.ts). Add HNSW only when measured necessary.

CREATE TABLE ingestion_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id       uuid NOT NULL REFERENCES document_versions (id) ON DELETE CASCADE,
  state            text NOT NULL CHECK (state IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  attempts         integer NOT NULL DEFAULT 0,
  max_attempts     integer NOT NULL DEFAULT 3,
  lease_expires_at timestamptz,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ingestion_jobs_claim_idx ON ingestion_jobs (state, next_attempt_at);
CREATE INDEX ingestion_jobs_version_idx ON ingestion_jobs (version_id);
CREATE UNIQUE INDEX ingestion_jobs_one_open_per_version ON ingestion_jobs (version_id) WHERE state IN ('QUEUED', 'RUNNING');

-- Durable file removal. A row exists only while the file still needs deleting.
CREATE TABLE cleanup_jobs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  storage_key     text NOT NULL UNIQUE,
  document_id     uuid REFERENCES documents (id) ON DELETE SET NULL,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cleanup_jobs_next_idx ON cleanup_jobs (next_attempt_at);
CREATE INDEX cleanup_jobs_document_idx ON cleanup_jobs (document_id);

CREATE TABLE conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_idx ON conversations (user_id, updated_at DESC);

CREATE TABLE messages (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id       uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  role                  text NOT NULL CHECK (role IN ('user', 'assistant')),
  content               text,
  insufficient_evidence boolean NOT NULL DEFAULT false,
  source_status         text NOT NULL DEFAULT 'CURRENT' CHECK (source_status IN ('CURRENT', 'STALE', 'REMOVED')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT messages_removed_has_no_content CHECK (source_status <> 'REMOVED' OR content IS NULL)
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);

-- Provenance for an assistant answer. Excerpts are NOT copied here: they are
-- resolved from chunks at read time, so deleting chunks removes the text.
CREATE TABLE message_sources (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id  uuid NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  evidence_id text NOT NULL,
  document_id uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  version_id  uuid NOT NULL REFERENCES document_versions (id) ON DELETE CASCADE,
  chunk_id    uuid REFERENCES chunks (id) ON DELETE SET NULL,
  page_start  integer NOT NULL,
  page_end    integer NOT NULL,
  CONSTRAINT message_sources_evidence_key UNIQUE (message_id, evidence_id)
);
CREATE INDEX message_sources_document_idx ON message_sources (document_id);
CREATE INDEX message_sources_version_idx ON message_sources (version_id);
CREATE INDEX message_sources_chunk_idx ON message_sources (chunk_id);
