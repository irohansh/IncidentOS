/**
 * Knowledge-base ingestion.
 *   npm run kb:ingest                         # from s3://$KB_BUCKET (runbooks/, postmortems/, past_incidents/)
 *   npm run kb:ingest -- --local ./kb         # from a local dir with the same layout
 *   flags: --namespace <ns> --prune --force
 * Only changed documents (content hash) are re-embedded.
 */
import 'dotenv/config';
import { closePool } from '../lib/db';
import { getEmbeddingProvider } from './embeddings';
import { ingestKnowledgeBase, LocalKbReader, S3KbReader, type KbReader } from './ingest';
import { kbNamespace } from './knowledgeStore';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const local = arg('--local');
  let reader: KbReader;
  if (local) {
    reader = new LocalKbReader(local);
  } else {
    const bucket = process.env.KB_BUCKET;
    if (!bucket) {
      console.error('KB_BUCKET is not set (or pass --local <dir>)');
      return 2;
    }
    reader = new S3KbReader(bucket, undefined, process.env.KB_PREFIX ?? '');
  }
  const namespace = arg('--namespace') ?? kbNamespace();
  const provider = getEmbeddingProvider();
  const summary = await ingestKnowledgeBase({
    reader, provider, namespace,
    prune: process.argv.includes('--prune'),
    force: process.argv.includes('--force'),
  });
  console.log(
    `KB ingest [${namespace}] from ${reader.uriPrefix} with ${provider.id}: scanned=${summary.scanned} ` +
      `skipped=${summary.skipped} updated=${summary.updated.length} pruned=${summary.pruned.length} failed=${summary.failed.length}`
  );
  for (const k of summary.updated) console.log(`  updated ${k}`);
  for (const k of summary.pruned) console.log(`  pruned  ${k}`);
  for (const f of summary.failed) console.log(`  FAILED  ${f.key}: ${f.error}`);
  return summary.failed.length ? 1 : 0;
}

main()
  .then(async (code) => {
    await closePool();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(err);
    await closePool().catch(() => {});
    process.exit(1);
  });
