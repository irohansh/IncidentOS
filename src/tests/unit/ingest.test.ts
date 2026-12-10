import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FakeEmbeddingProvider } from '../../rag/embeddings';
import { ingestKnowledgeBase, LocalKbReader, S3KbReader, sha256, type KbReader, type StoreDeps } from '../../rag/ingest';
import type { SourceState, UpsertSourceInput } from '../../rag/knowledgeStore';

function memStore(initial: Record<string, SourceState> = {}) {
  const states = new Map<string, SourceState>(Object.entries(initial));
  const upserts: UpsertSourceInput[] = [];
  const deleted: string[] = [];
  const store: StoreDeps = {
    async getSourceStates() { return new Map(states); },
    async upsertSourceChunks(i) {
      upserts.push(i);
      states.set(i.sourceId, { content_hash: i.contentHash, etag: i.etag ?? null, embedding_model: i.embeddingModel });
      return i.chunks.map((c) => `${i.sourceId}#${c.index}`);
    },
    async deleteSource(_ns, id) { deleted.push(id); states.delete(id); },
  };
  return { store, upserts, deleted, states };
}

function memReader(docs: Record<string, { text: string; etag?: string }>, uriPrefix = 's3://kb/') {
  const gets: string[] = [];
  const reader: KbReader = {
    uriPrefix,
    async list() { return Object.entries(docs).map(([key, d]) => ({ key, etag: d.etag })); },
    async get(key) { gets.push(key); return docs[key].text; },
  };
  return { reader, gets };
}

const RUNBOOK = fs.readFileSync(path.resolve(__dirname, '../../../runbooks/crashloop-oom.yaml'), 'utf8');
const PM = '# PM-7 orders-db outage\n\n## Root cause\n\nNightly batch exhausted the pool.\n';
const provider = new FakeEmbeddingProvider();

