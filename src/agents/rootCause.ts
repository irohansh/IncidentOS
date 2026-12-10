import { callAgent } from '../lib/callAgent';
import type { RetrievalSession } from '../rag/agentContext';
import { capConfidence } from '../rag/citations';
import type { IncidentState, MetricsSnapshot, RecentDeploy, RootCauseOutput } from '../types/incident';

// Typed constant used by the parity test (S13) to verify agent payload matches prompt.
export const ROOT_CAUSE_INPUT_FIELDS = [
  'incident',
  'recent_deploys',
  'metrics_history',
  'correlated_alerts',
  'runbook_hints',
  'retrieved_context',
] as const;

export function rootCauseCitables(parsed: unknown) {
  const o = parsed as RootCauseOutput;
  return [
    ...o.hypotheses.map((h) => ({ label: `hypotheses[rank ${h.rank}]`, item: h })),
    { label: 'top_hypothesis', item: o.top_hypothesis },
  ];
}

export function capRootCause(parsed: unknown): RootCauseOutput {
  const o = parsed as RootCauseOutput;
  return {
    ...o,
    hypotheses: o.hypotheses.map((h) => ({ ...h, confidence: capConfidence(h.confidence) })),
    top_hypothesis: { ...o.top_hypothesis, confidence: capConfidence(o.top_hypothesis.confidence) },
    confidence: capConfidence(o.confidence),
  };
}

/**
 * @param rag retrieval session (pre-fetched chunks + retrieve_context tool + citation
 *            enforcement). null when RAG is disabled — the agent then runs as before.
 */
export async function runRootCause(
  incident: IncidentState,
  recentDeploys: RecentDeploy[],
  metricsHistory: MetricsSnapshot[] = [],
  correlatedAlerts: string[] = [],
  runbookHints: string[] = [],
  rag: RetrievalSession | null = null
): Promise<RootCauseOutput> {
  return callAgent<RootCauseOutput>(
    'rootCause',
    {
      incident,
      recent_deploys: recentDeploys,
      metrics_history: metricsHistory,
      correlated_alerts: correlatedAlerts,
      runbook_hints: runbookHints,
      retrieved_context: rag ? rag.contextText() : 'RAG_DISABLED: no knowledge-base retrieval for this run; omit citations.',
    },
    incident.alert.incident_id,
    rag ? rag.agentOptions(rootCauseCitables, capRootCause) : {}
  );
}
