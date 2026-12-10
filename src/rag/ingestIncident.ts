import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { query as defaultQuery } from '../lib/db';
import { logger } from '../lib/logger';
import { redact } from '../lib/redact';
import type { QueryFn } from '../lib/webhookEvents';
import type { IncidentState } from '../types/incident';
import { getEmbeddingProvider, type EmbeddingProvider } from './embeddings';
import { ingestDocument, pgStore, sha256, type StoreDeps } from './ingest';
import { kbNamespace, SOURCE_PREFIX } from './knowledgeStore';

/**
 * Feed resolved, human-approved incidents back into the knowledge base.
 *
 * Gate (read-only — this never touches the approval gate itself):
 *  - outcome is 'resolved'
 *  - at least one executed step was approved by a human (not the test auto-approver /
 *    system), and that step actually ran in 'real' mode (simulated runs prove nothing;
 *    override for dev with KB_INGEST_ALLOW_SIMULATED=true)
 */

const NON_HUMAN_DECIDERS = new Set(['test-runner', 'system', '']);

export interface ApprovedStep {
  step_number: number;
  decided_by: string | null;
}

export async function loadApprovedSteps(incidentId: string, q: QueryFn = defaultQuery): Promise<ApprovedStep[]> {
  const { rows } = await q<ApprovedStep>(
    `SELECT s.step_number, a.decided_by
       FROM approval_requests a
       JOIN incident_runbook_steps s ON s.id = a.step_id
      WHERE a.incident_id = $1 AND a.decision = 'approved'`,
    [incidentId]
  );
  return rows;
}

export function incidentIngestGate(
  outcome: string,
  state: IncidentState,
  approved: ApprovedStep[],
  allowSimulated = process.env.KB_INGEST_ALLOW_SIMULATED === 'true'
): { ok: boolean; reason: string; steps: number[] } {
  if (outcome !== 'resolved') return { ok: false, reason: `outcome is ${outcome}`, steps: [] };
  const human = new Set(
    approved.filter((a) => !NON_HUMAN_DECIDERS.has((a.decided_by ?? '').trim())).map((a) => a.step_number)
  );
  if (human.size === 0) return { ok: false, reason: 'no step was approved by a human', steps: [] };
  const qualifying = state.executor_results
    .filter((e) => e.success && human.has(e.step_number))
    .filter((e) => e.execution_mode === 'real' || (allowSimulated && e.execution_mode === 'simulated'))
    .map((e) => e.step_number);
  if (qualifying.length === 0) {
    return { ok: false, reason: 'no human-approved step executed successfully in real mode', steps: [] };
  }
  return { ok: true, reason: 'resolved with human-approved execution', steps: qualifying };
}

