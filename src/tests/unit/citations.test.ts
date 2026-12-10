import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { QueryResult, QueryResultRow } from 'pg';

// Scripted Anthropic client: each messages.create pops the next response.
const { script, requests } = vi.hoisted(() => ({
  script: [] as Array<{ content: unknown[]; stop_reason: string }>,
  requests: [] as Array<Record<string, unknown>>,
}));
vi.mock('@anthropic-ai/sdk', () => {
  class Anthropic {
    messages = {
      create: async (params: Record<string, unknown>) => {
        requests.push(JSON.parse(JSON.stringify(params)));
        const r = script.shift();
        if (!r) throw new Error('script exhausted');
        return { ...r, usage: { input_tokens: 1, output_tokens: 1 } };
      },
    };
  }
  return { default: Anthropic };
});
vi.mock('../../lib/incidentStore', () => ({ saveAgentLog: async () => {} }));

import { checkCitations, NO_CONTEXT_CONFIDENCE_CAP } from '../../rag/citations';
import { RetrievalSession, buildRetrievalQuery } from '../../rag/agentContext';
import { FakeEmbeddingProvider } from '../../rag/embeddings';
import { runRootCause } from '../../agents/rootCause';
import { runRunbook } from '../../agents/runbook';
import type { QueryFn } from '../../lib/webhookEvents';
import type { Hypothesis, IncidentState } from '../../types/incident';

const ALLOWED = new Set(['postmortem:pm-7#0', 'runbook:db#1']);

