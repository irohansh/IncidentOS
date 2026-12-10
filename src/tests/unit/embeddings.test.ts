import { describe, it, expect } from 'vitest';
import type { InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import {
  BedrockTitanEmbeddingProvider,
  FakeEmbeddingProvider,
  getEmbeddingProvider,
  setEmbeddingProvider,
  toVectorLiteral,
} from '../../rag/embeddings';

function fakeBedrock(dims = 1024) {
  const calls: Array<{ modelId?: string; body: Record<string, unknown> }> = [];
  return {
    calls,
    client: {
      async send(cmd: InvokeModelCommand) {
        const body = JSON.parse(String(cmd.input.body)) as Record<string, unknown>;
        calls.push({ modelId: cmd.input.modelId, body });
        const embedding = Array.from({ length: dims }, (_, i) => (i === 0 ? String(body.inputText).length : 0));
        return { body: new TextEncoder().encode(JSON.stringify({ embedding })) };
      },
    },
  };
}

describe('BedrockTitanEmbeddingProvider', () => {
  it('sends a Titan v2 request per text, preserving order', async () => {
    const fb = fakeBedrock();
    const p = new BedrockTitanEmbeddingProvider({ client: fb.client, concurrency: 3 });
    const out = await p.embed(['a', 'bbb', 'cc', 'dddd'], 'document');
    expect(out.map((v) => v[0])).toEqual([1, 3, 2, 4]);
    expect(fb.calls).toHaveLength(4);
    expect(fb.calls[0].modelId).toBe('amazon.titan-embed-text-v2:0');
    expect(fb.calls[0].body).toEqual({ inputText: 'a', dimensions: 1024, normalize: true });
  });

  it('fails loudly on a dimension mismatch', async () => {
    const p = new BedrockTitanEmbeddingProvider({ client: fakeBedrock(512).client });
    await expect(p.embed(['x'], 'query')).rejects.toThrow(/512 dimensions, expected 1024/);
  });

  it('refuses empty text', async () => {
    const p = new BedrockTitanEmbeddingProvider({ client: fakeBedrock().client });
    await expect(p.embed(['   '], 'query')).rejects.toThrow(/empty/);
  });
});

describe('FakeEmbeddingProvider', () => {
  it('is deterministic, normalised, and similar texts score higher', async () => {
    const p = new FakeEmbeddingProvider();
    const [a, a2, b, c] = await p.embed(
      ['db connection pool exhausted', 'db connection pool exhausted', 'orders db connection pool exhausted at 02:00', 'tls certificate expired on cdn'],
      'document'
    );
    expect(a).toEqual(a2);
    const norm = Math.sqrt(a.reduce((s, v) => s + v * v, 0));
    expect(norm).toBeCloseTo(1, 6);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i], 0);
    expect(dot(a, b)).toBeGreaterThan(dot(a, c));
  });
});

describe('getEmbeddingProvider', () => {
  it('selects by EMBEDDING_PROVIDER and rejects unknown values', () => {
    setEmbeddingProvider(null);
    expect(getEmbeddingProvider({ EMBEDDING_PROVIDER: 'fake' }).id).toBe('fake-hash-v1');
    setEmbeddingProvider(null);
    expect(() => getEmbeddingProvider({ EMBEDDING_PROVIDER: 'openai' })).toThrow(/Unknown EMBEDDING_PROVIDER/);
    setEmbeddingProvider(null);
  });

  it('formats pgvector literals', () => {
    expect(toVectorLiteral([0.5, -1, NaN])).toBe('[0.5,-1,0]');
  });
});