/** Markdown summary of a resolved incident, secret-redacted. */
export function renderIncidentMarkdown(state: IncidentState, approvedSteps: number[]): string {
  const a = state.alert;
  const pm = state.postmortem;
  const top = state.root_cause?.top_hypothesis;
  const lines: string[] = [
    `# Past incident ${a.incident_id}: ${a.title}`,
    '',
    `Started: ${a.started_at}. Severity: ${state.triage?.severity ?? 'unknown'}. Outcome: resolved` +
      (pm ? ` after ${pm.duration_minutes} minutes` : '') + '.',
    `Services: ${(state.triage?.affected_services ?? a.affected_services ?? []).join(', ') || 'unknown'}.`,
    '',
    '## Symptoms',
    '',
    [
      a.metric_name ? `Alert metric ${a.metric_name}${a.metric_value !== undefined ? ` = ${a.metric_value}` : ''}${a.threshold !== undefined ? ` (threshold ${a.threshold})` : ''}.` : '',
      state.triage ? `Impact: ${state.triage.customer_impact}` : '',
      state.log_analysis?.log_health === 'ok' ? `Logs: ${state.log_analysis.summary}` : '',
      ...(state.log_analysis?.error_signatures ?? []).slice(0, 5).map((s) => `Error signature (${s.count}x): ${s.pattern}`),
    ].filter(Boolean).join('\n'),
    '',
    '## Root cause',
    '',
    pm?.root_cause ?? top?.hypothesis ?? 'Not determined.',
    top ? `Category: ${top.category}.` : '',
  ];
  if (pm?.contributing_factors?.length) {
    lines.push('', '## Contributing factors', '', ...pm.contributing_factors.map((f) => `- ${f}`));
  }
  const steps = (state.runbook?.steps ?? []).filter((s) => approvedSteps.includes(s.step_number));
  if (steps.length) {
    lines.push('', '## Remediation that resolved it (human-approved)', '');
    for (const s of steps) {
      const ex = state.executor_results.find((e) => e.step_number === s.step_number);
      lines.push(
        `### Step ${s.step_number}: ${s.title}`,
        [`Action: ${s.action}`, s.command ? `Command: \`${s.command}\`` : '', `Risk: ${s.risk_level}`,
          ex ? `Result: ${ex.success ? 'success' : 'failed'} (${ex.execution_mode})` : ''].filter(Boolean).join('\n'),
        ''
      );
    }
    const validated = state.validator_results.filter((v) => v.resolved);
    if (validated.length) lines.push(`Validated resolved after step(s) ${validated.map((v) => v.step_number).join(', ')}.`);
  }
  if (pm?.five_whys?.length) {
    lines.push('', '## Five whys', '', ...pm.five_whys.map((w, i) => `${i + 1}. ${JSON.stringify(w)}`));
  }
  if (pm?.action_items?.length) {
    lines.push('', '## Action items', '', ...pm.action_items.map((x) => `- ${JSON.stringify(x)}`));
  }
  return redact(lines.join('\n').replace(/\n{3,}/g, '\n\n')) + '\n';
}

export interface S3PutLike {
  send(cmd: PutObjectCommand): Promise<{ ETag?: string }>;
}

export async function ingestResolvedIncident(
  state: IncidentState,
  outcome: string,
  deps: {
    approved?: ApprovedStep[];
    s3?: S3PutLike;
    bucket?: string;
    provider?: EmbeddingProvider;
    store?: Pick<StoreDeps, 'upsertSourceChunks'>;
  } = {}
): Promise<{ ingested: boolean; reason: string; chunkIds?: string[] }> {
  const id = state.alert.incident_id;
  const approved = deps.approved ?? (await loadApprovedSteps(id));
  const gate = incidentIngestGate(outcome, state, approved);
  if (!gate.ok) {
    logger.info('Incident not added to knowledge base', { incident_id: id, reason: gate.reason });
    return { ingested: false, reason: gate.reason };
  }

  const key = `${SOURCE_PREFIX.past_incident}${id}.md`;
  const markdown = renderIncidentMarkdown(state, gate.steps);
  const bucket = deps.bucket ?? process.env.KB_BUCKET;
  let etag: string | undefined;
  let uri = `db://${key}`;
  if (bucket) {
    const s3 = deps.s3 ?? new S3Client({});
    const res = await s3.send(
      new PutObjectCommand({ Bucket: bucket, Key: (process.env.KB_PREFIX ?? '') + key, Body: markdown, ContentType: 'text/markdown; charset=utf-8' })
    );
    etag = res.ETag?.replace(/"/g, '');
    uri = `s3://${bucket}/${(process.env.KB_PREFIX ?? '')}${key}`;
  }
  const chunkIds = await ingestDocument(
    { namespace: kbNamespace(), key, text: markdown, etag, uri, contentHash: sha256(markdown) },
    deps.provider ?? getEmbeddingProvider(),
    deps.store ?? pgStore
  );
  logger.info('Resolved incident added to knowledge base', { incident_id: id, key, chunks: chunkIds.length });
  return { ingested: true, reason: gate.reason, chunkIds };
}