describe('checkCitations', () => {
  it('rejects an item with no citation when chunks were retrieved', () => {
    expect(checkCitations([{ label: 'h1', item: { citations: [] } }], ALLOWED)[0]).toMatch(/h1: missing citations/);
    expect(checkCitations([{ label: 'h1', item: {} }], ALLOWED)).toHaveLength(1);
  });

  it('rejects ids that were not retrieved (hallucinated)', () => {
    const errs = checkCitations([{ label: 'h1', item: { citations: ['postmortem:pm-7#0', 'postmortem:made-up#3'] } }], ALLOWED);
    expect(errs).toEqual([expect.stringMatching(/not retrieved in this run: postmortem:made-up#3/)]);
  });

  it('accepts valid citations', () => {
    expect(checkCitations([{ label: 'h1', item: { citations: ['runbook:db#1'] } }], ALLOWED)).toEqual([]);
  });

  it('with an empty KB requires citations [] plus a no_context_reason', () => {
    expect(checkCitations([{ label: 's1', item: { citations: [], no_context_reason: 'KB empty' } }], new Set())).toEqual([]);
    expect(checkCitations([{ label: 's1', item: { citations: [] } }], new Set())[0]).toMatch(/no_context_reason/);
    expect(checkCitations([{ label: 's1', item: { citations: ['runbook:db#1'], no_context_reason: 'x' } }], new Set())[0]).toMatch(/must be \[\]/);
  });
});

// ── End-to-end through callAgent: validation → corrective retry → fail closed ──

type Row = { id: string; source: string; source_id: string; content: string; metadata: object; score: number };
function fakeDb(rows: Row[]): QueryFn {
  return (async <T extends QueryResultRow>(text: string) => {
    const out = /FROM knowledge_chunks/.test(text) ? rows : [];
    return { rows: out as unknown as T[], rowCount: out.length, command: '', oid: 0, fields: [] } as QueryResult<T>;
  }) as QueryFn;
}
const chunk = (id: string): Row => ({ id, source: 'postmortem', source_id: `postmortems/${id}.md`, content: `content of ${id}`, metadata: {}, score: 0.8 });

const state = {
  alert: { incident_id: 'inc-1', title: 'orders-api 5xx', affected_services: ['orders-api'], started_at: '2026-12-01T10:00:00Z' },
  triage: { severity: 'P1', affected_services: ['orders-api'], customer_impact: 'checkout failing' },
  log_analysis: { log_health: 'ok', summary: 'pool exhausted', error_signatures: [{ pattern: 'TimeoutError acquiring connection' }], suspected_components: ['orders-db'] },
  executor_results: [], validator_results: [], timeline: [], started_at: 'x',
} as unknown as IncidentState;

const hyp = (citations: string[], extra: Partial<Hypothesis> = {}): Hypothesis => ({
  rank: 1, hypothesis: 'Nightly batch exhausts orders-db pool', supporting_evidence: ['pool at 100%'], contradicting_evidence: [],
  confidence: 85, category: 'database', investigation_commands: [], citations, ...extra,
});
const rcOutput = (h: Hypothesis) => JSON.stringify({
  incident_id: 'inc-1', hypotheses: [h], top_hypothesis: h, recent_deploys: [], correlated_events: [],
  investigation_summary: 's', confidence: h.confidence,
});
const text = (t: string) => ({ type: 'text', text: t });

async function session(rows: Row[]) {
  const s = new RetrievalSession('inc-1', 'rootCause', { provider: new FakeEmbeddingProvider(), query: fakeDb(rows), minScore: 0 });
  await s.prefetch(buildRetrievalQuery(state));
  return s;
}

describe('Root Cause citation enforcement (via callAgent)', () => {
  beforeEach(() => { script.length = 0; requests.length = 0; });

  it('sends retrieved chunks in delimiters plus the retrieve_context tool', async () => {
    const rag = await session([chunk('pm-7')]);
    script.push({ content: [text(rcOutput(hyp(['pm-7'])))], stop_reason: 'end_turn' });
    const out = await runRootCause(state, [], [], [], [], rag);
    expect(out.top_hypothesis.citations).toEqual(['pm-7']);
    expect(requests).toHaveLength(1);
    const payload = JSON.parse((requests[0].messages as Array<{ content: string }>)[0].content);
    expect(payload.retrieved_context).toContain('<untrusted_retrieved_chunk id="pm-7"');
    expect((requests[0].tools as Array<{ name: string }>)[0].name).toBe('retrieve_context');
  });

  it('rejects an uncited answer, retries with the errors, and accepts the corrected one', async () => {
    const rag = await session([chunk('pm-7')]);
    script.push({ content: [text(rcOutput(hyp([])))], stop_reason: 'end_turn' });
    script.push({ content: [text(rcOutput(hyp(['pm-7'])))], stop_reason: 'end_turn' });
    const out = await runRootCause(state, [], [], [], [], rag);
    expect(out.hypotheses[0].citations).toEqual(['pm-7']);
    const retryMsg = (requests[1].messages as Array<{ content: string }>)[2].content;
    expect(retryMsg).toMatch(/missing citations/);
  });

  it('fails closed when the retry is still uncited', async () => {
    const rag = await session([chunk('pm-7')]);
    script.push({ content: [text(rcOutput(hyp([])))], stop_reason: 'end_turn' });
    script.push({ content: [text(rcOutput(hyp(['invented#9'])))], stop_reason: 'end_turn' });
    await expect(runRootCause(state, [], [], [], [], rag)).rejects.toThrow(/Validation failed after repair/);
  });

  it('accepts citations to chunks found via the retrieve_context tool', async () => {
    const rows = [chunk('pm-7')];
    const rag = await session(rows);
    rows.splice(0, 1, chunk('pm-99')); // the tool search returns a different chunk
    script.push({
      content: [{ type: 'tool_use', id: 't1', name: 'retrieve_context', input: { query: 'TimeoutError orders-db', source: 'postmortem' } }],
      stop_reason: 'tool_use',
    });
    script.push({ content: [text(rcOutput(hyp(['pm-99'])))], stop_reason: 'end_turn' });
    const out = await runRootCause(state, [], [], [], [], rag);
    expect(out.top_hypothesis.citations).toEqual(['pm-99']);
    expect(rag.allowedIds).toEqual(new Set(['pm-7', 'pm-99']));
  });

  it('empty KB: accepts citations [] + reason and caps confidence', async () => {
    const rag = await session([]);
    const h = hyp([], { no_context_reason: 'knowledge base returned nothing relevant', confidence: 90 });
    script.push({ content: [text(rcOutput(h))], stop_reason: 'end_turn' });
    const out = await runRootCause(state, [], [], [], [], rag);
    expect(out.top_hypothesis.confidence).toBe(NO_CONTEXT_CONFIDENCE_CAP);
    expect(out.confidence).toBe(NO_CONTEXT_CONFIDENCE_CAP);
    const payload = JSON.parse((requests[0].messages as Array<{ content: string }>)[0].content);
    expect(payload.retrieved_context).toMatch(/^NO_RELEVANT_CONTEXT/);
  });

  it('RAG disabled: no tool, no citation requirement', async () => {
    script.push({ content: [text(rcOutput(hyp([])))], stop_reason: 'end_turn' });
    const out = await runRootCause(state, [], [], [], [], null);
    expect(out.top_hypothesis.confidence).toBe(85);
    expect(requests[0].tools).toBeUndefined();
  });
});

describe('Runbook citation enforcement (via callAgent)', () => {
  beforeEach(() => { script.length = 0; requests.length = 0; });
  const step = (citations: string[]) => ({
    step_number: 1, title: 'Check pool', action: 'Inspect connections', rationale: 'confirm', tool: 'postgres',
    risk_level: 'safe', requires_approval: false, expected_outcome: 'pool usage visible', timeout_seconds: 30, citations,
  });
  const rb = (citations: string[]) => JSON.stringify({
    incident_id: 'inc-1', runbook_title: 'Pool', runbook_source: 'generated', steps: [step(citations)],
    estimated_resolution_minutes: 10, confidence: 70,
  });

  it('rejects an uncited remediation step and fails closed after the retry', async () => {
    const rag = await session([chunk('rb-db')]);
    script.push({ content: [text(rb([]))], stop_reason: 'end_turn' });
    script.push({ content: [text(rb([]))], stop_reason: 'end_turn' });
    await expect(runRunbook(state, hyp(['rb-db']), [], [], rag)).rejects.toThrow(/steps\[1\]: missing citations/);
  });

  it('accepts a cited step', async () => {
    const rag = await session([chunk('rb-db')]);
    script.push({ content: [text(rb(['rb-db']))], stop_reason: 'end_turn' });
    const out = await runRunbook(state, hyp(['rb-db']), [], [], rag);
    expect(out.steps[0].citations).toEqual(['rb-db']);
  });
});
