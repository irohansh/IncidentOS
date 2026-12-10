import { query as defaultQuery } from '../lib/db';
import type { QueryFn } from '../lib/webhookEvents';
import { logger } from '../lib/logger';
import { redact } from '../lib/redact';
import { wrapRetrievedChunk } from '../lib/untrusted';
import { getEmbeddingProvider, toVectorLiteral, type EmbeddingProvider } from './embeddings';
import { kbNamespace, KNOWLEDGE_SOURCES, type KnowledgeSource } from './knowledgeStore';

export interface RetrievedChunk {
  id: string;
  source: KnowledgeSource;
  source_id: string;
  score: number;
  content: string;
  metadata: Record<string, unknown>;
}

export interface RetrieveParams {
  incidentId: string;
  agentRole: string;
  origin: 'prefetch' | 'tool';
  query: string;
  sources?: KnowledgeSource[];
  topK?: number;
  namespace?: string;
}

export interface RetrieveResult {
  chunks: RetrievedChunk[];
  embedMs: number;
  searchMs: number;
  latencyMs: number;
}

export interface RetrieveDeps {
  provider?: EmbeddingProvider;
  query?: QueryFn;
  minScore?: number;
  now?: () => number;
}

export const DEFAULT_TOP_K = 5;
const MAX_QUERY_CHARS = 4000;

export function minScore(env: Record<string, string | undefined> = process.env): number {
  const v = parseFloat(env.RAG_MIN_SCORE ?? '');
  return Number.isFinite(v) ? v : 0.25;
}

export function ragEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.RAG_ENABLED ?? 'true').toLowerCase() !== 'false';
}

/**
 * retrieve_context: embed the query, return the top-k chunks by cosine similarity
 * (score = 1 − cosine distance) above the minimum score, and log the retrieval.
 * Read-only — retrieval can never change anything.
 */
export async function retrieveContext(p: RetrieveParams, deps: RetrieveDeps = {}): Promise<RetrieveResult> {
  const q = deps.query ?? defaultQuery;
  const now = deps.now ?? Date.now;
  const provider = deps.provider ?? getEmbeddingProvider();
  const topK = Math.min(Math.max(1, p.topK ?? DEFAULT_TOP_K), 20);
  const namespace = p.namespace ?? kbNamespace();
  const threshold = deps.minScore ?? minScore();
  const sources = (p.sources ?? []).filter((s) => KNOWLEDGE_SOURCES.includes(s));
  const queryText = p.query.slice(0, MAX_QUERY_CHARS);

  const t0 = now();
  let embedMs = 0;
  let searchMs = 0;
  let chunks: RetrievedChunk[] = [];
  let error: string | undefined;

  try {
    const [vec] = await provider.embed([queryText], 'query');
    embedMs = now() - t0;
    const t1 = now();
    const params: unknown[] = [toVectorLiteral(vec), namespace, provider.id, topK];
    let sourceFilter = '';
    if (sources.length) {
      params.push(sources);
      sourceFilter = 'AND source = ANY($5::text[])';
    }
    const { rows } = await q<RetrievedChunk & { score: string | number }>(
      `SELECT id, source, source_id, content, metadata,
              1 - (embedding <=> $1::vector) AS score
         FROM knowledge_chunks
        WHERE namespace = $2 AND embedding_model = $3 ${sourceFilter}
        ORDER BY embedding <=> $1::vector
        LIMIT $4`,
      params
    );
    searchMs = now() - t1;
    chunks = rows
      .map((r) => ({ ...r, score: Number(r.score), metadata: r.metadata ?? {} }))
      .filter((r) => r.score >= threshold)
      .slice(0, topK);
  } catch (err) {
    error = (err as Error).message;
  }
  const latencyMs = now() - t0;

  try {
    await q(
      `INSERT INTO retrieval_logs
         (incident_id, agent_role, origin, query_text, namespace, embedding_model,
          chunk_ids, scores, top_k, embed_ms, search_ms, latency_ms, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        p.incidentId, p.agentRole, p.origin, redact(queryText).slice(0, 2000), namespace, provider.id,
        chunks.map((c) => c.id), chunks.map((c) => c.score), topK, embedMs, searchMs, latencyMs, error ?? null,
      ]
    );
  } catch (e) {
    logger.error('Failed to persist retrieval log', { incident_id: p.incidentId, error: (e as Error).message });
  }

  logger.info('retrieve_context', {
    incident_id: p.incidentId, role: p.agentRole, origin: p.origin,
    chunk_ids: chunks.map((c) => c.id), latency_ms: latencyMs, error,
  });

  if (error) throw new Error(`retrieve_context failed: ${error}`);
  return { chunks, embedMs, searchMs, latencyMs };
}

/** Render chunks for an agent prompt, each inside untrusted delimiters. */
export function formatRetrievedChunks(chunks: RetrievedChunk[]): string {
  if (chunks.length === 0) return 'NO_RELEVANT_CONTEXT: the knowledge base returned no chunks above the relevance threshold.';
  return chunks.map((c) => wrapRetrievedChunk(c)).join('\n\n');
}
