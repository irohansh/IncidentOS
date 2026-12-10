-- Migration 005: RAG knowledge base (pgvector), retrieval logs, log analysis, citations.
-- Idempotent: safe to re-run. Requires the `vector` extension (enabled in 001).
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per embedded chunk. id is human-readable and stable
-- (e.g. 'runbook:crashloop-oom#2') so agents can cite it verbatim and re-ingestion
-- upserts deterministically. Namespaces isolate e.g. the eval corpus from production. The vector dimension is tied to the embedding model
-- (Titan Text Embeddings v2 @ 1024); switching to a model with a different
-- dimension requires a new migration.
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id TEXT NOT NULL,
  namespace TEXT NOT NULL DEFAULT 'default',
  source TEXT NOT NULL CHECK (source IN ('runbook','postmortem','past_incident')),
  source_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  embedding_model TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (namespace, id),
  UNIQUE (namespace, source, source_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_embedding
  ON knowledge_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_ns_source
  ON knowledge_chunks (namespace, source);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_source_id
  ON knowledge_chunks (namespace, source_id);

-- One row per ingested document; content_hash drives "re-embed only on change".
CREATE TABLE IF NOT EXISTS knowledge_sources (
  namespace TEXT NOT NULL DEFAULT 'default',
  source_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('runbook','postmortem','past_incident')),
  content_hash TEXT NOT NULL,
  etag TEXT,
  chunk_count INTEGER NOT NULL,
  embedding_model TEXT NOT NULL,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (namespace, source_id)
);

-- Every retrieve_context call: query, chunk ids, scores, latency. Sits beside agent_logs.
CREATE TABLE IF NOT EXISTS retrieval_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id TEXT NOT NULL REFERENCES incidents(incident_id) ON DELETE CASCADE,
  agent_role TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('prefetch','tool')),
  query_text TEXT NOT NULL,
  namespace TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  chunk_ids TEXT[] NOT NULL,
  scores REAL[] NOT NULL,
  top_k INTEGER NOT NULL,
  embed_ms INTEGER NOT NULL,
  search_ms INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_retrieval_logs_incident ON retrieval_logs (incident_id, created_at);

-- Log Analyst agent output (CloudWatch Logs).
CREATE TABLE IF NOT EXISTS incident_log_analyses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id TEXT UNIQUE NOT NULL REFERENCES incidents(incident_id) ON DELETE CASCADE,
  log_health TEXT NOT NULL,
  summary TEXT NOT NULL,
  error_signatures JSONB NOT NULL,
  raw JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Citations on agent outputs.
ALTER TABLE incident_hypotheses ADD COLUMN IF NOT EXISTS citations TEXT[];
ALTER TABLE incident_hypotheses ADD COLUMN IF NOT EXISTS no_context_reason TEXT;
ALTER TABLE incident_runbook_steps ADD COLUMN IF NOT EXISTS citations TEXT[];
ALTER TABLE incident_runbook_steps ADD COLUMN IF NOT EXISTS no_context_reason TEXT;
