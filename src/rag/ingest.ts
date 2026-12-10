import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { logger } from '../lib/logger';
import { chunkDocument, markdownTitle, runbookYamlToMarkdown } from './chunker';
import type { EmbeddingProvider } from './embeddings';
import {
  deleteSource,
  getSourceStates,
  KNOWLEDGE_SOURCES,
  SOURCE_PREFIX,
  sourceForKey,
  upsertSourceChunks,
  type KnowledgeSource,
  type SourceState,
  type UpsertSourceInput,
} from './knowledgeStore';

export interface KbObject {
  key: string;
  etag?: string;
}

/** Where knowledge documents live. Keys use the S3 layout: runbooks/, postmortems/, past_incidents/. */
export interface KbReader {
  readonly uriPrefix: string;
  list(): Promise<KbObject[]>;
  get(key: string): Promise<string>;
}

const SUPPORTED_EXT = /\.(ya?ml|md|markdown|txt)$/i;
const MAX_DOC_BYTES = 2_000_000;

/** Minimal S3 client surface — injectable for tests. */
export interface S3Like {
  send(cmd: ListObjectsV2Command | GetObjectCommand): Promise<unknown>;
}

export class S3KbReader implements KbReader {
  readonly uriPrefix: string;
  constructor(
    private readonly bucket: string,
    private readonly client: S3Like = new S3Client({}),
    private readonly rootPrefix = ''
  ) {
    this.uriPrefix = `s3://${bucket}/${rootPrefix}`;
  }

  async list(): Promise<KbObject[]> {
    const out: KbObject[] = [];
    for (const s of KNOWLEDGE_SOURCES) {
      let token: string | undefined;
      do {
        const res = (await this.client.send(
          new ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.rootPrefix + SOURCE_PREFIX[s], ContinuationToken: token })
        )) as { Contents?: Array<{ Key?: string; ETag?: string; Size?: number }>; NextContinuationToken?: string; IsTruncated?: boolean };
        for (const o of res.Contents ?? []) {
          if (!o.Key || !SUPPORTED_EXT.test(o.Key) || (o.Size ?? 0) > MAX_DOC_BYTES) continue;
          out.push({ key: o.Key.slice(this.rootPrefix.length), etag: o.ETag?.replace(/"/g, '') });
        }
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (token);
    }
    return out;
  }

  async get(key: string): Promise<string> {
    const res = (await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.rootPrefix + key }))) as {
      Body?: { transformToString(): Promise<string> };
    };
    if (!res.Body) throw new Error(`Empty S3 object ${key}`);
    return res.Body.transformToString();
  }
}

/** Local directory with the same layout as the bucket (dev + eval). */
export class LocalKbReader implements KbReader {
  readonly uriPrefix: string;
  constructor(private readonly dir: string) {
    this.uriPrefix = `file://${path.resolve(dir)}/`;
  }

