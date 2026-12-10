import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { getPool, query as defaultQuery } from '../lib/db';
import type { QueryFn } from '../lib/webhookEvents';
import { toVectorLiteral } from './embeddings';

export type KnowledgeSource = 'runbook' | 'postmortem' | 'past_incident';
export const KNOWLEDGE_SOURCES: readonly KnowledgeSource[] = ['runbook', 'postmortem', 'past_incident'];

/** S3 key prefix ↔ source type. */
export const SOURCE_PREFIX: Record<KnowledgeSource, string> = {
  runbook: 'runbooks/',
  postmortem: 'postmortems/',
  past_incident: 'past_incidents/',
};

export function sourceForKey(key: string): KnowledgeSource | null {
  for (const s of KNOWLEDGE_SOURCES) if (key.startsWith(SOURCE_PREFIX[s])) return s;
  return null;
}

/**
 * Stable, human-readable chunk id: `<source>:<key without prefix/extension>#<index>`,
 * e.g. `runbook:crashloop-oom#2`. Agents cite these verbatim.
 */
export function chunkId(source: KnowledgeSource, sourceId: string, index: number): string {
  const stem = sourceId
    .replace(SOURCE_PREFIX[source], '')
    .replace(/\.(ya?ml|md|markdown|txt)$/i, '')
    .replace(/[^A-Za-z0-9/_.-]/g, '-');
  return `${source}:${stem}#${index}`;
}

export interface ChunkRow {
  index: number;
  content: string;
  metadata: Record<string, unknown>;
}

export interface UpsertSourceInput {
  namespace: string;
  source: KnowledgeSource;
  sourceId: string;
  contentHash: string;
  etag?: string | null;
  embeddingModel: string;
  chunks: ChunkRow[];
  embeddings: number[][];
}

/** Runs fn inside BEGIN/COMMIT on one pooled connection. Injectable for tests. */
export type TxRunner = <T>(fn: (q: QueryFn) => Promise<T>) => Promise<T>;

export const pgTransaction: TxRunner = async <T>(fn: (q: QueryFn) => Promise<T>): Promise<T> => {
  const client: PoolClient = await getPool().connect();
  const q: QueryFn = <R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]) =>
    client.query<R>(text, params) as Promise<QueryResult<R>>;
  try {
    await client.query('BEGIN');
    const out = await fn(q);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

/** Atomically replace all chunks of one document and record its content hash. */
export async function upsertSourceChunks(input: UpsertSourceInput, tx: TxRunner = pgTransaction): Promise<string[]> {
  if (input.chunks.length !== input.embeddings.length) {
    throw new Error(`chunks (${input.chunks.length}) / embeddings (${input.embeddings.length}) length mismatch`);
  }
  const ids = input.chunks.map((c) => chunkId(input.source, input.sourceId, c.index));
  await tx(async (q) => {
    await q('DELETE FROM knowledge_chunks WHERE namespace = $1 AND source_id = $2', [input.namespace, input.sourceId]);
    for (let i = 0; i < input.chunks.length; i++) {
      const c = input.chunks[i];
      await q(
        `INSERT INTO knowledge_chunks
           (id, namespace, source, source_id, chunk_index, content, embedding, embedding_model, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8, $9)`,
        [
          ids[i], input.namespace, input.source, input.sourceId, c.index, c.content,
          toVectorLiteral(input.embeddings[i]), input.embeddingModel, JSON.stringify(c.metadata),
        ]
      );
    }
    await q(
      `INSERT INTO knowledge_sources
         (namespace, source_id, source, content_hash, etag, chunk_count, embedding_model, ingested_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (namespace, source_id) DO UPDATE SET
         source = EXCLUDED.source, content_hash = EXCLUDED.content_hash, etag = EXCLUDED.etag,
         chunk_count = EXCLUDED.chunk_count, embedding_model = EXCLUDED.embedding_model,
         ingested_at = NOW()`,
      [input.namespace, input.sourceId, input.source, input.contentHash, input.etag ?? null,
        input.chunks.length, input.embeddingModel]
    );
  });
  return ids;
}

export interface SourceState {
  content_hash: string;
  etag: string | null;
  embedding_model: string;
}

export async function getSourceStates(namespace: string, q: QueryFn = defaultQuery): Promise<Map<string, SourceState>> {
  const { rows } = await q<SourceState & { source_id: string }>(
    'SELECT source_id, content_hash, etag, embedding_model FROM knowledge_sources WHERE namespace = $1',
    [namespace]
  );
  return new Map(rows.map((r) => [r.source_id, { content_hash: r.content_hash, etag: r.etag, embedding_model: r.embedding_model }]));
}

export async function deleteSource(namespace: string, sourceId: string, tx: TxRunner = pgTransaction): Promise<void> {
  await tx(async (q) => {
    await q('DELETE FROM knowledge_chunks WHERE namespace = $1 AND source_id = $2', [namespace, sourceId]);
    await q('DELETE FROM knowledge_sources WHERE namespace = $1 AND source_id = $2', [namespace, sourceId]);
  });
}

export function kbNamespace(env: Record<string, string | undefined> = process.env): string {
  return env.KB_NAMESPACE || 'default';
}