describe('ingestKnowledgeBase', () => {
  it('embeds new documents with metadata and source refs', async () => {
    const s = memStore();
    const r = memReader({ 'runbooks/crashloop-oom.yaml': { text: RUNBOOK, etag: 'e1' }, 'postmortems/pm-7.md': { text: PM, etag: 'e2' } });
    const sum = await ingestKnowledgeBase({ reader: r.reader, provider, namespace: 'default', store: s.store });
    expect(sum.updated).toEqual(['runbooks/crashloop-oom.yaml', 'postmortems/pm-7.md']);
    const pm = s.upserts.find((u) => u.sourceId === 'postmortems/pm-7.md')!;
    expect(pm.source).toBe('postmortem');
    expect(pm.contentHash).toBe(sha256(PM));
    expect(pm.chunks[0].metadata).toMatchObject({ title: 'PM-7 orders-db outage', ref: 'postmortems/pm-7.md', uri: 's3://kb/postmortems/pm-7.md' });
    expect(pm.embeddings).toHaveLength(pm.chunks.length);
    const rb = s.upserts.find((u) => u.source === 'runbook')!;
    expect(rb.chunks[0].content).toContain('CrashLoopBackOff');
  });

  it('skips unchanged documents by ETag without downloading', async () => {
    const s = memStore({ 'postmortems/pm-7.md': { content_hash: sha256(PM), etag: 'e2', embedding_model: provider.id } });
    const r = memReader({ 'postmortems/pm-7.md': { text: PM, etag: 'e2' } });
    const sum = await ingestKnowledgeBase({ reader: r.reader, provider, namespace: 'default', store: s.store });
    expect(sum).toMatchObject({ scanned: 1, skipped: 1, updated: [] });
    expect(r.gets).toEqual([]);
  });

  it('skips by content hash when the ETag changed but content did not', async () => {
    const s = memStore({ 'postmortems/pm-7.md': { content_hash: sha256(PM), etag: 'old', embedding_model: provider.id } });
    const r = memReader({ 'postmortems/pm-7.md': { text: PM, etag: 'new' } });
    const sum = await ingestKnowledgeBase({ reader: r.reader, provider, namespace: 'default', store: s.store });
    expect(sum.skipped).toBe(1);
    expect(s.upserts).toHaveLength(0);
  });

  it('re-embeds when content changed', async () => {
    const s = memStore({ 'postmortems/pm-7.md': { content_hash: sha256(PM), etag: 'e2', embedding_model: provider.id } });
    const r = memReader({ 'postmortems/pm-7.md': { text: PM + '\nMore.\n', etag: 'e3' } });
    const sum = await ingestKnowledgeBase({ reader: r.reader, provider, namespace: 'default', store: s.store });
    expect(sum.updated).toEqual(['postmortems/pm-7.md']);
  });

  it('re-embeds when the embedding model changed', async () => {
    const s = memStore({ 'postmortems/pm-7.md': { content_hash: sha256(PM), etag: 'e2', embedding_model: 'amazon.titan-embed-text-v2:0' } });
    const r = memReader({ 'postmortems/pm-7.md': { text: PM, etag: 'e2' } });
    const sum = await ingestKnowledgeBase({ reader: r.reader, provider, namespace: 'default', store: s.store });
    expect(sum.updated).toHaveLength(1);
  });

  it('prunes documents that disappeared from the source only with --prune', async () => {
    const init = { 'postmortems/gone.md': { content_hash: 'x', etag: null, embedding_model: provider.id } };
    const r = memReader({});
    const a = memStore(init);
    await ingestKnowledgeBase({ reader: r.reader, provider, namespace: 'default', store: a.store });
    expect(a.deleted).toEqual([]);
    const b = memStore(init);
    const sum = await ingestKnowledgeBase({ reader: r.reader, provider, namespace: 'default', store: b.store, prune: true });
    expect(sum.pruned).toEqual(['postmortems/gone.md']);
  });

  it('records per-document failures and continues', async () => {
    const s = memStore();
    const r = memReader({ 'runbooks/bad.yaml': { text: 'id: NOT VALID' }, 'postmortems/pm-7.md': { text: PM } });
    const sum = await ingestKnowledgeBase({ reader: r.reader, provider, namespace: 'default', store: s.store });
    expect(sum.failed.map((f) => f.key)).toEqual(['runbooks/bad.yaml']);
    expect(sum.updated).toEqual(['postmortems/pm-7.md']);
  });
});

describe('readers', () => {
  it('LocalKbReader lists only known prefixes and blocks path escape', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-'));
    fs.mkdirSync(path.join(dir, 'postmortems/2026'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'other'));
    fs.writeFileSync(path.join(dir, 'postmortems/2026/a.md'), '# A');
    fs.writeFileSync(path.join(dir, 'other/b.md'), '# B');
    const r = new LocalKbReader(dir);
    expect(await r.list()).toEqual([{ key: 'postmortems/2026/a.md' }]);
    await expect(r.get('../../etc/passwd')).rejects.toThrow(/escapes/);
  });

  it('S3KbReader paginates per prefix and strips quotes from ETags', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const client = {
      async send(cmd: { input: Record<string, unknown> }) {
        sent.push(cmd.input);
        if (cmd.input.Prefix === 'runbooks/' && !cmd.input.ContinuationToken) {
          return { Contents: [{ Key: 'runbooks/a.yaml', ETag: '"abc"', Size: 10 }], IsTruncated: true, NextContinuationToken: 't2' };
        }
        if (cmd.input.Prefix === 'runbooks/') return { Contents: [{ Key: 'runbooks/b.png', Size: 10 }], IsTruncated: false };
        return { Contents: [] };
      },
    };
    const r = new S3KbReader('kb', client as never);
    expect(await r.list()).toEqual([{ key: 'runbooks/a.yaml', etag: 'abc' }]);
    expect(sent.map((s) => s.Prefix)).toEqual(['runbooks/', 'runbooks/', 'postmortems/', 'past_incidents/']);
  });
});
