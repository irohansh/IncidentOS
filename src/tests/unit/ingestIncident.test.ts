import { describe, it, expect } from 'vitest';
import type { PutObjectCommand } from '@aws-sdk/client-s3';
import { incidentIngestGate, ingestResolvedIncident, renderIncidentMarkdown } from '../../rag/ingestIncident';
import { FakeEmbeddingProvider } from '../../rag/embeddings';
import type { UpsertSourceInput } from '../../rag/knowledgeStore';
import type { ExecutorOutput, IncidentState } from '../../types/incident';

const exec = (step: number, mode: ExecutorOutput['execution_mode'], success = true) =>
  ({ step_number: step, execution_mode: mode, success }) as ExecutorOutput;

const state = (results: ExecutorOutput[]): IncidentState =>
  ({
    alert: { incident_id: 'inc-42', title: 'orders-api 5xx', started_at: '2026-12-01T02:00:00Z', affected_services: ['orders-api'] },
    triage: { severity: 'P1', affected_services: ['orders-api'], customer_impact: 'checkout failing' },
    log_analysis: { log_health: 'ok', summary: 'TimeoutError acquiring connection', error_signatures: [{ pattern: 'TimeoutError', count: 310 }], suspected_components: [] },
    root_cause: { top_hypothesis: { hypothesis: 'batch job exhausts pool', category: 'database' } },
    runbook: { steps: [
      { step_number: 1, title: 'Inspect', action: 'look', risk_level: 'safe', command: 'kubectl get pods' },
      { step_number: 2, title: 'Pause batch job', action: 'suspend cronjob', risk_level: 'medium',
        command: 'kubectl patch cronjob nightly-export -p {"spec":{"suspend":true}} password=hunter2' },
    ] },
    postmortem: { root_cause: 'Nightly export job opened 80 connections', duration_minutes: 34, contributing_factors: ['no pool limit per job'], five_whys: [], action_items: [] },
    executor_results: results,
    validator_results: [{ step_number: 2, resolved: true }],
    timeline: [],
    started_at: '2026-12-01T02:00:00Z',
  }) as unknown as IncidentState;

describe('incidentIngestGate', () => {
  const human = [{ step_number: 2, decided_by: 'alice@example.com' }];

  it('admits a resolved incident with a human-approved, real, successful step', () => {
    expect(incidentIngestGate('resolved', state([exec(2, 'real')]), human, false)).toMatchObject({ ok: true, steps: [2] });
  });

  it.each([
    ['not resolved', 'unresolved', [exec(2, 'real')], human],
    ['approved only by the test auto-approver', 'resolved', [exec(2, 'real')], [{ step_number: 2, decided_by: 'test-runner' }]],
    ['no approvals at all', 'resolved', [exec(2, 'real')], []],
    ['simulated execution', 'resolved', [exec(2, 'simulated')], human],
    ['dry-run execution', 'resolved', [exec(2, 'dry_run')], human],
    ['failed execution', 'resolved', [exec(2, 'real', false)], human],
    ['approved step never executed', 'resolved', [exec(1, 'real')], human],
  ])('rejects: %s', (_name, outcome, results, approved) => {
    expect(incidentIngestGate(outcome as string, state(results as ExecutorOutput[]), approved, false).ok).toBe(false);
  });

  it('allows simulated execution only with the dev override', () => {
    expect(incidentIngestGate('resolved', state([exec(2, 'simulated')]), human, true).ok).toBe(true);
  });
});

describe('renderIncidentMarkdown', () => {
  it('includes symptoms, root cause, only approved steps, and redacts secrets', () => {
    const md = renderIncidentMarkdown(state([exec(2, 'real')]), [2]);
    expect(md).toMatch(/^# Past incident inc-42: orders-api 5xx/);
    expect(md).toContain('Nightly export job opened 80 connections');
    expect(md).toContain('Step 2: Pause batch job');
    expect(md).not.toContain('Step 1: Inspect');
    expect(md).not.toContain('hunter2');
  });
});

describe('ingestResolvedIncident', () => {
  it('writes past_incidents/<id>.md to S3 and upserts chunks with the S3 ETag', async () => {
    const puts: PutObjectCommand[] = [];
    const upserts: UpsertSourceInput[] = [];
    const res = await ingestResolvedIncident(state([exec(2, 'real')]), 'resolved', {
      approved: [{ step_number: 2, decided_by: 'alice' }],
      bucket: 'kb-bucket',
      s3: { async send(c) { puts.push(c); return { ETag: '"etag-1"' }; } },
      provider: new FakeEmbeddingProvider(),
      store: { async upsertSourceChunks(i) { upserts.push(i); return i.chunks.map((c) => String(c.index)); } },
    });
    expect(res.ingested).toBe(true);
    expect(puts[0].input).toMatchObject({ Bucket: 'kb-bucket', Key: 'past_incidents/inc-42.md' });
    expect(upserts[0]).toMatchObject({ source: 'past_incident', sourceId: 'past_incidents/inc-42.md', etag: 'etag-1' });
    expect(upserts[0].chunks[0].metadata).toMatchObject({ uri: 's3://kb-bucket/past_incidents/inc-42.md' });
  });

  it('does nothing when the gate rejects', async () => {
    const res = await ingestResolvedIncident(state([exec(2, 'simulated')]), 'resolved', {
      approved: [{ step_number: 2, decided_by: 'alice' }],
      store: { async upsertSourceChunks() { throw new Error('should not be called'); } },
    });
    expect(res).toEqual({ ingested: false, reason: expect.stringMatching(/real mode/) });
  });
});