  async list(): Promise<KbObject[]> {
    const out: KbObject[] = [];
    for (const s of KNOWLEDGE_SOURCES) {
      const sub = path.join(this.dir, SOURCE_PREFIX[s]);
      if (!fs.existsSync(sub)) continue;
      const walk = (d: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) walk(full);
          else if (SUPPORTED_EXT.test(e.name)) out.push({ key: path.relative(this.dir, full).split(path.sep).join('/') });
        }
      };
      walk(sub);
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  async get(key: string): Promise<string> {
    const full = path.resolve(this.dir, key);
    if (!full.startsWith(path.resolve(this.dir) + path.sep)) throw new Error(`Path escapes KB dir: ${key}`);
    return fs.readFileSync(full, 'utf8');
  }
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Turn one document into chunk rows. Runbook YAML is validated and rendered to markdown. */
export function documentToChunks(
  key: string,
  source: KnowledgeSource,
  text: string,
  uri: string,
  contentHash: string
): UpsertSourceInput['chunks'] {
  let title: string | undefined;
  let markdown = text;
  if (source === 'runbook' && /\.ya?ml$/i.test(key)) {
    const r = runbookYamlToMarkdown(text);
    title = r.title;
    markdown = r.markdown;
  } else {
    title = markdownTitle(text) ?? path.basename(key).replace(SUPPORTED_EXT, '');
  }
  return chunkDocument(markdown, { title }).map((c) => ({
    index: c.index,
    content: c.content,
    metadata: {
      title,
      heading_path: c.headingPath,
      ref: key,
      uri,
      token_estimate: c.tokenEstimate,
      content_hash: contentHash,
    },
  }));
}

export interface StoreDeps {
  getSourceStates: (namespace: string) => Promise<Map<string, SourceState>>;
  upsertSourceChunks: (input: UpsertSourceInput) => Promise<string[]>;
  deleteSource: (namespace: string, sourceId: string) => Promise<void>;
}

export const pgStore: StoreDeps = {
  getSourceStates: (ns) => getSourceStates(ns),
  upsertSourceChunks: (i) => upsertSourceChunks(i),
  deleteSource: (ns, id) => deleteSource(ns, id),
};

/** Embed + store one document (shared by bulk ingestion and incident auto-ingest). */
export async function ingestDocument(
  args: { namespace: string; key: string; text: string; etag?: string; uri: string; contentHash?: string },
  provider: EmbeddingProvider,
  store: Pick<StoreDeps, 'upsertSourceChunks'> = pgStore
): Promise<string[]> {
  const source = sourceForKey(args.key);
  if (!source) throw new Error(`Key ${args.key} is not under a known prefix (${Object.values(SOURCE_PREFIX).join(', ')})`);
  const contentHash = args.contentHash ?? sha256(args.text);
  const chunks = documentToChunks(args.key, source, args.text, args.uri, contentHash);
  const embeddings = chunks.length ? await provider.embed(chunks.map((c) => c.content), 'document') : [];
  return store.upsertSourceChunks({
    namespace: args.namespace, source, sourceId: args.key, contentHash, etag: args.etag,
    embeddingModel: provider.id, chunks, embeddings,
  });
}

export interface IngestSummary {
  scanned: number;
  skipped: number;
  updated: string[];
  pruned: string[];
  failed: Array<{ key: string; error: string }>;
}

/**
 * Re-embed only documents whose content changed. ETag match is a fast path that avoids
 * the download; otherwise the body's sha256 is compared with the stored content_hash.
 * A change of embedding model forces re-embedding.
 */
export async function ingestKnowledgeBase(opts: {
  reader: KbReader;
  provider: EmbeddingProvider;
  namespace: string;
  prune?: boolean;
  force?: boolean;
  store?: StoreDeps;
}): Promise<IngestSummary> {
  const store = opts.store ?? pgStore;
  const summary: IngestSummary = { scanned: 0, skipped: 0, updated: [], pruned: [], failed: [] };
  const states = await store.getSourceStates(opts.namespace);
  const objects = await opts.reader.list();
  const seen = new Set<string>();

  for (const obj of objects) {
    summary.scanned++;
    seen.add(obj.key);
    const prev = states.get(obj.key);
    const sameModel = prev?.embedding_model === opts.provider.id;
    try {
      if (!opts.force && prev && sameModel && obj.etag && prev.etag === obj.etag) {
        summary.skipped++;
        continue;
      }
      const text = await opts.reader.get(obj.key);
      const hash = sha256(text);
      if (!opts.force && prev && sameModel && prev.content_hash === hash) {
        summary.skipped++;
        continue;
      }
      await ingestDocument(
        { namespace: opts.namespace, key: obj.key, text, etag: obj.etag, uri: opts.reader.uriPrefix + obj.key, contentHash: hash },
        opts.provider,
        store
      );
      summary.updated.push(obj.key);
    } catch (err) {
      summary.failed.push({ key: obj.key, error: (err as Error).message });
      logger.error('KB ingest failed for document', { key: obj.key, error: (err as Error).message });
    }
  }

  if (opts.prune) {
    for (const key of states.keys()) {
      // Never prune incident write-backs that only exist in the DB (no bucket configured).
      if (!seen.has(key) && !(key.startsWith(SOURCE_PREFIX.past_incident) && !opts.reader.uriPrefix.startsWith('s3://'))) {
        await store.deleteSource(opts.namespace, key);
        summary.pruned.push(key);
      }
    }
  }
  return summary;
}
