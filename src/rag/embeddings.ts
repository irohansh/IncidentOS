import crypto from 'crypto';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';

/** Dimension of knowledge_chunks.embedding (migration 005). Changing it needs a migration. */
export const DB_EMBEDDING_DIMENSIONS = 1024;

export type EmbeddingKind = 'query' | 'document';

/**
 * Swappable embedding backend. Implementations must return one vector per input,
 * each of length `dimensions`, in input order.
 */
export interface EmbeddingProvider {
  /** Stable identifier stored alongside every vector (knowledge_chunks.embedding_model). */
  readonly id: string;
  readonly dimensions: number;
  embed(texts: string[], kind: EmbeddingKind): Promise<number[][]>;
}

/** Minimal surface of BedrockRuntimeClient we use — lets tests inject a fake. */
export interface BedrockLike {
  send(cmd: InvokeModelCommand): Promise<{ body?: Uint8Array }>;
}

const TITAN_MAX_INPUT_CHARS = 50_000; // Titan v2 accepts up to 8k tokens / 50k chars.

/**
 * Amazon Bedrock Titan Text Embeddings (v2). Titan embeds one text per request, so
 * calls run through a small concurrency pool. Credentials come from the AWS SDK default
 * chain (ECS task role in production) — no keys in code.
 */
export class BedrockTitanEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  private readonly client: BedrockLike;
  private readonly concurrency: number;

  constructor(opts: {
    modelId?: string;
    dimensions?: number;
    region?: string;
    concurrency?: number;
    client?: BedrockLike;
  } = {}) {
    this.id = opts.modelId ?? 'amazon.titan-embed-text-v2:0';
    this.dimensions = opts.dimensions ?? DB_EMBEDDING_DIMENSIONS;
    this.concurrency = Math.max(1, opts.concurrency ?? 4);
    this.client = opts.client ?? new BedrockRuntimeClient({ region: opts.region, maxAttempts: 4 });
  }

  async embed(texts: string[], _kind: EmbeddingKind = 'document'): Promise<number[][]> {
    const out: number[][] = new Array(texts.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < texts.length) {
        const i = next++;
        out[i] = await this.embedOne(texts[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, texts.length) }, worker));
    return out;
  }

  private async embedOne(text: string): Promise<number[]> {
    const input = text.slice(0, TITAN_MAX_INPUT_CHARS);
    if (input.trim().length === 0) throw new Error('Cannot embed empty text');
    const res = await this.client.send(
      new InvokeModelCommand({
        modelId: this.id,
        contentType: 'application/json',
        accept: 'application/json',
        body: JSON.stringify({ inputText: input, dimensions: this.dimensions, normalize: true }),
      })
    );
    if (!res.body) throw new Error('Bedrock returned an empty body');
    const parsed = JSON.parse(new TextDecoder().decode(res.body)) as { embedding?: unknown };
    const vec = parsed.embedding;
    if (!Array.isArray(vec) || !vec.every((v) => typeof v === 'number')) {
      throw new Error('Bedrock response has no numeric embedding');
    }
    assertDimensions(vec as number[], this.dimensions, this.id);
    return vec as number[];
  }
}

/**
 * Deterministic, offline embedding (feature hashing of word unigrams + bigrams, L2
 * normalised). Not semantically strong — used by unit tests and offline local dev only.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly id = 'fake-hash-v1';
  readonly dimensions: number;

  constructor(dimensions = DB_EMBEDDING_DIMENSIONS) {
    this.dimensions = dimensions;
  }

  async embed(texts: string[], _kind: EmbeddingKind = 'document'): Promise<number[][]> {
    return texts.map((t) => this.embedSync(t));
  }

  embedSync(text: string): number[] {
    const vec = new Array<number>(this.dimensions).fill(0);
    const words = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
    const features = [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
    for (const f of features) {
      const h = crypto.createHash('sha256').update(f).digest();
      const idx = h.readUInt32BE(0) % this.dimensions;
      vec[idx] += h[4] & 1 ? 1 : -1;
    }
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
    return vec.map((v) => v / norm);
  }
}

export function assertDimensions(vec: number[], expected: number, model: string): void {
  if (vec.length !== expected) {
    throw new Error(
      `Embedding model ${model} returned ${vec.length} dimensions, expected ${expected}. ` +
        'The knowledge_chunks.embedding column is fixed-width; switching models needs a migration.'
    );
  }
}

let _provider: EmbeddingProvider | null = null;

/** Provider selected by EMBEDDING_PROVIDER (bedrock | fake). Defaults to bedrock. */
export function getEmbeddingProvider(env: Record<string, string | undefined> = process.env): EmbeddingProvider {
  if (_provider) return _provider;
  const kind = (env.EMBEDDING_PROVIDER ?? 'bedrock').toLowerCase();
  let p: EmbeddingProvider;
  if (kind === 'fake') {
    p = new FakeEmbeddingProvider();
  } else if (kind === 'bedrock') {
    p = new BedrockTitanEmbeddingProvider({
      modelId: env.EMBEDDING_MODEL_ID,
      region: env.BEDROCK_REGION ?? env.AWS_REGION,
    });
  } else {
    throw new Error(`Unknown EMBEDDING_PROVIDER "${kind}" (expected bedrock | fake)`);
  }
  if (p.dimensions !== DB_EMBEDDING_DIMENSIONS) {
    throw new Error(`Embedding provider ${p.id} has ${p.dimensions} dims; DB column is ${DB_EMBEDDING_DIMENSIONS}`);
  }
  _provider = p;
  return p;
}

/** Test hook. */
export function setEmbeddingProvider(p: EmbeddingProvider | null): void {
  _provider = p;
}

/** pgvector text literal: '[0.1,0.2,...]'. */
export function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((v) => (Number.isFinite(v) ? v : 0)).join(',')}]`;
}
